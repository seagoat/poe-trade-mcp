// End-to-end smoke test: spawn the server over stdio exactly like DSH does,
// then exercise every tool. Live network calls are limited to a handful.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRADE_URL =
  'https://poe.game.qq.com/trade/search/S31%E8%B5%9B%E5%AD%A3/H4sIAAAAAAAACqtWKi5JLCktVrKqVsovKMnMz1OyUkrMq1Sq1QHLFCtZRVcrlVQWpILFU5R0lNIyc0pSi0ASsbWxtQADy6BQQQAAAA';
const POE2_URL =
  'https://poe.game.qq.com/trade2/search/poe2/%E5%91%A8%E5%B9%B4%E5%BA%86%E5%B7%85%E5%B3%B0%E6%8C%91%E6%88%98/H4sIAAAAAAAACpWQzWrEMAyE30XnUCTLsmW_SllKmrqtIU3CxukPwe9edruH0m5gc9Xom2Fmhbm0ZZkhrjBOJY8DRJhTtxzbxz5Bbc76DPF-hfI1JYjQjctQoIHn3Jd0_JHyE0RIn1Ofu1zuTsgDGUtMyggNvLf9kk4Rb3mA6GptriLGiLWKLHo7I4EIRXAHQmJFRdmEa8zh743OPpfyHym_vN7Qno1XYueD_Z1xoSNvLiAoqlaC34UxkjgX0Mm-tOCtJU82wJaxCeRE0cvWhzFMJI6RNz2CM8YrBoX_41rEWg_1G2Zzt1OHAgAA';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'src', 'index.mjs')],
  cwd: root,
  stderr: 'inherit',
  env: { ...process.env }
});

const client = new Client({ name: 'poe-trade-mcp-smoke', version: '0.0.1' }, { capabilities: {} });

function show(label, value, max = 1600) {
  console.log(`\n===== ${label} =====`);
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  console.log(text.length > max ? `${text.slice(0, max)}\n… (${text.length} chars)` : text);
}

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const blocks = result.content || [];
  const body = blocks.map((b) => (b.type === 'text' ? b.text : `<${b.type}>`)).join('\n');
  if (result.isError) throw new Error(`tool ${name} failed: ${body}`);
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

try {
  await client.connect(transport);
  console.log('connected:', JSON.stringify(client.getServerVersion?.() ?? {}));

  const tools = await client.listTools();
  console.log('tools:', tools.tools.map((t) => t.name).join(', '));

  const status = await call('status');
  show('status', { league: status.league, session: status.session, catalog: status.catalog.counts, rateLimit: status.rateLimit });

  const decoded = await call('trade_url', { action: 'decode', url: TRADE_URL });
  show('trade_url decode', { league: decoded.league, summary: decoded.summary, query: decoded.query });

  const stat = await call('find_stat', { text: '最大生命' });
  show('find_stat 最大生命', stat.candidates.slice(0, 4));

  const item = await call('find_item', { text: '宝饰细剑' });
  show('find_item 宝饰细剑', item.results.slice(0, 4));

  const ref = await call('reference', { topic: 'query-dsl' });
  show('reference query-dsl', String(ref).slice(0, 400));

  const narrow = await call('reference', { topic: 'filters', group: 'trade_filters', search: 'indexed' });
  const narrowGroups = narrow.groups || [];
  show('reference narrowed (group+search)', narrowGroups.map((g) => ({ group: g.group, ids: g.filters.map((f) => f.id) })));
  if (narrowGroups.length !== 1 || narrowGroups[0].filters.length !== 1) {
    throw new Error('reference group/search narrowing did not isolate the "indexed" filter');
  }

  const search = await call('search', { type: '宝饰细剑', rarity: 'rare', status: 'any', limit: 3 });
  show('search 宝饰细剑 rare', {
    total: search.total,
    returned: search.returned,
    summary: search.summary,
    url: search.url,
    first: search.listings?.[0]
  });

  if (search.listings?.length) {
    const fetched = await call('fetch', { ids: [search.listings[0].id], queryId: search.queryId, includeMods: true });
    show('fetch by id', fetched.listings?.[0]);
    if (!fetched.listings?.length) throw new Error('fetch returned nothing for a known listing id');
  }

  console.log('\n----- PoE2 -----');
  const poe2Status = await call('status', { game: 'poe2' });
  show('status poe2', {
    game: poe2Status.game,
    league: poe2Status.league,
    availableGames: poe2Status.availableGames,
    counts: poe2Status.catalog?.counts
  });

  const poe2Url = await call('trade_url', { action: 'decode', url: POE2_URL });
  show('trade_url decode (poe2)', { game: poe2Url.game, league: poe2Url.league, summary: poe2Url.summary });

  const poe2Item = await call('find_item', { game: 'poe2', text: '皮革背心' });
  show('find_item poe2 皮革背心', poe2Item.results.slice(0, 3));

  const poe2Search = await call('search', { game: 'poe2', rarity: 'rare', status: 'any', limit: 3 });
  show('search poe2 rare', {
    game: poe2Search.game,
    total: poe2Search.total,
    returned: poe2Search.returned,
    url: poe2Search.url,
    first: poe2Search.listings?.[0]
  });
  if (!poe2Search.listings?.length) throw new Error('poe2 search returned no listings');

  console.log('\nOK: all tools responded');
} finally {
  await client.close().catch(() => {});
}
