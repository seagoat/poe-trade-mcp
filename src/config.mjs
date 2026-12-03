// Configuration loading for poe-trade-mcp.
// Defaults live here; config.json (next to package.json) overrides them,
// and a few environment variables override both.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

/** Files that may contain the POESESSID, in priority order. */
export const DEFAULT_SESSION_FILES = [
  'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe1_cn/session.txt',
  'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/cookie.txt'
];

const DEFAULTS = {
  // Tencent CN realm. Set to https://www.pathofexile.com for the international
  // realm; the international trade API tolerates a missing POESESSID.
  baseUrl: 'https://poe.game.qq.com',
  realm: 'pc',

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

  requestTimeoutMs: 25000,

  // Leave this many requests unused in each rate-limit window. The account limit
  // on CN is 3 requests / 5s; headroom 1 means we self-throttle at 2 per 5s.
  rateLimitHeadroom: 1,
  // Conservative budgets assumed before the API has told us its real limits
  // (data endpoints send no X-Rate-Limit headers; search endpoints do).
  defaultRateLimits: { Account: [[3, 5]], Ip: [[8, 10], [15, 60]] },
  // Give up (rather than wait forever) if a window demands more than this.
  maxRateLimitWaitMs: 45000,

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
  return out;
}

let cached = null;

export function loadConfig({ reload = false } = {}) {
  if (cached && !reload) return cached;
  const fileConfig = readJsonIfPresent(path.join(ROOT, 'config.json')) || {};
  const cfg = { ...DEFAULTS, ...fileConfig, ...envOverrides() };
  cfg.baseUrl = String(cfg.baseUrl).replace(/\/+$/, '');
  cfg.cacheDir = path.resolve(ROOT, String(cfg.cacheDir));
  if (!Array.isArray(cfg.sessionFiles)) cfg.sessionFiles = [String(cfg.sessionFiles)];
  if (process.env.POESESSID) cfg.inlineSession = process.env.POESESSID;
  cached = cfg;
  return cfg;
}

export function catalogDir(cfg = loadConfig()) {
  return path.join(cfg.cacheDir, 'catalog');
}

export function ensureDirs(cfg = loadConfig()) {
  fs.mkdirSync(cfg.cacheDir, { recursive: true });
  fs.mkdirSync(catalogDir(cfg), { recursive: true });
}
