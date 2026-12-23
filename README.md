# dsh-doubao

把本机豆包 CLI（`doubao acp serve`，ACP v1）接成 DSH 的模型提供方 `doubao-acp`。与 `dsh-agy-native` 的思路一致：**工具由 DSH 接管**——豆包看到的是 DSH MCP 桥暴露的当前工具目录，调用落到 DSH 原生的 `tool-call` 块上，由 DSH 审批、执行，再把结果回填给同一个 ACP 会话，豆包在同一次 `session/prompt` 内继续。

## 工作方式

1. 每次 DSH 调 `LlmAdapter.stream()`（非辅助调用）：把 `options.tools` 清洗成目录写到临时目录，启动 `doubao acp serve -C <cwd>`，`session/new` 时挂一个 stdio MCP server（名字 `dsh`，进程为 `bridge.js`）。
2. 豆包调用 `dsh` 下的某个工具时，先在 ACP 里发 `session/request_permission`。插件只对标题为 `dsh / <工具名>` 且工具名在目录内的请求选 `allow_once`（让请求通过到桥），其余一律 `cancelled`（豆包自带工具无法绕过 DSH 执行）。
3. `bridge.js` 把 `tools/call` 经本地 unix socket 交给插件；插件在一个很短的合并窗口（`batchWindowMs`，默认 30ms）后为每个调用生成 `doubao_call_*` id，作为 DSH 原生 `tool-call` 块（真实工具名 `bash`/`read`/`write`… + JSON 参数）产出，`finish: tool-calls`。
4. DSH 按自身的权限预设与 `approval/request` 流程审批并执行工具。下一次 `stream()` 的 `messages` 里带有 `role: 'tool'` 的结果；插件按 `toolCallId` 把结果（文本，默认上限 180000 字节）经 socket 回填给挂起的 MCP 请求，继续读取同一个 ACP 调用的事件流，直到 `end_turn`。
5. 一轮结束（`end_turn`/`max_tokens`）后不关闭 ACP 会话，而是**挂起常驻**（空闲超时 `idleTimeoutMs`，最多 `maxIdleSessions` 个）。插件把 DSH 消息分成三类：真实对话消息（user/assistant/tool/developer）；**稳定设定**（DSH 以 `<system-reminder>` user 消息注入的 workspace instructions/AGENTS.md、会话 runtime context、skills 目录，按种类取最新版，汇总为 `<workspace_setup>`）；**临时提示**（time-context、重复调用/审批变更警告等）。历史指纹只算真实对话消息，并分别记录 `systemHash` 与 `setupHash`。下一条用户消息到来时，若某个常驻会话满足：已见历史是当前历史的前缀、之后只多了它自己的最终回答和新的 user/developer 消息、工具目录与模型都没变，就**复用该会话**：只发送最终回答之后的新消息和临时提示（`<runtime_context>`）；稳定设定仅在 `setupHash` 变化时以新的 `<workspace_setup>` 发一次，system 指令仅在 `systemHash` 变化时附上新的 `<workspace_guidelines>`，**不会每轮重发**。
6. 其他情况（压缩、编辑历史、分叉、重新生成、工具或模型变化、进程退出、DSH 重启）一律退回：新建 ACP 会话，把 `<workspace_guidelines>`（system）和最新的 `<workspace_setup>` 各发一次，再把此前对话（user、assistant 文本与工具调用、tool 结果；临时提示不重放）全量重放进 prompt，并附本轮 `<runtime_context>`。
7. `options.purpose !== undefined` 的辅助调用（会话标题生成等）走独立会话，不挂工具、不注入工具路由指令，用完即关。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | 插件入口与 `LlmAdapter`：工具目录构建、流事件翻译、续接查找、收起过期 turn |
| `acp-turn.js` | 单个 ACP 会话：子进程 JSON-RPC、本地 socket 服务、权限应答、批量挂起、结果回填 |
| `bridge.js` | 被豆包 CLI 作为 MCP stdio 服务启动：`initialize` / `tools/list` / `tools/call` 转发 |
| `catalog.js` | 工具名编码与 MCP 目录转换 |
| `prompt.js` | 全量重放 prompt 构造（`<workspace_guidelines>` / `<workspace_setup>` / `<conversation_history>` / `<runtime_context>`）、消息分类（稳定设定 vs 临时提示）、历史指纹与增量 prompt、辅助调用 prompt |
| `text.js` | 内容块转文本、UTF-8 安全截断 |
| `package.json` / `cordis.patch.yml` / `locale` / `icon.svg` | DSH bundle 元数据 |

## 配置

插件行 `doubao-acp` 的 `config`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `doubaoPath` | `doubao` | 豆包 CLI 可执行文件路径 |
| `nodePath` | `node` | 跑 `bridge.js` 的 Node；裸名按 `process.env.PATH` 解析为绝对路径，找不到时回退到宿主进程的 `process.execPath`（豆包 CLI 要求 MCP `command` 必须是绝对路径） |
| `batchWindowMs` | `30` | 合并并行 MCP 工具调用的窗口 |
| `maxToolOutputBytes` | `180000` | 回填给豆包的工具结果上限 |
| `contextWindow` | `128000` | 报告给 DSH 的上下文窗口 |
| `workingDirectory` | 每个 ACP 会话独立临时目录 | 传给 `doubao acp serve -C` 的工作目录；默认隔离在临时目录里，豆包自带工具碰不到真实工作区，文件/命令操作必须经 DSH 工具在 DSH 会话工作区执行 |
| `reuseSessions` | `true` | 是否在回合之间复用常驻 ACP 会话；`false` 时恢复为每轮全量重放 |
| `idleTimeoutMs` | `600000` | 常驻会话空闲多久后关闭 |
| `maxIdleSessions` | `4` | 最多同时保留的常驻会话数，超出时关闭最早挂起的 |
| `model`（路由里的 model id） | `default` | 非 `default` 时作为 `--model` 传给 `doubao acp serve` |

## 验证

| 脚本 | 验证内容 |
| --- | --- |
| `run-tool-test.sh` | 豆包经 MCP 调 DSH `bash` 写文件、`read` 读回，DSH 执行并在同一 ACP 会话继续，最终回答复述内容 |
| `run-approval-test.sh` | 豆包调 `bash` 并带 `sandbox_permissions: danger-full-access`；DSH 原生 `approval/request` 被触发（headless 应答器返回 `allowed-once`），批准后命令才执行 |
| `run-multiturn-test.sh` | 同一 DSH session 的第二轮用户消息：新 ACP 会话 + 历史重放后再次调用 DSH `read` 工具 |

三者使用 `tool-test-approval.mjs`（headless 审批应答器，自动 `allowed-once` 并打印 `DSH native approval: <tool> → allowed-once (headless test)`），只用于测试 overlay。

## 与 dsh-agy-native 的差距（原型边界）

- 回合间复用只在同一 DSH 进程内生效；未做预热 worker 池、`replayState` 与 `session/load` 跨重启恢复（DSH 重启后走全量重放）。
- 仅转发文本内容；图片/文件块在工具结果与历史里转为占位文本。
- 不映射 ACP 的思考块、用量事件与模型目录（`listModels` 只暴露 `default`；其他模型 id 通过 `--model` 透传）。
- 豆包 CLI 自带的只读上下文探索（其内部工具搜索）不受桥控制；所有会走审批的工具调用都会被限定为 DSH MCP 工具。
