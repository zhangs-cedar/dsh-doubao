import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { bridgeCatalog } from './catalog.js';

const bridge = fileURLToPath(new URL('./bridge.js', import.meta.url));
const SERVER_NAME = 'dsh';
const textBlock = (text) => ({ type: 'text', text });
const send = (stream, data) => stream.write(JSON.stringify(data) + '\n');

function isExecutable(file) {
  try { accessSync(file, fsConstants.X_OK); return true; }
  catch { return false; }
}

// Doubao CLI rejects MCP servers whose command is not an absolute executable path.
// The DSH host process PATH can differ from an interactive shell, so resolve bare
// names against process.env.PATH here and fall back to the host's own Node binary.
function resolveNodeCommand(command) {
  if (isAbsolute(command)) return command;
  if (command.includes('/') || command.includes('\\')) return resolve(command);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  if (command === 'node' && isAbsolute(process.execPath) && isExecutable(process.execPath)) return process.execPath;
  throw new Error(`dsh-doubao: cannot resolve Node executable "${command}" to an absolute path; set nodePath in the plugin config`);
}

function debug(...args) {
  if (process.env.DSH_DOUBAO_DEBUG) console.error('[dsh-doubao]', ...args);
}

/**
 * One `doubao acp serve` session. It lives across DSH tool steps inside a user
 * turn (ACP tool calls arrive on the local socket from the stdio MCP bridge,
 * become pending DSH tool calls, and are resolved when DSH posts the tool
 * results), and may be parked after the turn so the next user turn on the same
 * DSH history can continue it with only the new messages.
 */
export class DoubaoAcpTurn {
  events = [];
  sockets = new Set();
  pending = new Map();
  staging = [];
  rpc = new Map();
  seq = 0;
  callSeq = 0;
  closed = false;
  onClose;
  child;
  server;
  timer;
  stderr = '';
  dir;
  socketPath;
  catalogPath;
  sessionId;
  // Reuse bookkeeping, maintained by the adapter.
  parked = false;
  parkedAt = 0;
  idleTimer;
  seen = [];
  finalText = '';
  systemHash;
  setupHash;
  toolKey;
  modelKey;

  constructor(config, catalog) {
    this.config = config;
    this.catalog = catalog;
    this.byMcpName = new Map(catalog.map((tool) => [tool.mcpName, tool]));
  }

  push(event) {
    this.events.push(event);
    this.wake?.();
  }

  async next() {
    while (!this.events.length && !this.closed) await new Promise((resolve) => { this.wake = resolve; });
    this.wake = undefined;
    if (this.events.length) return this.events.shift();
    throw this.closed;
  }

  close(error = new Error('Doubao ACP turn closed')) {
    if (this.closed) return;
    this.closed = error;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
    this.parked = false;
    for (const item of this.rpc.values()) item.reject(error);
    this.rpc.clear();
    this.pending.clear();
    this.staging = [];
    for (const socket of this.sockets) socket.destroy();
    this.server?.close();
    this.child?.kill();
    if (this.dir) void rm(this.dir, { recursive: true, force: true }).catch(() => {});
    this.onClose?.(this);
    this.wake?.();
  }

  call(method, params) {
    if (this.closed) throw this.closed;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.rpc.set(id, { resolve, reject });
      send(this.child.stdin, { jsonrpc: '2.0', id, method, params });
    });
  }

  receive(msg) {
    if (msg.method === 'session/update') {
      const update = msg.params?.update;
      debug('update', update?.sessionUpdate, JSON.stringify(update).slice(0, 400));
      if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        this.push({ text: update.content.text });
      }
      return;
    }
    if (msg.method === 'session/request_permission') {
      const params = msg.params ?? {};
      const allowed = this.#allowsBridgeTool(params.toolCall);
      debug('permission', JSON.stringify(params).slice(0, 600), '→ allowed:', allowed);
      const options = params.options ?? [];
      const option = allowed
        ? options.find((item) => item.kind === 'allow_once')
        : (options.find((item) => item.kind === 'reject_once' && item.optionId !== 'reject_and_stop')
          ?? options.find((item) => item.kind === 'reject_once')
          ?? options.find((item) => item.kind === 'reject_always'));
      const outcome = option
        ? { outcome: 'selected', optionId: option.optionId }
        : { outcome: 'cancelled' };
      send(this.child.stdin, { jsonrpc: '2.0', id: msg.id, result: { outcome } });
      return;
    }
    if (msg.method && msg.id !== undefined) {
      send(this.child.stdin, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unsupported ACP callback' } });
      return;
    }
    if (this.rpc.has(msg.id)) {
      const item = this.rpc.get(msg.id);
      this.rpc.delete(msg.id);
      if (msg.error) item.reject(new Error(`Doubao ACP: ${msg.error.message}`));
      else item.resolve(msg.result);
    }
  }

  #allowsBridgeTool(toolCall) {
    const title = typeof toolCall?.title === 'string' ? toolCall.title : '';
    const match = new RegExp(`^${SERVER_NAME} / (.+)$`).exec(title);
    if (match && this.byMcpName.has(match[1])) return true;
    const name = typeof toolCall?.name === 'string' ? toolCall.name : '';
    if (!name) return false;
    if (this.byMcpName.has(name)) return true;
    const prefix = `mcp_${SERVER_NAME}_`;
    return name.startsWith(prefix) && this.byMcpName.has(name.slice(prefix.length));
  }

  #acceptBridge(socket) {
    this.sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => this.sockets.delete(socket));
    createInterface({ input: socket }).on('line', (line) => {
      let request;
      try { request = JSON.parse(line); }
      catch { socket.destroy(); return; }
      const tool = this.byMcpName.get(request.tool);
      if (this.closed || !tool || typeof request.arguments !== 'object' || request.arguments === null || Array.isArray(request.arguments)) {
        socket.end(JSON.stringify({ content: [textBlock('Invalid DSH tool call')], isError: true }) + '\n');
        return;
      }
      this.staging.push({ socket, tool, arguments: request.arguments });
      const window = this.config.batchWindowMs ?? 30;
      if (window <= 0) this.#flushBatch();
      else if (!this.timer) {
        this.timer = setTimeout(() => { this.timer = undefined; this.#flushBatch(); }, window);
      }
    });
  }

  #flushBatch() {
    if (!this.staging.length) return;
    const staged = this.staging;
    this.staging = [];
    const batch = staged.map((item) => {
      const callId = `doubao_call_${++this.callSeq}_${randomBytes(4).toString('hex')}`;
      const argsJson = JSON.stringify(item.arguments);
      this.pending.set(callId, { socket: item.socket, name: item.tool.dshName, arguments: argsJson });
      return { callId, dshName: item.tool.dshName, argsJson };
    });
    this.push({ batch });
  }

  resolveToolResult(callId, result) {
    const entry = this.pending.get(callId);
    if (!entry) return false;
    this.pending.delete(callId);
    const payload = {
      content: [textBlock(result.text)],
      ...(result.isError ? { isError: true } : {}),
    };
    entry.socket.end(JSON.stringify(payload) + '\n');
    return true;
  }

  park(idleMs) {
    this.parked = true;
    this.parkedAt = Date.now();
    this.idleTimer = setTimeout(() => this.close(new Error('Doubao ACP session idle timeout')), idleMs);
    this.idleTimer.unref?.();
  }

  unpark() {
    this.parked = false;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
  }

  async start(prompt) {
    await this.open();
    this.prompt(prompt);
  }

  prompt(text) {
    if (this.closed) throw this.closed;
    this.events = [];
    void this.call('session/prompt', { sessionId: this.sessionId, prompt: [textBlock(text)] })
      .then((done) => this.push({ done }), (error) => this.close(error));
  }

  async open() {
    this.dir = await mkdtemp(join(tmpdir(), 'dsh-doubao-'));
    // Doubao keeps its own built-in file/context tools; run it outside the real
    // workspace so only DSH tools (which execute in the DSH session workspace) can
    // touch project files.
    this.cwd = this.config.workingDirectory || join(this.dir, 'cwd');
    await mkdir(this.cwd, { recursive: true });
    this.socketPath = join(this.dir, 'm');
    this.server = createServer((socket) => this.#acceptBridge(socket));
    this.server.listen(this.socketPath);
    await once(this.server, 'listening');

    const args = ['acp', 'serve', '-C', this.cwd];
    const model = this.config.model;
    if (model && model !== 'default') args.push('--model', model);
    this.child = spawn(this.config.doubaoPath || 'doubao', args, { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.setEncoding('utf8').on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    this.child.once('error', (error) => this.close(error));
    this.child.stdin.on('error', (error) => this.close(error));
    this.child.once('exit', (code, signal) => {
      this.close(new Error(`Doubao ACP exited (${code ?? signal}): ${this.stderr.trim().slice(-500)}`));
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); }
      catch { this.close(new Error('Doubao ACP returned malformed JSON')); return; }
      this.receive(message);
    });

    const init = await this.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'dsh-doubao', version: '0.1.0' },
      clientCapabilities: { mcpCapabilities: { http: false, sse: false } },
    });
    if (init.protocolVersion !== 1) throw new Error(`Unsupported ACP version: ${init.protocolVersion}`);

    let mcpServers = [];
    if (this.catalog.length > 0) {
      this.catalogPath = join(this.dir, 'tools.json');
      await writeFile(this.catalogPath, JSON.stringify(bridgeCatalog(this.catalog)));
      const command = resolveNodeCommand(this.config.nodePath || 'node');
      const env = command === process.execPath && process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE
        ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]
        : [];
      mcpServers = [{
        name: SERVER_NAME,
        command,
        args: [bridge, this.socketPath, this.catalogPath],
        env,
      }];
    }
    const created = await this.call('session/new', { cwd: this.cwd, mcpServers });
    if (!created.sessionId) throw new Error('Doubao ACP did not create a session');
    this.sessionId = created.sessionId;
    debug('session', created.sessionId, 'tools', this.catalog.map((t) => t.mcpName).join(','));
  }
}
