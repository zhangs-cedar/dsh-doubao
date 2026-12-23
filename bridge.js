import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const failure = (id, code, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');

const [socketPath, catalogPath] = process.argv.slice(2);
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const byName = new Map(catalog.map((tool) => [tool.name, tool]));

function forward(request) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    const lines = createInterface({ input: socket });
    lines.once('line', (line) => { socket.destroy(); resolve(JSON.parse(line)); });
    lines.once('close', () => reject(new Error('DSH closed the MCP bridge connection')));
  });
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); }
  catch { failure(null, -32700, 'Invalid JSON'); return; }
  const { id, method, params } = message;
  if (id === undefined) return;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'dsh', version: '0.1.0' },
    });
  } else if (method === 'ping') {
    reply(id, {});
  } else if (method === 'tools/list') {
    reply(id, {
      tools: catalog.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    });
  } else if (method === 'tools/call') {
    const tool = byName.get(params?.name);
    if (!tool) {
      reply(id, { content: [{ type: 'text', text: `Unknown DSH tool: ${String(params?.name)}` }], isError: true });
      return;
    }
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {};
    try {
      reply(id, await forward({ tool: tool.name, arguments: args }));
    } catch (error) {
      reply(id, { content: [{ type: 'text', text: `DSH bridge error: ${error.message}` }], isError: true });
    }
  } else {
    failure(id, -32601, 'Unsupported MCP method');
  }
});