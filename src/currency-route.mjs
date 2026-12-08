// Unified currency-exchange router for poe-trade-mcp `search`.
//
// Tencent CN's web trade API (/api/trade/search) does not list currency,
// harvest lifeforce, fragments, catalysts, oils, or boss keys (they trade on
// the in-game Faustus Currency Exchange, so web search returns 0 hits).
// This module checks pure single-item lookups against the local/cached
// poecurrency.top table first, returning a `search`-compatible payload with
// channel="currency_exchange", and provides near-miss/parent hints when a web
// search returns 0 hits.
import {
  baseCurrencyInfo,
  currencyHealth,
  loadCurrency,
  lookupCurrency,
  parentHint,
  publicRow,
  stampAgeHours,
  suggestCurrency
} from '../appraisal/currency.mjs';

function hasEquipmentFilters(args = {}) {
  if (args.url || args.hash || args.code || args.query) return true;
  if (args.category || args.rarity) return true;
  if (args.links != null || args.ilvl != null || typeof args.corrupted === 'boolean') return true;
  if (Array.isArray(args.stats) && args.stats.length > 0) return true;
  if (args.statGroups && Object.keys(args.statGroups).length > 0) return true;
  if (args.filters && Object.keys(args.filters).length > 0) return true;
  return false;
}

/**
 * Return the single item name when the caller is asking for a plain item price
 * (no equipment-specific filters), otherwise null.
 */
export function extractPureCurrencyCandidate(args = {}) {
  if (hasEquipmentFilters(args)) return null;
  const fields = [args.name, args.type, args.term]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);
  if (fields.length === 0) return null;
  // If multiple distinct strings were provided, assume a compound equipment query (name + baseType).
  const unique = [...new Set(fields)];
  if (unique.length > 1) return null;
  return unique[0];
}

function currencyCode(cnUnit) {
  if (cnUnit === '神圣石' || cnUnit === 'd') return 'divine';
  if (cnUnit === '崇高石' || cnUnit === 'e') return 'exalted';
  return 'chaos';
}

export function buildCurrencyExchangeResponse({ game, league, leagueExplicit, table, row, cacheMode }) {
  const base = baseCurrencyInfo(table || (game === 'poe2' ? 2 : 1));
  const basePerDivine = table.basePerDivine ?? table.chaosPerDivine ?? 0;
  const baseSellVal = row.baseSell ?? row.chaosSell ?? 0;
  const pub = publicRow(table, row);
  const health = currencyHealth(table);
  const ageHours = row.updatedAt ? stampAgeHours(row.updatedAt) : health?.dataAgeHours ?? null;
  const ageSec = ageHours != null ? Math.max(0, Math.round(ageHours * 3600)) : null;

  const mods = [];
  if (pub.buy) {
    mods.push(`买一价（即时变现参考）：${pub.buy.amount} ${pub.buy.currency}（折合 ${pub.base} ${base.nameCn}）`);
  }
  if (pub.sell) {
    mods.push(`卖一价（即时购入参考）：${pub.sell.amount} ${pub.sell.currency}（折合 ${Number(baseSellVal.toFixed(4))} ${base.nameCn}）`);
  }
  if (basePerDivine > 0) {
    mods.push(`当前神圣汇率：1 神圣石 ≈ ${basePerDivine} ${base.nameCn}`);
  }
  if (row.updatedAt) {
    mods.push(`行情时间戳：${row.updatedAt}（${ageHours != null ? `约 ${ageHours}h 前` : '缓存'} · 来源 poecurrency.top）`);
  }
  if (pub.suspicious) mods.push(`⚠ 单价极低（<0.001${base.short}），可能为低活跃数据噪点`);
  if (pub.anomaly) mods.push('⚠ 行情源标记为异常波动');

  const listings = [];
  if (pub.buy) {
    listings.push({
      id: `exchange-buy1-${row.name}`,
      name: `${row.name}（通货交易所·买一/收购价）`,
      type: row.category || '通货交易所',
      typeLine: row.name,
      rarity: 'currency',
      indexed: row.updatedAt || null,
      price: {
        amount: pub.buy.amount,
        currency: currencyCode(pub.buy.currency),
        type: 'exchange_buy1'
      },
      priceAmount: pub.buy.amount,
      priceCurrency: currencyCode(pub.buy.currency),
      seller: { account: 'poecurrency.top（国服通货交易所快照）', status: 'exchange' },
      mods
    });
  }
  if (pub.sell && (!pub.buy || pub.sell.amount !== pub.buy.amount || pub.sell.currency !== pub.buy.currency)) {
    listings.push({
      id: `exchange-sell1-${row.name}`,
      name: `${row.name}（通货交易所·卖一/挂单价）`,
      type: row.category || '通货交易所',
      typeLine: row.name,
      rarity: 'currency',
      indexed: row.updatedAt || null,
      price: {
        amount: pub.sell.amount,
        currency: currencyCode(pub.sell.currency),
        type: 'exchange_sell1'
      },
      priceAmount: pub.sell.amount,
      priceCurrency: currencyCode(pub.sell.currency),
      seller: { account: 'poecurrency.top（国服通货交易所快照）', status: 'exchange' },
      mods
    });
  }

  const buyText = pub.buy ? `买一 ${pub.buy.amount}${pub.buy.currency}(${pub.base}${base.short})` : '无买一';
  const sellText = pub.sell ? `卖一 ${pub.sell.amount}${pub.sell.currency}` : '无卖一';
  const notes = [
    `已由 poe-trade-mcp 自动分流至国服通货交易所行情库 (poecurrency.top · ${row.category || '通货'})；国服网页市集不挂此类通货/命能/碎片。`,
    `快照行情：${row.name} ${buyText} / ${sellText}${basePerDivine ? `（1D≈${basePerDivine}${base.short}）` : ''}${row.updatedAt ? `，更新于 ${row.updatedAt}` : ''}。`
  ];
  if (health?.staleData) {
    notes.push(`⚠ 该赛季通货表距今已超过 24 小时（${health.dataUpdatedAt}），请留意时效。`);
  }

  return {
    game,
    league,
    leagueExplicit: Boolean(leagueExplicit),
    channel: 'currency_exchange',
    source: 'poecurrency.top',
    total: listings.length,
    returned: listings.length,
    queryId: null,
    url: 'https://poecurrency.top/',
    summary: `[通货交易所·${row.category || '通货'}] ${row.name} · ${buyText} / ${sellText}`,
    notes,
    exchange: {
      ...pub,
      baseSell: Number(baseSellVal.toFixed(4)),
      baseUnit: base.unit,
      baseCurrency: base.nameCn,
      basePerDivine,
      ...(base.unit === 'c'
        ? { chaosSell: Number(baseSellVal.toFixed(4)), chaosPerDivine: basePerDivine }
        : { exaltedSell: Number(baseSellVal.toFixed(4)), exaltedPerDivine: basePerDivine }),
      dataUpdatedAt: table.dataUpdatedAt ?? null,
      dataAgeHours: ageHours,
      staleData: Boolean(health?.staleData),
      cached: Boolean(table.cached)
    },
    freshness: {
      source: table.cached ? 'cache' : 'live',
      fetchedAt: row.updatedAt
        ? new Date(`${String(row.updatedAt).replace(' ', 'T')}+08:00`).toISOString()
        : new Date(table.fetchedAt).toISOString(),
      ageSec,
      stale: Boolean(health?.staleData),
      cacheMode: cacheMode || 'prefer_cache',
      historyCount: 0,
      history: []
    },
    listings
  };
}

/**
 * Attempt to route a pure single-item `search` call to the CN currency exchange
 * table before hitting the web trade API.
 */
export async function tryRouteCurrencySearch({ game, league, leagueExplicit, args, cacheMode }) {
  const needle = extractPureCurrencyCandidate(args);
  if (!needle) return { matched: false, needle: null, suggestions: [], parent: null };
  try {
    const table = await loadCurrency({
      game,
      league,
      refresh: cacheMode === 'live'
    });
    const row = lookupCurrency(table, needle);
    if (row) {
      return {
        matched: true,
        needle,
        payload: buildCurrencyExchangeResponse({
          game,
          league,
          leagueExplicit,
          table,
          row,
          cacheMode
        })
      };
    }
    return {
      matched: false,
      needle,
      suggestions: suggestCurrency(table, needle, 3),
      parent: parentHint(table, needle)
    };
  } catch {
    // Never break regular web-trade search if poecurrency.top is unreachable.
    return { matched: false, needle, suggestions: [], parent: null };
  }
}
