// Compact projection of trade API results, so tool output stays small enough
// for a model to read while keeping every field that matters for a decision.
import { num } from './util.mjs';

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

export function currencyText(catalog, id) {
  if (!id) return null;
  return catalog?.index?.staticById?.get(id)?.text || id;
}

export function relativeTime(iso) {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return iso;
  const seconds = Math.max(0, (Date.now() - then) / 1000);
  if (seconds < 90) return `${Math.round(seconds)}秒前`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}分钟前`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)}小时前`;
  return `${Math.round(seconds / 86400)}天前`;
}

export function priceOf(listing) {
  const price = listing?.price;
  if (!price) return null;
  if (price.amount === undefined || price.amount === null) return null;
  return { amount: price.amount, currency: price.currency, type: price.type };
}

export function formatPrice(catalog, price) {
  if (!price) return null;
  const text = currencyText(catalog, price.currency);
  return `${price.amount} ${text}`;
}

/**
 * One listing, flattened. `mods` is optional because explicit mod lists are
 * large and only needed when the caller asks for detail.
 */
export function compactResult(entry, { catalog, includeMods = false, includeSeller = true } = {}) {
  if (!entry) return null;
  const item = entry.item || {};
  const listing = entry.listing || {};
  const price = priceOf(listing);
  const rarity = FRAME_TYPES[item.frameType] || (item.frameTypeId ? String(item.frameTypeId).toLowerCase() : null);
  const out = {
    id: entry.id,
    name: item.name || null,
    type: item.typeLine || item.baseType || null,
    base: item.baseType || null,
    rarity,
    ilvl: item.ilvl ?? null,
    stackSize: item.stackSize ?? null,
    corrupted: item.corrupted === true ? true : undefined,
    identified: item.identified === false ? false : undefined,
    price: formatPrice(catalog, price),
    priceAmount: price?.amount ?? null,
    priceCurrency: price?.currency ?? null,
    currencyText: price ? currencyText(catalog, price.currency) : null,
    indexed: relativeTime(listing.indexed),
    stash: listing.stash?.name || null,
    whisper: listing.whisper || null
  };
  if (includeSeller) out.seller = listing.account?.name || null;
  if (includeMods) {
    // CN PoE1 returns mod objects ({description, domain, hash}); flatten for display.
    const flat = (list) => (list || []).map((m) => (typeof m === 'string' ? m : m?.description)).filter(Boolean);
    out.mods = [...flat(item.implicitMods), ...flat(item.explicitMods)];
    if (item.craftedMods?.length) out.craftedMods = flat(item.craftedMods);
    if (item.fracturedMods?.length) out.fracturedMods = flat(item.fracturedMods);
    out.properties = (item.properties || []).map((p) => ({ name: p.name, value: p.values?.map((v) => v[0]).join(' ') }));
  }
  for (const key of Object.keys(out)) if (out[key] === undefined || out[key] === null) delete out[key];
  return out;
}

export function compactResults(payload, options = {}) {
  return (payload?.result || []).map((entry) => compactResult(entry, options)).filter(Boolean);
}

/**
 * Group prices by currency and describe each group.
 * Without a currency conversion table the honest answer is per-currency stats.
 */
export function summarizePrices(results, { catalog, outlierFactor = 3 } = {}) {
  const groups = new Map();
  for (const entry of results) {
    const price = priceOf(entry.listing);
    if (!price || !price.amount) continue;
    const key = price.currency || 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(price.amount);
  }
  const out = [];
  for (const [currency, amounts] of groups) {
    const sorted = [...amounts].sort((a, b) => a - b);
    const median = sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
    const kept = sorted.filter((value) => value <= median * outlierFactor || sorted.length < 4);
    out.push({
      currency,
      currencyText: currencyText(catalog, currency),
      listings: amounts.length,
      min: num(sorted[0]),
      median: num(median),
      max: num(sorted[sorted.length - 1]),
      trimmedMedian: num(kept.length ? kept[Math.floor(kept.length / 2)] : median)
    });
  }
  out.sort((a, b) => b.listings - a.listings);
  return out;
}
