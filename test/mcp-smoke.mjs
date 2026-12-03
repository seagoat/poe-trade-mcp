// End-to-end smoke test: spawn the server over stdio exactly like DSH does,
// then exercise every tool. Live network calls are limited to a handful.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRADE_URL =
  'https://poe.game.qq.com/trade/search/S31%E8%B5%9B%E5%AD%A3/H4sIAAAAAAAACqtWKi5JLCktVrKqVsovKMnMz1OyUkrMq1Sq1QHLFCtZRVcrlVQWpILFU5R0lNIyc0pSi0ASsbWxtQADy6BQQQAAAA';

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

  const price = await call('price_check', {
    itemText: [
      '物品类别: 单手剑',
      '稀有度: 稀有',
      '毁灭之刺',
      '宝饰细剑',
      '--------',
      '物理伤害: 32-61',
      '暴击几率: 6.50%',
      '每秒攻击次数: 1.60',
      '--------',
      '需求:',
      '等级 68',
      '敏捷 121',
      '--------',
      '物品等级: 83',
      '--------',
      '增加 91% 物理伤害',
      '附加 5 - 11 基础物理伤害',
      '+32% 全域暴击伤害加成',
      '+25% 火焰抗性',
      '--------',
      '已腐化'
    ].join('\n'),
    maxListings: 10,
    sampleSize: 3
  });
  show('price_check', {
    item: price.item,
    matchedStats: price.matchedStats,
    attempted: price.attempted,
    prices: price.prices,
    note: price.note
  });

  console.log('\nOK: all tools responded');
} finally {
  await client.close().catch(() => {});
}
