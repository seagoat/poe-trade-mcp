// Verifies the server exits when its stdin closes (a client that drops the
// pipe must not leave an orphan process behind).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [path.join(root, 'src', 'index.mjs')], {
  cwd: root,
  stdio: ['pipe', 'pipe', 'inherit']
});

let stdout = '';
child.stdout.on('data', (chunk) => {
  stdout += chunk.toString();
});

// Initialize, then close stdin as a client would when it disconnects.
const init =
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'eof-test', version: '0.0.1' }
    }
  }) + '\n';
child.stdin.write(init);

setTimeout(() => {
  child.stdin.end();
  const timer = setTimeout(() => {
    console.log('FAIL: server still running 6s after stdin EOF (would linger as an orphan)');
    child.kill('SIGKILL');
    process.exitCode = 1;
  }, 6000);
  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    console.log(`ok: server exited after stdin EOF (code=${code} signal=${signal})`);
    if (!stdout.includes('"result"')) console.log('note: no initialize response captured');
  });
}, 600);
