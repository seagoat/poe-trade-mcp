// Personal trade stall & merchant sales history helpers (C-14).
//
// Combines two verified Tencent CN endpoints:
//   1. POST /api/trade/search/{league} with trade_filters.account.input = accountName
//      -> active personal stall / async merchant tab listings (with price, stash, indexed time).
//   2. GET  /api/trade/history/{league}
//      -> official recent completed sales ({ time, item_id, item, price }).
//
// Disk-cached under <cacheDir>/my-market/ with explicit freshness metadata so dashboard
// opens never spam the shared 3 req / 5s account rate limit.
import fs from 'node:fs';
import path from 'node:path';
import { currencyText, formatPrice, priceOf, relativeTime } from './listings.mjs';
import { buildFreshnessMeta } from './price-cache.mjs';

const FRAME_TYPES = {
  0: 'normal',
  1: 'magic',
  2: 'rare',
  3: 'unique',
  4: 'gem',
  5: 'currency',
  6: 'card',
  7: 'quest',
  8: 'prophecy',
  9: 'relic'
};

function slug(text) {
  return String(text || 'default')
    .replace(/[\\/:*?"<>|\s#]+/g, '_')
    .slice(0, 64);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Sum amounts grouped by currency without inventing cross-currency exchange rates.
 */
export function summarizeCurrencyTotals(items = [], catalog = null) {
  const map = new Map();
  for (const item of items) {
    const amount = item?.priceAmount;
    const currency = item?.priceCurrency;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || !currency) continue;
    const prev = map.get(currency) || {
      currency,
      currencyText: item.currencyText || currencyText(catalog, currency),
      count: 0,
      total: 0
    };
    prev.count += 1;
    prev.total = round2(prev.total + amount);
    map.set(currency, prev);
  }
  return Array.from(map.values()).sort((a, b) => b.total - a.total || b.count - a.count);
}

function flattenMods(item = {}) {
  const flat = (list) => (list || []).map((m) => (typeof m === 'string' ? m : m?.description)).filter(Boolean);
  return [...flat(item.implicitMods), ...flat(item.explicitMods), ...flat(item.craftedMods)];
}

export function normalizePersonalListing(entry, { catalog, nowMs = Date.now(), stagnantHours = 48 } = {}) {
  const item = entry?.item || {};
  const listing = entry?.listing || {};
  const price = priceOf(listing);
  const indexedAt = listing.indexed || null;
  const indexedMs = indexedAt ? Date.parse(indexedAt) : NaN;
  const indexedHours = Number.isFinite(indexedMs) ? round2(Math.max(0, (nowMs - indexedMs) / 3600000)) : null;
  const stagnant = indexedHours !== null && indexedHours >= stagnantHours;
  const rarity = FRAME_TYPES[item.frameType] || (item.frameTypeId ? String(item.frameTypeId).toLowerCase() : null);

  return {
    id: entry?.id || null,
    name: item.name || null,
    type: item.typeLine || item.baseType || null,
    base: item.baseType || null,
    rarity,
    ilvl: item.ilvl ?? null,
    stackSize: item.stackSize ?? null,
    price: formatPrice(catalog, price),
    priceAmount: price?.amount ?? null,
    priceCurrency: price?.currency ?? null,
    currencyText: price ? currencyText(catalog, price.currency) : null,
    stash: listing.stash?.name || null,
    stashPos:
      typeof listing.stash?.x === 'number' && typeof listing.stash?.y === 'number'
        ? { x: listing.stash.x, y: listing.stash.y }
        : null,
    indexedAt,
    indexed: relativeTime(indexedAt),
    indexedHours,
    stagnant,
    mods: flattenMods(item).slice(0, 10)
  };
}

export function summarizePersonalListings(rawDetails = [], { catalog, total = null, nowMs = Date.now(), stagnantHours = 48 } = {}) {
  const listings = rawDetails.map((e) => normalizePersonalListing(e, { catalog, nowMs, stagnantHours }));
  const stagnantCount = listings.filter((l) => l.stagnant).length;
  const unpricedCount = listings.filter((l) => l.priceAmount === null).length;
  const listingsByCurrency = summarizeCurrencyTotals(listings, catalog);
  return {
    total: total ?? listings.length,
    returned: listings.length,
    stagnantHours,
    stagnantCount,
    unpricedCount,
    listingsByCurrency,
    listings
  };
}

export function normalizeSaleEntry(entry, { catalog } = {}) {
  const item = entry?.item || {};
  const price = entry?.price || null;
  const amount = typeof price?.amount === 'number' ? price.amount : null;
  const currency = price?.currency || null;
  const curText = currency ? currencyText(catalog, currency) : null;
  const rarity = FRAME_TYPES[item.frameType] || (item.frameTypeId ? String(item.frameTypeId).toLowerCase() : null);
  return {
    time: entry?.time || null,
    relativeTime: relativeTime(entry?.time),
    itemId: entry?.item_id || item.id || null,
    name: item.name || null,
    type: item.typeLine || item.baseType || null,
    base: item.baseType || null,
    rarity,
    ilvl: item.ilvl ?? null,
    stackSize: item.stackSize ?? null,
    price: amount !== null && curText ? `${amount} ${curText}` : null,
    priceAmount: amount,
    priceCurrency: currency,
    currencyText: curText
  };
}

export function summarizeSalesHistory(rawEntries = [], { catalog, sinceTimestamp = null, nowMs = Date.now(), limit = 25 } = {}) {
  const normalized = (Array.isArray(rawEntries) ? rawEntries : [])
    .map((e) => normalizeSaleEntry(e, { catalog }))
    .sort((a, b) => (Date.parse(b.time || '') || 0) - (Date.parse(a.time || '') || 0));

  const cutoff24h = nowMs - 24 * 3600 * 1000;
  const cutoff7d = nowMs - 7 * 24 * 3600 * 1000;
  const last24h = normalized.filter((s) => (Date.parse(s.time || '') || 0) >= cutoff24h);
  const last7d = normalized.filter((s) => (Date.parse(s.time || '') || 0) >= cutoff7d);

  const sinceMs = sinceTimestamp ? Date.parse(sinceTimestamp) : NaN;
  const salesSinceSnapshot = Number.isFinite(sinceMs)
    ? normalized.filter((s) => (Date.parse(s.time || '') || 0) > sinceMs)
    : [];

  return {
    totalRecorded: normalized.length,
    last24hCount: last24h.length,
    last24hByCurrency: summarizeCurrencyTotals(last24h, catalog),
    last7dCount: last7d.length,
    last7dByCurrency: summarizeCurrencyTotals(last7d, catalog),
    allByCurrency: summarizeCurrencyTotals(normalized, catalog),
    sinceTimestamp: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
    salesSinceSnapshotCount: salesSinceSnapshot.length,
    possiblyUnclaimedByCurrency: summarizeCurrencyTotals(salesSinceSnapshot, catalog),
    salesSinceSnapshot: salesSinceSnapshot.slice(0, limit),
    recentSales: normalized.slice(0, limit)
  };
}

export class MyMarketCacheStore {
  constructor(cacheDir) {
    this.root = path.join(cacheDir, 'my-market');
  }

  filePath(game, league, accountName, mode) {
    return path.join(
      this.root,
      slug(game || 'poe1'),
      slug(league || 'default'),
      `${slug(accountName || 'self')}__${slug(mode || 'both')}.json`
    );
  }

  lookup({ game, league, accountName, mode, maxAgeSec, nowMs = Date.now() }) {
    const file = this.filePath(game, league, accountName, mode);
    if (!fs.existsSync(file)) return { found: false, fresh: false, ageSec: null, data: null };
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const fetchedMs = Date.parse(parsed?.fetchedAt || '');
      const ageSec = Number.isFinite(fetchedMs) ? Math.max(0, Math.round((nowMs - fetchedMs) / 1000)) : null;
      const fresh = ageSec !== null && maxAgeSec > 0 && ageSec <= maxAgeSec;
      return { found: true, fresh, ageSec, data: parsed };
    } catch {
      return { found: false, fresh: false, ageSec: null, data: null };
    }
  }

  write({ game, league, accountName, mode, payload, nowMs = Date.now() }) {
    const file = this.filePath(game, league, accountName, mode);
    const wrapped = {
      schema: 1,
      fetchedAt: new Date(nowMs).toISOString(),
      payload
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(wrapped, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return wrapped;
  }
}

export function attachMarketFreshness(payload, { source, fetchedAt, ageSec, maxAgeSec, cacheMode }) {
  return {
    ...payload,
    freshness: buildFreshnessMeta({
      source,
      fetchedAt,
      ageSec,
      maxAgeSec,
      cacheMode,
      history: []
    })
  };
}
