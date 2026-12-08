// Disk-backed search result cache + rolling price history for poe-trade-mcp (C-12).
//
// Shared across all MCP callers (poe-copilot, poe_appraisal, DSH, Claude, etc.)
// so identical market queries reuse recent snapshots within maxAgeSec instead of
// burning the CN account rate-limit (3 req / 5s), while always telling the caller
// whether the data is live or cached, how old it is, and recent historical points.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function slug(text) {
  return String(text || 'default')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 64);
}

/**
 * Compute per-currency min/median/max stats directly from compact listings.
 * Never invents exchange rates between currencies.
 */
export function summarizeListingCurrencies(listings = []) {
  const buckets = new Map();
  for (const item of listings) {
    const amount =
      typeof item?.priceAmount === 'number'
        ? item.priceAmount
        : typeof item?.price?.amount === 'number'
          ? item.price.amount
          : null;
    const currency = item?.priceCurrency || item?.price?.currency || null;
    if (amount === null || !Number.isFinite(amount) || !currency) continue;
    const cur = String(currency);
    if (!buckets.has(cur)) buckets.set(cur, []);
    buckets.get(cur).push(amount);
  }
  const out = {};
  for (const [currency, vals] of buckets.entries()) {
    vals.sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    const median = vals.length % 2 === 1 ? vals[mid] : Math.round(((vals[mid - 1] + vals[mid]) / 2) * 100) / 100;
    out[currency] = {
      count: vals.length,
      min: vals[0],
      median,
      max: vals[vals.length - 1]
    };
  }
  return out;
}

function stripEmpty(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const cleaned = value.map(stripEmpty).filter((v) => v !== undefined);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  const out = {};
  for (const k of Object.keys(value).sort()) {
    const v = stripEmpty(value[k]);
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function makeSearchCacheKey({ game, league, query, sort }) {
  const cleanQuery = stripEmpty(query) ?? {};
  const cleanSort = stripEmpty(sort) ?? { price: 'asc' };
  const canonical = stableStringify({ game, league, query: cleanQuery, sort: cleanSort });
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 20);
}

export class PriceCacheStore {
  constructor(cacheDir, opts = {}) {
    this.root = path.join(cacheDir, 'price-history');
    this.retentionDays = opts.retentionDays ?? 30;
    this.maxSamples = opts.maxSamples ?? 40;
  }

  filePath(game, league, keyHash) {
    return path.join(this.root, slug(game || 'poe1'), slug(league || 'default'), `${keyHash}.json`);
  }

  readEntry(game, league, keyHash) {
    const file = this.filePath(game, league, keyHash);
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !parsed.latest) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Look up a cached search entry and evaluate freshness against maxAgeSec.
   */
  lookup({ game, league, query, sort, maxAgeSec, nowMs = Date.now() }) {
    const keyHash = makeSearchCacheKey({ game, league, query, sort });
    const entry = this.readEntry(game, league, keyHash);
    if (!entry) {
      return { found: false, fresh: false, keyHash, ageSec: null, entry: null };
    }
    const fetchedMs = Date.parse(entry.latest.fetchedAt);
    const ageSec = Number.isFinite(fetchedMs) ? Math.max(0, Math.round((nowMs - fetchedMs) / 1000)) : null;
    const fresh = ageSec !== null && maxAgeSec > 0 && ageSec <= maxAgeSec;
    return { found: true, fresh, keyHash, ageSec, entry };
  }

  /**
   * Persist a live search result and append a history sample (pruned by retentionDays & maxSamples).
   */
  record({ game, league, query, sort, summary, url, total, queryId, listings, nowMs = Date.now() }) {
    const keyHash = makeSearchCacheKey({ game, league, query, sort });
    const fetchedAt = new Date(nowMs).toISOString();
    const currencyStats = summarizeListingCurrencies(listings);
    const existing = this.readEntry(game, league, keyHash);

    const retentionMs = this.retentionDays * 24 * 60 * 60 * 1000;
    const prevHistory = Array.isArray(existing?.history) ? existing.history : [];
    const pruned = prevHistory.filter((h) => {
      const t = Date.parse(h.fetchedAt);
      return Number.isFinite(t) && nowMs - t <= retentionMs;
    });

    // Avoid spamming duplicate history points within 5 minutes of each other
    const last = pruned[pruned.length - 1];
    const lastMs = last ? Date.parse(last.fetchedAt) : 0;
    const sample = { fetchedAt, total, currencyStats };
    if (last && nowMs - lastMs < 5 * 60 * 1000) {
      pruned[pruned.length - 1] = sample;
    } else {
      pruned.push(sample);
    }
    const history = pruned.slice(-this.maxSamples);

    const record = {
      schema: 1,
      keyHash,
      game,
      league,
      summary,
      latest: {
        fetchedAt,
        total,
        returned: listings.length,
        queryId,
        url,
        summary,
        currencyStats,
        listings
      },
      history
    };

    const file = this.filePath(game, league, keyHash);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return record;
  }

  stats() {
    if (!fs.existsSync(this.root)) return { entries: 0, dir: this.root };
    let entries = 0;
    const walk = (dir) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.isDirectory()) walk(path.join(dir, item.name));
        else if (item.name.endsWith('.json')) entries += 1;
      }
    };
    try {
      walk(this.root);
    } catch {
      // ignore
    }
    return { entries, dir: this.root };
  }
}

export function buildFreshnessMeta({ source, fetchedAt, ageSec, maxAgeSec, cacheMode, history = [] }) {
  const stale = source === 'cache' && maxAgeSec >= 0 && ageSec !== null && ageSec > maxAgeSec;
  return {
    source,
    fetchedAt,
    ageSec: ageSec ?? 0,
    maxAgeSec,
    stale,
    cacheMode,
    historyCount: history.length,
    history: history.slice(-10)
  };
}
