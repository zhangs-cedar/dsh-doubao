import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DoubaoAcpTurn } from './acp-turn.js';
import { buildCatalog, catalogKey } from './catalog.js';
import { buildAuxPrompt, buildIncrementalPrompt, buildTurnPrompt, historySnapshot, planIncremental } from './prompt.js';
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

function debug(...args) {
  if (process.env.DSH_DOUBAO_DEBUG) console.error('[dsh-doubao]', ...args);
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

  // Pick the parked session whose history is the longest valid prefix of this one.
  #claimParked(snapshot, model, toolKey) {
    if (this.config.reuseSessions === false) return undefined;
    let best;
    for (const turn of this.turns) {
      if (!turn.parked || turn.closed || turn.modelKey !== model || turn.toolKey !== toolKey) continue;
      const plan = planIncremental(snapshot, turn.seen, turn.finalText);
      if (plan && (!best || turn.seen.length > best.turn.seen.length)) best = { turn, plan };
    }
    best?.turn.unpark();
    return best;
  }

  #park(turn) {
    if (this.config.reuseSessions === false) { turn.close(); return; }
    turn.park(this.config.idleTimeoutMs ?? 600000);
    const parked = [...this.turns].filter((t) => t.parked).sort((a, b) => a.parkedAt - b.parkedAt);
    const excess = parked.length - Math.max(0, this.config.maxIdleSessions ?? 4);
    for (const t of parked.slice(0, Math.max(0, excess))) t.close(new Error('Doubao ACP session evicted'));
  }

  async *stream(options) {
    options.signal?.throwIfAborted();
    const auxiliary = options.purpose !== undefined;
    const toolMessages = options.messages.filter((message) => message.role === 'tool');
    const continuation = this.#findTurn(toolMessages);
    const snapshot = auxiliary ? undefined : historySnapshot(options.messages);
    let active = continuation;

    const onAbort = () => (active ?? continuation)?.close(abortReason(options.signal));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    let suspended = false;
    let parked = false;
    try {
      if (continuation) {
        for (const message of toolMessages) {
          if (!continuation.pending.has(message.toolCallId)) continue;
          const text = truncateUtf8(blocksToPlainText(message.content), this.config.maxToolOutputBytes ?? 180000);
          continuation.resolveToolResult(message.toolCallId, { text, isError: Boolean(message.isError) });
        }
        if (snapshot) continuation.seen = snapshot.hashes;
      } else {
        const catalog = auxiliary ? [] : buildCatalog(options.tools);
        const toolNames = catalog.map((tool) => tool.mcpName);
        const toolKey = catalogKey(catalog);
        const reuse = auxiliary ? undefined : this.#claimParked(snapshot, options.model, toolKey);
        let prompt;
        if (reuse) {
          active = reuse.turn;
          prompt = buildIncrementalPrompt(options.messages, snapshot, reuse.plan.start,
            snapshot.systemHash !== reuse.turn.systemHash,
            snapshot.setupHash !== reuse.turn.setupHash,
            toolNames);
          debug('reuse session', reuse.turn.sessionId, 'seen', reuse.turn.seen.length, 'of', snapshot.hashes.length);
        } else {
          prompt = auxiliary ? buildAuxPrompt(options.messages) : buildTurnPrompt(options.messages, toolNames);
          const fresh = new DoubaoAcpTurn({ ...this.config, model: options.model }, catalog);
          fresh.onClose = (closed) => this.turns.delete(closed);
          this.turns.add(fresh);
          active = fresh;
          await fresh.open();
          debug('new session', fresh.sessionId, auxiliary ? '(auxiliary)' : `history ${snapshot.hashes.length}`);
        }
        if (process.env.DSH_DOUBAO_PROMPT_FILE && !auxiliary) await writeFile(process.env.DSH_DOUBAO_PROMPT_FILE, prompt);
        if (snapshot) Object.assign(active, { seen: snapshot.hashes, systemHash: snapshot.systemHash, setupHash: snapshot.setupHash, toolKey, modelKey: options.model });
        active.prompt(prompt);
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
          if (auxiliary) turn.close();
          else {
            turn.finalText = openText ?? '';
            parked = true;
            this.#park(turn);
          }
          yield { type: 'finish', reason: { kind: stopReason === 'max_tokens' ? 'max-tokens' : 'stop' } };
          return;
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      if (!suspended && !parked) active?.close();
    }
  }
}

export function apply(ctx, config = {}) {
  const adapter = new DoubaoAdapter(config);
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);
  ctx.effect(() => () => adapter.dispose());
}

export default { name, inject, apply };
