#!/usr/bin/env node
// poe-trade-mcp entry point: serves the tools over MCP stdio.
//
// stdout belongs to the protocol — every diagnostic must go to stderr.
// The CLI flags below exist so a non-MCP caller (a shell, a CI check, another
// agent runtime) can verify the server without speaking the protocol.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { registerTools } from './tools.mjs';

const VERSION = '0.1.0';

function log(message) {
  process.stderr.write(`[poe-trade-mcp] ${message}\n`);
}

const USAGE = `poe-trade-mcp ${VERSION} — Path of Exile 1 web-trade MCP server (stdio)

Usage:
  node src/index.mjs                  serve MCP over stdio (what MCP clients run)
  node src/index.mjs --version        print the version
  node src/index.mjs --selftest       check config/catalog/credential, print JSON, exit 0/1
  node src/index.mjs --selftest --verify
                                      additionally probe the trade API (1 rate-limit slot)
  node src/index.mjs --help           this text

Config: config.json next to package.json (see config.example.json), or env
POE_TRADE_BASE_URL / POE_TRADE_LEAGUE / POE_TRADE_SESSION_FILE / POESESSID.
The POESESSID is otherwise read from the session file(s) listed in config.
`;

async function selftest({ verify }) {
  const out = {
    server: 'poe-trade-mcp',
    version: VERSION,
    node: process.version,
    cwd: process.cwd()
  };
  try {
    const { loadConfig } = await import('./config.mjs');
    const { ensureCatalog } = await import('./catalog.mjs');
    const { getClient } = await import('./http.mjs');
    const cfg = loadConfig();
    out.baseUrl = cfg.baseUrl;
    out.sessionFiles = cfg.sessionFiles;
    const client = getClient(cfg, cfg.defaultGame);
    const session = await client.session.resolve();
    out.session = { present: Boolean(session.value), source: session.source || null };

    out.games = {};
    for (const id of Object.keys(cfg.games)) {
      const catalog = await ensureCatalog(cfg, { game: id });
      out.games[id] = { league: await catalog.currentLeague(), catalog: catalog.status() };
    }

    if (verify) {
      const game = cfg.defaultGame;
      try {
        const payload = await client.search(out.games[game].league, {
          query: { status: { option: 'any' }, stats: [] },
          sort: { price: 'asc' }
        });
        out.verify = { game, ok: true, total: payload?.total ?? null };
      } catch (error) {
        out.verify = { game, ok: false, error: `${error.name}: ${error.message}` };
      }
    }
    out.ok = !verify || out.verify.ok;
  } catch (error) {
    out.ok = false;
    out.error = `${error.name}: ${error.message}`;
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return out.ok ? 0 : 1;
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (argv.includes('--selftest')) {
  process.exit(await selftest({ verify: argv.includes('--verify') }));
}

process.on('uncaughtException', (error) => log(`uncaught: ${error?.stack || error}`));
process.on('unhandledRejection', (error) => log(`unhandled: ${error?.stack || error}`));

serveStdio(
  () => {
    const server = new McpServer({ name: 'poe-trade-mcp', version: VERSION }, { capabilities: { tools: {} } });
    registerTools(server);
    return server;
  },
  { onerror: (error) => log(error?.stack || String(error)) }
);

log(`v${VERSION} ready`);
