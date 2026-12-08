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
function extractAffixSummary(item, rarity) {
  if (rarity !== 'rare' && rarity !== 'magic') return null;
  let prefixes = 0;
  let suffixes = 0;
  let counted = false;

  // Source A: GGG / international extended.mods.{explicit,crafted,fractured}
  const ext = item?.extended?.mods;
  if (ext && typeof ext === 'object') {
    for (const bucket of ['explicit', 'crafted', 'fractured', 'desecrated']) {
      for (const m of ext[bucket] || []) {
        const tier = String(m?.tier || '').trim();
        if (/^P\d+/i.test(tier)) {
          prefixes++;
          counted = true;
        } else if (/^S\d+/i.test(tier)) {
          suffixes++;
          counted = true;
        }
      }
    }
  }

  // Source B: Tencent CN object-form mods ({ description, mods: [{ tier: 'P1' | 'S2' }] })
  if (!counted) {
    for (const key of ['explicitMods', 'craftedMods', 'fracturedMods', 'desecratedMods']) {
      for (const entry of item?.[key] || []) {
        if (!entry || typeof entry !== 'object') continue;
        const modList = Array.isArray(entry.mods) ? entry.mods : [];
        for (const m of modList) {
          const tier = String(m?.tier || '').trim();
          if (/^P\d+/i.test(tier)) {
            prefixes++;
            counted = true;
          } else if (/^S\d+/i.test(tier)) {
            suffixes++;
            counted = true;
          }
        }
      }
    }
  }

  if (!counted) return null;
  const typeText = `${item.baseType || ''} ${item.typeLine || ''}`;
  const isJewel = /珠宝|Jewel|蓝玉|翡翠|红玉|宝钻/i.test(typeText) && !/星团/i.test(typeText);
  const maxEach = rarity === 'magic' ? 1 : isJewel ? 2 : 3;
  return {
    prefixes,
    suffixes,
    maxEach,
    openPrefixes: Math.max(0, maxEach - prefixes),
    openSuffixes: Math.max(0, maxEach - suffixes)
  };
}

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
    // CN PoE1 returns mod objects ({description, domain, hash, flags, mods:[{tier}]}) often all inside
    // `explicitMods` with `domain: "crafted"` / `hash: "stat.crafted.*"` / `flags.crafted`.
    // Route each mod to its true channel so downstream screens distinguish native vs crafted/fractured mods.
    const textOf = (m) => (typeof m === 'string' ? m : m?.description) || null;
    const flat = (list) => (list || []).map(textOf).filter(Boolean);
    const implicitMods = flat(item.implicitMods);
    const explicitMods = [];
    const craftedMods = flat(item.craftedMods);
    const fracturedMods = flat(item.fracturedMods);
    const enchantMods = flat(item.enchantMods);
    const runeMods = flat(item.runeMods);
    for (const m of item.explicitMods || []) {
      const txt = textOf(m);
      if (!txt) continue;
      const domain = typeof m === 'object' && m ? String(m.domain || '').toLowerCase() : '';
      const hash = typeof m === 'object' && m ? String(m.hash || '').toLowerCase() : '';
      const flags = typeof m === 'object' && m && m.flags && typeof m.flags === 'object' ? m.flags : {};
      if (domain === 'crafted' || flags.crafted === true || hash.startsWith('stat.crafted.')) {
        if (!craftedMods.includes(txt)) craftedMods.push(txt);
      } else if (domain === 'fractured' || flags.fractured === true || hash.startsWith('stat.fractured.')) {
        if (!fracturedMods.includes(txt)) fracturedMods.push(txt);
      } else {
        explicitMods.push(txt);
      }
    }
    out.mods = [...implicitMods, ...explicitMods];
    if (implicitMods.length) out.implicitMods = implicitMods;
    if (explicitMods.length) out.explicitMods = explicitMods;
    if (craftedMods.length) out.craftedMods = craftedMods;
    if (fracturedMods.length) out.fracturedMods = fracturedMods;
    if (enchantMods.length) out.enchantMods = enchantMods;
    if (runeMods.length) out.runeMods = runeMods;
    const affixes = extractAffixSummary(item, rarity);
    if (affixes) out.affixes = affixes;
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
