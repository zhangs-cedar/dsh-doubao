export function blocksToPlainText(content) {
  if (!Array.isArray(content)) return '';
  const pieces = [];
  for (const block of content) {
    switch (block.type) {
      case 'text':
        if (block.text) pieces.push(block.text);
        break;
      case 'image':
        pieces.push(`[Image: ${block.attachment?.name ?? block.attachment?.attachmentId ?? 'attached'}]`);
        break;
      case 'file':
        pieces.push(`[File: ${block.attachment?.name ?? 'attached'} (${block.attachment?.bytes ?? 0} bytes)]`);
        break;
      case 'tool-call':
        pieces.push(`<tool_call id="${block.id}" name="${block.name}">${block.arguments}</tool_call>`);
        break;
      case 'tool-addition':
        pieces.push(`[Tool enabled: ${block.toolName}]`);
        break;
      case 'tool-removal':
        pieces.push(`[Tool disabled: ${block.toolName}]`);
        break;
      case 'reasoning':
        break;
      default:
        break;
    }
  }
  return pieces.join('\n');
}

export function truncateUtf8(text, maxBytes) {
  if (!maxBytes || maxBytes <= 0) return text;
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.byteLength <= maxBytes) return text;
  const footer = `\n\n[Output truncated at ${maxBytes} bytes by dsh-doubao; refine your query or read with offset/limit.]`;
  const target = Math.max(64, maxBytes - Buffer.byteLength(footer, 'utf8'));
  let end = Math.min(buffer.byteLength, target);
  while (end > 0 && (buffer[end] & 0b1100_0000) === 0b1000_0000) end--;
  return buffer.subarray(0, end).toString('utf8') + footer;
}