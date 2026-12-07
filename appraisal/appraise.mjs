// Appraisal: decide which of your item's mods the market actually pays for,
// then read the price off the lowest *dense* price level.
//
// The two ideas that matter:
//  * "effective mods" are discovered, not assumed: start from the base+rarity
//    pool and add mods in value order until the comparable set drops below the
//    depth threshold. The last group that still has depth is the one that
//    defines the market for this item.
//  * the estimate is the lowest price with depth, not the median. Median
//    describes asking prices; the dense floor describes what actually sells.
import { loadConfig } from '../src/config.mjs';
import { ensureCatalog } from '../src/catalog.mjs';
import { getClient } from '../src/http.mjs';
import { loadItems, findItem, resolveTradeType, itemKindOf } from './source.mjs';import { localItemMods, statLabel, unresolvedMods, DOMAIN_WEIGHTS } from './mods.mjs';
import { modDiff } from './similarity.mjs';
import { buildPool } from './pool.mjs';
import { computeModValues, topDrivers } from './value.mjs';
import { byCurrency, depthFloor, classificationLabel, DEFAULT_DEPTH } from './estimate.mjs';
import { loadCurrency, resolveCurrency, parentHint, publicRow, formatChaos } from './currency.mjs';
import { queryMarketWithDegradation, queryMarket, queryMarketByOverlap } from './market.mjs';
import { resolveStat } from '../src/stats.mjs';
import { probeMods, rankByProbe } from './probe.mjs';

function modWeight(mod, statWeights) {
  return (DOMAIN_WEIGHTS[mod.domain] ?? 1) * (statWeights?.get(mod.id) ?? 1);
}

/**
 * Which stats act as a *variant selector* rather than a presence flag.
 *
 * A cluster jewel's "增加 12 个天赋技能" or a unique's roll has a small set of
 * possible values in the pool; those must match by value, otherwise the pool
 * silently mixes 8/9/10/12-passive bases. A stat with many distinct values
 * ("+112 最大生命") is continuous and is matched by presence only.
 */
const MAX_VARIANT_VALUES = 8;

export function variantStats(items) {
  const seen = new Map();
  const freq = new Map();
  for (const entry of items) {
    for (const mod of entry.mods) {
      if (!mod.id || mod.value === null || mod.value === undefined) continue;
      if (!seen.has(mod.id)) seen.set(mod.id, new Set());
      seen.get(mod.id).add(mod.value);
      freq.set(mod.id, (freq.get(mod.id) || 0) + 1);
    }
  }
  // A variant selector has to be a mod that most listings carry with a few
  // discrete values (roll ranges, passive counts). A rare mod that happens to
  // appear twice with two values is noise, not a variant.
  const minShare = Math.max(3, Math.ceil(items.length * 0.2));
  const variants = new Set();
  for (const [id, values] of seen) {
    if ((freq.get(id) || 0) < minShare) continue;
    if (values.size >= 2 && values.size <= MAX_VARIANT_VALUES) variants.add(id);
  }
  return variants;
}

function valueOf(entry, id) {
  const mod = entry.mods.find((candidate) => candidate.id === id);
  return mod?.value ?? null;
}

/**
 * Grow a group by adding mods, keeping every addition that still leaves at
 * least `minCount` listings. A mod that fails is skipped rather than stopping
 * the loop: mods are ordered by market value, not by selectivity, so a rare
 * notable failing first does not mean nothing else fits.
 */
function growGroup(items, ordered, matches, minCount, initial = []) {
  let selected = [...initial];
  let entries = items.filter((entry) => matches(entry, selected));
  if (entries.length < minCount) {
    selected = [];
    entries = items;
  }
  for (const mod of ordered) {
    if (selected.includes(mod.id)) continue;
    const next = [...selected, mod.id];
    const filtered = items.filter((entry) => matches(entry, next));
    if (filtered.length >= minCount) {
      selected = next;
      entries = filtered;
    }
  }
  return { selected, entries };
}

/**
 * Variant stats (passive count, discrete rolls) are applied first and by value;
 * the rest are added by market value. Two groups come out of this:
 *  * `specific` — the most specific combination that still has ≥1 listing,
 *  * `loose`    — the most specific combination that still has ≥depth listings.
 * When they differ, the item's exact combination has no market depth and the
 * loose price is only the price of "anything on this base".
 */
function effectiveGroups(items, targetMods, statWeights, depth) {
  const variants = variantStats(items);
  // A mod that nearly every listing has (a base implicit, a common suffix) cannot
  // discriminate: rank by market value *and* by how rare it is in this pool.
  const frequency = new Map();
  for (const entry of items) {
    for (const id of entry.modIds) frequency.set(id, (frequency.get(id) || 0) + 1);
  }
  const unique = [...new Set(targetMods.filter((mod) => mod.id).map((mod) => mod.id))];
  const ordered = unique.map((id) => {
    const mod = targetMods.find((candidate) => candidate.id === id);
    const weight = Number(modWeight(mod, statWeights).toFixed(2));
    // Only exclude mods that literally cannot discriminate (≥90% of the pool has
    // them, e.g. a base implicit). Common-but-valuable mods (life) stay at full weight.
    const share = (frequency.get(id) || 0) / Math.max(items.length, 1);
    const gate = share >= 0.9 ? 0.15 : 1;
    return {
      id,
      text: mod?.text || id,
      domain: mod?.domain || 'explicit',
      value: mod?.value ?? null,
      share: Number(share.toFixed(2)),
      weight,
      score: Number((weight * gate).toFixed(3))
    };
  });
  ordered.sort((a, b) => b.score - a.score);

  const matches = (entry, ids) =>
    ids.every((id) => {
      if (!entry.modIds.has(id)) return false;
      if (!variants.has(id)) return true;
      const wanted = ordered.find((mod) => mod.id === id)?.value;
      if (wanted === null || wanted === undefined) return true;
      return valueOf(entry, id) === wanted;
    });

  // Variant selectors (e.g. 12 passives) define the base identity: apply first.
  let variantIds = ordered.filter((mod) => variants.has(mod.id) && mod.value !== null).map((mod) => mod.id);
  if (items.filter((entry) => matches(entry, variantIds)).length < 1) variantIds = [];

  const specific = growGroup(items, ordered, matches, 1, variantIds);
  const loose = growGroup(items, ordered, matches, depth, variantIds);
  const describe = (group) => ({
    mods: ordered.filter((mod) => group.selected.includes(mod.id)),
    entries: group.entries,
    ids: group.selected
  });

  return {
    specific: describe(specific),
    loose: describe(loose),
    ordered,
    variants: [...variants]
  };
}

export async function appraise({
  itemKey,
  slot,
  name,
  targetItem,
  mods,
  mode = 'and',
  selection = 'probe',
  deep = false,
  poolSize = 160,
  k = 5,
  depth = DEFAULT_DEPTH,
  currency = 'chaos',
  refresh = false,
  league,
  // Explicit snapshot: without it every call reads the global latest, which is
  // how an alt/old snapshot silently prices the wrong character's items (C-11).
  snapshot,
  onProgress
} = {}) {
  const cfg = loadConfig();
  const catalog = await ensureCatalog(cfg, { game: 'poe1' });
  const client = getClient(cfg, 'poe1');
  const resolvedLeague = await catalog.currentLeague(league);

  const { items, snapshotId, skipped } = loadItems({ snapshotId: snapshot });
  const target = targetItem || findItem(items, { itemKey, slot, name });
  if (!target) throw new Error('找不到目标物品：给 --item <itemKey> / --slot Ring2 / --name 关键词');

  const targetMods = localItemMods(target, catalog);
  const unresolved = unresolvedMods(targetMods);
  // Snapshot typeLines carry variant prefixes ("次级 灵体兜帽") that the trade
  // catalog does not ("灵体兜帽"); the catalog also tells us which pricing path
  // applies (equipment by mods, gems/cards/viscera by type).
  const resolved = resolveTradeType(catalog, target);
  const baseType = resolved.type || target.baseType || target.typeLine;
  if (!baseType) throw new Error('目标物品没有 baseType，无法建池');
  const kind = itemKindOf(target, catalog);

  // Currency is not listed on the trade site: it comes from the poecurrency.top
  // snapshot instead, and the unit price is multiplied by the stack size.
  if (kind === 'currency') {
    // Season matters: the site serves season and permanent from the same
    // endpoint with different prices (神圣石 421c vs 745c on 2026-12-04).
    const table = await loadCurrency({ league: resolvedLeague });
    const { row, suggestions } = resolveCurrency(table, target.typeLine || baseType);
    const unit = row ? publicRow(table, row) : null;
    const parent = row ? null : parentHint(table, target.typeLine || baseType);
    const stackSize = target.stackSize || 1;
    const missNote = parent
      ? `${parent.note}${suggestions.length ? ` 另有相近项：${suggestions.join(' / ')}。` : ''}`
      : `行情表里没有精确匹配「${target.typeLine || baseType}」` +
        (suggestions.length
          ? `；相近的是：${suggestions.join(' / ')}（不是同一个物品，价格可能差很多，请用精确名重查）。`
          : '，也不在采集范围内。');
    return {
      snapshotId,
      league: resolvedLeague,
      kind: 'currency',
      target: {
        itemKey: target.itemKey,
        name: target.name,
        baseType,
        rarity: target.rarity,
        stackSize,
        tab: target.tabName || null
      },
      currency: unit
        ? {
            ...unit,
            source: 'poecurrency.top',
            season: table.season ?? 'current',
            league: table.league ?? null,
            fetchedAt: new Date(table.fetchedAt).toISOString(),
            cached: Boolean(table.cached)
          }
        : null,
      total: unit ? formatChaos(table, unit.chaos * stackSize) : null,
      suggestions: row ? undefined : suggestions,
      parent: parent || undefined,
      note: !row
        ? missNote
        : unit.buy && unit.sell && unit.buy.chaos > unit.sell.chaos * 3
          ? '买一价与卖价差距很大，说明这个通货成交稀疏；按买一价估价会偏高。'
          : '价格来自 poecurrency.top 的国服通货行情（约每小时更新），不是实时成交价。'
    };
  }

  const isUnique = kind === 'unique';
  // Equipment is priced against its own rarity: a magic ring has no "rare" peers.
  const lowerRarity = String(target.rarity || '').toLowerCase();
  const tradeRarity = isUnique ? 'unique' : ['magic', 'normal'].includes(lowerRarity) ? lowerRarity : 'rare';

  // Gems, divination cards, viscera, corpses, charts… have no mod-based market:
  // they are sold by type alone, so price them from a type-only query instead of
  // building an equipment pool (which used to 400 with "Unknown item base type").
  if (kind === 'typed') {
    const rarity = String(target.rarity || '').toLowerCase();
    const rarityFilter = ['normal', 'magic', 'rare', 'unique'].includes(rarity) ? rarity : null;
    const market = await queryMarket({
      client,
      catalog,
      league: resolvedLeague,
      base: baseType,
      rarity: rarityFilter,
      currency,
      stats: []
    });
    const entries = market.entries || [];
    const floor = depthFloor(entries, depth);
    return {
      snapshotId,
      league: resolvedLeague,
      kind: 'typed',
      target: {
        itemKey: target.itemKey,
        name: target.name,
        baseType: target.baseType || target.typeLine,
        rarity: target.rarity,
        // Corpses arrive as rarity "currency" from the API; show what they are.
        rarityLabel: resolved.group === 'corpse' ? '灵柩' : target.rarity,
        ilvl: target.ilvl,
        tab: target.tabName || null
      },
      type: {
        base: baseType,
        group: resolved.group,
        groupLabel: resolved.groupLabel,
        // True when we had to strip a variant prefix ("次级 灵体兜帽" → "灵体兜帽").
        renamed: resolved.type !== (target.baseType || target.typeLine)
      },
      marketQuery: { mode: 'type', total: market.total, mods: [], ids: [], tried: [], accepted: true },
      estimate: {
        ...floor,
        path: 'type',
        matched: market.total,
        label: classificationLabel(floor.classification)
      },
      samples: entries.slice(0, 5).map((entry) => ({
        price: entry.price,
        ilvl: entry.ilvl,
        name: entry.name
      })),
      note:
        floor.classification === 'none'
          ? `市集里查不到「${baseType}」的在售挂单。`
          : `${resolved.group ? `按目录组「${resolved.group}」` : '按类型'}查「${baseType}」：` +
            `${market.total} 条在售，最低密集档 ${floor.price} ${floor.currency}（深度 ${floor.depthCount} 条）。` +
            (resolved.type !== (target.baseType || target.typeLine) ? `基底名已从「${target.baseType || target.typeLine}」校正为「${resolved.type}」。` : '')
    };
  }

  const pool = await buildPool({
    client,
    catalog,
    league: resolvedLeague,
    base: baseType,
    // Uniques pool by name+type, and cover both chaos and divine price tiers:
    // the cheap copies sit in chaos/chrome, the top rolls in divines.
    name: isUnique ? target.name || undefined : undefined,
    rarity: tradeRarity,
    currency: isUnique ? 'both' : currency,
    limit: poolSize,
    refresh,
    onProgress
  });

  const poolItems = pool.items
    .filter((entry) => entry.mods?.length)
    .map((entry) => ({ ...entry, modIds: new Set(entry.mods.map((mod) => mod.id).filter(Boolean)) }));

  const modValue = computeModValues(pool.items);
  // A base whose whole market sits at 1-2 chaos cannot support a meaningful
  // lift: every mod looks the same. Say so instead of inventing precision.
  const chaosPrices = pool.items
    .filter((entry) => entry.price?.currency === 'chaos' && entry.price.amount > 0)
    .map((entry) => entry.price.amount)
    .sort((a, b) => a - b);
  const poolMedian = chaosPrices.length
    ? chaosPrices.length % 2
      ? chaosPrices[(chaosPrices.length - 1) / 2]
      : (chaosPrices[chaosPrices.length / 2 - 1] + chaosPrices[chaosPrices.length / 2]) / 2
    : null;
  const junkTier = poolMedian !== null && poolMedian <= 5;
  const groups = effectiveGroups(poolItems, targetMods, modValue.weights, depth);

  // Two pricing paths:
  //  * variant mods (unique rolls, cluster passives) → the exact variant group;
  //    every listing shares the mod set, so similarity cannot separate them.
  //  * plain rares → the most similar N listings, because an 80-item pool is far
  //    too thin for exact mod-set intersections on 7-mod items.
  // The variant path only makes sense when listings are otherwise identical:
  // uniques (same mod set, different rolls) and cluster jewels (same mod set,
  // different passive count/notables). On a rare, a discrete roll is just a
  // roll — comparing by exact value would isolate a handful of items.
  const hasVariant =
    isUnique ||
    /星团珠宝/.test(baseType) ||
    groups.specific.mods.some((mod) => groups.variants.includes(mod.id) && mod.domain === 'enchant');

  // Plain rares: ask the market directly. The pool is used to rank the mods, but
  // the price distribution must come from the market (80 samples cannot hold a
  // floor for a 7-mod item).
  let priceEntries;
  let marketInfo = null;
  if (hasVariant) {
    priceEntries = groups.specific.entries;
  } else if (mods?.length) {
    // Caller pinned the comparable set (stat id or Chinese mod text). Resolve
    // against the item's own mods first: a global lookup for "混沌抗性" happily
    // returns "混沌抗性归零", which is a different stat.
    const pinned = mods
      .map((entry) => {
        if (catalog.index?.statById?.has(entry)) return { id: entry, text: statLabel(catalog, entry) };
        const own = targetMods.find(
          (mod) => mod.text && (mod.text.includes(entry) || entry.includes(mod.text))
        );
        if (own?.id) return { id: own.id, text: own.text };
        const resolved = resolveStat(catalog, entry);
        return resolved ? { id: resolved.id, text: resolved.text } : null;
      })
      .filter(Boolean);
    const market = await queryMarket({
      client,
      catalog,
      league: resolvedLeague,
      base: baseType,
      rarity: tradeRarity,
      currency,
      stats: pinned.map((mod) => ({ id: mod.id }))
    });
    priceEntries = market.entries || [];
    marketInfo = {
      total: market.total,
      mods: pinned.map((mod) => mod.text),
      ids: pinned.map((mod) => mod.id),
      tried: [],
      accepted: true,
      pinned: true
    };
  } else if (mode === 'overlap') {
    // "At least N of these mods" — broad, good for a quick scan, but it lets in
    // items that share two cheap mods, so the floor is optimistic-low.
    const topMods = groups.ordered.slice(0, 6);
    const overlap = await queryMarketByOverlap({
      client,
      catalog,
      league: resolvedLeague,
      base: baseType,
      rarity: tradeRarity,
      mods: topMods,
      minMatches: 2,
      currency
    });
    priceEntries = overlap.entries || [];
    marketInfo = {
      mode: 'overlap',
      minMatches: 2,
      total: overlap.total,
      mods: topMods.map((mod) => mod.text),
      ids: topMods.map((mod) => mod.id),
      overlap: (overlap.entries || []).reduce((acc, entry) => {
        acc[entry.overlap] = (acc[entry.overlap] || 0) + 1;
        return acc;
      }, {}),
      tried: [],
      accepted: true
    };
  } else {
    // Default: add the strongest mods one by one, drop the weakest when the
    // market gets too thin. This is the "narrow it down step by step" loop.
    //
    // Which mods are "strongest" comes from a per-mod probe when `selection`
    // is "probe" (default): a mod with a big sample and a steep roll/price
    // curve defines the tier; a flat one only narrows. The older lift-only
    // ranking stays available with selection:"lift".
    let candidates = groups.ordered;
    let probeInfo = null;
    if (selection === 'probe') {
      const toProbe = groups.ordered.filter((mod) => mod.id).slice(0, 4);
      if (toProbe.length) {
        const probes = await probeMods({
          client,
          catalog,
          league: resolvedLeague,
          base: baseType,
          mods: toProbe,
          currency,
          deep
        });
        const ranked = rankByProbe(probes).filter((probe) => probe.verdict !== 'scarce');
        // 2 value-driven mods define the price tier; 1 threshold mod keeps the
        // comparison realistic (buyers still require life/resists), but only
        // narrows the set. Thin mods are a last resort.
        const valueMods = ranked.filter((probe) => probe.verdict === 'demand+value').slice(0, 2);
        const gateMods = ranked
          .filter((probe) => probe.verdict === 'demand-flat')
          .sort((a, b) => (b.total ?? 0) - (a.total ?? 0))
          .slice(0, 1);
        const thinMods = ranked.filter((probe) => probe.verdict === 'thin').slice(0, 1);
        const chosen = [...valueMods, ...gateMods];
        if (!chosen.length) chosen.push(...(thinMods.length ? thinMods : ranked.slice(0, 1)));
        const chosenIds = new Set(chosen.map((probe) => probe.id));
        candidates = chosen
          .map((probe) => groups.ordered.find((mod) => mod.id === probe.id))
          .filter(Boolean);
        probeInfo = probes.map((probe) => ({
          id: probe.id,
          text: probe.text,
          total: probe.total,
          correlation: probe.correlation,
          verdict: probe.verdict
        }));
        if (!candidates.length) {
          // Nothing in the item is worth comparing on: quote the base.
          const baseOnly = await queryMarket({
            client,
            catalog,
            league: resolvedLeague,
            base: baseType,
            rarity: tradeRarity,
            currency,
            stats: []
          });
          priceEntries = baseOnly.entries || [];
          marketInfo = { mode: 'base', total: baseOnly.total, mods: [], ids: [], tried: [], accepted: true, probes: probeInfo };
        }
      }
    }

    const driversOnly = candidates.filter((mod) => mod.weight >= 1 || selection === 'probe');
    if (!marketInfo && !driversOnly.length) {
      const baseOnly = await queryMarket({
        client,
        catalog,
        league: resolvedLeague,
        base: baseType,
        rarity: tradeRarity,
        currency,
        stats: []
      });
      priceEntries = baseOnly.entries || [];
      marketInfo = { mode: 'base', total: baseOnly.total, mods: [], ids: [], tried: [], accepted: true, probes: probeInfo };
    } else if (!marketInfo) {
      const market = await queryMarketWithDegradation(
        { client, catalog, league: resolvedLeague, base: baseType, rarity: tradeRarity, currency },
        { candidates: driversOnly, depth, acceptAt: 10 }
      );
      if ((market.total ?? 0) >= depth) {
        priceEntries = market.entries || [];
        marketInfo = {
          mode: 'and',
          total: market.total,
          mods: (market.selection || []).map((mod) => mod.text || mod.id),
          ids: (market.selection || []).map((mod) => mod.id),
          tried: market.tried,
          accepted: market.accepted,
          probes: probeInfo
        };
      } else {
        // Even one driver mod cannot find depth: quote the base instead of a
        // single listing that may be unrelated or a joke price.
        const baseOnly = await queryMarket({
          client,
          catalog,
          league: resolvedLeague,
          base: baseType,
          rarity: tradeRarity,
          currency,
          stats: []
        });
        priceEntries = baseOnly.entries || [];
        marketInfo = {
          mode: 'base',
          total: baseOnly.total,
          mods: [],
          ids: [],
          tried: market.tried,
          accepted: true
        };
      }
    }
  }

  const priceGroup = (entries) => {
    const buckets = byCurrency(entries);
    const primary = buckets[0];
    return {
      primary,
      floor: depthFloor(primary?.entries || [], depth),
      others: buckets.slice(1).map((bucket) => ({ currency: bucket.currency, ...depthFloor(bucket.entries, depth) }))
    };
  };

  const specific = priceGroup(priceEntries);
  const loose = priceGroup(groups.loose.entries);
  const estimate = {
    ...specific.floor,
    path: hasVariant ? 'variant' : 'market',
    // How many listings matched the filter (the fetched sample is smaller).
    matched: marketInfo ? marketInfo.total : specific.floor.samples,
    otherCurrencies: specific.others,
    // When the exact combination has no depth, the loose floor is context only.
    looseFloor:
      groups.loose.mods.length !== groups.specific.mods.length && loose.floor.classification === 'depth'
        ? { price: loose.floor.price, currency: loose.floor.currency, mods: groups.loose.mods }
        : null
  };

  const label = (id) => statLabel(catalog, id);
  const usedMods = marketInfo
    ? groups.ordered.filter((mod) => marketInfo.ids.includes(mod.id))
    : groups.specific.mods;
  const comparable = (specific.primary?.entries || [])
    .slice()
    .sort((a, b) => a.price.amount - b.price.amount)
    .slice(0, k)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      ilvl: entry.ilvl,
      price: entry.price,
      indexed: entry.indexed,
      seller: entry.seller,
      diff: modDiff(targetMods, entry.mods, label)
    }));

  return {
    snapshotId,
    league: resolvedLeague,
    target: {
      itemKey: target.itemKey,
      name: target.name,
      baseType,
      rarity: target.rarity,
      ilvl: target.ilvl,
      corrupted: target.corrupted || undefined,
      slot: target.slot || target.inventoryId || undefined,
      modCount: targetMods.length
    },
    mods: {
      resolved: targetMods.filter((mod) => mod.id).map((mod) => ({ id: mod.id, domain: mod.domain, text: mod.text, value: mod.value })),
      unresolved
    },
    effective: {
      mods: usedMods,
      baseOnly: usedMods.length === 0,
      candidates: groups.ordered,
      poolMatches: marketInfo ? marketInfo.total : groups.specific.entries.length,
      looseMatches: groups.loose.entries.length,
      looseMods: groups.loose.mods,
      depth
    },
    pool: {
      base: baseType,
      total: pool.total,
      count: pool.count,
      cached: Boolean(pool.cached),
      fetchedAt: new Date(pool.fetchedAt).toISOString(),
      currency: pool.currency,
      medianChaos: poolMedian === null ? null : Number(poolMedian.toFixed(2)),
      junkTier
    },
    estimate: {
      ...estimate,
      label: classificationLabel(estimate.classification)
    },
    marketQuery: marketInfo,
    comparable,
    drivers: topDrivers(modValue, catalog, 8),
    note: junkTier
      ? `这个基底整体很便宜（池内中位 ${poolMedian.toFixed(1)} 混沌石），词缀差异对价格几乎没有区分度，估价只当参考。`
      : marketInfo?.mode === 'base'
        ? '这件物品没有市场上抬价的关键词缀（每条词缀的 lift 都 < 1），只能按同类基底的最低价参考。'
        : buildNote(estimate, groups, usedMods)
  };
}

function buildNote(estimate, groups, usedMods = groups.specific.mods) {
  if (estimate.classification === 'none') return '池内没有带价挂单，无法估价。';
  const specific = usedMods.length;
  const mods = specific ? `精确组合（${specific} 条词缀）` : '只用了基底';
  const looseHint = estimate.looseFloor
    ? ` 不限定最后几条词缀时，市场最低密集档是 ${estimate.looseFloor.price} ${estimate.looseFloor.currency}。`
    : '';

  // Listing age decides whether the floor is "the market" or "an unsold ask".
  const fresh = estimate.freshness;
  let ageHint = '';
  if (fresh?.known) {
    if (fresh.staleCluster) {
      const days = (fresh.medianAgeHours / 24).toFixed(1);
      ageHint =
        ` 这一档挂了 ${days} 天没成交（${fresh.staleCount}/${fresh.known} 条超过 3 天）——` +
        '同样的东西买家只会照最便宜的买，所以这个价是**上限**；想卖掉只能挂得比它更低。' +
        (estimate.freshAbove
          ? ` 近 24h 有要价 ${estimate.freshAbove.price} ${estimate.freshAbove.currency} 的新挂单，但高于这一档——那是卖不掉的报价，不构成更高成交价。`
          : ' 近 24h 没有更新的挂单：既没有更低的下行确认，也没有成交迹象，说明目前没需求。');
    } else if (fresh.freshCount >= 3) {
      ageHint = ` 近 24 小时有 ${fresh.freshCount} 条同档挂单，价格仍在新鲜流动。`;
    }
  }

  if (estimate.classification === 'scarce') {
    return `${mods} 只匹配到 1 条挂单：没有市场深度，这条只能当报价参考，不代表能卖掉。${looseHint}${ageHint}`;
  }
  if (estimate.classification === 'thin') {
    return `${mods} 匹配到 ${estimate.matched ?? estimate.samples} 条挂单，不足 ${groups.loose.depth ?? 3} 条的深度门槛：给区间，别当准价。${looseHint}${ageHint}`;
  }
  return `${mods} 匹配到 ${estimate.matched ?? estimate.samples} 条挂单，最低密集档 ${estimate.price} ${estimate.currency}（深度 ${estimate.depthCount} 条）。${ageHint}`;
}
