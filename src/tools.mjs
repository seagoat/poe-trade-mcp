// Tool definitions exposed over MCP.
//
// Every handler is written for a model caller: inputs accept the convenient
// shorthands from query.mjs, outputs are compact JSON with stable field names.
import { z } from 'zod';
import { loadConfig } from './config.mjs';
import { ensureCatalog, refreshCatalog } from './catalog.mjs';
import { getClient } from './http.mjs';
import {
  buildQuery,
  encodeTradeCode,
  decodeTradeCode,
  splitTradeUrl,
  summarizeQuery,
  validateQuery,
  webUrl
} from './query.mjs';
import { resolveStat, searchItems, searchStats } from './stats.mjs';
import { parseItemText, resolveBaseType } from './item.mjs';
import { compactResult } from './listings.mjs';
import { priceCheck } from './price.mjs';
import { clamp } from './util.mjs';

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function text(value) {
  return { content: [{ type: 'text', text: String(value) }] };
}

async function fetchDetails(client, ids, queryId) {
  const out = [];
  for (let i = 0; i < ids.length; i += 10) {
    const payload = await client.fetch(ids.slice(i, i + 10), queryId);
    out.push(...(payload?.result || []));
  }
  return out;
}

const statFilterSchema = z.object({
  id: z.string().optional().describe('Trade stat id, e.g. explicit.stat_3299347043'),
  text: z.string().optional().describe('Mod text in Chinese; resolved to an id when id is absent'),
  min: z.number().optional().describe('Minimum value'),
  max: z.number().optional().describe('Maximum value'),
  value: z.number().optional().describe('Exact value for boolean/option stats'),
  disabled: z.boolean().optional()
});

export function registerTools(server) {
  // ---------------------------------------------------------------- search --
  server.registerTool(
    'search',
    {
      title: 'Search the PoE trade market',
      description:
        'Search poe.game.qq.com trade. Accepts a trade URL/hash, a raw trade query object, or a shorthand ' +
        '(name/type/category/rarity/stats/filters/price/ilvl/corrupted/links). Returns compact listings with ' +
        'prices, sellers and whisper text. Results are fetched (not just id lists), so one call is enough.',
      inputSchema: {
        league: z.string().optional().describe('League id, e.g. S31赛季. Defaults to the current league.'),
        url: z.string().optional().describe('Trade search URL or its base64 code'),
        query: z.record(z.string(), z.any()).optional().describe('Raw trade API query object'),
        name: z.string().optional().describe('Item name (unique name, or a map name)'),
        type: z.string().optional().describe('Base type or item type, e.g. 灵绣细剑'),
        term: z.string().optional().describe('Free text (matches name/type/blurb)'),
        category: z.string().optional().describe('Category id, e.g. weapon.one — see reference("categories")'),
        rarity: z.enum(['normal', 'magic', 'rare', 'unique', 'nonunique', 'uniquefoil']).optional(),
        status: z.enum(['online', 'any', 'securable']).optional().describe('online = seller online; securable = buyout only'),
        stats: z.array(statFilterSchema).optional().describe('Mod filters, all must match'),
        statGroups: z.record(z.string(), z.any()).optional().describe('Advanced {and|or|not|count: [...]} stat groups'),
        filters: z
          .record(z.string(), z.record(z.string(), z.any()))
          .optional()
          .describe('Raw filter groups: {trade:{price:{max:10}}, type:{rarity:{option:"unique"}}, misc:{ilvl:{min:80}}}'),
        price: z
          .object({ min: z.number().optional(), max: z.number().optional(), currency: z.string().optional() })
          .optional()
          .describe('Shorthand for trade_filters.price; currency = chaos|divine|exalted|...'),
        ilvl: z.union([z.number(), z.object({ min: z.number().optional(), max: z.number().optional() })]).optional(),
        corrupted: z.boolean().optional(),
        links: z.number().optional().describe('Minimum links, e.g. 6 for a six-link'),
        sort: z.string().optional().describe('price (default) or listed_time'),
        limit: z.number().optional().describe('How many listings to return (1-40, default 10)'),
        includeMods: z.boolean().optional().describe('Include each item\'s mod list in the output'),
        showQuery: z.boolean().optional().describe('Echo the effective trade query JSON')
      }
    },
    async (args) => {
      const cfg = loadConfig();
      const catalog = await ensureCatalog(cfg);
      const client = getClient(cfg);
      const league = await catalog.currentLeague(args.league);
      const { limit, includeMods, showQuery, league: _league, ...input } = args;
      const isCn = cfg.baseUrl.includes('qq.com');
      const notes = [];
      if (isCn && input.status === 'online') {
        // The CN trade site has no "online" option; such queries return 0 hits.
        input.status = 'securable';
        notes.push('国服不支持 status="online"（会返回 0 条），已自动改用 securable（立即购买）。');
      }
      const built = buildQuery(input, {
        resolveStat: (value) => resolveStat(catalog, value),
        defaultStatus: isCn ? 'securable' : 'online'
      });
      const validation = validateQuery(built.query, catalog);
      if (validation.errors.length) {
        return text(`查询无效:\n- ${validation.errors.join('\n- ')}`);
      }
      let payload;
      try {
        payload = await client.search(league, { query: built.query, sort: built.sort || { price: 'asc' } });
      } catch (error) {
        if (error?.name === 'ApiError' && /unknown item base type/i.test(error.message)) {
          const suggestions = built.query.type ? searchItems(catalog, built.query.type, { limit: 8 }) : [];
          return text(
            `市集拒绝了查询：未知的基底/物品类型「${built.query.type ?? ''}」。\n` +
              (suggestions.length
                ? `相近的候选：${suggestions.map((s) => `${s.type}${s.groupLabel ? `（${s.groupLabel}）` : ''}`).join('、')}\n`
                : '') +
              '用 find_item 确认准确的基底名，或改用 category 过滤（见 reference("categories")）。'
          );
        }
        if (error?.name === 'ApiError' && /unknown stat/i.test(error.message)) {
          return text(`市集拒绝了查询：未知的词缀 id。用 find_stat 查证。\n${error.message}`);
        }
        throw error;
      }
      const wanted = clamp(limit ?? 10, 1, 40);
      const ids = (payload.result || []).slice(0, wanted);
      const details = ids.length ? await fetchDetails(client, ids, payload.id) : [];
      const code = encodeTradeCode(built.query);
      return json({
        league,
        total: payload.total ?? 0,
        returned: details.length,
        queryId: payload.id,
        url: webUrl(cfg.baseUrl, league, code),
        summary: summarizeQuery(built.query, catalog),
        ...(notes.length ? { notes } : {}),
        ...(validation.warnings.length ? { warnings: validation.warnings } : {}),
        ...(showQuery ? { query: built.query } : {}),
        listings: details.map((entry) => compactResult(entry, { catalog, includeMods }))
      });
    }
  );

  // ----------------------------------------------------------------- fetch --
  server.registerTool(
    'fetch',
    {
      title: 'Fetch trade listings by id',
      description:
        'Fetch up to 10 listings by their result id (hashes from a search). Useful to refresh prices or read full mods.',
      inputSchema: {
        ids: z.array(z.string()).describe('Result ids/hashes from search'),
        queryId: z.string().optional().describe('Query id the ids came from (needed for price context)'),
        includeMods: z.boolean().optional()
      }
    },
    async ({ ids, queryId, includeMods }) => {
      const cfg = loadConfig();
      const catalog = await ensureCatalog(cfg);
      const client = getClient(cfg);
      const payload = await client.fetch(ids.slice(0, 10), queryId || '');
      return json({
        listings: (payload?.result || []).map((entry) => compactResult(entry, { catalog, includeMods: includeMods !== false }))
      });
    }
  );

  // ------------------------------------------------------------ price_check --
  server.registerTool(
    'price_check',
    {
      title: 'Price-check an item from its clipboard text',
      description:
        'Given item text (Ctrl+C in game, or a PoB <Item> block), parse the mods, search comparable listings and ' +
        'summarise prices per currency. Degrades gracefully from exact mods to base-type-only matching.',
      inputSchema: {
        itemText: z.string().describe('Item text copied in game (must contain 物品类别/稀有度 lines)'),
        league: z.string().optional(),
        minMatches: z.number().optional().describe('Stop degrading once a tier returns this many listings (default 3)'),
        maxListings: z.number().optional().describe('Listings to price against (default 20, max 40)'),
        sampleSize: z.number().optional().describe('How many sample listings to include (default 5)')
      }
    },
    async ({ itemText, league, minMatches, maxListings, sampleSize }) => {
      const cfg = loadConfig();
      const catalog = await ensureCatalog(cfg);
      const client = getClient(cfg);
      const resolvedLeague = await catalog.currentLeague(league);
      const result = await priceCheck({
        client,
        catalog,
        league: resolvedLeague,
        itemText,
        options: { minMatches, maxListings, sampleSize }
      });
      return json({ league: resolvedLeague, ...result });
    }
  );

  // ------------------------------------------------------------- find_stat --
  server.registerTool(
    'find_stat',
    {
      title: 'Resolve mod text to trade stat ids',
      description:
        'Fuzzy-search the trade stat catalog (Chinese mod text) and return candidate stat ids with their type ' +
        '(explicit/pseudo/implicit/...). Use before building a stat filter by hand.',
      inputSchema: {
        text: z.string().describe('Mod text, e.g. "最大生命" or "+25 最大生命"'),
        type: z.string().optional().describe('Restrict to explicit/pseudo/implicit/crafted/...'),
        limit: z.number().optional()
      }
    },
    async ({ text: queryText, type, limit }) => {
      const catalog = await ensureCatalog();
      const exact = resolveStat(catalog, queryText, { type });
      const candidates = searchStats(catalog, queryText, { type, limit: clamp(limit ?? 8, 1, 25) });
      return json({
        query: queryText,
        best: exact ? { id: exact.id, text: exact.text, type: exact.type, score: exact.score } : null,
        candidates
      });
    }
  );

  // ------------------------------------------------------------- find_item --
  server.registerTool(
    'find_item',
    {
      title: 'Look up item base types and categories',
      description:
        'Look up item type names (基底) and category ids used by the trade filters, from the CN item catalog.',
      inputSchema: {
        text: z.string().describe('Item or base type text, e.g. "细剑" or "灵绣细剑"'),
        group: z.string().optional().describe('Restrict to an item group, e.g. weapon / armour / accessory / gem'),
        limit: z.number().optional()
      }
    },
    async ({ text: queryText, group, limit }) => {
      const catalog = await ensureCatalog();
      const results = searchItems(catalog, queryText, { group, limit: clamp(limit ?? 10, 1, 30) });
      return json({ query: queryText, results });
    }
  );

  // -------------------------------------------------------------- trade_url --
  server.registerTool(
    'trade_url',
    {
      title: 'Decode or encode a trade search URL',
      description:
        'Decode a poe.game.qq.com trade URL (or its base64 code) into the trade query JSON, or encode a query back ' +
        'into a shareable URL. Use decode to understand a search someone pasted.',
      inputSchema: {
        action: z.enum(['decode', 'encode']),
        url: z.string().optional().describe('For decode: full URL or code'),
        query: z.record(z.string(), z.any()).optional().describe('For encode: trade query object'),
        league: z.string().optional().describe('For encode: league id')
      }
    },
    async ({ action, url, query, league }) => {
      const cfg = loadConfig();
      const catalog = await ensureCatalog(cfg);
      if (action === 'decode') {
        if (!url) return text('decode 需要 url 参数');
        const split = splitTradeUrl(url);
        if (!split) return text('无法从输入中识别出市集查询代码');
        const decoded = decodeTradeCode(split.code);
        return json({
          league: split.league || (await catalog.currentLeague()),
          code: split.code,
          summary: summarizeQuery(decoded, catalog),
          query: decoded
        });
      }
      if (!query) return text('encode 需要 query 参数');
      const resolvedLeague = await catalog.currentLeague(league);
      const code = encodeTradeCode(query);
      return json({
        league: resolvedLeague,
        code,
        url: webUrl(cfg.baseUrl, resolvedLeague, code),
        summary: summarizeQuery(query, catalog),
        validation: validateQuery(query, catalog)
      });
    }
  );

  // -------------------------------------------------------------- reference --
  server.registerTool(
    'reference',
    {
      title: 'Reference data: filters, categories, query DSL',
      description:
        'Always-current reference for building trade queries: filter group ids and their enum options, item ' +
        'category ids, stat group names, the query JSON shape, and worked examples. Read this instead of guessing.',
      inputSchema: {
        topic: z
          .enum(['filters', 'categories', 'stat-groups', 'query-dsl', 'item-groups', 'workflow'])
          .describe('Which reference to return'),
        group: z
          .string()
          .optional()
          .describe('Limit topic="filters" to one group id, e.g. trade_filters or misc_filters'),
        search: z.string().optional().describe('Filter ids/labels containing this text (topic="filters")')
      }
    },
    async ({ topic, group: groupFilter, search: searchText }) => {
      const catalog = await ensureCatalog();
      const index = catalog.index;
      if (topic === 'filters') {
        const needle = (searchText || '').toLowerCase();
        const groups = [];
        for (const group of index.filterGroups.values()) {
          if (groupFilter && group.id !== groupFilter && group.id !== `${groupFilter}_filters`) continue;
          const filters = [];
          for (const filter of group.filters.values()) {
            if (needle && !`${filter.id} ${filter.text || ''}`.toLowerCase().includes(needle)) continue;
            const entry = { id: filter.id };
            if (filter.text) entry.text = filter.text;
            if (filter.options?.length) {
              entry.options = filter.options
                .map((o) => (o.id === '' || o.id === null ? `${o.text}（空=any）` : `${o.id}=${o.text || ''}`));
            }
            filters.push(entry);
          }
          if (filters.length) groups.push({ group: group.id, title: group.title, filters });
        }
        return json({
          note: 'range filters take {min,max}; enum filters take {option:"id"}; text takes {input:"..."}. Narrow with {group, search}.',
          groups
        });
      }
      if (topic === 'categories') {
        const category = index.filterGroups.get('type_filters')?.filters.get('category');
        return json({
          note: 'pass as search({category}) or filters:{type:{category:{option:"..."}}}',
          categories: (category?.options || []).filter((o) => o.id).map((o) => ({ id: o.id, text: o.text }))
        });
      }
      if (topic === 'stat-groups') {
        const groups = [];
        for (const group of catalog.data('stats')?.result || []) {
          groups.push({ id: group.id, label: group.label, count: group.entries?.length || 0, sample: group.entries?.[0]?.text });
        }
        return json({ groups });
      }
      if (topic === 'item-groups') {
        const groups = [];
        for (const group of catalog.data('items')?.result || []) {
          groups.push({ id: group.id, label: group.label, count: group.entries?.length || 0, sample: group.entries?.slice(0, 3).map((e) => e.type) });
        }
        return json({ groups });
      }
      if (topic === 'query-dsl') return text(QUERY_DSL_DOC);
      return text(WORKFLOW_DOC);
    }
  );

  // ----------------------------------------------------------------- status --
  server.registerTool(
    'status',
    {
      title: 'Server status, leagues and session check',
      description:
        'Report the configured realm, league list, catalog freshness, rate-limit budget and whether the stored ' +
        'POESESSID still works. Use action="refresh-catalog" after a game patch, action="verify" to test the session.',
      inputSchema: {
        action: z.enum(['show', 'refresh-catalog', 'verify']).optional()
      }
    },
    async ({ action }) => {
      const cfg = loadConfig();
      const client = getClient(cfg);
      if (action === 'refresh-catalog') await refreshCatalog(cfg);
      const catalog = await ensureCatalog(cfg);
      const leagues = await catalog.leagues();
      const session = await client.session.resolve();
      const out = {
        baseUrl: cfg.baseUrl,
        league: await catalog.currentLeague(),
        leagues,
        session: { present: Boolean(session.value), source: session.source || null },
        catalog: catalog.status()
      };
      if (action === 'verify') {
        try {
          const payload = await client.search(out.league, {
            query: { status: { option: 'any' }, stats: [] },
            sort: { price: 'asc' }
          });
          out.session.valid = true;
          out.session.probe = { total: payload?.total ?? null };
        } catch (error) {
          out.session.valid = false;
          out.session.error = `${error.name}: ${error.message}`;
        }
      }
      // Snapshot after the optional probe so the numbers include it.
      out.rateLimit = client.limiter.snapshot();
      return json(out);
    }
  );
}

const QUERY_DSL_DOC = `# 国服网页市集查询结构（POST /api/trade/search/<league>）

请求体固定两层：query + sort。

{
  "query": {
    "status": { "option": "online" | "any" | "securable" },
    "name": "传奇物品名 / 地图名（可选）",
    "type": "基底或物品类型（可选）",
    "term": "自由词条（可选）",
    "stats": [ { "type": "and"|"or"|"not"|"count", "value": {"min":2}, "filters": [ {"id":"explicit.stat_...", "value":{"min":50,"max":80}, "disabled":false} ] } ],
    "filters": {
      "type_filters":  { "filters": { "category": {"option":"weapon.one"}, "rarity": {"option":"unique"} } },
      "trade_filters": { "filters": { "price": {"min":1,"max":10,"option":"chaos"}, "indexed": {"option":"1day"}, "account": {"input":"名字"} } },
      "misc_filters":  { "filters": { "ilvl": {"min":80,"max":86}, "quality": {"min":20}, "corrupted": {"option":"true"}, "gem_level": {"min":20} } },
      "socket_filters":{ "filters": { "links": {"min":6}, "sockets": {"min":6} } },
      "req_filters":   { "filters": { "lvl": {"max":70}, "class": {"option":"witch"} } },
      "weapon_filters":{ "filters": { "dps": {"min":400}, "pdps": {"min":300}, "aps": {"min":1.5}, "crit": {"min":7} } },
      "armour_filters":{ "filters": { "ar": {"min":500}, "es": {"min":300} } },
      "map_filters":   { "filters": { "map_tier": {"min":16}, "map_iiq": {"min":80} } }
    }
  },
  "sort": { "price": "asc" }        // 或 { "listed_time": "desc" }
}

要点：
- 区间型过滤（ilvl/dps/price/links…）用 {min,max}；枚举型用 {option:"id"}；文本型用 {input:"..."}。
- stats[].filters[].id 必须来自 /api/trade/data/stats（中文模板），用 find_stat 查。
- 同一个 stats 组内 filters 是“同时满足”；想“任意满足”用 type:"or"；想“至少 N 条”用 type:"count" 且 value:{min:N}。
- 国服没有“通货兑换”页面，所以没有 bulk exchange 接口；通货比价只能用挂单价格推断。

本 MCP 的 search 工具接受以上结构，也接受更简单的写法：
  { type: "灵绣细剑", rarity: "rare", ilvl: {min:80}, price: {max:5, currency:"chaos"}, stats: [{text:"最大生命", min:80}] }
`;

const WORKFLOW_DOC = `# 推荐工作流

1. 先 status：确认当前赛季 id、凭证是否有效、目录是否新鲜。
2. 想按词缀找装备：
   a. find_stat("最大生命") 拿到 explicit.stat_3299347043；
   b. search({ type:"灵绣细剑", rarity:"rare", ilvl:{min:80}, stats:[{id:"explicit.stat_3299347043", min:80}] })。
3. 拿到别人贴的市集链接：trade_url({action:"decode", url}) 看懂条件，再改条件重搜。
4. 想给自己的装备估价：price_check({ itemText }) —— 直接贴游戏里 Ctrl+C 的文本。
5. 想分享搜索结果：search 返回里带 url，可直接发给别人。

注意：
- 每次 search 大约消耗 2 个请求（search + fetch），账户限流为 3 请求 / 5 秒；本服务会自动排队。
- 结果里的 price 是卖家挂的“一口价”，单位为挂单货币；不同货币之间本工具不换算。
- 词缀是“同时满足”语义，条件越多结果越少；price_check 会自动降级。
`;
