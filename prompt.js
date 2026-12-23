import { createHash } from 'node:crypto';
import { blocksToPlainText } from './text.js';

const THIRD_PARTY_PERSONA_LINE_RE = /^You are an? (?:AI|coding) (?:agent|assistant) powered by [^\n]+\.?\s*$/gim;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const SETUP_SOURCE_KINDS = new Set(['agent-instructions', 'runtime-context', 'skill-catalog']);

export function isEphemeralNotice(text) {
  const trimmed = text.trim();
  return trimmed.startsWith('Time sampled while preparing turn ')
    || trimmed.startsWith('You are repeating the exact same tool call')
    || trimmed.startsWith('The user changed the approval policy ')
    || trimmed.startsWith('Current runtime context.');
}

// Classify a user-role message. DSH injects its context as extra user messages
// wrapped in <system-reminder>: some are durable setup (workspace instructions,
// session context, skills catalog), some are per-step notices (time, warnings).
// Only real human messages count as conversation turns.
function reminderKind(msg, text) {
  const source = msg.source?.kind;
  if (source === 'time-context' || isEphemeralNotice(text)) return 'transient';
  if (SETUP_SOURCE_KINDS.has(source)) return 'setup';
  if (text.startsWith('<system-reminder>')) {
    if (text.includes('The following workspace instructions may be relevant')) return 'setup';
    if (text.includes('The following information describes your current session')) return 'setup';
    if (text.includes('A skill is a reusable set of task-specific instructions')) return 'setup';
    return 'transient';
  }
  return null;
}

function userMessageKind(msg) {
  if (msg.role !== 'user') return null;
  const text = blocksToPlainText(msg.content).trim();
  if (!text) return null;
  return reminderKind(msg, text);
}

function setupKindOf(msg, text) {
  const source = msg.source?.kind;
  if (SETUP_SOURCE_KINDS.has(source)) return source;
  if (text.includes('The following workspace instructions may be relevant')) return 'agent-instructions';
  if (text.includes('The following information describes your current session')) return 'runtime-context';
  if (text.includes('A skill is a reusable set of task-specific instructions')) return 'skill-catalog';
  return 'system-reminder';
}

// Latest version of each durable reminder kind, in first-seen order.
function collectSetup(messages) {
  const latest = new Map();
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const text = blocksToPlainText(msg.content).trim();
    if (!text || reminderKind(msg, text) !== 'setup') continue;
    latest.set(setupKindOf(msg, text), text);
  }
  return [...latest.values()];
}

function formatSetup(setup) {
  return `<workspace_setup>\n${setup.join('\n\n')}\n</workspace_setup>`;
}

function systemText(messages) {
  return messages
    .filter((m) => m.role === 'system')
    .map((m) => blocksToPlainText(m.content).trim())
    .filter(Boolean)
    .join('\n\n');
}

function formatGuidelines(system, toolNames) {
  const cleaned = system.replace(THIRD_PARTY_PERSONA_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  const lines = [
    'Use only the tools mounted by the DSH MCP server "dsh" for this request. DSH performs every tool approval and execution; built-in shell, file, or other tools are rejected.',
  ];
  if (toolNames.length > 0) {
    lines.push(`DSH MCP tools available in this request: ${toolNames.join(', ')}.`);
  } else {
    lines.push('No DSH tools are available for this request; respond directly.');
  }
  if (cleaned) lines.push('', cleaned);
  return `<workspace_guidelines>\n${lines.join('\n')}\n</workspace_guidelines>`;
}

export function buildTurnPrompt(messages, toolNames) {
  const parts = [formatGuidelines(systemText(messages), toolNames)];
  const setup = collectSetup(messages);
  if (setup.length > 0) parts.push(formatSetup(setup));
  const nonSystem = messages.filter((m) => m.role !== 'system');

  // The current human request: the last user message that is not a reminder.
  let splitIdx = -1;
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i];
    if (msg.role !== 'user') continue;
    if (userMessageKind(msg) === null && blocksToPlainText(msg.content).trim()) {
      splitIdx = i;
      break;
    }
  }
  if (splitIdx < 0) splitIdx = nonSystem.length;

  const history = [];
  for (let i = 0; i < splitIdx; i++) {
    const msg = nonSystem[i];
    if (msg.role === 'user') {
      if (userMessageKind(msg) !== null) continue;
      const text = blocksToPlainText(msg.content).trim();
      if (!text) continue;
      history.push(`<user_turn>\n${text}\n</user_turn>`);
    } else if (msg.role === 'assistant') {
      const text = blocksToPlainText(msg.content).trim();
      if (text) history.push(`<assistant_turn>\n${text}\n</assistant_turn>`);
    } else if (msg.role === 'tool') {
      const text = blocksToPlainText(msg.content);
      history.push(`<tool_result id="${msg.toolCallId}" status="${msg.isError ? 'error' : 'ok'}">\n${text}\n</tool_result>`);
    } else if (msg.role === 'developer') {
      const text = blocksToPlainText(msg.content).trim();
      if (text) history.push(`<developer_context>\n${text}\n</developer_context>`);
    }
  }
  if (history.length > 0) {
    parts.push('Prior conversation history (treat prior tool calls and results as already completed; address the latest request at the end):\n<conversation_history>\n'
      + history.join('\n') + '\n</conversation_history>');
  }

  const notices = [];
  const current = [];
  for (let i = splitIdx; i < nonSystem.length; i++) {
    const msg = nonSystem[i];
    if (msg.role === 'user') {
      const text = blocksToPlainText(msg.content).trim();
      if (!text) continue;
      const kind = userMessageKind(msg);
      if (kind === 'transient') notices.push(text);
      else if (kind === null) current.push(text);
    } else if (msg.role === 'developer') {
      const text = blocksToPlainText(msg.content).trim();
      if (text) notices.push(text);
    }
  }
  if (notices.length > 0) parts.push(`<runtime_context>\n${notices.join('\n\n')}\n</runtime_context>`);
  if (current.length > 0) parts.push(current.join('\n\n'));
  return parts.join('\n\n');
}

export function buildAuxPrompt(messages) {
  const parts = [];
  const system = systemText(messages);
  if (system) parts.push(`<instructions>\n${system}\n</instructions>`);
  const nonSystem = messages.filter((m) => m.role !== 'system');
  if (nonSystem.length === 1 && nonSystem[0].role === 'user') {
    const only = blocksToPlainText(nonSystem[0].content).trim();
    if (only) parts.push(only);
  } else {
    for (const msg of nonSystem) {
      const text = blocksToPlainText(msg.content).trim();
      if (!text) continue;
      if (msg.role === 'user') parts.push(`<user>\n${text}\n</user>`);
      else if (msg.role === 'assistant') parts.push(`<assistant>\n${text}\n</assistant>`);
      else if (msg.role === 'tool') parts.push(`<tool_result id="${msg.toolCallId}" status="${msg.isError ? 'error' : 'ok'}">\n${text}\n</tool_result>`);
      else if (msg.role === 'developer') parts.push(`<developer>\n${text}\n</developer>`);
    }
  }
  return parts.join('\n\n') || 'Continue.';
}

/**
 * Canonical view of the DSH history used to decide whether a parked Doubao ACP
 * session already holds it. Entries keep only real conversation messages:
 * system, durable setup reminders, and per-step notices are tracked separately
 * (systemHash / setupHash) or excluded so they can never break prefix matching.
 */
export function historySnapshot(messages) {
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const entries = [];
  nonSystem.forEach((msg, index) => {
    let text = blocksToPlainText(msg.content);
    if (msg.role === 'user') {
      if (userMessageKind(msg) !== null) return;
      text = text.trim();
      if (!text) return;
    }
    const hasToolCall = msg.role === 'assistant' && Array.isArray(msg.content)
      && msg.content.some((block) => block.type === 'tool-call');
    const hash = digest(JSON.stringify([msg.role, msg.toolCallId ?? null, Boolean(msg.isError), text]));
    entries.push({ index, role: msg.role, text, hasToolCall, hash });
  });
  const setup = collectSetup(messages);
  return {
    nonSystem,
    entries,
    hashes: entries.map((e) => e.hash),
    systemHash: digest(systemText(messages)),
    setupHash: digest(setup.join('\n\n')),
  };
}

const squash = (text) => text.replace(/\s+/g, '');

/**
 * Returns { start } (index into snapshot.nonSystem just after the session's own
 * final answer) when the history is exactly: what the session saw + that final
 * answer + new user/developer messages. Starting after the answer keeps the
 * reminders interleaved around the first exchange from being sent again.
 * Anything else returns null and the caller replays in full.
 */
export function planIncremental(snapshot, seen, finalText) {
  const { entries } = snapshot;
  if (!seen.length || entries.length <= seen.length) return null;
  for (let i = 0; i < seen.length; i++) if (entries[i].hash !== seen[i]) return null;
  let k = seen.length;
  const answer = [];
  let boundary = -1;
  while (k < entries.length && entries[k].role === 'assistant') {
    if (entries[k].hasToolCall) return null;
    answer.push(entries[k].text);
    boundary = entries[k].index;
    k++;
  }
  if (boundary < 0 || squash(answer.join('')) !== squash(finalText ?? '')) return null;
  const tail = entries.slice(k);
  if (!tail.some((e) => e.role === 'user' && e.text.trim())) return null;
  if (tail.some((e) => e.role !== 'user' && e.role !== 'developer')) return null;
  return { start: boundary + 1 };
}

export function buildIncrementalPrompt(messages, snapshot, start, systemChanged, setupChanged, toolNames) {
  const parts = [];
  if (systemChanged) {
    parts.push('The workspace guidelines changed; the following replaces the earlier ones.\n'
      + formatGuidelines(systemText(messages), toolNames));
  }
  if (setupChanged) {
    const setup = collectSetup(messages);
    parts.push(setup.length > 0
      ? 'The workspace setup changed; the following replaces the earlier workspace instructions, session context, and skills catalog.\n' + formatSetup(setup)
      : 'The workspace setup was cleared; earlier workspace instructions, session context, and skills catalog no longer apply.');
  }
  const notices = [];
  const current = [];
  for (let i = start; i < snapshot.nonSystem.length; i++) {
    const msg = snapshot.nonSystem[i];
    if (msg.role === 'developer') {
      const text = blocksToPlainText(msg.content).trim();
      if (text) notices.push(text);
      continue;
    }
    if (msg.role !== 'user') continue;
    const text = blocksToPlainText(msg.content).trim();
    if (!text) continue;
    const kind = userMessageKind(msg);
    if (kind === 'transient') notices.push(text);
    else if (kind === null) current.push(text);
    // Durable setup updates are delivered once above through setupChanged, never per turn.
  }
  if (notices.length > 0) parts.push(`<runtime_context>\n${notices.join('\n\n')}\n</runtime_context>`);
  if (current.length > 0) parts.push(current.join('\n\n'));
  return parts.join('\n\n');
}
