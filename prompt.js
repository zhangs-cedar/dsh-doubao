import { blocksToPlainText } from './text.js';

const THIRD_PARTY_PERSONA_LINE_RE = /^You are an? (?:AI|coding) (?:agent|assistant) powered by [^\n]+\.?\s*$/gim;

export function isEphemeralNotice(text) {
  const trimmed = text.trim();
  return trimmed.startsWith('<system-reminder>')
    || trimmed.startsWith('Time sampled while preparing turn ')
    || trimmed.startsWith('Current runtime context.')
    || trimmed.startsWith('You are repeating the exact same tool call')
    || trimmed.startsWith('The user changed the approval policy ');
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
  const nonSystem = messages.filter((m) => m.role !== 'system');

  // The current human request: the last user message that is not a runtime notice.
  let splitIdx = -1;
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i];
    if (msg.role !== 'user') continue;
    const text = blocksToPlainText(msg.content).trim();
    if (text && !isEphemeralNotice(text)) {
      splitIdx = i;
      break;
    }
  }
  if (splitIdx < 0) splitIdx = nonSystem.length;

  const history = [];
  for (let i = 0; i < splitIdx; i++) {
    const msg = nonSystem[i];
    if (msg.role === 'user') {
      const text = blocksToPlainText(msg.content).trim();
      if (!text || isEphemeralNotice(text)) continue;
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
      if (isEphemeralNotice(text)) notices.push(text);
      else current.push(text);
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
