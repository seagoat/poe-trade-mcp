// Per-mod probing: does this mod have demand, and does its roll move the price?
//
// The idea (from the user): a mod alone tells you three things at once —
//   * demand: how many listings carry it at all,
//   * price level: the distribution of those listings,
//   * value sensitivity: whether a higher roll actually costs more.
// A mod with a big sample and a flat price curve is a *threshold* mod (people
// need it, but the roll does not matter); a mod with a big sample and a steep
// curve is a real price driver. A mod with a tiny sample is either genuinely
// scarce or simply unwanted — and the default should be "unwanted", not "rare".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(here, 'cache', 'probe');
const CACHE_VERSION = 4;
const TAKE = 10;
// `deep` samples 30 per side (8 requests/mod) instead of 10 (4 requests/mod) and
// adds a price-quantile vs value trend, which is easier to read than a single
// correlation coefficient.
const TAKE_DEEP = 30;
const TTL_HOURS = 6;

/** Spearman rank correlation; ties get the average rank. */
export function spearman(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  const rank = (values) => {
    const order = values.map((value, index) => [value, index]).sort((a, b) => a[0] - b[0]);
    const ranks = new Array(values.length);
    let i = 0;
    while (i < order.length) {
      let j = i;
      while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
      const average = (i + j) / 2 + 1;
      for (let k = i; k <= j; k += 1) ranks[order[k][1]] = average;
      i = j + 1;
    }
    return ranks;
  };
  const rx = rank(xs.slice(0, n));
  const ry = rank(ys.slice(0, n));
  const mean = (arr) => arr.reduce((sum, value) => sum + value, 0) / arr.length;
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  return dx && dy ? Number((num / Math.sqrt(dx * dy)).toFixed(2)) : 0;
}

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Classify a probe.
 *
 * @param {{total:number, sampled:number, correlation:number}} probe
 * @returns {'demand+value'|'demand-flat'|'thin'|'scarce'}
 */
export function classifyProbe({ total, sampled, correlation, trend, valueRange, deep }) {
  if (total < 5 || sampled < 3) return 'scarce';
  if (total < 50) return 'thin';
  if (deep && trendIsRising(trend, valueRange)) return 'demand+value';
  if (Math.abs(correlation) >= 0.3) return 'demand+value';
  return 'demand-flat';
}

export const PROBE_LABELS = {
  'demand+value': '有需求，且 roll 影响价格（真正的驱动词缀）',
  'demand-flat': '有需求，但 roll 不影响价格（门槛型词缀，用来缩范围）',
  thin: '样本偏少：可能稀缺，也可能没人要，需人工判断',
  scarce: '几乎没有需求（或极稀缺），别指望它定义价格'
};

/**
 * Median value per price quintile, cheapest first: [5,6,7,9,10] means the roll
 * rises with the price. A flat array means the market does not pay for the roll.
 */
export function valueTrend(rows, buckets = 5) {
  const sorted = [...(rows || [])].sort((a, b) => a.price - b.price);
  if (sorted.length < buckets) return [];
  const size = Math.ceil(sorted.length / buckets);
  const out = [];
  for (let i = 0; i < sorted.length; i += size) {
    const slice = sorted.slice(i, i + size);
    const values = slice.map((row) => row.value).sort((a, b) => a - b);
    out.push(values[Math.floor(values.length / 2)]);
  }
  return out;
}

/** True when the trend is non-decreasing and the spread is meaningful. */
export function trendIsRising(trend, valueRange) {
  if (!trend || trend.length < 3) return false;
  for (let i = 1; i < trend.length; i += 1) {
    if (trend[i] < trend[i - 1] * 0.95) return false;
  }
  const span = Math.abs((valueRange?.[1] ?? 0) - (valueRange?.[0] ?? 0));
  const rise = trend[trend.length - 1] - trend[0];
  return span > 0 ? rise / span >= 0.2 : rise > 0;
}

const VERDICT_RANK = { 'demand+value': 3, 'demand-flat': 2, thin: 1, scarce: 0 };

/**
 * Order probed mods for use in a comparable query: value-driven mods first
 * (they define the price tier), then threshold mods (they only narrow), and
 * never the ones with no demand.
 */
export function rankByProbe(probes) {
  return [...(probes || [])]
    .filter((probe) => probe && !probe.error && probe.id)
    .sort(
      (a, b) =>
        (VERDICT_RANK[b.verdict] ?? 0) - (VERDICT_RANK[a.verdict] ?? 0) ||
        (b.correlation ?? 0) - (a.correlation ?? 0) ||
        (b.total ?? 0) - (a.total ?? 0)
    );
}

function cacheFile(league, base, modId, deep) {
  const slug = (text) => String(text).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80);
  const suffix = deep ? '__deep' : '';
  return path.join(CACHE_DIR, slug(league), `${slug(base)}__${slug(modId)}${suffix}.json`);
}

function readCache(file) {
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cached.schema !== CACHE_VERSION) return null;
    if ((Date.now() - cached.fetchedAt) / 3600000 > TTL_HOURS) return null;
    return cached;
  } catch {
    return null;
  }
}

/** One mod, one market query, one distribution. */
export async function probeMod({
  client,
  catalog,
  league,
  base,
  rarity = 'rare',
  mod,
  currency = 'chaos',
  refresh = false,
  deep = false
}) {
  const file = cacheFile(league, base, mod.id, deep);
  if (!refresh) {
    const cached = readCache(file);
    if (cached) return { ...cached, cached: true };
  }
  const take = deep ? TAKE_DEEP : TAKE;

  const query = {
    status: { option: 'securable' },
    type: base,
    stats: [{ type: 'and', filters: [{ id: mod.id }] }],
    filters: {
      type_filters: { filters: { rarity: { option: rarity } } },
      trade_filters: { filters: { price: { option: currency } } }
    }
  };
  // Sampling only the cheapest 30 would report every mod as "1c, flat". Take
  // both ends so the distribution and the value/price correlation have range.
  const collected = [];
  const seen = new Set();
  let probeTotal = 0;
  for (const sort of ['asc', 'desc']) {
    const payload = await client.search(league, { query, sort: { price: sort } });
    const ids = (payload.result || []).slice(0, take).filter((id) => !seen.has(id));
    ids.forEach((id) => seen.add(id));
    for (let i = 0; i < ids.length; i += 10) {
      const fetched = await client.fetch(ids.slice(i, i + 10), payload.id);
      for (const result of fetched?.result || []) collected.push({ result, side: sort });
    }
    if (sort === 'asc') probeTotal = payload.total ?? 0;
  }

  const rows = [];
  for (const { result, side } of collected) {
    const item = result.item || {};
    if (result.listing?.price?.currency !== currency) continue;
    const value = (item.explicitMods || [])
      .concat(item.implicitMods || [])
      .concat(item.craftedMods || [])
      .map((entry) => (typeof entry === 'string' ? { description: entry } : { description: entry?.description, hash: entry?.hash }))
      .filter((entry) => String(entry.hash || '').endsWith(mod.id.split('.').pop()))
      .map((entry) => Number(String(entry.description).match(/-?\d+(?:\.\d+)?/)?.[0]))
      .find((n) => Number.isFinite(n));
    if (!Number.isFinite(value)) continue;
    rows.push({ price: Number(result.listing.price.amount), value, side, ilvl: item.ilvl ?? null });
  }

  const cheap = rows.filter((row) => row.side === 'asc').map((row) => row.price).sort((a, b) => a - b);
  const expensiveRows = rows.filter((row) => row.side === 'desc').map((row) => row.price).sort((a, b) => a - b);
  // The most expensive listings are where the joke prices live (111111 chaos).
  // Trim the top 20% before taking the high-end median.
  const expensive = expensiveRows.slice(0, Math.max(1, Math.floor(expensiveRows.length * 0.8)));
  const allPrices = rows.map((row) => row.price).sort((a, b) => a - b);
  const correlation = spearman(rows.map((row) => row.value), rows.map((row) => row.price));
  const valueRange = rows.length ? [Math.min(...rows.map((r) => r.value)), Math.max(...rows.map((r) => r.value))] : null;
  const trend = deep ? valueTrend(rows) : null;
  const probe = {
    schema: CACHE_VERSION,
    fetchedAt: Date.now(),
    id: mod.id,
    text: mod.text,
    total: probeTotal,
    sampled: rows.length,
    currency,
    deep,
    lowMedian: quantile(cheap, 0.5),
    highMedian: quantile(expensive, 0.5),
    min: allPrices[0] ?? null,
    max: allPrices[allPrices.length - 1] ?? null,
    correlation,
    valueRange,
    trend
  };
  probe.verdict = classifyProbe(probe);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(probe));
  return { ...probe, cached: false };
}

/**
 * Probe several mods sequentially (the rate limiter serialises them anyway).
 * @param {Array<{id:string,text?:string}>} mods
 */
export async function probeMods({ client, catalog, league, base, mods, rarity = 'rare', currency = 'chaos', refresh = false, deep = false, onProgress }) {
  const out = [];
  for (const mod of mods) {
    if (!mod?.id) continue;
    try {
      const probe = await probeMod({ client, catalog, league, base, rarity, mod, currency, refresh, deep });
      out.push(probe);
      onProgress?.(
        `${mod.text || mod.id}: total=${probe.total} corr=${probe.correlation}` +
          `${probe.deep ? ` trend=[${probe.trend?.join(',')}]` : ''} ${probe.verdict}`
      );
    } catch (error) {
      out.push({ id: mod.id, text: mod.text, error: error.message });
      onProgress?.(`${mod.text || mod.id}: 查询失败 ${error.message}`);
    }
  }
  return out;
}
