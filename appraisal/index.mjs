#!/usr/bin/env node
// poe-appraisal-mcp entry point: serves item appraisal over MCP stdio.
//
// Separate from poe-trade-mcp on purpose: the trade MCP answers "search the
// market with these filters", this one answers "what is this item worth".
// They share the same HTTP client, catalog and rate-limit budget through src/.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { loadConfig } from '../src/config.mjs';
import { ensureCatalog } from '../src/catalog.mjs';
import { getClient } from '../src/http.mjs';
import { loadItems, equipmentItems, listCandidates, findItem, isCorpseItem } from './source.mjs';
import { appraise } from './appraise.mjs';
import { localItemMods } from './mods.mjs';
import { probeMods, PROBE_LABELS } from './probe.mjs';
import { loadCurrency, resolveCurrency, searchCurrency, suggestCurrency, publicRow, currencyHealth } from './currency.mjs';

const VERSION = '0.1.0';

function log(message) {
  process.stderr.write(`[poe-appraisal-mcp] ${message}\n`);
}

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function text(value) {
  return { content: [{ type: 'text', text: String(value) }] };
}

function compact(result, sampleSize = 5) {
  if (result.kind === 'currency') {
    return {
      kind: 'currency',
      snapshotId: result.snapshotId,
      target: result.target,
      currency: result.currency,
      total: result.total,
      note: result.note
    };
  }
  if (result.kind === 'typed') {
    return {
      kind: 'typed',
      snapshotId: result.snapshotId,
      target: result.target,
      type: result.type,
      marketQuery: result.marketQuery,
      estimate: result.estimate,
      samples: result.samples?.slice(0, sampleSize),
      note: result.note
    };
  }
  return {
    snapshotId: result.snapshotId,
    league: result.league,
    target: result.target,
    effectiveMods: result.effective.mods,
    baseOnly: result.effective.baseOnly,
    comparableCount: result.effective.poolMatches,
    looseCount: result.effective.looseMatches,
    marketQuery: result.marketQuery || null,
    pool: {
      base: result.pool.base,
      count: result.pool.count,
      total: result.pool.total,
      cached: result.pool.cached
    },
    estimate: {
      price: result.estimate.price,
      currency: result.estimate.currency,
      classification: result.estimate.classification,
      label: result.estimate.label,
      depthCount: result.estimate.depthCount,
      samples: result.estimate.samples,
      range: [result.estimate.low, result.estimate.high],
      snipe: result.estimate.snipe,
      looseFloor: result.estimate.looseFloor,
      otherCurrencies: result.estimate.otherCurrencies
    },
    samples: result.comparable.slice(0, sampleSize).map((entry) => ({
      price: entry.price,
      ilvl: entry.ilvl,
      name: entry.name,
      missing: entry.diff.missing.map((d) => d.text),
      extra: entry.diff.extra.map((d) => d.text)
    })),
    drivers: result.drivers.slice(0, 5),
    note: result.note
  };
}

serveStdio(
  () => {
    const server = new McpServer({ name: 'poe-appraisal-mcp', version: VERSION }, { capabilities: { tools: {} } });

    server.registerTool(
      'list_items',
      {
        title: 'List your items available for appraisal',
        description:
          'List rare items from the newest local poe1cn snapshot (your character equipment and stash), with the ' +
          'itemKey needed by appraise. PoE1 only.',
        inputSchema: {
          scope: z
            .enum(['equipment', 'stash', 'all', 'currency', 'other'])
            .optional()
            .describe('Default equipment; "other" = gems, cards, viscera, normal/magic items'),
          base: z.string().optional().describe('Filter by base type, e.g. 大型星团珠宝'),
          snapshot: z
            .string()
            .optional()
            .describe('Snapshot id, e.g. 20261204-130503; default = latest usable snapshot'),
          limit: z.number().optional().describe('Max rows (default 30, max 100)')
        }
      },
      async ({ scope = 'equipment', base, snapshot, limit }) => {
        const { items, snapshotId } = loadItems({ snapshotId: snapshot });
        if (scope === 'currency') {
          // Corpses carry rarity:"currency" upstream (API frameType 5) but are
          // sold as 灵柩, so keep them out of the currency table path.
          const currency = items.filter(
            (item) => String(item.rarity || '').toLowerCase() === 'currency' && !isCorpseItem(item)
          );
          return json({
            snapshotId,
            scope: 'currency',
            count: currency.length,
            items: currency.slice(0, Math.min(limit ?? 30, 100)).map((item) => ({
              itemKey: item.itemKey,
              typeLine: item.typeLine,
              stackSize: item.stackSize || 1,
              tab: item.tabName || null
            }))
          });
        }
        if (scope === 'other') {
          // Gems, cards, viscera, corpses, normal/magic items: everything that is
          // neither priced by mods (rare/uniques) nor by the currency table.
          const other = items.filter((item) => {
            const rarity = String(item.rarity || '').toLowerCase();
            if (isCorpseItem(item)) return true;
            return !['rare', 'unique', 'currency'].includes(rarity);
          });
          return json({
            snapshotId,
            scope: 'other',
            count: other.length,
            items: other.slice(0, Math.min(limit ?? 30, 100)).map((item) => ({
              itemKey: item.itemKey,
              typeLine: item.typeLine,
              baseType: item.baseType,
              rarity: item.rarity,
              stackSize: item.stackSize || 1,
              tab: item.tabName || null
            }))
          });
        }
        const wanted = scope === 'equipment' ? 'equipment' : scope === 'stash' ? 'stash' : 'all';
        let rows = wanted === 'equipment'
          ? equipmentItems(items).filter((item) => item.rarity === 'rare')
          : listCandidates(items, { base, limit: 400 });
        if (wanted === 'stash') rows = rows.filter((item) => item.locationKind !== 'equipment');
        if (base) rows = rows.filter((item) => item.baseType === base);
        const capped = rows.slice(0, Math.min(limit ?? 30, 100));
        return json({
          snapshotId,
          scope: wanted,
          count: rows.length,
          items: capped.map((item) => ({
            itemKey: item.itemKey,
            slot: item.slot || item.inventoryId || null,
            name: item.name || null,
            baseType: item.baseType,
            rarity: item.rarity,
            ilvl: item.ilvl,
            modCount:
              (item.explicitMods || []).length +
              (item.implicitMods || []).length +
              (item.craftedMods || []).length +
              (item.enchantMods || []).length
          }))
        });
      }
    );

    server.registerTool(
      'appraise',
      {
        title: 'Appraise one item against the market',
        description:
          'Estimate what one of your items is worth. Builds/reuses a price-stratified pool of the same base, ' +
          'discovers which of the item\'s mods the market pays for (by shrinking depth, not by guessing), then ' +
          'reports the LOWEST price level that has depth. Also flags snipes and scarce rolls. PoE1 only.',
        inputSchema: {
          itemKey: z.string().optional().describe('Exact item instance id from list_items'),
          slot: z.string().optional().describe('Equipment slot, e.g. Ring2 / Helm'),
          name: z.string().optional().describe('Substring of the item name'),
          mods: z
            .array(z.string())
            .optional()
            .describe('Pin the comparable set: stat ids or Chinese mod texts, e.g. ["最大生命","混沌抗性"]'),
          mode: z
            .enum(['and', 'overlap'])
            .optional()
            .describe('and (default): add mods until the market thins out; overlap: "at least 2 of these mods" (broad, optimistic)'),
          selection: z
            .enum(['probe', 'lift'])
            .optional()
            .describe('probe (default): probe each mod for demand + roll sensitivity; lift: pool-derived price lift only'),
          deep: z
            .boolean()
            .optional()
            .describe('Deep probe: 30+30 samples per mod instead of 10+10, plus a price-quantile vs roll trend (8 requests/mod)'),
          league: z
            .string()
            .optional()
            .describe('Trade league, e.g. "永久" or "S31赛季"; also selects the currency season (永久 → standard)'),
          snapshot: z
            .string()
            .optional()
            .describe('Snapshot id to price against, e.g. 20261203-001919; default = latest usable snapshot'),
          depth: z.number().optional().describe('Listings required to call a price level "dense" (default 3)'),
          poolSize: z.number().optional().describe('Listings to sample per base (default 100)'),
          sampleSize: z.number().optional().describe('Comparable samples in the output (default 5)'),
          refresh: z.boolean().optional().describe('Rebuild the base pool even if cached')
        }
      },
      async ({ itemKey, slot, name, mods, mode, selection, deep, league, snapshot, depth, poolSize, sampleSize, refresh }) => {
        if (!itemKey && !slot && !name) {
          return text('需要 itemKey / slot / name 之一；先用 list_items 拿 itemKey。');
        }
        const result = await appraise({
          itemKey,
          slot,
          name,
          mods,
          mode,
          selection,
          deep,
          league,
          snapshot,
          depth,
          poolSize,
          refresh: Boolean(refresh)
        });
        return json(compact(result, sampleSize));
      }
    );

    server.registerTool(
      'currency_prices',
      {
        title: 'Currency prices (poecurrency.top)',
        description:
          'Look up 国服 currency prices from poecurrency.top: essences, fragments, oils, catalysts, tattoos, runes and ' +
          'the normal orbs. The trade site does not list currency, so this is a separate hourly snapshot — not a live ' +
          'market quote. Values are normalised to chaos (神圣石 = chaosPerDivine).',
        inputSchema: {
          names: z.array(z.string()).optional().describe('Exact-ish names to look up, e.g. ["神圣石","玻璃弹珠"]'),
          search: z.string().optional().describe('Substring filter when names is absent'),
          category: z.string().optional().describe('Limit to a category, e.g. 精华仓库 / 碎片仓库'),
          season: z.string().optional().describe('Explicit season id (e.g. "standard"); default = the current season of the league in use'),
          league: z.string().optional().describe('Trade league used to pick the season, e.g. "永久" or "S31赛季"'),
          limit: z.number().optional().describe('Max rows (default 20)'),
          refresh: z.boolean().optional().describe('Bypass the 6h cache')
        }
      },
      async ({ names, search, category, season, league: leagueArg, limit, refresh }) => {
        // Season and permanent are different datasets; resolve from the league
        // the appraisal is actually using unless the caller pins a season.
        let league = leagueArg || null;
        if (!season && !league) {
          try {
            league = await ensureCatalog(loadConfig(), { game: 'poe1' }).then((catalog) => catalog.currentLeague());
          } catch {
            league = null;
          }
        }
        const table = await loadCurrency({ league, season, refresh: Boolean(refresh) });
        const meta = {
          source: table.source,
          game: table.game,
          season: table.season ?? 'current',
          league: table.league ?? league,
          fetchedAt: new Date(table.fetchedAt).toISOString(),
          cached: Boolean(table.cached),
          partial: Boolean(table.partial),
          dataUpdatedAt: table.dataUpdatedAt ?? null,
          chaosPerDivine: table.chaosPerDivine,
          count: table.count,
          categories: table.categories
        };
        if (names?.length) {
          return json({
            ...meta,
            items: names.map((name) => {
              const { row, suggestions } = resolveCurrency(table, name);
              return row
                ? publicRow(table, row)
                : { name, found: false, suggestions: suggestions.length ? suggestions : suggestCurrency(table, name) };
            })
          });
        }
        return json({
          ...meta,
          items: searchCurrency(table, search || '', { category, limit: Math.min(limit ?? 20, 100) }).map((row) => publicRow(table, row))
        });
      }
    );

    server.registerTool(
      'probe_mods',
      {
        title: 'Probe each mod on the market (demand, price, value sensitivity)',
        description:
          'For one item, query each mod on its own and report: how many listings carry it, the price distribution, ' +
          'and whether a higher roll actually costs more (Spearman rank correlation). ' +
          'Big sample + flat curve = threshold mod; big sample + steep curve = real price driver; ' +
          'tiny sample = probably unwanted, not "rare". Costs ~4 requests per mod.',
        inputSchema: {
          itemKey: z.string().optional().describe('Exact item instance id from list_items'),
          slot: z.string().optional().describe('Equipment slot, e.g. Ring2 / Helm'),
          name: z.string().optional().describe('Substring of the item name'),
          snapshot: z
            .string()
            .optional()
            .describe('Snapshot id to probe against, e.g. 20261203-001919; default = latest usable snapshot'),
          league: z
            .string()
            .optional()
            .describe('Trade league for the market queries, e.g. "永久" or "S31赛季"; default = current league'),
          limit: z.number().optional().describe('How many mods to probe (default 10)'),
          deep: z.boolean().optional().describe('30+30 samples per mod and a price-quantile vs roll trend (8 requests/mod)'),
          refresh: z.boolean().optional().describe('Ignore the 6h probe cache')
        }
      },
      async ({ itemKey, slot, name, snapshot, league: leagueArg, limit, deep, refresh }) => {
        if (!itemKey && !slot && !name) return text('需要 itemKey / slot / name 之一。');
        const cfg = loadConfig();
        const catalog = await ensureCatalog(cfg, { game: 'poe1' });
        const client = getClient(cfg, 'poe1');
        const league = await catalog.currentLeague(leagueArg);
        const { items, snapshotId } = loadItems({ snapshotId: snapshot });
        const target = findItem(items, { itemKey, slot, name });
        if (!target) return text('找不到目标物品。');
        const mods = localItemMods(target, catalog).filter((mod) => mod.id);
        const probes = await probeMods({
          client,
          catalog,
          league,
          base: target.baseType,
          mods: mods.slice(0, Math.min(limit ?? 10, 20)),
          deep: Boolean(deep),
          refresh: Boolean(refresh)
        });
        return json({
          snapshotId,
          league,
          leagueExplicit: Boolean(leagueArg),
          snapshotExplicit: Boolean(snapshot),
          target: {
            itemKey: target.itemKey,
            name: target.name,
            baseType: target.baseType,
            ilvl: target.ilvl
          },
          probes: probes
            .map((probe) => ({
              ...probe,
              verdictLabel: PROBE_LABELS[probe.verdict]
            }))
            .sort((a, b) => (b.total || 0) - (a.total || 0))
        });
      }
    );

    server.registerTool(
      'status',
      {
        title: 'Appraisal service status',
        description:
          'Report the snapshot being used, the resolved league, and whether the trade catalog is ready. ' +
          'Appraisal reads your items from the local poe1cn snapshot, so a stale snapshot means stale items.',
        inputSchema: {
          snapshot: z
            .string()
            .optional()
            .describe('Snapshot id to report on, e.g. 20261203-001919; default = latest usable snapshot'),
          league: z
            .string()
            .optional()
            .describe('League to report on, e.g. "永久" or "S31赛季"; default = current league')
        }
      },
      async ({ snapshot, league: leagueArg } = {}) => {
        const cfg = loadConfig();
        const catalog = await ensureCatalog(cfg, { game: 'poe1' });
        const { items, snapshotId, skipped, resolvedFrom } = loadItems({ snapshotId: snapshot });
        const league = await catalog.currentLeague(leagueArg);
        // Table health: which (game, season) the cached currency prices belong
        // to, how old they are, and whether the last fetch was partial.
        let currency = null;
        try {
          currency = currencyHealth(await loadCurrency({ league }));
        } catch (error) {
          currency = { error: error.message };
        }
        return json({
          snapshotId,
          // Where the id came from: explicit | latest.txt (primary character) | newest.
          // "newest" means latest.txt was missing/broken and we fell back to a
          // directory scan, which can be an alt's snapshot.
          snapshotSource: resolvedFrom,
          items: items.length,
          // Directories left behind without a usable normalized/items.json
          // (e.g. a force-killed pipeline) are skipped, not fatal — but say so.
          skippedSnapshots: skipped?.length ? skipped : undefined,
          league,
          // Explicit-vs-resolved: lets a caller detect context drift (C-11).
          requested: { snapshot: snapshot ?? null, league: leagueArg ?? null },
          leagueExplicit: Boolean(leagueArg),
          snapshotExplicit: Boolean(snapshot),
          currency,
          catalog: catalog.status(),
          games: Object.keys(cfg.games)
        });
      }
    );

    return server;
  },
  { onerror: (error) => log(error?.stack || String(error)) }
);

log(`v${VERSION} ready`);
