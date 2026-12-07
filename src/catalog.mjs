// Catalog layer: leagues, stats, items, static data and filter definitions.
//
// All five endpoints are public (no session needed), so they are downloaded
// once, cached on disk, and refreshed when older than catalogTtlHours. Indexes
// are built lazily in memory for fuzzy lookups by Chinese text.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { catalogDir, ensureDirs, loadConfig, resolveGame } from './config.mjs';
import { getClient } from './http.mjs';
import { normalizeStatText, similarity } from './util.mjs';

const KINDS = ['leagues', 'items', 'stats', 'static', 'filters'];

export class Catalog {
  constructor(cfg = loadConfig(), game) {
    this.cfg = cfg;
    this.profile = resolveGame(cfg, game);
    this.game = this.profile.id;
    this.raw = new Map();
    this.meta = new Map();
    this.loaded = false;
    this.loading = null;
    this.indexes = null;
    this.warnings = [];
  }

  file(kind) {
    return path.join(catalogDir(this.cfg, this.game), `${kind}.json`);
  }

  ageHours(kind) {
    const meta = this.meta.get(kind);
    if (!meta?.fetchedAt) return Infinity;
    return (Date.now() - meta.fetchedAt) / 3600000;
  }

  async readFromDisk(kind) {
    try {
      const text = await fsp.readFile(this.file(kind), 'utf8');
      const parsed = JSON.parse(text);
      if (!parsed || !parsed.data) return null;
      this.raw.set(kind, parsed.data);
      this.meta.set(kind, { fetchedAt: parsed.fetchedAt, source: parsed.source || 'disk' });
      return parsed;
    } catch {
      return null;
    }
  }

  async writeToDisk(kind, data, source) {
    const fetchedAt = Date.now();
    const payload = JSON.stringify({ kind, fetchedAt, source, data });
    const target = this.file(kind);
    const tmp = `${target}.${process.pid}.tmp`;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(tmp, payload);
    await fsp.rename(tmp, target);
    this.raw.set(kind, data);
    this.meta.set(kind, { fetchedAt, source });
  }

  async download(kind, { force = false } = {}) {
    const client = getClient(this.cfg, this.game);
    const data = await client.data(kind);
    await this.writeToDisk(kind, data, 'network');
    if (force) this.indexes = null;
    return data;
  }

  async ensureLoaded({ force = false } = {}) {
    if (this.loaded && !force) return this;
    if (this.loading && !force) return this.loading;
    this.loading = (async () => {
      try {
        ensureDirs(this.cfg, this.game);
        this.warnings = [];
        await Promise.all(
          KINDS.map(async (kind) => {
            const disk = await this.readFromDisk(kind);
            const stale = !disk || this.ageHours(kind) > this.cfg.catalogTtlHours;
            if (!stale && !force) return;
            try {
              await this.download(kind, { force });
            } catch (error) {
              if (disk) {
                this.warnings.push(
                  `${kind}: refresh failed (${error.message}); using cached copy from ` +
                    `${new Date(this.meta.get(kind).fetchedAt).toISOString()}`
                );
              } else {
                throw new Error(`cannot load trade catalog "${kind}": ${error.message}`);
              }
            }
          })
        );
        this.indexes = null;
        this.loaded = true;
        return this;
      } finally {
        // Never leave a rejected promise behind: a later call must be able to retry.
        this.loading = null;
      }
    })();
    return this.loading;
  }

  data(kind) {
    return this.raw.get(kind);
  }

  // ---- derived indexes -----------------------------------------------------

  get index() {
    if (this.indexes) return this.indexes;
    const statsEntries = [];
    const statByNorm = new Map();
    const statById = new Map();
    for (const group of this.data('stats')?.result || []) {
      for (const entry of group.entries || []) {
        const item = {
          id: entry.id,
          text: entry.text,
          type: entry.type || group.id,
          group: group.id,
          groupLabel: group.label,
          part: entry.part,
          options: entry.option?.options?.map((o) => o.id)
        };
        item.norm = normalizeStatText(entry.text);
        statsEntries.push(item);
        statById.set(item.id, item);
        const bucket = statByNorm.get(item.norm);
        if (bucket) bucket.push(item);
        else statByNorm.set(item.norm, [item]);
      }
    }

    const itemTypes = [];
    const itemTypeMap = new Map();
    for (const group of this.data('items')?.result || []) {
      for (const entry of group.entries || []) {
        const type = entry.type || entry.name || entry.text;
        if (!type) continue;
        const record = { type, group: group.id, groupLabel: group.label, text: entry.text };
        itemTypes.push(record);
        const existing = itemTypeMap.get(type);
        if (existing) existing.push(record);
        else itemTypeMap.set(type, [record]);
      }
    }

    const filterGroups = new Map();
    for (const group of this.data('filters')?.result || []) {
      const filters = new Map();
      for (const filter of group.filters || []) {
        filters.set(filter.id, {
          id: filter.id,
          text: filter.text,
          type: filter.type,
          options: (filter.option?.options || []).map((o) => ({ id: o.id, text: o.text }))
        });
      }
      filterGroups.set(group.id, { id: group.id, title: group.title, filters });
    }

    const staticEntries = [];
    for (const group of this.data('static')?.result || []) {
      for (const entry of group.entries || []) {
        staticEntries.push({ id: entry.id, text: entry.text, group: group.id, groupLabel: group.label, image: entry.image });
      }
    }
    const staticById = new Map(staticEntries.map((e) => [e.id, e]));
    const staticByText = new Map();
    for (const entry of staticEntries) {
      if (!entry.text) continue;
      const bucket = staticByText.get(entry.text);
      if (bucket) bucket.push(entry);
      else staticByText.set(entry.text, [entry]);
    }

    this.indexes = { statsEntries, statByNorm, statById, itemTypes, itemTypeMap, filterGroups, staticEntries, staticById, staticByText };
    return this.indexes;
  }

  async leagues() {
    const data = this.data('leagues');
    return (data?.result || []).map((l) => ({ id: l.id, text: l.text, realm: l.realm }));
  }

  /** Current league: configured value, else first league reported by the API. */
  async currentLeague(explicit) {
    if (explicit) return explicit;
    if (this.cfg.league) return this.cfg.league;
    const leagues = await this.leagues();
    return leagues[0]?.id || 'S31赛季';
  }

  status() {
    const out = { game: this.game, label: this.profile.label };
    for (const kind of KINDS) {
      const meta = this.meta.get(kind);
      out[kind] = meta
        ? { fetchedAt: new Date(meta.fetchedAt).toISOString(), ageHours: Number(this.ageHours(kind).toFixed(1)), source: meta.source }
        : null;
    }
    if (this.indexes) {
      out.counts = {
        stats: this.indexes.statsEntries.length,
        itemTypes: this.indexes.itemTypes.length,
        static: this.indexes.staticEntries.length,
        filterGroups: this.indexes.filterGroups.size
      };
    }
    out.warnings = this.warnings;
    return out;
  }
}

let catalogs = new Map();

export function getCatalog(cfg = loadConfig(), game) {
  const id = game || cfg.defaultGame;
  if (!catalogs.has(id)) catalogs.set(id, new Catalog(cfg, id));
  return catalogs.get(id);
}

export async function ensureCatalog(cfg = loadConfig(), { game, force } = {}) {
  const catalog = getCatalog(cfg, game);
  await catalog.ensureLoaded({ force });
  return catalog;
}

/** Force a full re-download (used by the refresh tool). */
export async function refreshCatalog(cfg = loadConfig(), game) {
  const catalog = getCatalog(cfg, game);
  await catalog.ensureLoaded({ force: true });
  return catalog;
}

export function seedFromDirectory(cfg, sourceDir, game) {
  // Copy an existing catalog snapshot into our cache to avoid a cold download.
  const id = game || cfg.defaultGame;
  ensureDirs(cfg, id);
  const copied = [];
  for (const kind of KINDS) {
    const target = path.join(catalogDir(cfg, id), `${kind}.json`);
    if (fs.existsSync(target)) continue;
    const source = path.join(sourceDir, `${kind}.json`);
    if (!fs.existsSync(source)) continue;
    const data = JSON.parse(fs.readFileSync(source, 'utf8'));
    fs.writeFileSync(target, JSON.stringify({ kind, fetchedAt: Date.now(), source: 'seed', data }));
    copied.push(kind);
  }
  return copied;
}
