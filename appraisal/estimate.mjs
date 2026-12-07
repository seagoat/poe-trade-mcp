// Price estimator: "the lowest price that has market depth", not the median.
//
// Median answers "what are people asking"; the floor of a dense price cluster
// answers "what can I actually sell for". A lone cheap listing far below the
// cluster is a snipe (not the market), and a group with one or two listings has
// no market price at all — it is a scarce roll, and the honest output is the
// asks themselves.
export const DEFAULT_DEPTH = 3;

// Listing age is a signal, not decoration: a dense cluster of listings that are
// days old is a price nobody paid (unsold asks). A cluster listed within hours
// is the current market. 24h = "fresh", 72h = "stale".
export const FRESH_HOURS = 24;
export const STALE_HOURS = 72;

/** Hours since a listing was indexed; null when the timestamp is missing/bad. */
export function ageHours(indexed, now = Date.now()) {
  if (!indexed) return null;
  const at = Date.parse(indexed);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, (now - at) / 3600000);
}

/**
 * Freshness summary of a set of listings.
 * @returns {{known:number, medianAgeHours:number|null, freshCount:number, staleCount:number, staleCluster:boolean}}
 */
export function freshness(entries, { freshHours = FRESH_HOURS, staleHours = STALE_HOURS, now = Date.now() } = {}) {
  const ages = entries
    .map((entry) => ageHours(entry.indexed, now))
    .filter((age) => age !== null)
    .sort((a, b) => a - b);
  if (!ages.length) {
    return { known: 0, medianAgeHours: null, freshCount: 0, staleCount: 0, staleCluster: false };
  }
  const median = ages[Math.floor(ages.length / 2)];
  return {
    known: ages.length,
    medianAgeHours: Number(median.toFixed(1)),
    freshCount: ages.filter((age) => age <= freshHours).length,
    staleCount: ages.filter((age) => age > staleHours).length,
    staleCluster: median > staleHours
  };
}

function priced(entries) {
  return entries.filter(
    (entry) => entry.price && Number.isFinite(Number(entry.price.amount)) && Number(entry.price.amount) > 0
  );
}

/** Group entries by price currency; most-populated currency first. */
export function byCurrency(entries) {
  const groups = new Map();
  for (const entry of priced(entries)) {
    const key = entry.price.currency || 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.entries()]
    .map(([currency, list]) => ({ currency, entries: list.sort((a, b) => a.price.amount - b.price.amount) }))
    .sort((a, b) => b.entries.length - a.entries.length);
}

/**
 * Lowest price level with at least `depth` listings at or below it.
 *
 * @returns {{
 *   classification: 'depth'|'thin'|'scarce'|'none',
 *   price: number|null, currency: string|null, depthCount: number,
 *   samples: number, low: number|null, high: number|null,
 *   snipe: {amount:number, listings:number}|null
 * }}
 */
export function depthFloor(entries, depth = DEFAULT_DEPTH, { now = Date.now() } = {}) {
  const sorted = priced(entries).sort((a, b) => a.price.amount - b.price.amount);
  if (!sorted.length) {
    return {
      classification: 'none',
      price: null,
      currency: null,
      depthCount: 0,
      samples: 0,
      low: null,
      high: null,
      snipe: null,
      freshness: freshness([], { now }),
      freshAbove: null
    };
  }

  const currency = sorted[0].price.currency;
  const k = Math.min(depth, sorted.length);
  const floorEntry = sorted[k - 1];
  const price = floorEntry.price.amount;
  const cluster = sorted.filter((entry) => entry.price.amount <= price);
  const depthCount = cluster.length;

  const cheapest = sorted[0];
  const cheapestCount = sorted.filter((entry) => entry.price.amount === cheapest.price.amount).length;
  // A snipe: the single cheapest level is far below the dense floor and thin.
  const snipe =
    sorted.length >= depth && cheapestCount < depth && cheapest.price.amount <= price * 0.5
      ? { amount: cheapest.price.amount, listings: cheapestCount }
      : null;

  let classification;
  if (sorted.length >= depth) classification = 'depth';
  else if (sorted.length >= 2) classification = 'thin';
  else classification = 'scarce';

  // Freshness of the cluster that actually defines the price. A dense but old
  // cluster is an unsold ask; a fresh dense cluster is the live market.
  const clusterFreshness = freshness(cluster, { now });
  // A fresh listing ABOVE the floor is not evidence of a higher market: with
  // identical items a buyer takes the cheapest ask, so that seller simply will
  // not sell. (A fresh listing BELOW the floor would already *be* the floor.)
  const fresh = freshFloor(sorted, depth, { now });
  const freshAbove = fresh && fresh.price > price ? fresh : null;

  // A dense cluster nobody bought for days is an upper bound, not a price.
  const finalClassification =
    classification === 'depth' && clusterFreshness.staleCluster ? 'stale' : classification;

  return {
    classification: finalClassification,
    price,
    currency,
    depthCount,
    samples: sorted.length,
    low: cheapest.price.amount,
    high: sorted[sorted.length - 1].price.amount,
    snipe,
    freshness: clusterFreshness,
    // Fresh asks above the floor: context only, never a target price.
    freshAbove
  };
}

/**
 * Lowest dense price level among *fresh* listings only.
 * @returns {{price:number, currency:string, depthCount:number, samples:number, medianAgeHours:number}|null}
 */
export function freshFloor(entries, depth = DEFAULT_DEPTH, { freshHours = FRESH_HOURS, now = Date.now() } = {}) {
  const fresh = priced(entries).filter((entry) => {
    const age = ageHours(entry.indexed, now);
    return age !== null && age <= freshHours;
  });
  if (fresh.length < depth) return null;
  const sorted = fresh.sort((a, b) => a.price.amount - b.price.amount);
  const price = sorted[depth - 1].price.amount;
  const atOrBelow = sorted.filter((entry) => entry.price.amount <= price);
  return {
    price,
    currency: sorted[0].price.currency,
    depthCount: atOrBelow.length,
    samples: sorted.length,
    medianAgeHours: freshness(atOrBelow, { now }).medianAgeHours
  };
}

/** Human label for a classification level. */
export function classificationLabel(classification) {
  return (
    {
      depth: '有深度：按最低密集档给价',
      stale: '久挂未成交：这个价是上限，想卖掉只能更低',
      thin: '样本偏少：给区间，可信度低',
      scarce: '极稀缺：无市场价，只报挂单',
      none: '没有可比挂单'
    }[classification] || classification
  );
}
