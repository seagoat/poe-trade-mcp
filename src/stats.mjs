// Stat resolution: turn Chinese (or English) mod text into trade stat ids.
import { normalizeStatText, similarity } from './util.mjs';

const TYPE_PRIORITY = [
  'explicit',
  'pseudo',
  'implicit',
  'crafted',
  'fractured',
  'enchant',
  'scourge',
  'imbued',
  'veiled',
  'delve',
  'crucible',
  'sanctum',
  'ultimatum',
  'mercenary'
];

function priority(type) {
  const index = TYPE_PRIORITY.indexOf(type);
  return index === -1 ? TYPE_PRIORITY.length : index;
}

function characterSet(text) {
  return new Set([...text]);
}

function overlapScore(querySet, text) {
  if (!querySet.size) return 0;
  let shared = 0;
  for (const ch of characterSet(text)) if (querySet.has(ch)) shared += 1;
  return shared / querySet.size;
}

function pickBest(entries) {
  return [...entries].sort((a, b) => priority(a.type) - priority(b.type) || (b.text?.length || 0) - (a.text?.length || 0));
}

/**
 * Resolve free text to the most likely stat id.
 * Returns { id, text, type, score, alternatives } or null.
 */
export function resolveStat(catalog, text, { type } = {}) {
  const index = catalog?.index;
  if (!index) return null;
  const norm = normalizeStatText(text);
  if (!norm) return null;

  const exact = index.statByNorm.get(norm);
  if (exact?.length) {
    const filtered = type ? exact.filter((e) => e.type === type) : exact;
    const pool = filtered.length ? filtered : exact;
    const best = pickBest(pool)[0];
    return {
      id: best.id,
      text: best.text,
      type: best.type,
      group: best.group,
      score: 1,
      alternatives: pool
        .filter((e) => e.id !== best.id)
        .slice(0, 8)
        .map((e) => ({ id: e.id, text: e.text, type: e.type }))
    };
  }

  const matches = searchStats(catalog, text, { limit: 8, type });
  if (!matches.length) return null;
  const [best, ...rest] = matches;
  return {
    id: best.id,
    text: best.text,
    type: best.type,
    group: best.group,
    score: best.score,
    alternatives: rest.map((m) => ({ id: m.id, text: m.text, type: m.type }))
  };
}

/**
 * Rank catalog stats against free text. Exact normalized matches score 1;
 * otherwise characters overlap first, then sequence similarity.
 */
export function searchStats(catalog, text, { limit = 10, type, minScore = 0.45 } = {}) {
  const index = catalog?.index;
  if (!index) return [];
  const norm = normalizeStatText(text);
  if (!norm) return [];
  const querySet = characterSet(norm);
  const results = [];

  for (const entry of index.statsEntries) {
    if (type && entry.type !== type) continue;
    if (entry.norm === norm) {
      results.push({ ...entry, score: 1 });
      continue;
    }
    if (Math.abs(entry.norm.length - norm.length) > Math.max(8, norm.length)) continue;
    const overlap = overlapScore(querySet, entry.norm);
    if (overlap < 0.7) continue;
    const score = similarity(norm, entry.norm) * 0.6 + overlap * 0.4;
    if (score >= minScore) results.push({ ...entry, score: Number(score.toFixed(3)) });
  }

  results.sort((a, b) => b.score - a.score || priority(a.type) - priority(b.type));
  return results.slice(0, limit).map((entry) => ({
    id: entry.id,
    text: entry.text,
    type: entry.type,
    group: entry.groupLabel,
    score: entry.score,
    options: entry.options
  }));
}

/** Look up item base types / categories by Chinese text. */
export function searchItems(catalog, text, { limit = 10, group } = {}) {
  const index = catalog?.index;
  if (!index) return [];
  const needle = String(text || '').trim();
  if (!needle) return [];
  const scores = new Map();
  const bump = (record, score) => {
    const key = `${record.type}|${record.group}`;
    const existing = scores.get(key);
    if (!existing || existing.score < score) scores.set(key, { ...record, score });
  };

  for (const record of index.itemTypes) {
    if (group && record.group !== group) continue;
    if (record.type === needle) bump(record, 1);
    else if (record.type.includes(needle) || needle.includes(record.type)) bump(record, 0.8);
  }

  // Categories and unique-ish entries from the filter definitions are useful too.
  const categoryGroup = index.filterGroups.get('type_filters')?.filters?.get('category');
  if (!group || group === 'category') {
    for (const option of categoryGroup?.options || []) {
      if (!option.id) continue;
      const label = String(option.text || '');
      if (label === needle) bump({ type: option.id, group: 'category', groupLabel: '物品类型' }, 1);
      else if (label.includes(needle) || needle.includes(label)) bump({ type: option.id, group: 'category', groupLabel: '物品类型' }, 0.75);
    }
  }

  return [...scores.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Currency / fragment entries from the static data (prices are quoted in these). */
export function searchCurrency(catalog, text, { limit = 10 } = {}) {
  const index = catalog?.index;
  if (!index) return [];
  const needle = String(text || '').trim();
  if (!needle) return [];
  const results = [];
  for (const entry of index.staticEntries) {
    if (!entry.text) continue;
    if (entry.text === needle) results.push({ ...entry, score: 1 });
    else if (entry.text.includes(needle) || needle.includes(entry.text)) results.push({ ...entry, score: 0.8 });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}
