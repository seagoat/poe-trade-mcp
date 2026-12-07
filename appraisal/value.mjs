// Derives "which mods actually drive price" from a price-stratified market
// sample of one base.
//
// Primary metric: lift = median(price | has mod) / median(price | lacks mod).
// Lift is robust to the heavy tail of asking prices and needs no hand-tuned
// weight table. Mods too rare to estimate a lift fall back to an average price
// percentile, which at least orders them sensibly.
const MIN_PRICED = 12;
const MIN_GROUP = 5;

function median(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function computeModValues(items) {
  const priced = (items || []).filter(
    (item) => item.price?.currency === 'chaos' && Number(item.price.amount) > 0 && item.mods?.length
  );
  if (priced.length < MIN_PRICED) {
    return { weights: new Map(), stats: new Map(), sampleSize: priced.length, method: 'none' };
  }

  const entries = priced.map((item) => ({
    price: Number(item.price.amount),
    ids: new Set(item.mods.map((mod) => mod.id).filter(Boolean))
  }));
  const allPrices = entries.map((entry) => entry.price);
  const overallMedian = median(allPrices);

  // Percentile fallback: rank each listing, then average the rank of listings
  // carrying a given stat.
  const sortedPrices = [...allPrices].sort((a, b) => a - b);
  const rankOf = new Map();
  entries.forEach((entry, index) => {
    const position = sortedPrices.indexOf(entry.price);
    rankOf.set(index, sortedPrices.length > 1 ? position / (sortedPrices.length - 1) : 0.5);
  });

  const statIds = new Set();
  for (const entry of entries) for (const id of entry.ids) statIds.add(id);

  const weights = new Map();
  const stats = new Map();
  for (const id of statIds) {
    const withPrices = [];
    const withoutPrices = [];
    const percentiles = [];
    entries.forEach((entry, index) => {
      if (entry.ids.has(id)) {
        withPrices.push(entry.price);
        percentiles.push(rankOf.get(index));
      } else {
        withoutPrices.push(entry.price);
      }
    });

    const medianWith = median(withPrices);
    const medianWithout = median(withoutPrices);
    let weight;
    let method;
    if (withPrices.length >= MIN_GROUP && withoutPrices.length >= MIN_GROUP && medianWithout > 0) {
      const lift = medianWith / medianWithout;
      weight = clamp(lift, 0.5, 3);
      method = 'lift';
    } else if (percentiles.length >= 3) {
      const averagePercentile = percentiles.reduce((sum, value) => sum + value, 0) / percentiles.length;
      weight = clamp(0.6 + 1.4 * averagePercentile, 0.5, 3);
      method = 'percentile';
    } else {
      continue;
    }

    weights.set(id, Number(weight.toFixed(2)));
    stats.set(id, {
      count: withPrices.length,
      medianWith: Number(medianWith.toFixed(2)),
      medianWithout: Number(medianWithout.toFixed(2)),
      lift: medianWithout > 0 ? Number((medianWith / medianWithout).toFixed(2)) : null,
      method
    });
  }

  return { weights, stats, sampleSize: priced.length, overallMedian: Number(overallMedian.toFixed(2)), method: 'lift' };
}

/** Top price-driving stats, for explaining the estimate. */
export function topDrivers(value, catalog, limit = 8) {
  if (!value?.weights?.size) return [];
  return [...value.weights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, weight]) => {
      const stat = value.stats.get(id) || {};
      return {
        id,
        text: catalog?.index?.statById?.get(id)?.text || id.replace(/^notable:/, ''),
        weight,
        listings: stat.count ?? 0,
        lift: stat.lift ?? null,
        medianWith: stat.medianWith ?? null,
        method: stat.method ?? null
      };
    });
}
