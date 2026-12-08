// Currency prices from poecurrency.top (国服通货行情库).
//
// The in-game vendor has no web page and the trade site does not list currency,
// so this is a third-party, hourly-ish snapshot rather than a live market. Every
// entry therefore carries its own timestamp and the UI must not pretend it is
// real-time.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { similarity } from '../src/util.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(here, 'cache');
const ENDPOINT = 'https://poecurrency.top/api/summary';
const SEASON_ENDPOINT = 'https://poecurrency.top/api/season_list';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CACHE_SCHEMA = 4;
const SEASON_CACHE_FILE = path.join(CACHE_DIR, 'seasons.json');

/** 1 = PoE1, 2 = PoE2. The API defaults to PoE1 when the param is absent. */
const GAME_VERSIONS = { poe1: 1, poe2: 2 };

export function gameVersion(game = 'poe1') {
  return GAME_VERSIONS[game] ?? GAME_VERSIONS.poe1;
}

/**
 * Base quote currency used by poecurrency.top for each game:
 * - PoE1: Chaos Orb (`c` / 混沌石)
 * - PoE2: Exalted Orb (`e` / 崇高石)
 */
export function baseCurrencyInfo(tableOrVersion = 1) {
  const isPoe2 =
    tableOrVersion === 2 ||
    tableOrVersion === 'poe2' ||
    (typeof tableOrVersion === 'object' &&
      tableOrVersion !== null &&
      (Number(tableOrVersion.version) === 2 ||
        tableOrVersion.game === 'poe2' ||
        tableOrVersion.baseUnit === 'e'));
  if (isPoe2) {
    return {
      unit: 'e',
      code: 'exalted',
      short: 'E',
      nameCn: '崇高石',
      nameEn: 'Exalted Orb'
    };
  }
  return {
    unit: 'c',
    code: 'chaos',
    short: 'C',
    nameCn: '混沌石',
    nameEn: 'Chaos Orb'
  };
}

/**
 * Which dataset to read from the currency site.
 *
 * The site serves the *current* season by default and permanent separately
 * (`season=standard`). Their prices differ a lot — 神圣石 was 421c in season vs
 * 745c in permanent on 2026-12-04 — so the two must never share a cache.
 *
 * @returns {string|null} 'standard', an explicit season id, or null for "current"
 */
export function resolveSeason({ league, season } = {}) {
  if (season) return String(season);
  const name = String(league || '');
  // CN leagues: 永久 / 永久（专家） / 永久（无情）…  Everything else is the season.
  if (/永久|standard/i.test(name)) return 'standard';
  return null;
}

/** Cache is per (game, season): a new season cannot read the old table. */
export function currencyCacheFile(game, season) {
  return path.join(CACHE_DIR, `currency-${game}-${season || 'current'}.json`);
}

function readJson(file, ttlHours) {
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (ttlHours !== undefined) {
      const ageHours = (Date.now() - cached.fetchedAt) / 3600000;
      if (ageHours > ttlHours) return null;
    }
    return cached;
  } catch {
    return null;
  }
}

/** Season ids published by the site (used to validate an explicit season). */
export async function loadSeasons({ refresh = false, ttlHours = 12 } = {}) {
  if (!refresh) {
    const cached = readJson(SEASON_CACHE_FILE, ttlHours);
    if (cached) return { ...cached, cached: true };
  }
  const response = await fetch(SEASON_ENDPOINT, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' }
  });
  if (!response.ok) throw new Error(`poecurrency.top season_list returned HTTP ${response.status}`);
  const body = await response.json();
  const payload = {
    schema: CACHE_SCHEMA,
    fetchedAt: Date.now(),
    poe1: body.poe1 || [],
    poe2: body.poe2 || []
  };
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(SEASON_CACHE_FILE, JSON.stringify(payload));
  return { ...payload, cached: false };
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Newest `YYYY-MM-DD HH:MM:SS` stamp among rows (the site reports CST). */
export function latestStamp(rows) {
  let newest = null;
  for (const row of rows) {
    const stamp = row.updatedAt;
    if (!stamp) continue;
    if (!newest || stamp > newest) newest = stamp;
  }
  return newest;
}

/** Age of a CST "YYYY-MM-DD HH:MM:SS" stamp, in hours. */
export function stampAgeHours(stamp, now = Date.now()) {
  if (!stamp) return null;
  const parsed = Date.parse(`${String(stamp).replace(' ', 'T')}+08:00`);
  if (!Number.isFinite(parsed)) return null;
  return Number(((now - parsed) / 3600000).toFixed(1));
}

/**
 * Flatten the grouped response into one row per currency.
 *
 * `currency_unit` is `c` (chaos, PoE1), `e` (exalted, PoE2), or `d` (divine).
 * Everything is normalised to the game's base unit (`c` for PoE1, `e` for PoE2)
 * so entries can be compared and summed without cross-unit mistakes.
 */
export function normalizeSummary(groups, { version = 1 } = {}) {
  const base = baseCurrencyInfo(version);
  const rows = [];
  for (const group of groups || []) {
    for (const item of group.items || []) {
      rows.push({
        name: item.item_name,
        en: item.engname || null,
        category: group.category_label || null,
        unit: item.currency_unit || base.unit,
        buy: number(item.latest_buy1),
        sell: number(item.latest_sell1),
        buyAvg: number(item.buy_avg),
        sellAvg: number(item.sell_avg),
        updatedAt: item.latest_datetime || null,
        anomaly: item.error === true,
        errorInfo: item.error_info || null
      });
    }
  }

  const divineRow = rows.find((row) => row.name === '神圣石');
  const basePerDivine = divineRow ? (divineRow.unit === 'd' ? 1 : divineRow.buy) : 0;
  for (const row of rows) {
    // Everything ends up denominated in the game's base currency (chaos for PoE1, exalted for PoE2).
    const buyBase = row.unit === 'd' ? row.buy * basePerDivine : row.buy;
    const sellBase = row.unit === 'd' ? row.sell * basePerDivine : row.sell;
    row.base = buyBase;
    row.baseSell = sellBase;
    if (base.unit === 'c') {
      row.chaos = buyBase;
      row.chaosSell = sellBase;
    } else {
      row.exalted = buyBase;
      row.exaltedSell = sellBase;
    }
  }

  // The base unit itself (混沌石 in PoE1, 崇高石 in PoE2) is reported as 0 by the API.
  const baseRow = rows.find((row) => row.name === base.nameCn);
  if (baseRow && !baseRow.base) {
    baseRow.base = 1;
    baseRow.baseSell = baseRow.baseSell || 1;
    if (base.unit === 'c') {
      baseRow.chaos = 1;
      baseRow.chaosSell = baseRow.chaosSell || 1;
    } else {
      baseRow.exalted = 1;
      baseRow.exaltedSell = baseRow.exaltedSell || 1;
    }
  }
  return {
    rows,
    baseUnit: base.unit,
    baseCurrency: base.nameCn,
    basePerDivine,
    chaosPerDivine: base.unit === 'c' ? basePerDivine : 0,
    exaltedPerDivine: base.unit === 'e' ? basePerDivine : 0,
    version
  };
}

/**
 * Load the currency table for one (game, season).
 *
 * @param {object} options
 * @param {'poe1'|'poe2'} [options.game]
 * @param {string} [options.league] league name; used to derive the season
 * @param {string} [options.season] explicit season id (wins over league)
 * @param {boolean} [options.refresh]
 * @param {number} [options.ttlHours]
 * @returns {Promise<object>} table with rows + provenance (game/season/league)
 */
export async function loadCurrency({
  game = 'poe1',
  league,
  season,
  refresh = false,
  ttlHours = 6
} = {}) {
  const resolvedSeason = resolveSeason({ league, season });
  const version = gameVersion(game);
  const file = currencyCacheFile(game, resolvedSeason);
  const previous = readJson(file);

  if (!refresh) {
    const cached = readJson(file, ttlHours);
    if (cached && cached.schema === CACHE_SCHEMA && cached.game === game) return { ...cached, cached: true };
  }

  const params = new URLSearchParams({ version: String(version) });
  if (resolvedSeason) params.set('season', resolvedSeason);
  const response = await fetch(`${ENDPOINT}?${params}`, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' }
  });
  if (!response.ok) throw new Error(`poecurrency.top returned HTTP ${response.status}`);
  const groups = await response.json();
  const { rows, baseUnit, baseCurrency, basePerDivine, chaosPerDivine, exaltedPerDivine } = normalizeSummary(groups, {
    version
  });

  // The endpoint occasionally answers with a partial payload (missing whole
  // categories), which silently turns into "not in the table" for real items.
  // Keep the previous good copy instead of overwriting it with less data.
  if (previous?.schema === CACHE_SCHEMA && previous?.rows?.length >= 100 && rows.length < previous.rows.length * 0.7) {
    return { ...previous, cached: true, partial: true };
  }

  const payload = {
    schema: CACHE_SCHEMA,
    source: 'poecurrency.top',
    game,
    version,
    baseUnit,
    baseCurrency,
    season: resolvedSeason,
    league: league || null,
    fetchedAt: Date.now(),
    // Cache age and data age are different things: the permanent table was
    // still being served weeks after its last update (2026-11-14 while the
    // season table was current). Keep both.
    dataUpdatedAt: latestStamp(rows),
    basePerDivine,
    chaosPerDivine,
    exaltedPerDivine,
    count: rows.length,
    categories: [...new Set(rows.map((row) => row.category).filter(Boolean))],
    rows
  };
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload));
  return { ...payload, cached: false };
}

/** Compact health block for the status tool (no extra requests). */
export function currencyHealth(table) {
  if (!table) return null;
  const base = baseCurrencyInfo(table);
  const basePerDivine = table.basePerDivine ?? table.chaosPerDivine ?? 0;
  return {
    game: table.game,
    version: table.version,
    baseUnit: base.unit,
    baseCurrency: base.nameCn,
    season: table.season ?? 'current',
    league: table.league ?? null,
    count: table.count,
    basePerDivine,
    chaosPerDivine: base.unit === 'c' ? basePerDivine : 0,
    exaltedPerDivine: base.unit === 'e' ? basePerDivine : 0,
    fetchedAt: new Date(table.fetchedAt).toISOString(),
    ageHours: Number(((Date.now() - table.fetchedAt) / 3600000).toFixed(2)),
    dataUpdatedAt: table.dataUpdatedAt ?? null,
    dataAgeHours: table.dataUpdatedAt ? stampAgeHours(table.dataUpdatedAt) : null,
    cached: Boolean(table.cached),
    partial: Boolean(table.partial),
    // The permanent table can be weeks stale; say so instead of implying live.
    staleData: table.dataUpdatedAt ? (stampAgeHours(table.dataUpdatedAt) ?? 0) > 24 : null
  };
}

/**
 * Exact lookup only.
 *
 * Fuzzy matching here is not a convenience, it is a correctness bug: 墨色圣油
 * would resolve to 金色圣油 (480c), 永恒马拉克斯裂片 to 永恒马拉克斯印记,
 * 护甲片 to 污秽护甲片. Currency names are keys — a near miss is a *different
 * item* with a different price. Callers get null and must pick from
 * suggestCurrency() explicitly.
 */
export function lookupCurrency(table, name) {
  if (!table?.rows?.length || !name) return null;
  const needle = String(name).trim();
  const exact = table.rows.find((row) => row.name === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  return table.rows.find((row) => String(row.en || '').toLowerCase() === lower) || null;
}

/** Near-miss suggestions for a name that is not in the table. */
export function suggestCurrency(table, name, limit = 3) {
  if (!table?.rows?.length || !name) return [];
  const strip = (text) => String(text).replace(/[的之匠]/g, '');
  const target = strip(name);
  return table.rows
    .map((row) => ({ row, score: similarity(target, strip(row.name)) }))
    .filter((entry) => entry.score >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.row.name);
}

/**
 * Resolve a name to a row, or return suggestions instead of guessing.
 * @returns {{row: object|null, suggestions: string[]}}
 */
export function resolveCurrency(table, name) {
  const row = lookupCurrency(table, name);
  return row ? { row, suggestions: [] } : { row: null, suggestions: suggestCurrency(table, name) };
}

/**
 * Fragments (碎片/裂片) are not priced individually in the table, but their
 * parent item is. Give the parent price as context — the caller can apply the
 * recipe ratio — instead of inventing a per-fragment number.
 */
export function parentHint(table, name) {
  const match = String(name || '').match(/^(.+?)(碎片|裂片)$/);
  if (!match) return null;
  const parent = lookupCurrency(table, match[1]);
  if (!parent) return null;
  const base = baseCurrencyInfo(table);
  const baseVal = parent.base ?? parent.chaos ?? 0;
  const unitName = parent.unit === 'd' ? '神圣石' : parent.unit === 'e' ? '崇高石' : base.nameCn;
  return {
    parent: parent.name,
    suffix: match[2],
    buy: parent.buy,
    unit: parent.unit,
    base: Number(baseVal.toFixed(4)),
    baseUnit: base.unit,
    ...(base.unit === 'c' ? { chaos: Number(baseVal.toFixed(4)) } : { exalted: Number(baseVal.toFixed(4)) }),
    note: `「${parent.name}」单价 ${parent.buy} ${unitName}；碎片按合成比例自行折算，表里没有碎片单价。`
  };
}

export function searchCurrency(table, text, { category, limit = 20 } = {}) {
  if (!table?.rows?.length) return [];
  const needle = String(text || '').trim().toLowerCase();
  return table.rows
    .filter((row) => {
      if (category && row.category !== category) return false;
      if (!needle) return true;
      return row.name.toLowerCase().includes(needle) || String(row.en || '').toLowerCase().includes(needle);
    })
    .slice(0, limit);
}

/** Present a base-currency value (chaos for PoE1, exalted for PoE2) in the most readable currency. */
export function formatBase(table, amount) {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const base = baseCurrencyInfo(table);
  const divine = table?.basePerDivine ?? table?.chaosPerDivine ?? 0;
  const roundedBase = Number(amount.toFixed(2));
  const baseField = base.unit === 'c' ? { chaos: roundedBase } : { exalted: roundedBase };
  if (divine > 0 && amount >= divine * 0.5) {
    return {
      amount: Number((amount / divine).toFixed(2)),
      currency: '神圣石',
      base: roundedBase,
      baseUnit: base.unit,
      ...baseField
    };
  }
  return {
    amount: roundedBase,
    currency: base.nameCn,
    base: roundedBase,
    baseUnit: base.unit,
    ...baseField
  };
}

/** Backwards-compatible alias for PoE1 callers. */
export function formatChaos(table, value) {
  return formatBase(table, value);
}

/** Compact row for tool output. */
export function publicRow(table, row) {
  const base = baseCurrencyInfo(table);
  const baseVal = row.base ?? row.chaos ?? 0;
  const baseSellVal = row.baseSell ?? row.chaosSell ?? 0;
  const price = formatBase(table, baseVal);
  const roundedBase = Number(baseVal.toFixed(4));
  return {
    name: row.name,
    en: row.en,
    category: row.category,
    buy: price,
    sell: formatBase(table, baseSellVal),
    base: roundedBase,
    baseUnit: base.unit,
    baseCurrency: base.nameCn,
    ...(base.unit === 'c' ? { chaos: roundedBase } : { exalted: roundedBase }),
    updatedAt: row.updatedAt,
    anomaly: row.anomaly || undefined,
    // Sub-0.001 base currency is not a real price for a tradeable orb; it is a data artifact
    // (seen in the standard table: 增幅石 0.000165c). Flag it, do not hide it.
    suspicious: baseVal > 0 && baseVal < 0.001 ? true : undefined
  };
}
