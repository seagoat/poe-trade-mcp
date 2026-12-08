// Tool definitions exposed over MCP.
//
// Every handler is written for a model caller: inputs accept the convenient
// shorthands from query.mjs, outputs are compact JSON with stable field names.
import { z } from 'zod';
import { listGames, loadConfig, resolveGame } from './config.mjs';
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
import { compactResult } from './listings.mjs';
import { buildFreshnessMeta, PriceCacheStore } from './price-cache.mjs';
import { tryRouteCurrencySearch } from './currency-route.mjs';
import {
  attachMarketFreshness,
  MyMarketCacheStore,
  summarizePersonalListings,
  summarizeSalesHistory
} from './my-market.mjs';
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

const GAME_SCHEMA = {
  game: z
    .enum(['poe1', 'poe2'])
    .optional()
    .describe('poe1 (default) or poe2 — each has its own leagues, catalog, filter groups and web paths')
};

/** Resolve config + the per-game catalog/client for one tool call. */
async function context(gameInput) {
  const cfg = loadConfig();
  const game = gameInput || cfg.defaultGame;
  const profile = resolveGame(cfg, game);
  const catalog = await ensureCatalog(cfg, { game });
  const client = getClient(cfg, game);
  return { cfg, game, profile, catalog, client };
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
        'Search poe.game.qq.com trade (PoE1 or PoE2). Accepts a trade URL/hash, a raw trade query object, or a ' +
        'shorthand (name/type/category/rarity/stats/filters/price/ilvl/corrupted/links). Returns compact listings ' +
        'with prices, sellers and whisper text. Results are fetched (not just id lists), so one call is enough.',
      inputSchema: {
        ...GAME_SCHEMA,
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
        showQuery: z.boolean().optional().describe('Echo the effective trade query JSON'),
        cacheMode: z
          .enum(['prefer_cache', 'live', 'cache_only'])
          .optional()
          .describe('Disk price cache strategy: prefer_cache (default, reuse within maxAgeSec), live (always query trade API and record history), or cache_only (offline lookup without hitting trade API)'),
        maxAgeSec: z
          .number()
          .min(0)
          .optional()
          .describe('Maximum acceptable cache age in seconds (default from config: 21600s / 6h; set 0 for live)')
      }
    },
    async (args) => {
      const cfg = loadConfig();
      // A pasted PoE2 URL must search PoE2 even when the caller omits game:"poe2".
      let game = args.game || cfg.defaultGame;
      const source = args.url || args.hash || (typeof args.query === 'string' ? args.query : null);
      if (source) {
        const split = splitTradeUrl(source);
        if (split?.game) game = split.game;
      }
      const { profile, catalog, client } = await context(game);
      const league = await catalog.currentLeague(args.league);
      const {
        limit,
        includeMods,
        showQuery,
        cacheMode: rawCacheMode,
        maxAgeSec: rawMaxAgeSec,
        league: _league,
        game: _game,
        ...input
      } = args;
      const isCn = cfg.baseUrl.includes('qq.com');
      const notes = [];
      let currencyHint = null;
      if (isCn) {
        const routed = await tryRouteCurrencySearch({
          game,
          league,
          leagueExplicit: Boolean(args.league),
          args,
          cacheMode: rawCacheMode
        });
        if (routed.matched && routed.payload) {
          return json(routed.payload);
        }
        if (routed.suggestions?.length || routed.parent) {
          currencyHint = routed;
        }
      }
      if (isCn && input.status === 'online') {
        // The CN trade site has no "online" option; such queries return 0 hits.
        input.status = 'securable';
        notes.push('国服不支持 status="online"（会返回 0 条），已自动改用 securable（立即购买）。');
      }
      const built = buildQuery(input, {
        resolveStat: (value) => resolveStat(catalog, value),
        defaultStatus: isCn ? 'securable' : 'online',
        filterMap: profile.filterMap,
        game
      });
      if (built.meta?.warnings) notes.push(...built.meta.warnings);
      const validation = validateQuery(built.query, catalog);
      if (validation.errors.length) {
        return text(`查询无效:\n- ${validation.errors.join('\n- ')}`);
      }

      const wanted = clamp(limit ?? 10, 1, 40);
      const effectiveSort = built.sort || { price: 'asc' };
      const maxAgeSec = rawMaxAgeSec !== undefined ? rawMaxAgeSec : cfg.priceCacheDefaultMaxAgeSec ?? 21600;
      const cacheMode = rawCacheMode || (maxAgeSec === 0 ? 'live' : 'prefer_cache');
      const priceCache = new PriceCacheStore(cfg.cacheDir, {
        retentionDays: cfg.priceHistoryRetentionDays,
        maxSamples: cfg.priceHistoryMaxSamples
      });

      const cached = priceCache.lookup({
        game,
        league,
        query: built.query,
        sort: effectiveSort,
        maxAgeSec
      });

      // In prefer_cache mode, do not throw away a fresh cache just because a caller asked
      // for limit=10 when the cached snapshot stored limit=8 (at least 5 listings is plenty for pricing).
      const minRequiredListings =
        cacheMode === 'cache_only'
          ? 0
          : Math.min(wanted, 5, cached.entry?.latest?.total || 0);
      const canServeCache =
        cached.found &&
        cached.entry &&
        (cacheMode === 'cache_only' || (cacheMode === 'prefer_cache' && cached.fresh)) &&
        (!includeMods || cached.entry.latest.listings.every((l) => Array.isArray(l.mods))) &&
        cached.entry.latest.listings.length >= minRequiredListings;

      if (cacheMode === 'cache_only' && !cached.found) {
        return json({
          game,
          league,
          leagueExplicit: Boolean(args.league),
          total: 0,
          returned: 0,
          queryId: null,
          url: webUrl(cfg, league, encodeTradeCode(built.query), game),
          summary: summarizeQuery(built.query, catalog),
          notes: [...notes, 'cache_only 模式未命中本地历史缓存；如需查询请切回 prefer_cache 或 live。'],
          freshness: buildFreshnessMeta({
            source: 'cache',
            fetchedAt: null,
            ageSec: null,
            maxAgeSec,
            cacheMode,
            history: []
          }),
          listings: []
        });
      }

      if (canServeCache) {
        const latest = cached.entry.latest;
        return json({
          game,
          league,
          leagueExplicit: Boolean(args.league),
          total: latest.total ?? 0,
          returned: Math.min(wanted, latest.listings.length),
          queryId: latest.queryId,
          url: latest.url || webUrl(cfg, league, encodeTradeCode(built.query), game),
          summary: latest.summary || summarizeQuery(built.query, catalog),
          ...(notes.length ? { notes } : {}),
          ...(validation.warnings.length ? { warnings: validation.warnings } : {}),
          ...(showQuery ? { query: built.query } : {}),
          freshness: buildFreshnessMeta({
            source: 'cache',
            fetchedAt: latest.fetchedAt,
            ageSec: cached.ageSec,
            maxAgeSec,
            cacheMode,
            history: cached.entry.history || []
          }),
          listings: latest.listings.slice(0, wanted)
        });
      }

      let payload;
      try {
        payload = await client.search(league, { query: built.query, sort: effectiveSort });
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
      const ids = (payload.result || []).slice(0, wanted);
      const details = ids.length ? await fetchDetails(client, ids, payload.id) : [];
      const code = encodeTradeCode(built.query);
      const shareUrl = webUrl(cfg, league, code, game);
      const summaryText = summarizeQuery(built.query, catalog);
      const compactListings = details.map((entry) => compactResult(entry, { catalog, includeMods }));
      if ((payload.total ?? 0) === 0 && currencyHint) {
        if (currencyHint.suggestions?.length) {
          notes.push(
            `网页市集无结果；国服通货行情库发现相近名称：${currencyHint.suggestions.join('、')}（可改用准确名称直接重查）。`
          );
        }
        if (currencyHint.parent?.note) {
          notes.push(`通货行情库父物品参考：${currencyHint.parent.note}`);
        }
      }
      const stored = priceCache.record({
        game,
        league,
        query: built.query,
        sort: effectiveSort,
        summary: summaryText,
        url: shareUrl,
        total: payload.total ?? 0,
        queryId: payload.id,
        listings: compactListings
      });
      return json({
        game,
        league,
        // Distinguishes "caller told us the league" from "we fell back to the
        // local config" so a caller can detect context drift (C-11).
        leagueExplicit: Boolean(args.league),
        total: payload.total ?? 0,
        returned: compactListings.length,
        queryId: payload.id,
        url: shareUrl,
        summary: summaryText,
        ...(notes.length ? { notes } : {}),
        ...(validation.warnings.length ? { warnings: validation.warnings } : {}),
        ...(showQuery ? { query: built.query } : {}),
        freshness: buildFreshnessMeta({
          source: 'live',
          fetchedAt: stored.latest.fetchedAt,
          ageSec: 0,
          maxAgeSec,
          cacheMode,
          history: stored.history
        }),
        listings: compactListings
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
        ...GAME_SCHEMA,
        ids: z.array(z.string()).describe('Result ids/hashes from search'),
        queryId: z.string().optional().describe('Query id the ids came from (needed for price context)'),
        league: z
          .string()
          .optional()
          .describe('League the ids came from, e.g. S31赛季 / 永久. Echoed back for context; the fetch endpoint itself is league-agnostic.'),
        includeMods: z.boolean().optional()
      }
    },
    async ({ ids, queryId, league, includeMods, game }) => {
      const resolvedGame = game || 'poe1';
      const { catalog, client } = await context(resolvedGame);
      // Prefer an explicitly passed league (the caller knows the active
      // character's context); fall back to the local config only when omitted.
      const resolvedLeague = await catalog.currentLeague(league);
      const payload = await client.fetch(ids.slice(0, 10), queryId || '');
      return json({
        game: resolvedGame,
        league: resolvedLeague,
        leagueExplicit: Boolean(league),
        queryId: queryId || null,
        listings: (payload?.result || []).map((entry) => compactResult(entry, { catalog, includeMods: includeMods !== false }))
      });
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
        ...GAME_SCHEMA,
        text: z.string().describe('Mod text, e.g. "最大生命" or "+25 最大生命"'),
        type: z.string().optional().describe('Restrict to explicit/pseudo/implicit/crafted/...'),
        limit: z.number().optional()
      }
    },
    async ({ text: queryText, type, limit, game }) => {
      const { catalog } = await context(game);
      const exact = resolveStat(catalog, queryText, { type });
      const candidates = searchStats(catalog, queryText, { type, limit: clamp(limit ?? 8, 1, 25) });
      return json({
        game: catalog.game,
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
        ...GAME_SCHEMA,
        text: z.string().describe('Item or base type text, e.g. "细剑" or "灵绣细剑"'),
        group: z.string().optional().describe('Restrict to an item group, e.g. weapon / armour / accessory / gem'),
        limit: z.number().optional()
      }
    },
    async ({ text: queryText, group, limit, game }) => {
      const { catalog } = await context(game);
      const results = searchItems(catalog, queryText, { group, limit: clamp(limit ?? 10, 1, 30) });
      return json({ game: catalog.game, query: queryText, results });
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
        league: z.string().optional().describe('For encode: league id'),
        ...GAME_SCHEMA
      }
    },
    async ({ action, url, query, league, game: gameInput }) => {
      const cfg = loadConfig();
      if (action === 'decode') {
        if (!url) return text('decode 需要 url 参数');
        const split = splitTradeUrl(url);
        if (!split) return text('无法从输入中识别出市集查询代码');
        const game = split.game || gameInput || cfg.defaultGame;
        const { catalog } = await context(game);
        const decoded = decodeTradeCode(split.code);
        return json({
          game,
          league: split.league || (await catalog.currentLeague()),
          code: split.code,
          summary: summarizeQuery(decoded, catalog),
          query: decoded
        });
      }
      if (!query) return text('encode 需要 query 参数');
      const { catalog, game } = await context(gameInput);
      const resolvedLeague = await catalog.currentLeague(league);
      const code = encodeTradeCode(query);
      return json({
        game,
        league: resolvedLeague,
        code,
        url: webUrl(cfg, resolvedLeague, code, game),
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
        ...GAME_SCHEMA,
        topic: z
          .enum(['filters', 'categories', 'stat-groups', 'query-dsl', 'item-groups', 'workflow', 'games'])
          .describe('Which reference to return'),
        group: z
          .string()
          .optional()
          .describe('Limit topic="filters" to one group id, e.g. trade_filters or misc_filters'),
        search: z.string().optional().describe('Filter ids/labels containing this text (topic="filters")')
      }
    },
    async ({ topic, group: groupFilter, search: searchText, game }) => {
      const { catalog } = await context(game);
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
      if (topic === 'games') return text(GAMES_DOC);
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
        ...GAME_SCHEMA,
        action: z.enum(['show', 'refresh-catalog', 'verify']).optional()
      }
    },
    async ({ action, game: gameInput }) => {
      const cfg = loadConfig();
      const game = gameInput || cfg.defaultGame;
      const { catalog, client, profile } = await context(game);
      if (action === 'refresh-catalog') await refreshCatalog(cfg, game);
      const leagues = await catalog.leagues();
      const session = await client.session.resolve();
      const out = {
        game,
        label: profile.label,
        availableGames: listGames(cfg),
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
      out.priceCache = {
        ...new PriceCacheStore(cfg.cacheDir).stats(),
        defaultMaxAgeSec: cfg.priceCacheDefaultMaxAgeSec ?? 21600
      };
      return json(out);
    }
  );

  // ------------------------------------------------------------- my_market --
  server.registerTool(
    'my_market',
    {
      title: 'Inspect your personal trade stall & completed sales history',
      description:
        'Fetch your active personal trade/merchant stall listings (by accountName) and/or official completed ' +
        'sales history (/api/trade/history/{league}) on Tencent CN PoE. Reports active listed items, stagnant ' +
        'listings (>48h), recent sales revenue by currency, and sales after a given stash snapshot timestamp ' +
        '(possibly unclaimed revenue). Disk-cached with freshness metadata to protect the 3 req / 5s quota.',
      inputSchema: {
        ...GAME_SCHEMA,
        league: z.string().optional().describe('League id, e.g. S31赛季. Defaults to the current league.'),
        accountName: z
          .string()
          .optional()
          .describe('Your PoE account name (e.g. 布萊恩#5012). Required to query active stall listings; optional for history-only.'),
        mode: z
          .enum(['both', 'listings', 'history'])
          .optional()
          .describe('both (default), listings (active stall only), or history (completed sales only)'),
        limit: z.number().min(1).max(40).optional().describe('Max listings / recent sales to return (default 20, max 40)'),
        stagnantHours: z
          .number()
          .min(1)
          .max(720)
          .optional()
          .describe('Hours after which an unsold listing is flagged stagnant (default 48)'),
        sinceTimestamp: z
          .string()
          .optional()
          .describe('ISO timestamp of the latest stash snapshot; sales after this time are highlighted as possibly unclaimed revenue.'),
        cacheMode: z
          .enum(['prefer_cache', 'live', 'cache_only'])
          .optional()
          .describe('Disk cache strategy: prefer_cache (default, 15m TTL), live (force refresh), or cache_only'),
        maxAgeSec: z
          .number()
          .min(0)
          .optional()
          .describe('Maximum acceptable cache age in seconds (default 900s / 15m; 0 forces live)')
      }
    },
    async (args) => {
      const { cfg, game, catalog, client } = await context(args.game);
      const league = await catalog.currentLeague(args.league);
      const mode = args.mode || 'both';
      const limit = clamp(args.limit ?? 20, 1, 40);
      const stagnantHours = args.stagnantHours ?? 48;
      const accountName = args.accountName?.trim() || null;
      const maxAgeSec = args.maxAgeSec !== undefined ? args.maxAgeSec : 900;
      const cacheMode = args.cacheMode || (maxAgeSec === 0 ? 'live' : 'prefer_cache');
      const marketCache = new MyMarketCacheStore(cfg.cacheDir);

      const cacheKeyAccount = accountName || 'self';
      const cached = marketCache.lookup({
        game,
        league,
        accountName: cacheKeyAccount,
        mode,
        maxAgeSec
      });

      const buildResultFromRaw = (rawPayload) => {
        const out = {
          game,
          league,
          accountName,
          mode,
          notes: [...(rawPayload.notes || [])]
        };
        if (rawPayload.listingsSummary) {
          out.listings = {
            ...rawPayload.listingsSummary,
            listings: (rawPayload.listingsSummary.listings || []).slice(0, limit)
          };
        }
        if (Array.isArray(rawPayload.rawHistory)) {
          out.history = summarizeSalesHistory(rawPayload.rawHistory, {
            catalog,
            sinceTimestamp: args.sinceTimestamp || null,
            limit
          });
        }
        return out;
      };

      if (cacheMode === 'cache_only' && !cached.found) {
        return json(
          attachMarketFreshness(
            {
              game,
              league,
              accountName,
              mode,
              notes: ['cache_only 模式未命中本地个人市集缓存；请切回 prefer_cache 或 live。'],
              listings: null,
              history: null
            },
            { source: 'cache', fetchedAt: null, ageSec: null, maxAgeSec, cacheMode }
          )
        );
      }

      if (cached.found && cached.data?.payload && (cacheMode === 'cache_only' || (cacheMode === 'prefer_cache' && cached.fresh))) {
        const result = buildResultFromRaw(cached.data.payload);
        return json(
          attachMarketFreshness(result, {
            source: 'cache',
            fetchedAt: cached.data.fetchedAt,
            ageSec: cached.ageSec,
            maxAgeSec,
            cacheMode
          })
        );
      }

      const rawPayload = { notes: [], listingsSummary: null, rawHistory: null };

      if (mode === 'both' || mode === 'listings') {
        if (!accountName) {
          rawPayload.notes.push('未提供 accountName，已跳过活跃摊位挂单查询；传入账号名（如 布萊恩#5012）可拉取挂单。');
        } else {
          const query = {
            status: { option: 'any' },
            filters: {
              trade_filters: {
                filters: {
                  account: { input: accountName }
                }
              }
            }
          };
          const searchPayload = await client.search(league, { query, sort: { price: 'desc' } }, { cacheTtlMs: 0 });
          const ids = (searchPayload?.result || []).slice(0, limit);
          const details = ids.length ? await fetchDetails(client, ids, searchPayload.id) : [];
          rawPayload.listingsSummary = summarizePersonalListings(details, {
            catalog,
            total: searchPayload?.total ?? details.length,
            stagnantHours
          });
        }
      }

      if (mode === 'both' || mode === 'history') {
        try {
          const histPayload = await client.history(league, { cacheTtlMs: 0 });
          rawPayload.rawHistory = Array.isArray(histPayload?.result) ? histPayload.result : [];
          rawPayload.notes.push(
            '官方 /api/trade/history 接口不区分收益是否已取回；salesSinceSnapshot 按你传入的仓库快照时间筛选，辅助估算「可能尚未入库」的新增成交收益。'
          );
        } catch (err) {
          rawPayload.notes.push(`成交记录接口暂不可用：${err?.message || String(err)}`);
          rawPayload.rawHistory = [];
        }
      }

      const saved = marketCache.write({
        game,
        league,
        accountName: cacheKeyAccount,
        mode,
        payload: rawPayload
      });

      const result = buildResultFromRaw(rawPayload);
      return json(
        attachMarketFreshness(result, {
          source: 'live',
          fetchedAt: saved.fetchedAt,
          ageSec: 0,
          maxAgeSec,
          cacheMode
        })
      );
    }
  );
}

const QUERY_DSL_DOC = `# 国服网页市集查询结构

端点（同一主机，两套 API 根）：
- PoE1：POST /api/trade/search/<league>        GET /api/trade/fetch/<ids>?query=<id>
- PoE2：POST /api/trade2/search/poe2/<league>  GET /api/trade2/fetch/<ids>?query=<id>

两个游戏的请求体结构**完全一致**，差别只在过滤组归属和枚举值（见 reference(topic:"games")）。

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
- 两个游戏都**没有** bulk exchange API（/api/trade2/exchange 全 404），通货比价只能用挂单价格推断。
- 国服 status:"online" 在两个游戏都无效（返回 0 条），用 securable 或 any。

本 MCP 的 search 工具接受以上结构，也接受更简单的写法：
  { type: "宝饰细剑", rarity: "rare", ilvl: {min:80}, price: {max:5, currency:"chaos"}, stats: [{text:"最大生命", min:80}] }
贴上 PoE2 的市集链接时，工具会自动识别为 poe2，不需要手动传 game。
`;

const WORKFLOW_DOC = `# 推荐工作流

0. 先想清楚是哪个游戏：PoE1 用 game:"poe1"（默认），PoE2 用 game:"poe2"。两边的赛季名、基底、词缀都不通用；
   贴市集链接时不用传 game，工具会从 URL 自动识别。
1. 先 status：确认当前赛季 id、凭证是否有效、目录是否新鲜。
2. 想按词缀找装备：
   a. find_stat("最大生命") 拿到 explicit.stat_3299347043；
   b. search({ type:"宝饰细剑", rarity:"rare", ilvl:{min:80}, stats:[{id:"explicit.stat_3299347043", min:80}] })。
3. 拿到别人贴的市集链接：trade_url({action:"decode", url}) 看懂条件，再改条件重搜。
4. 估价不在这里：本 MCP 只做“按条件搜市集 + 取挂单”。物品估价是独立工具（见 appraisal/），
   因为它要解决的是“哪些词缀才决定价格”，而不是“把词缀全塞进筛选”。
5. 想分享搜索结果：search 返回里带 url，可直接发给别人。

注意：
- 每次 search 大约消耗 2 个请求（search + fetch），账户限流为 3 请求 / 5 秒；两个游戏共用这一份额度，本服务会自动排队。
- 结果里的 price 是卖家挂的“一口价”，单位为挂单货币（PoE1 多混沌石，PoE2 多崇高石）；不同货币之间本工具不换算。
- 词缀是“同时满足”语义，条件越多结果越少；宁可少给两条词缀，也不要让查询返回 0 条。
`;

const GAMES_DOC = `# PoE1 / PoE2 国服市集差异（实测）

| 项 | PoE1 | PoE2 |
| --- | --- | --- |
| API 根 | /api/trade/... | /api/trade2/...（路径含 poe2） |
| 网页路径 | /trade/search/<league>/<code> | /trade2/search/poe2/<league>/<code> |
| 当前赛季示例 | S31赛季 | 周年庆巅峰挑战 |
| 过滤组数 | 12 | 7 |
| ilvl / quality | misc_filters | **type_filters** |
| 武器/护甲/插槽 | weapon_filters / armour_filters / socket_filters | 合并为 **equipment_filters**（含 rune_sockets、spirit） |
| 连结（links） | socket_filters.links | **没有**（插的是符文，不是连线） |
| 价格默认货币 | chaos（混沌石） | exalted（崇高石） |
| 词缀目录 | ~18k（explicit 7.6k） | ~7.9k（explicit 3k，另有 rune/desecrated/skill 组） |
| bulk exchange | 无（404） | 无（404） |
| status=online | 返回 0 条 | 返回 0 条 |

两个游戏的**查询 JSON 结构完全一致**，search 的简写也一样；只有过滤组归属和枚举值不同，
所以换游戏时通常只需要改 game 参数，再用 reference({topic:"filters", game}) 查对方的枚举。
`;
