import { createHash } from 'node:crypto';

export function encodeMcpToolName(name, used) {
  const clean = /^[a-zA-Z0-9_-]{1,64}$/.test(name)
    ? name
    : (name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 54) || 'tool');
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  const suffix = createHash('sha1').update(name).digest('hex').slice(0, 6);
  const stem = `${clean.slice(0, 56)}_${suffix}`;
  let candidate = stem;
  for (let n = 2; used.has(candidate); n++) {
    const tail = `_${n}`;
    candidate = stem.slice(0, 64 - tail.length) + tail;
  }
  used.add(candidate);
  return candidate;
}

export function buildCatalog(tools) {
  const used = new Set();
  return (tools ?? []).map((tool) => ({
    mcpName: encodeMcpToolName(tool.name, used),
    dshName: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.parameters ?? tool.inputSchema ?? { type: 'object', properties: {} },
  }));
}

export function bridgeCatalog(catalog) {
  return catalog.map((tool) => ({
    name: tool.mcpName,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

export function catalogKey(catalog) {
  return createHash('sha256').update(JSON.stringify(bridgeCatalog(catalog))).digest('hex');
}
