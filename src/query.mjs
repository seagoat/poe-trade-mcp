// Trade query language: building queries from convenient shorthands, and
// decoding/encoding the base64 code embedded in trade-search URLs.
import zlib from 'node:zlib';
import { loadConfig, resolveGame } from './config.mjs';

const GROUP_ALIASES = {
  trade: 'trade_filters',
  type: 'type_filters',
  misc: 'misc_filters',
  req: 'req_filters',
  requirements: 'req_filters',
  weapon: 'weapon_filters',
  armour: 'armour_filters',
  armor: 'armour_filters',
  socket: 'socket_filters',
  sockets: 'socket_filters',
  map: 'map_filters',
  heist: 'heist_filters',
  sanctum: 'sanctum_filters',
  ultimatum: 'ultimatum_filters'
};

export function decodeTradeCode(code) {
  const trimmed = String(code || '').trim();
  if (!trimmed) throw new Error('empty trade code');
  const buffer = Buffer.from(trimmed.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const attempts = [
    () => zlib.gunzipSync(buffer),
    () => zlib.inflateSync(buffer),
    () => zlib.inflateRawSync(buffer)
  ];
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt().toString('utf8'));
    } catch {
      /* try the next encoding */
    }
  }
  throw new Error('trade code is not gzip/deflate compressed JSON');
}

export function encodeTradeCode(query) {
  const json = JSON.stringify(query);
  return zlib
    .gzipSync(Buffer.from(json, 'utf8'), { level: 9 })
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Accepts a full trade URL, a bare code, or `league/code`.
 * Returns { game, league, code } when a code can be identified; `game` is
 * inferred from the /trade2/search/poe2/ vs /trade/search/ path shape.
 */
export function splitTradeUrl(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const urlMatch = text.match(/\/trade(2)?\/search\/(?:poe2\/)?([^/?#]+)\/([A-Za-z0-9_-]+)/);
  if (urlMatch) {
    return {
      game: urlMatch[1] === '2' ? 'poe2' : 'poe1',
      league: decodeURIComponent(urlMatch[2]),
      code: urlMatch[3]
    };
  }
  const pairMatch = text.match(/^([^/\s]+)\/([A-Za-z0-9_-]{16,})$/);
  if (pairMatch) return { league: decodeURIComponent(pairMatch[1]), code: pairMatch[2] };
  if (/^[A-Za-z0-9_-]{16,}$/.test(text)) return { league: null, code: text };
  return null;
}

function coerceFilterValue(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object') {
    const out = {};
    if ('min' in value && value.min !== null) out.min = value.min;
    if ('max' in value && value.max !== null) out.max = value.max;
    if ('option' in value) out.option = value.option;
    if ('value' in value) out.value = value.value;
    if ('input' in value) out.input = value.input;
    return Object.keys(out).length ? out : value;
  }
  if (typeof value === 'boolean') return { option: String(value) };
  if (typeof value === 'number') return { value };
  return { option: value };
}

function normalizeSort(sort) {
  if (!sort) return { price: 'asc' };
  if (typeof sort === 'string') {
    const field = sort === 'time' ? 'listed_time' : sort;
    return { [field]: field === 'listed_time' ? 'desc' : 'asc' };
  }
  if (sort.field) return { [sort.field]: sort.dir || sort.order || 'asc' };
  return sort;
}

/** PoE1 filter placement, used when a caller does not pass a game profile. */
function defaultFilterMap() {
  try {
    return resolveGame(loadConfig(), 'poe1').filterMap || {};
  } catch {
    return {};
  }
}

function statFilter(entry, ctx) {
  let id = entry.id;
  if (!id && entry.text) {
    const resolved = ctx.resolveStat?.(entry.text);
    id = resolved?.id;
  }
  if (!id) throw new Error(`stat filter needs an "id" (or a "text" that resolves to one): ${JSON.stringify(entry)}`);
  const value = entry.value !== undefined && entry.value !== null ? { value: entry.value } : {};
  let filter = { id, value };
  if (!entry.value) {
    if (entry.min !== undefined && entry.min !== null) filter.value.min = entry.min;
    if (entry.max !== undefined && entry.max !== null) filter.value.max = entry.max;
    if (filter.value.min === undefined && filter.value.max === undefined && !entry.disabled) {
      // "at least some value" is the usual intent when only the stat id is given
      filter.value.min = entry.min ?? undefined;
    }
  }
  if (entry.disabled) filter.disabled = true;
  return filter;
}

/**
 * Build a trade API request body.
 *
 * Accepted inputs (any one):
 *   { url | hash }              a trade search URL or its code
 *   { query, sort }             a raw trade query object
 *   shorthand fields            name/type/category/rarity/status/stats/filters/...
 */
export function buildQuery(input = {}, ctx = {}) {
  if (input.url || input.hash || input.code) {
    const split = splitTradeUrl(input.url || input.hash || input.code);
    if (!split) throw new Error('could not find a trade code in the given URL/hash');
    const decoded = decodeTradeCode(split.code);
    return {
      query: decoded,
      sort: null,
      meta: { league: split.league, code: split.code, game: split.game, source: 'decoded' }
    };
  }

  if (input.query) {
    if (typeof input.query === 'string') {
      const split = splitTradeUrl(input.query);
      if (!split) throw new Error('query string is not valid JSON nor a trade code');
      const decoded = decodeTradeCode(split.code);
      return {
        query: decoded,
        sort: null,
        meta: { league: split.league, code: split.code, game: split.game, source: 'decoded' }
      };
    }
    return { query: input.query, sort: normalizeSort(input.sort), meta: { source: 'raw' } };
  }

  const query = {};
  // The international realm supports online/any/securable. The CN realm only
  // implements securable ("立即购买"); an online query silently returns 0 hits.
  query.status = { option: input.status || ctx.defaultStatus || 'securable' };
  if (input.name) query.name = input.name;
  if (input.type) query.type = input.type;
  if (input.term) query.term = input.term;

  const stats = input.stats || [];
  const groups = [];
  if (stats.length) {
    groups.push({ type: 'and', filters: stats.map((entry) => statFilter(entry, ctx)) });
  }
  for (const [type, entries] of Object.entries(input.statGroups || {})) {
    if (Array.isArray(entries)) groups.push({ type, filters: entries.map((entry) => statFilter(entry, ctx)) });
    else if (entries && Array.isArray(entries.filters)) {
      groups.push({ type, value: entries.value, filters: entries.filters.map((entry) => statFilter(entry, ctx)) });
    }
  }
  query.stats = groups.length ? groups : [];

  const filters = {};
  const addGroup = (groupId, values) => {
    if (!values) return;
    const target = filters[groupId] || (filters[groupId] = { filters: {} });
    for (const [key, raw] of Object.entries(values)) {
      if (raw === undefined || raw === null) continue;
      target.filters[key] = coerceFilterValue(raw);
    }
  };

  for (const [alias, values] of Object.entries(input.filters || {})) {
    const groupId = GROUP_ALIASES[alias] || alias;
    addGroup(groupId, values);
  }

  // Convenience shorthands that cover most real searches. Where each one lands
  // (and whether it exists at all) is per-game: PoE2 puts ilvl/quality under
  // type_filters and has no link filter.
  const warnings = [];
  const filterMap = ctx.filterMap || defaultFilterMap();
  const placeFilter = (key, value) => {
    const target = filterMap[key];
    if (!target) {
      warnings.push(`${key} 在该游戏不可用，已忽略（可用 reference("filters") 看对方游戏的过滤组）`);
      return;
    }
    addGroup(target.group, { [target.id]: value });
  };

  if (input.category) addGroup('type_filters', { category: { option: input.category } });
  if (input.rarity) addGroup('type_filters', { rarity: { option: input.rarity } });
  const ilvl = input.itemLevel ?? input.ilvl;
  if (ilvl !== undefined && ilvl !== null) placeFilter('ilvl', typeof ilvl === 'number' ? { min: ilvl } : ilvl);
  if (input.quality !== undefined) placeFilter('quality', typeof input.quality === 'number' ? { min: input.quality } : input.quality);
  if (input.gemLevel !== undefined) placeFilter('gemLevel', typeof input.gemLevel === 'number' ? { min: input.gemLevel } : input.gemLevel);
  if (input.links !== undefined) placeFilter('links', typeof input.links === 'number' ? { min: input.links } : input.links);
  if (input.sockets !== undefined) placeFilter('sockets', typeof input.sockets === 'number' ? { min: input.sockets } : input.sockets);
  if (input.corrupted !== undefined) placeFilter('corrupted', { option: String(Boolean(input.corrupted)) });
  if (input.identified !== undefined) placeFilter('identified', { option: String(Boolean(input.identified)) });
  if (input.fractured !== undefined) placeFilter('fractured', { option: String(Boolean(input.fractured)) });
  if (input.indexed) addGroup('trade_filters', { indexed: { option: input.indexed } });
  if (input.account) addGroup('trade_filters', { account: { input: input.account } });
  if (input.price) {
    const price = typeof input.price === 'number' ? { max: input.price } : input.price;
    const value = {};
    if (price.min !== undefined) value.min = price.min;
    if (price.max !== undefined) value.max = price.max;
    if (price.currency || price.option) value.option = price.currency || price.option;
    addGroup('trade_filters', { price: value });
  }

  if (Object.keys(filters).length) query.filters = filters;
  return {
    query,
    sort: normalizeSort(input.sort),
    meta: { source: 'shorthand', ...(warnings.length ? { warnings } : {}) }
  };
}

/** Human-readable, Chinese summary of a query (used in tool output). */
export function summarizeQuery(query, catalog) {
  const parts = [];
  const statusMap = { online: '在线', any: '全部', securable: '一口价' };
  const status = query.status?.option || 'online';
  parts.push(`状态=${statusMap[status] || status}`);
  if (query.name) parts.push(`名称=${query.name}`);
  if (query.type) parts.push(`类型=${query.type}`);
  if (query.term) parts.push(`词条=${query.term}`);

  const groups = query.stats || [];
  const statLines = [];
  for (const group of groups) {
    const label = { and: '全部满足', or: '任一满足', not: '排除', count: '计数' }[group.type] || group.type;
    const items = (group.filters || []).map((filter) => {
      const info = catalog?.index?.statById?.get(filter.id);
      const name = info?.text || filter.id;
      const v = filter.value || {};
      const range = [v.min !== undefined ? `≥${v.min}` : '', v.max !== undefined ? `≤${v.max}` : ''].filter(Boolean).join(' ');
      return `${name}${range ? ` ${range}` : ''}`;
    });
    if (items.length) statLines.push(`${label}: ${items.join('; ')}`);
  }
  if (group0HasCount(query)) statLines.unshift(`至少满足 ${query.stats[0].value.min} 条`);
  if (statLines.length) parts.push(`词缀[${statLines.join(' | ')}]`);

  const filters = query.filters || {};
  for (const [groupId, group] of Object.entries(filters)) {
    const values = Object.entries(group.filters || {}).map(([id, value]) => {
      if (value.option !== undefined) {
        const option = catalog?.index?.filterGroups?.get(groupId)?.filters?.get(id)?.options?.find((o) => o.id === value.option);
        return `${id}=${option?.text || value.option}`;
      }
      if (value.min !== undefined || value.max !== undefined) {
        return `${id}=${value.min ?? '*'}~${value.max ?? '*'}`;
      }
      if (value.input !== undefined) return `${id}=${value.input}`;
      return `${id}=${JSON.stringify(value)}`;
    });
    if (values.length) parts.push(`${groupId.replace(/_filters$/, '')}{${values.join(', ')}}`);
  }
  return parts.join(' | ');
}

function group0HasCount(query) {
  return query.stats?.[0]?.type === 'count' && query.stats[0]?.value?.min;
}

/** Validate a query against the catalog; returns {errors, warnings}. */
export function validateQuery(query, catalog) {
  const errors = [];
  const warnings = [];
  const index = catalog?.index;
  if (!query || typeof query !== 'object') {
    errors.push('query must be an object');
    return { errors, warnings };
  }
  if (!query.status?.option) warnings.push('query.status.option missing (trade API defaults to online)');
  else if (!['online', 'any', 'securable'].includes(query.status.option)) {
    errors.push(`status.option "${query.status.option}" is not one of online/any/securable`);
  }
  for (const group of query.stats || []) {
    for (const filter of group.filters || []) {
      if (!filter.id) errors.push('stat filter without id');
      else if (index && !index.statById.has(filter.id)) {
        errors.push(`unknown stat id "${filter.id}" (use find_stat to look it up)`);
      }
    }
  }
  for (const [groupId, group] of Object.entries(query.filters || {})) {
    const groupInfo = index?.filterGroups?.get(groupId);
    if (index && !groupInfo) {
      warnings.push(`unknown filter group "${groupId}"`);
      continue;
    }
    for (const [filterId, value] of Object.entries(group.filters || {})) {
      const info = groupInfo?.filters?.get(filterId);
      if (index && !info) {
        warnings.push(`unknown filter "${filterId}" in ${groupId}`);
        continue;
      }
      if (value?.option && info?.options?.length) {
        const ids = info.options.map((o) => o.id);
        if (!ids.includes(value.option)) {
          warnings.push(`invalid option "${value.option}" for ${filterId}; valid: ${ids.filter(Boolean).slice(0, 12).join(', ')}`);
        }
      }
    }
  }
  return { errors, warnings };
}

export function webUrl(cfg, league, code, game) {
  const profile = resolveGame(cfg, game);
  const path = String(profile.web || '/trade/search/{league}/{code}')
    .replace('{league}', encodeURIComponent(league))
    .replace('{code}', code);
  return `${cfg.baseUrl}${path}`;
}
