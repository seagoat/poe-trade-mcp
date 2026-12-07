// Builds (and caches) a comparable-listing pool for one base type.
//
// Two decisions matter here:
//  1. One pool per *base*, reused for every item of that base. Pricing a single
//     item with 4-8 searches costs as much as fetching a whole pool, and the
//     account limit is 3 requests / 5 s.
//  2. The pool is sampled across **price bands**, not "cheapest N". Sorting by
//     price and taking the first 100 returns only 1-chaos junk, which makes
//     every estimate look like 1 chaos.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiItemMods } from './mods.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(here, 'cache', 'pools');
const CACHE_VERSION = 4;

const CHAOS_BUCKETS = [
  [0, 2],
  [2, 5],
  [5, 10],
  [10, 20],
  [20, 40],
  [40, 80],
  [80, 160],
  [160, null]
];
const DIVINE_BUCKETS = [
  [0, 1],
  [1, 3],
  [3, 6],
  [6, 12],
  [12, 30],
  [30, null]
];

function slug(text) {
  return String(text).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
}

export function poolCacheFile(league, base, currency, name) {
  const suffix = name ? `__${slug(name)}` : '';
  return path.join(CACHE_DIR, slug(league), `${slug(base)}__${currency}${suffix}.json`);
}

function readCache(file, ttlHours) {
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cached.version !== CACHE_VERSION) return null;
    const ageHours = (Date.now() - cached.fetchedAt) / 3600000;
    if (ageHours <= ttlHours) return cached;
    return null;
  } catch {
    return null;
  }
}

function writeCache(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload));
}

function compactListing(entry, catalog) {
  const item = entry.item || {};
  const listing = entry.listing || {};
  return {
    id: entry.id,
    name: item.name || null,
    typeLine: item.typeLine || item.baseType || null,
    ilvl: item.ilvl ?? null,
    price: listing.price?.amount
      ? { amount: listing.price.amount, currency: listing.price.currency }
      : null,
    indexed: listing.indexed || null,
    seller: listing.account?.name || null,
    mods: apiItemMods(item, catalog)
  };
}

async function fetchBand({ client, catalog, league, base, name, rarity, currency, min, max, take }) {
  const price = { option: currency };
  if (min !== null && min !== undefined) price.min = min;
  if (max !== null && max !== undefined) price.max = max;
  const query = {
    status: { option: 'securable' },
    ...(name ? { name } : {}),
    type: base,
    filters: {
      type_filters: { filters: { rarity: { option: rarity } } },
      trade_filters: { filters: { price } }
    }
  };
  const payload = await client.search(league, { query, sort: { price: 'asc' } });
  const ids = (payload.result || []).slice(0, take);
  if (!ids.length) return { items: [], total: payload.total ?? 0 };
  const items = [];
  // fetch() takes at most 10 ids per call.
  for (let i = 0; i < ids.length; i += 10) {
    const fetched = await client.fetch(ids.slice(i, i + 10), payload.id);
    items.push(...(fetched?.result || []).map((entry) => compactListing(entry, catalog)));
  }
  return { items, total: payload.total ?? 0 };
}

async function buildSinglePool({
  client,
  catalog,
  league,
  base,
  name,
  limit = 160,
  perBand = 20,
  rarity = 'rare',
  currency = 'chaos',
  ttlHours = 6,
  refresh = false,
  onProgress
}) {
  const file = poolCacheFile(league, base, currency, name);
  if (!refresh) {
    const cached = readCache(file, ttlHours);
    if (cached) return { ...cached, cached: true };
  }

  const bands = currency === 'divine' ? DIVINE_BUCKETS : CHAOS_BUCKETS;
  const seen = new Set();
  const items = [];
  let total = 0;

  for (const [min, max] of bands) {
    if (items.length >= limit) break;
    const band = await fetchBand({
      client,
      catalog,
      league,
      base,
      name,
      rarity,
      currency,
      min,
      max,
      take: Math.min(perBand, limit - items.length)
    });
    total += band.total;
    for (const entry of band.items) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      items.push(entry);
    }
    onProgress?.(`${currency} ${min ?? 0}-${max ?? '∞'}: +${band.items.length}（累计 ${items.length}）`);
  }

  const result = {
    version: CACHE_VERSION,
    league,
    base,
    name: name || null,
    rarity,
    currency,
    sampling: 'price-bands',
    total,
    fetchedAt: Date.now(),
    count: items.length,
    items
  };
  writeCache(file, result);
  return { ...result, cached: false };
}

/**
 * Fetch a price-stratified pool of priced listings for `base` (and `name` for
 * uniques). `currency: 'both'` merges a chaos pool and a divine pool, because a
 * unique's cheap copies sit in chaos/chrome while its top rolls sit in divines.
 *
 * @param {object} options
 * @param {string} [options.name] unique name; narrows the pool to that unique
 * @param {'chaos'|'divine'|'both'} [options.currency='chaos']
 * @param {number} [options.perBand=10] listings to take from each price band
 * @param {number} [options.limit=100] hard cap on pool size
 */
export async function buildPool(options) {
  const { currency = 'chaos' } = options;

  if (currency === 'both') {
    const halves = [];
    // Split the budget so "both" does not cost twice a single-currency pool.
    const halfLimit = Math.max(40, Math.ceil((options.limit ?? 160) / 2));
    for (const half of ['chaos', 'divine']) {
      halves.push(await buildSinglePool({ ...options, limit: halfLimit, currency: half }));
    }
    const seen = new Set();
    const items = [];
    for (const half of halves) {
      for (const entry of half.items) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        items.push(entry);
      }
    }
    // A base whose market is entirely priced in one currency: drop the empty half.
    const usable = halves.filter((half) => half.items.length);
    if (usable.length === 1) return usable[0];
    return {
      ...halves[0],
      currency: 'both',
      total: halves.reduce((sum, half) => sum + (half.total || 0), 0),
      count: items.length,
      items,
      cached: halves.every((half) => half.cached)
    };
  }

  const single = await buildSinglePool(options);
  // A base whose market is priced in divines has no chaos listings at all.
  if (!single.items.length && currency === 'chaos') {
    return buildSinglePool({ ...options, currency: 'divine' });
  }
  return single;
}
