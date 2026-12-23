import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DoubaoAcpTurn } from './acp-turn.js';
import { buildCatalog } from './catalog.js';
import { buildAuxPrompt, buildTurnPrompt } from './prompt.js';
import { blocksToPlainText, truncateUtf8 } from './text.js';

function installRoot() {
  if (process.env.DSH_INSTALL_DIR) return process.env.DSH_INSTALL_DIR;
  if (process.resourcesPath) return join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  throw new Error('dsh-doubao: cannot locate @deepseek-ai/dsh-llm; set DSH_INSTALL_DIR');
}

const resolveHost = createRequire(join(installRoot(), 'package.json'));
const { LlmAdapter } = await import(pathToFileURL(resolveHost.resolve('@deepseek-ai/dsh-llm')).href);

export const name = 'dsh-doubao';
export const inject = ['llm'];
export const PROVIDER_ID = 'doubao-acp';
export const PROVIDER_NAME = 'Doubao (ACP)';

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? 'Request aborted'));
}

class DoubaoAdapter extends LlmAdapter {
  turns = new Set();

  constructor(config) {
    super();
    this.config = config;
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME };
  }

  async listModels(provider) {
    return [{
      provider,
      id: 'default',
      name: 'Doubao (CLI default)',
      inputModalities: ['text'],
      context: { contextWindow: this.config.contextWindow ?? 256000 },
    }];
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model === 'default' ? 'Doubao (CLI default)' : model,
      inputModalities: ['text'],
      context: { contextWindow: this.config.contextWindow ?? 256000 },
    };
  }

  dispose() {
    for (const turn of [...this.turns]) turn.close(new Error('Doubao adapter disposed'));
    this.turns.clear();
  }

  #findTurn(toolMessages) {
    for (const turn of this.turns) {
      for (const message of toolMessages) {
        if (turn.pending.has(message.toolCallId)) return turn;
      }
    }
    return undefined;
  }

  async *stream(options) {
    options.signal?.throwIfAborted();
    const auxiliary = options.purpose !== undefined;
    const toolMessages = options.messages.filter((message) => message.role === 'tool');
    const continuation = this.#findTurn(toolMessages);
    let active = continuation;

    const onAbort = () => (active ?? continuation)?.close(abortReason(options.signal));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    let suspended = false;
    try {
      if (continuation) {
        for (const message of toolMessages) {
          if (!continuation.pending.has(message.toolCallId)) continue;
          const text = truncateUtf8(blocksToPlainText(message.content), this.config.maxToolOutputBytes ?? 180000);
          continuation.resolveToolResult(message.toolCallId, { text, isError: Boolean(message.isError) });
        }
      } else {
        const catalog = auxiliary ? [] : buildCatalog(options.tools);
        const prompt = auxiliary
          ? buildAuxPrompt(options.messages)
          : buildTurnPrompt(options.messages, catalog.map((tool) => tool.mcpName));
        if (process.env.DSH_DOUBAO_PROMPT_FILE && !auxiliary) await writeFile(process.env.DSH_DOUBAO_PROMPT_FILE, prompt);
        const fresh = new DoubaoAcpTurn({ ...this.config, model: options.model }, catalog);
        fresh.onClose = (closed) => this.turns.delete(closed);
        this.turns.add(fresh);
        active = fresh;
        await fresh.start(prompt);
      }

      const turn = active;
      let index = 0;
      let openText = null;
      for (;;) {
        const event = await turn.next();
        if (event.text !== undefined) {
          if (!event.text) continue;
          if (openText === null) {
            openText = '';
            yield { type: 'block-start', index, blockType: 'text' };
          }
          openText += event.text;
          yield { type: 'text-delta', index, text: event.text };
          continue;
        }
        if (event.batch) {
          if (openText !== null) {
            yield { type: 'block-end', index, block: { type: 'text', text: openText } };
            index += 1;
            openText = null;
          }
          for (const call of event.batch) {
            yield { type: 'block-start', index, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index, id: call.callId, name: call.dshName, argumentsDelta: call.argsJson };
            yield { type: 'block-end', index, block: { type: 'tool-call', id: call.callId, name: call.dshName, arguments: call.argsJson } };
            index += 1;
          }
          suspended = true;
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        if (event.done) {
          if (openText !== null) yield { type: 'block-end', index, block: { type: 'text', text: openText } };
          const stopReason = event.done.stopReason;
          if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') {
            throw new Error(`Doubao ACP stopped: ${stopReason}`);
          }
          turn.close();
          yield { type: 'finish', reason: { kind: stopReason === 'max_tokens' ? 'max-tokens' : 'stop' } };
          return;
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      if (!suspended) active?.close();
    }
  }
}

export function apply(ctx, config = {}) {
  const adapter = new DoubaoAdapter(config);
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);
  ctx.effect(() => () => adapter.dispose());
}

export default { name, inject, apply };
