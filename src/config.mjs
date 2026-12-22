// Configuration loading for poe-trade-mcp.
// Defaults live here; config.json (next to package.json) overrides them,
// and a few environment variables override both.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

/** Shared copilot home, same one the PoE1 pipeline and the DSH host use. */
function copilotHome() {
  return process.env.POE_COPILOT_HOME || path.join(os.homedir(), '.poe-copilot');
}

/** pipelineRoot recorded in <home>/config.json by the bootstrap, if any. */
function homePipelineRoot() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(copilotHome(), 'config.json'), 'utf8'));
    return typeof raw.pipelineRoot === 'string' && raw.pipelineRoot.trim() ? raw.pipelineRoot.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Files that may contain the POESESSID, in priority order.
 *
 * The cookie belongs to the PoE1 pipeline: it is the component that receives a fresh
 * POESESSID and writes it to <pipelineRoot>/session.txt. Every other consumer has to
 * read exactly that file. These defaults used to be two absolute paths into one
 * developer's Windows checkout, so on any other machine the trade tools reported "no
 * valid credentials" while the pipeline beside them was happily authenticated.
 */
export const DEFAULT_SESSION_FILES = [
  ...new Set([
    // Explicit pipeline location, then whatever the bootstrap recorded, then the
    // default bootstrap location — all three point at the pipeline's own session.txt.
    ...(process.env.POE_PIPELINE_ROOT ? [path.join(process.env.POE_PIPELINE_ROOT, 'session.txt')] : []),
    ...(homePipelineRoot() ? [path.join(homePipelineRoot(), 'session.txt')] : []),
    path.join(copilotHome(), 'repos', 'poe1cn-pipeline', 'session.txt'),
    path.join(copilotHome(), 'session.txt'),
    // Legacy developer checkouts, kept last so those setups keep working.
    'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe1_cn/session.txt',
    'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/cookie.txt'
  ])
];

const DEFAULTS = {
  // Tencent CN realm. Set to https://www.pathofexile.com for the international
  // realm; the international trade API tolerates a missing POESESSID.
  baseUrl: 'https://poe.game.qq.com',
  realm: 'pc',

  // Which game a tool targets unless it passes game:"poe2".
  defaultGame: 'poe1',

  // Per-game endpoint templates. Same host, different API roots: PoE1 uses
  // /api/trade/..., PoE2 uses /api/trade2/... with the realm in the path.
  // filterMap says where each shorthand filter lands, because the two games
  // group filters differently (PoE2 has no link filter, ilvl sits in type_filters).
  games: {
    poe1: {
      label: 'PoE1',
      search: '/api/trade/search/{league}',
      fetch: '/api/trade/fetch/{ids}',
      history: '/api/trade/history/{league}',
      data: '/api/trade/data/{kind}',
      web: '/trade/search/{league}/{code}',
      supportsLinks: true,
      filterMap: {
        ilvl: { group: 'misc_filters', id: 'ilvl' },
        quality: { group: 'misc_filters', id: 'quality' },
        gemLevel: { group: 'misc_filters', id: 'gem_level' },
        links: { group: 'socket_filters', id: 'links' },
        sockets: { group: 'socket_filters', id: 'sockets' },
        corrupted: { group: 'misc_filters', id: 'corrupted' },
        identified: { group: 'misc_filters', id: 'identified' },
        fractured: { group: 'misc_filters', id: 'fractured_item' }
      }
    },
    poe2: {
      label: 'PoE2',
      search: '/api/trade2/search/poe2/{league}',
      fetch: '/api/trade2/fetch/{ids}',
      history: '/api/trade2/history/poe2/{league}',
      data: '/api/trade2/data/{kind}',
      web: '/trade2/search/poe2/{league}/{code}',
      supportsLinks: false,
      filterMap: {
        ilvl: { group: 'type_filters', id: 'ilvl' },
        quality: { group: 'type_filters', id: 'quality' },
        gemLevel: { group: 'misc_filters', id: 'gem_level' },
        links: null, // PoE2 sockets are runes; there is no link filter
        sockets: { group: 'misc_filters', id: 'gem_sockets' },
        corrupted: { group: 'misc_filters', id: 'corrupted' },
        identified: { group: 'misc_filters', id: 'identified' },
        fractured: { group: 'misc_filters', id: 'fractured_item' }
      }
    }
  },

  // null => resolve from /api/trade/data/leagues (first entry = current league).
  league: null,

  // Where the POESESSID lives. The first readable file that yields a cookie wins.
  sessionFiles: DEFAULT_SESSION_FILES,

  cacheDir: path.join(ROOT, 'cache'),

  // Catalog (stats/items/static/filters/leagues) freshness before a refresh.
  catalogTtlHours: 24,

  // How long a search/fetch response may be reused from the in-process cache.
  searchCacheTtlMs: 5 * 60 * 1000,
  fetchCacheTtlMs: 3 * 60 * 1000,

  // Disk-backed price cache + rolling history (C-12).
  // Callers may override per-query via cacheMode ("prefer_cache" | "live" | "cache_only")
  // and maxAgeSec; default 6 hours balances CN rate limits with price freshness.
  priceCacheDefaultMaxAgeSec: 6 * 3600,
  priceHistoryRetentionDays: 30,
  priceHistoryMaxSamples: 40,

  requestTimeoutMs: 25000,

  // Leave this many requests unused in each rate-limit window. The account limit
  // on CN is 3 requests / 5s; headroom 1 means we self-throttle at 2 per 5s.
  rateLimitHeadroom: 1,
  // Conservative budgets assumed before the API has told us its real limits
  // (data endpoints send no X-Rate-Limit headers; search endpoints do).
  defaultRateLimits: { Account: [[3, 5]], Ip: [[8, 10], [15, 60]] },
  // Give up (rather than wait forever) if a window demands more than this.
  // Pool builds are ~25 requests, so a 60/300s IP window can legitimately need
  // ~100s of waiting.
  maxRateLimitWaitMs: 120000,

  // Share rate-limit state between server processes through this directory so
  // several DSH sessions cannot collectively trip the account limit.
  shareRateLimitAcrossProcesses: true,

  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

function readJsonIfPresent(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function envOverrides() {
  const out = {};
  if (process.env.POE_TRADE_BASE_URL) out.baseUrl = process.env.POE_TRADE_BASE_URL;
  if (process.env.POE_TRADE_LEAGUE) out.league = process.env.POE_TRADE_LEAGUE;
  if (process.env.POE_TRADE_SESSION_FILE) out.sessionFiles = [process.env.POE_TRADE_SESSION_FILE];
  if (process.env.POE_TRADE_CACHE_DIR) out.cacheDir = process.env.POE_TRADE_CACHE_DIR;
  if (process.env.POE_TRADE_USER_AGENT) out.userAgent = process.env.POE_TRADE_USER_AGENT;
  if (process.env.POE_TRADE_CACHE_MAX_AGE_SEC) {
    const n = Number(process.env.POE_TRADE_CACHE_MAX_AGE_SEC);
    if (Number.isFinite(n) && n >= 0) out.priceCacheDefaultMaxAgeSec = n;
  }
  return out;
}

let cached = null;

export function loadConfig({ reload = false } = {}) {
  if (cached && !reload) return cached;
  const fileConfig = readJsonIfPresent(path.join(ROOT, 'config.json')) || {};
  const cfg = { ...DEFAULTS, ...fileConfig, ...envOverrides() };
  // Merge game profiles field-by-field so config.json can adjust just one entry.
  cfg.games = { ...DEFAULTS.games };
  for (const [name, profile] of Object.entries(fileConfig.games || {})) {
    cfg.games[name] = { ...(DEFAULTS.games[name] || {}), ...profile };
  }
  if (!cfg.games[cfg.defaultGame]) cfg.defaultGame = Object.keys(cfg.games)[0];
  cfg.baseUrl = String(cfg.baseUrl).replace(/\/+$/, '');
  cfg.cacheDir = path.resolve(ROOT, String(cfg.cacheDir));
  if (!Array.isArray(cfg.sessionFiles)) cfg.sessionFiles = [String(cfg.sessionFiles)];
  if (process.env.POESESSID) cfg.inlineSession = process.env.POESESSID;
  cached = cfg;
  return cfg;
}

/** Resolve a game id ("poe1"/"poe2") to its endpoint profile. */
export function resolveGame(cfg = loadConfig(), game) {
  const id = game || cfg.defaultGame;
  const profile = cfg.games[id];
  if (!profile) {
    throw new Error(`unknown game "${id}"; supported: ${Object.keys(cfg.games).join(', ')}`);
  }
  return { id, ...profile };
}

export function listGames(cfg = loadConfig()) {
  return Object.entries(cfg.games).map(([id, profile]) => ({ id, label: profile.label || id }));
}

export function catalogDir(cfg = loadConfig(), game) {
  return path.join(cfg.cacheDir, 'catalog', game || cfg.defaultGame);
}

export function ensureDirs(cfg = loadConfig(), game) {
  fs.mkdirSync(cfg.cacheDir, { recursive: true });
  const games = game ? [game] : Object.keys(cfg.games);
  for (const id of games) fs.mkdirSync(catalogDir(cfg, id), { recursive: true });
}
