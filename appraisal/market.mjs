// Targeted market queries.
//
// The base pool (80 listings) is enough to learn which mods matter, but far too
// small to hold a real price distribution for a 7-mod rare. This module spends a
// few requests to ask the market itself: "sell me everything with these mods,
// cheapest first" — which is exactly the depth the floor needs.
const TAKE_PER_QUERY = 30;

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * One market query for a mod set.
 *
 * @param {object} options
 * @param {Array<{id:string, value?:object}>} options.stats mod filters ({id, value})
 * @param {number} [options.take=30] listings to fetch
 * @returns {Promise<{total:number, entries:Array, queryId:string, query:object}>}
 */
export async function queryMarket({
  client,
  catalog,
  league,
  base,
  rarity = 'rare',
  stats = [],
  name,
  currency = 'chaos',
  take = TAKE_PER_QUERY
} = {}) {
  const query = {
    status: { option: 'securable' },
    ...(name ? { name } : {}),
    ...(base ? { type: base } : {}),
    stats: stats.length ? [{ type: 'and', filters: stats }] : [],
    filters: {
      // Gems, cards and viscera are not rares: they must not carry a rarity filter.
      ...(rarity ? { type_filters: { filters: { rarity: { option: rarity } } } } : {}),
      trade_filters: { filters: { price: { option: currency } } }
    }
  };

  const payload = await client.search(league, { query, sort: { price: 'asc' } });
  const ids = (payload.result || []).slice(0, take);
  const entries = [];
  if (ids.length) {
    const { apiItemMods } = await import('./mods.mjs');
    for (const batch of chunk(ids, 10)) {
      const fetched = await client.fetch(batch, payload.id);
      for (const result of fetched?.result || []) {
        const item = result.item || {};
        entries.push({
          id: result.id,
          name: item.name || null,
          ilvl: item.ilvl ?? null,
          price: result.listing?.price?.amount
            ? { amount: result.listing.price.amount, currency: result.listing.price.currency }
            : null,
          seller: result.listing?.account?.name || null,
          indexed: result.listing?.indexed || null,
          mods: apiItemMods(item, catalog)
        });
      }
    }
  }

  return { total: payload.total ?? 0, entries, queryId: payload.id, query };
}

/**
 * Query "items matching at least N of these mods".
 *
 * This avoids having to pick exactly which three mods drive the price: the
 * comparable set is defined by overlap, which is how a person thinks ("find me
 * rings with life AND chaos res, and something else").
 */
export async function queryMarketByOverlap({
  client,
  catalog,
  league,
  base,
  rarity = 'rare',
  mods = [],
  minMatches = 2,
  currency = 'chaos',
  take = 30
} = {}) {
  const ids = mods.map((mod) => (typeof mod === 'string' ? mod : mod.id)).filter(Boolean);
  if (!ids.length) return { total: 0, entries: [], queryId: null, query: null };

  const query = {
    status: { option: 'securable' },
    ...(base ? { type: base } : {}),
    stats: [{ type: 'count', value: { min: minMatches }, filters: ids.map((id) => ({ id })) }],
    filters: {
      type_filters: { filters: { rarity: { option: rarity } } },
      trade_filters: { filters: { price: { option: currency } } }
    }
  };

  const payload = await client.search(league, { query, sort: { price: 'asc' } });
  const resultIds = (payload.result || []).slice(0, take);
  const entries = [];
  if (resultIds.length) {
    const { apiItemMods } = await import('./mods.mjs');
    const wanted = new Set(ids);
    for (const batch of chunk(resultIds, 10)) {
      const fetched = await client.fetch(batch, payload.id);
      for (const result of fetched?.result || []) {
        const item = result.item || {};
        const itemMods = apiItemMods(item, catalog);
        const present = new Set(itemMods.map((mod) => mod.id).filter((id) => wanted.has(id)));
        entries.push({
          id: result.id,
          name: item.name || null,
          ilvl: item.ilvl ?? null,
          price: result.listing?.price?.amount
            ? { amount: result.listing.price.amount, currency: result.listing.price.currency }
            : null,
          seller: result.listing?.account?.name || null,
          indexed: result.listing?.indexed || null,
          mods: itemMods,
          overlap: present.size
        });
      }
    }
  }

  return { total: payload.total ?? 0, entries, queryId: payload.id, query };
}

/**
 * Query with the strongest mods first; drop the weakest one until the market has
 * enough listings to read a price level off.
 *
 * @param {Array<{id:string,text:string,score:number}>} candidates ordered by score
 */
export async function queryMarketWithDegradation(options, { candidates, depth = 3, acceptAt = 10, attempts = 3 } = {}) {
  const tried = [];
  let selection = candidates.filter((mod) => mod.id).slice(0, Math.max(1, attempts));
  let last = null;

  while (selection.length) {
    const stats = selection.map((mod) => ({ id: mod.id }));
    const result = await queryMarket({ ...options, stats });
    last = { ...result, stats, selection };
    tried.push({ mods: selection.map((mod) => mod.text || mod.id), total: result.total });
    if (result.total >= acceptAt) break;
    if (selection.length === 1) break;
    selection = selection.slice(0, -1);
  }

  return { ...last, tried, accepted: (last?.total ?? 0) >= depth };
}
