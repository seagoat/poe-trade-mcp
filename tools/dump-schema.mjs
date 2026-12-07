// Dumps the server's advertised tool list (names, descriptions, JSON input
// schemas) to docs/tools.json, so a client or a person can inspect the
// contract without connecting over MCP.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = process.argv[2] || path.join(root, 'src', 'index.mjs');
const label = entry.includes('appraisal') ? 'poe-appraisal-mcp' : 'poe-trade-mcp';
const target = process.argv[3] || path.join(root, 'docs', label === 'poe-appraisal-mcp' ? 'appraisal-tools.json' : 'tools.json');

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry],
  cwd: root,
  stderr: 'ignore'
});

const client = new Client({ name: `${label}-schema-dump`, version: '0.0.1' }, { capabilities: {} });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const payload = {
    server: label,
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
