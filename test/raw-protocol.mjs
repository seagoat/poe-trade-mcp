// Speaks raw JSON-RPC 2.0 to the server over stdio, with no SDK involved.
// This is the integration path for a framework that is not an MCP client but
// can still spawn a process and exchange newline-delimited JSON.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [path.join(root, 'src', 'index.mjs')], {
  cwd: root,
  stdio: ['pipe', 'pipe', 'inherit']
});

let buffer = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});

function rpc(id, method, params) {
  const frame = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
  child.stdin.write(`${JSON.stringify(frame)}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
}

try {
  const init = await rpc(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw-jsonrpc-test', version: '0.0.1' }
  });
  console.log('initialize ->', JSON.stringify(init.result?.serverInfo), 'protocol', init.result?.protocolVersion);

  notify('notifications/initialized');

  const list = await rpc(2, 'tools/list', {});
  console.log('tools/list ->', list.result.tools.map((t) => t.name).join(', '));

  const call = await rpc(3, 'tools/call', { name: 'find_stat', arguments: { text: '施法速度', limit: 2 } });
  const text = call.result?.content?.map((c) => c.text).join('\n') ?? '';
  console.log('tools/call find_stat ->', text.slice(0, 300).replace(/\n/g, ' '));

  const bad = await rpc(4, 'tools/call', { name: 'no_such_tool', arguments: {} });
  console.log('unknown tool ->', bad.error ? `error ${bad.error.code}: ${bad.error.message}` : JSON.stringify(bad.result).slice(0, 120));

  console.log('\nOK: raw JSON-RPC integration works');
} finally {
  child.stdin.end();
  child.kill('SIGKILL');
}
