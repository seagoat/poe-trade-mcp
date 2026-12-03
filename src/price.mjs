// "询价" (price check): item text -> comparable listings -> price summary.
//
// The strategy is a small degradation ladder: search with every recognised mod
// first, then with the most significant ones, then by base type alone. The
// first tier that returns enough comparable listings wins, so an unusual item
// still produces an answer instead of an empty result.
import { parseItemText, resolveBaseType } from './item.mjs';
import { resolveStat } from './stats.mjs';
import { firstNumber } from './util.mjs';
import { compactResult, summarizePrices } from './listings.mjs';
import { buildQuery } from './query.mjs';

const MAX_STATS_TIER1 = 4;
const MAX_STATS_TIER2 = 3;

function dedupeStats(stats) {
  const seen = new Map();
  for (const stat of stats) {
    if (!seen.has(stat.id) || (seen.get(stat.id).score || 0) < (stat.score || 0)) seen.set(stat.id, stat);
  }
  return [...seen.values()];
}

function bracket(value, ratio) {
  const delta = Math.abs(value) * ratio;
  return { min: Math.floor(value - delta), max: Math.ceil(value + delta) };
}

function statFilterFrom(stat, ratio) {
  if (stat.value === null || stat.value === undefined || !Number.isFinite(stat.value)) {
    return { id: stat.id };
  }
  if (stat.value === 0) return { id: stat.id };
  const range = bracket(stat.value, ratio);
  return { id: stat.id, min: range.min, max: range.max };
}

export function buildPriceTiers({ parsed, baseType, stats }) {
  const rarity = parsed.rarityCode;
  const useName = rarity === 'unique' && parsed.name && parsed.name !== baseType;
  const base = { status: 'securable' };
  if (useName) base.name = parsed.name;
  if (baseType) base.type = baseType;
  if (rarity === 'unique') base.rarity = 'unique';
  else if (rarity === 'rare') base.rarity = 'rare';
  else if (rarity === 'magic') base.rarity = 'magic';
  if (parsed.links && parsed.links >= 5) base.links = parsed.links;

  const tiers = [];
  if (stats.length) {
    tiers.push({
      label: `精确匹配 ${Math.min(stats.length, MAX_STATS_TIER1)} 条词缀（±10%）`,
      input: { ...base, stats: stats.slice(0, MAX_STATS_TIER1).map((s) => statFilterFrom(s, 0.1)) }
    });
  }
  if (stats.length > MAX_STATS_TIER2) {
    tiers.push({
      label: `主要匹配 ${MAX_STATS_TIER2} 条词缀（±25%）`,
      input: { ...base, stats: stats.slice(0, MAX_STATS_TIER2).map((s) => statFilterFrom(s, 0.25)) }
    });
  }
  if (stats.length) {
    tiers.push({
      label: '仅按基底/稀有度匹配（无词缀）',
      input: { ...base }
    });
  }
  if (!tiers.length) tiers.push({ label: '仅按基底/稀有度匹配', input: { ...base } });
  // Last resort: the CN realm's "securable" only covers buyout listings, so an
  // item that is only ever listed for negotiation still deserves an answer.
  tiers.push({ label: '放宽到全部挂单（含离线/议价）', input: { ...base, status: 'any' } });
  return tiers;
}

function matchStats(catalog, parsed) {
  const matched = [];
  const unresolved = [];
  for (const mod of parsed.mods) {
    const resolved = resolveStat(catalog, mod.cleaned);
    if (!resolved || resolved.score < 0.88) {
      unresolved.push(mod.cleaned);
      continue;
    }
    matched.push({
      id: resolved.id,
      text: resolved.text,
      type: resolved.type,
      score: resolved.score,
      value: firstNumber(mod.cleaned),
      raw: mod.cleaned
    });
  }
  return { matched: dedupeStats(matched), unresolved };
}

async function runTier(client, league, input, ctx) {
  const { query } = buildQuery(input, ctx);
  const payload = await client.search(league, { query, sort: { price: 'asc' } });
  return { query, payload, total: payload?.total ?? 0, ids: payload?.result || [], id: payload?.id };
}

export async function priceCheck({ client, catalog, league, itemText, options = {} }) {
  const parsed = parseItemText(itemText);
  if (!parsed) throw new Error('输入不像是物品文本：需要包含“物品类别:”或“稀有度:”行（游戏内 Ctrl+C 复制物品）');
  const baseType = resolveBaseType(catalog, parsed);
  const { matched, unresolved } = matchStats(catalog, parsed);
  const stats = matched
    .filter((s) => Number.isFinite(s.value) && s.value !== 0)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  const tiers = buildPriceTiers({ parsed, baseType, stats });

  const minMatches = options.minMatches ?? 3;
  const maxListings = Math.min(options.maxListings ?? 20, 40);
  const attempted = [];
  let chosen = null;

  for (const tier of tiers) {
    const result = await runTier(client, league, tier.input, {
      resolveStat: (text) => resolveStat(catalog, text)
    });
    attempted.push({ tier: tier.label, total: result.total });
    if (result.total >= minMatches) {
      chosen = { tier, ...result };
      break;
    }
    if (!chosen && result.total > 0) chosen = { tier, ...result };
  }

  if (!chosen) {
    return {
      item: describeItem(parsed, baseType),
      matchedStats: matched.map(publicStat),
      unresolvedMods: unresolved,
      attempted,
      prices: [],
      samples: [],
      note: '没有找到任何挂单；可能是冷门物品、赛季不对，或词缀匹配过严。'
    };
  }

  const ids = chosen.ids.slice(0, maxListings);
  const details = [];
  for (let i = 0; i < ids.length; i += 10) {
    const batch = ids.slice(i, i + 10);
    const payload = await client.fetch(batch, chosen.id);
    details.push(...(payload?.result || []));
  }

  const priced = details.filter((entry) => entry?.listing?.price?.amount);
  const prices = summarizePrices(priced, { catalog });
  const samples = details.slice(0, options.sampleSize ?? 5).map((entry) => compactResult(entry, { catalog }));

  return {
    item: describeItem(parsed, baseType),
    matchedStats: matched.map(publicStat),
    unresolvedMods: unresolved,
    attempted,
    queryTier: chosen.tier.label,
    queryId: chosen.id,
    total: chosen.total,
    fetched: details.length,
    priced: priced.length,
    prices,
    samples,
    ...(prices.length ? {} : { note: '挂单没有标价（可能是“议价”），参考 samples 里的卖家。' })
  };
}

function publicStat(stat) {
  const out = { id: stat.id, text: stat.text, type: stat.type };
  if (stat.value !== null && stat.value !== undefined) out.value = stat.value;
  return out;
}

function describeItem(parsed, baseType) {
  return {
    name: parsed.name,
    baseType: baseType || parsed.baseType,
    rarity: parsed.rarityCode,
    itemClass: parsed.itemClass,
    itemLevel: parsed.itemLevel,
    quality: parsed.quality,
    links: parsed.links,
    sockets: parsed.sockets,
    corrupted: parsed.corrupted || undefined,
    identified: parsed.identified === false ? false : undefined,
    modCount: parsed.mods.length
  };
}
