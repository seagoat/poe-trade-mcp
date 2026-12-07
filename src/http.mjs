// HTTP layer for the Path of Exile trade API.
//
// Responsibilities:
//  * find the POESESSID session cookie (file, env, or explicit inline value)
//  * respect the API's dynamic rate limits, shared across processes
//  * retry transient failures, translate auth failures into actionable errors
//  * a small in-process response cache so repeated lookups cost no requests
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, resolveGame } from './config.mjs';
import { sha1, sleep } from './util.mjs';

export class SessionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SessionError';
    this.details = details;
  }
}

export class RateLimitError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RateLimitError';
    this.details = details;
  }
}

export class ApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ApiError';
    this.details = details;
  }
}

const COOKIE_RE = /POESESSID\s*[=:]\s*"?([0-9a-fA-F]{32})"?/;

/**
 * Resolves the account session cookie. The cookie is *not* cached in memory
 * beyond a file mtime check, so dropping a fresh POESESSID into the session
 * file takes effect on the next request without restarting the server.
 */
export class SessionStore {
  constructor(cfg = loadConfig()) {
    this.cfg = cfg;
    this.cache = new Map(); // file -> { mtimeMs, value }
  }

  static extractCookie(text) {
    if (!text) return null;
    const match = String(text).match(COOKIE_RE);
    if (match) return match[1];
    const bare = String(text).trim().match(/^([0-9a-fA-F]{32})$/);
    return bare ? bare[1] : null;
  }

  async resolve({ force = false } = {}) {
    if (this.cfg.inlineSession) {
      const value = SessionStore.extractCookie(this.cfg.inlineSession) || this.cfg.inlineSession.trim();
      if (value) return { value, source: 'env:POESESSID', fresh: true };
    }
    for (const file of this.cfg.sessionFiles) {
      if (!file) continue;
      let stat;
      try {
        stat = await fsp.stat(file);
      } catch {
        continue;
      }
      const cached = this.cache.get(file);
      if (!force && cached && cached.mtimeMs === stat.mtimeMs && cached.raw) {
        if (cached.value) return { value: cached.value, source: file, fresh: false };
        continue;
      }
      let raw = '';
      try {
        raw = await fsp.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const value = SessionStore.extractCookie(raw);
      this.cache.set(file, { mtimeMs: stat.mtimeMs, value, raw: true });
      if (value) return { value, source: file, fresh: true };
    }
    return { value: null, source: null, fresh: true };
  }

  invalidate() {
    // Force the next resolve() to re-read the session file(s) instead of
    // reusing the mtime-checked cached value (e.g. after a HTTP 401).
    for (const entry of this.cache.values()) entry.raw = false;
  }
}

/**
 * Rate limiter built from the API's own X-Rate-Limit-* headers.
 *
 * Each rule (Account, Ip) advertises one or more `hits:period:penalty` windows.
 * We track request timestamps per rule and refuse to use the last `headroom`
 * slot of any window. State is persisted to disk and guarded by a lock file so
 * that several server processes (several DSH sessions) share one budget.
 */
export class RateLimiter {
  constructor(cfg = loadConfig()) {
    this.cfg = cfg;
    this.rules = new Map(); // ruleName -> [{ hits, period }]
    this.history = new Map(); // ruleName -> number[] (epoch ms)
    this.lastWaitMs = 0;
    this.requests = 0;
    this.stateFile = path.join(cfg.cacheDir, '.rate-limit.json');
    this.lockFile = path.join(cfg.cacheDir, '.rate-limit.lock');
    this.share = cfg.shareRateLimitAcrossProcesses !== false;
    this.loaded = false;
  }

  observe(headers) {
    const rulesHeader = headers.get('x-rate-limit-rules');
    if (!rulesHeader) return;
    for (const rule of rulesHeader.split(',').map((r) => r.trim()).filter(Boolean)) {
      const spec = headers.get(`x-rate-limit-${rule.toLowerCase()}`);
      if (!spec) continue;
      const limits = [];
      for (const part of spec.split(',')) {
        const [hits, period] = part.split(':').map(Number);
        if (Number.isFinite(hits) && Number.isFinite(period)) limits.push({ hits, period });
      }
      if (limits.length) this.rules.set(rule, limits);
    }
    this.persistRules();
  }

  /** Snapshot for the status tool. */
  snapshot() {
    const rules = {};
    for (const [rule, limits] of this.rules) {
      rules[rule] = limits.map(({ hits, period }) => {
        const cutoff = Date.now() - period * 1000;
        const used = (this.history.get(rule) || []).filter((t) => t > cutoff).length;
        return { maxHits: hits, periodSeconds: period, usedInWindow: used };
      });
    }
    return { requests: this.requests, lastWaitMs: Math.round(this.lastWaitMs), rules };
  }

  load() {
    if (this.loaded) return;
    this.loaded = true;
    if (this.share) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (raw.rules) {
          for (const [rule, limits] of Object.entries(raw.rules)) this.rules.set(rule, limits);
        }
        if (raw.history) {
          for (const [rule, stamps] of Object.entries(raw.history)) {
            if (Array.isArray(stamps)) this.history.set(rule, stamps);
          }
        }
      } catch {
        /* no state yet */
      }
    }
    if (!this.rules.size && this.cfg.defaultRateLimits) {
      for (const [rule, limits] of Object.entries(this.cfg.defaultRateLimits)) {
        this.rules.set(rule, limits.map(([hits, period]) => ({ hits, period })));
      }
    }
  }

  persistRules() {
    if (!this.share) return;
    try {
      const rules = Object.fromEntries(this.rules);
      const history = Object.fromEntries(this.history);
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ rules, history }));
      fs.renameSync(tmp, this.stateFile);
    } catch {
      /* best effort */
    }
  }

  async acquireLock(timeoutMs = 20000) {
    const started = Date.now();
    for (;;) {
      try {
        const handle = await fsp.open(this.lockFile, 'wx');
        await handle.writeFile(String(process.pid));
        await handle.close();
        return true;
      } catch (error) {
        // EEXIST: someone holds it. EPERM: Windows refuses to create the file
        // right now (concurrent create/delete, AV scanner). Both are retryable.
        if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
        try {
          const stat = await fsp.stat(this.lockFile);
          if (Date.now() - stat.mtimeMs > 15000) {
            await fsp.unlink(this.lockFile).catch(() => {});
            continue;
          }
        } catch {
          /* raced with release */
        }
        if (Date.now() - started > timeoutMs) return false; // degrade: go on unlocked
        await sleep(15 + Math.random() * 30);
      }
    }
  }

  async releaseLock() {
    await fsp.unlink(this.lockFile).catch(() => {});
  }

  /** Milliseconds this request must wait, given current history. */
  waitFor(now = Date.now()) {
    let wait = 0;
    const headroom = Math.max(0, this.cfg.rateLimitHeadroom ?? 1);
    for (const [rule, limits] of this.rules) {
      const stamps = (this.history.get(rule) || []).filter((t) => t <= now);
      for (const { hits, period } of limits) {
        const allowed = Math.max(1, hits - headroom);
        const windowStart = now - period * 1000;
        const inWindow = stamps.filter((t) => t > windowStart);
        if (inWindow.length >= allowed) {
          const oldest = Math.min(...inWindow);
          const until = oldest + period * 1000 - now;
          wait = Math.max(wait, until);
        }
      }
    }
    return Math.ceil(wait);
  }

  pruneHistory(now = Date.now()) {
    for (const [rule, limits] of this.rules) {
      const maxPeriod = Math.max(...limits.map((l) => l.period), 60);
      const cutoff = now - maxPeriod * 1000;
      const stamps = (this.history.get(rule) || []).filter((t) => t > cutoff);
      this.history.set(rule, stamps);
    }
  }

  /** Block until this process may issue one request; records the timestamp. */
  async reserve() {
    this.load();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const now = Date.now();
      const wait = this.waitFor(now);
      if (wait <= 0) {
        if (this.share) {
          let locked = false;
          try {
            locked = await this.acquireLock();
          } catch {
            locked = false;
          }
          try {
            if (locked) {
              const check = this.waitFor(Date.now());
              if (check > 0) {
                await this.releaseLock();
                locked = false;
                this.lastWaitMs = check;
                await sleep(check);
                continue;
              }
            }
            this.pruneHistory();
            for (const rule of this.rules.keys()) {
              const stamps = this.history.get(rule) || [];
              stamps.push(Date.now());
              this.history.set(rule, stamps);
            }
            this.requests += 1;
            if (locked) this.persistRules();
          } finally {
            if (locked) await this.releaseLock().catch(() => {});
          }
        } else {
          this.pruneHistory();
          for (const rule of this.rules.keys()) {
            const stamps = this.history.get(rule) || [];
            stamps.push(Date.now());
            this.history.set(rule, stamps);
          }
          this.requests += 1;
        }
        return;
      }
      if (wait > this.cfg.maxRateLimitWaitMs) {
        throw new RateLimitError(
          `rate limit: would need to wait ${(wait / 1000).toFixed(1)}s; try again later`,
          { waitMs: wait, rules: this.snapshot().rules }
        );
      }
      this.lastWaitMs = wait;
      await sleep(wait + 5);
    }
    throw new RateLimitError('rate limit: gave up waiting for a free slot');
  }
}

export class TradeClient {
  constructor(cfg = loadConfig(), game) {
    this.cfg = cfg;
    this.profile = resolveGame(cfg, game);
    this.game = this.profile.id;
    this.session = new SessionStore(cfg);
    // PoE1 and PoE2 advertise the same account/IP policies, so one limiter
    // (and one on-disk budget) must cover both or we would double-spend.
    this.limiter = sharedLimiterFor(cfg);
    this.cache = new Map(); // key -> { expires, value }
  }

  get base() {
    return this.cfg.baseUrl;
  }

  url(pathname) {
    return `${this.base}${pathname.startsWith('/') ? '' : '/'}${pathname}`;
  }

  headers(jsonBody) {
    const headers = {
      'user-agent': this.cfg.userAgent,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      origin: this.base,
      referer: `${this.base}/trade/search`
    };
    if (jsonBody) headers['content-type'] = 'application/json';
    return headers;
  }

  cached(key, ttlMs) {
    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    if (hit) this.cache.delete(key);
    return undefined;
  }

  store(key, value, ttlMs) {
    if (!ttlMs) return value;
    if (this.cache.size > 400) {
      const now = Date.now();
      for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
    }
    this.cache.set(key, { expires: Date.now() + ttlMs, value });
    return value;
  }

  async request(method, pathname, { body, cacheTtlMs = 0, authOptional = false, timeoutMs } = {}) {
    const key = `${method} ${pathname} ${body ? sha1(JSON.stringify(body)) : ''}`;
    if (cacheTtlMs) {
      const hit = this.cached(key, cacheTtlMs);
      if (hit !== undefined) return hit;
    }

    const session = await this.session.resolve();
    if (!session.value && !authOptional && this.cfg.baseUrl.includes('qq.com')) {
      throw new SessionError(
        'no POESESSID found. Log in at https://poe.game.qq.com/, copy the POESESSID cookie value, ' +
          `and write it into ${this.cfg.sessionFiles[0]} (format: POESESSID=<32 hex chars>).`,
        { tried: this.cfg.sessionFiles }
      );
    }

    const target = this.url(pathname);
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.limiter.reserve();
      const headers = this.headers(Boolean(body));
      if (session.value) headers.cookie = `POESESSID=${session.value}`;

      let response;
      try {
        response = await fetch(target, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs || this.cfg.requestTimeoutMs)
        });
      } catch (error) {
        lastError = new ApiError(`network error calling ${pathname}: ${error.message}`, { cause: error });
        await sleep(500 * (attempt + 1));
        continue;
      }

      this.limiter.observe(response.headers);

      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after')) || 5;
        lastError = new RateLimitError(`HTTP 429 from ${pathname}; server asked to retry in ${retryAfter}s`, {
          retryAfter
        });
        await sleep(Math.min(retryAfter, 30) * 1000);
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        this.session.invalidate();
        throw new SessionError(
          `trade API returned HTTP ${response.status} (Unauthorized). The POESESSID in ` +
            `${session.source || 'the session file'} is missing or expired — log in at ` +
            'https://poe.game.qq.com/ again, copy a fresh POESESSID, and update the session file.',
          { status: response.status, source: session.source }
        );
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const snippet = text.slice(0, 400);
        if (response.status >= 500 && attempt < 2) {
          lastError = new ApiError(`HTTP ${response.status} from ${pathname}: ${snippet}`);
          await sleep(800 * (attempt + 1));
          continue;
        }
        throw new ApiError(`HTTP ${response.status} from ${pathname}: ${snippet}`, { status: response.status });
      }

      const text = await response.text();
      if (!text) return this.store(key, null, cacheTtlMs);
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ApiError(`expected JSON from ${pathname}, got: ${text.slice(0, 200)}`);
      }
      return this.store(key, parsed, cacheTtlMs);
    }
    throw lastError || new ApiError(`request to ${pathname} failed`);
  }

  get(pathname, options) {
    return this.request('GET', pathname, options);
  }

  post(pathname, body, options) {
    return this.request('POST', pathname, { ...options, body });
  }

  // ---- typed endpoints -----------------------------------------------------

  leagues() {
    return this.get(this.profile.data.replace('{kind}', 'leagues'), {
      authOptional: true,
      cacheTtlMs: 10 * 60 * 1000
    });
  }

  data(kind) {
    return this.get(this.profile.data.replace('{kind}', kind), { authOptional: true, timeoutMs: 60000 });
  }

  search(league, body, { cacheTtlMs } = {}) {
    return this.post(this.profile.search.replace('{league}', encodeURIComponent(league)), body, {
      cacheTtlMs: cacheTtlMs ?? this.cfg.searchCacheTtlMs
    });
  }

  fetch(ids, queryId, { cacheTtlMs } = {}) {
    const list = ids.slice(0, 10).join(',');
    return this.get(`${this.profile.fetch.replace('{ids}', list)}?query=${encodeURIComponent(queryId)}`, {
      cacheTtlMs: cacheTtlMs ?? this.cfg.fetchCacheTtlMs
    });
  }

  history(league, { cacheTtlMs } = {}) {
    if (!this.profile.history) {
      throw new ApiError(`trade history endpoint not configured for game=${this.game}`);
    }
    return this.get(this.profile.history.replace('{league}', encodeURIComponent(league)), {
      cacheTtlMs: cacheTtlMs ?? this.cfg.searchCacheTtlMs
    });
  }
}

let sharedLimiter = null;

function sharedLimiterFor(cfg) {
  if (!sharedLimiter) sharedLimiter = new RateLimiter(cfg);
  return sharedLimiter;
}

const clients = new Map();

export function getClient(cfg = loadConfig(), game) {
  const id = game || cfg.defaultGame;
  if (!clients.has(id)) clients.set(id, new TradeClient(cfg, id));
  return clients.get(id);
}

export function resetClient() {
  clients.clear();
  sharedLimiter = null;
}
