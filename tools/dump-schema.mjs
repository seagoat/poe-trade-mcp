// Dumps the server's advertised tool list (names, descriptions, JSON input
// schemas) to docs/tools.json, so a client or a person can inspect the
// contract without connecting over MCP.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'docs', 'tools.json');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'src', 'index.mjs')],
  cwd: root,
  stderr: 'ignore'
});

const client = new Client({ name: 'poe-trade-mcp-schema-dump', version: '0.0.1' }, { capabilities: {} });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const payload = {
    server: 'poe-trade-mcp',
    protocolVersion: client.getNegotiatedProtocolVersion?.() ?? null,
    generatedAt: new Date().toISOString(),
    toolCount: tools.length,
    tools: tools
      .map((tool) => ({
        name: tool.name,
        title: tool.title ?? null,
        description: tool.description ?? null,
        inputSchema: tool.inputSchema ?? null
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`wrote ${target} (${payload.toolCount} tools, ${fs.statSync(target).size} bytes)`);
  for (const tool of payload.tools) console.log(` - ${tool.name}`);
} finally {
  await client.close().catch(() => {});
}
