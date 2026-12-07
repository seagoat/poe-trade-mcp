// Reads the player's own items from the local poe1cn snapshot.
//
// The snapshot's normalized items already separate mods by origin
// (implicit / explicit / crafted / fractured / enchant), which is exactly what
// appraisal needs: a crafted mod and a fractured mod are worth very different
// amounts even when their text looks similar.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ROOT = 'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe1_cn';

/** Newest snapshot directory id (YYYYMMDD-HHMMSS) or null. */
export function snapshotIds(root = DEFAULT_ROOT) {
  const dir = path.join(root, 'data', 'snapshots');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^\d{8}-\d{6}$/.test(name))
    .sort()
    .reverse();
}

export function snapshotPath(root, snapshotId, file = 'normalized/items.json') {
  return path.join(root, 'data', 'snapshots', snapshotId, file);
}

/**
 * Read and validate one snapshot's items.
 *
 * A force-killed pipeline can leave a directory with no items.json, or with a
 * half-written one, so an existing directory is not proof of a usable snapshot.
 * @returns {{file: string, items: Array}|null}
 */
function readSnapshotItems(root, snapshotId) {
  const file = snapshotPath(root, snapshotId);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size < 2) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // truncated / invalid JSON from a killed writer
  }
  const items = Array.isArray(raw) ? raw : raw.items || raw.result || [];
  return Array.isArray(items) && items.length ? { file, items } : null;
}

/**
 * The primary character's latest snapshot.
 *
 * The pipeline writes data/latest.txt for the main character and keeps alts in
 * data/index.json only. Picking "newest directory" would therefore silently
 * follow an alt's fetch, which is exactly the cross-character mix-up C-11 is
 * about; the primary pointer wins when it is usable.
 */
export function primarySnapshotId(root = DEFAULT_ROOT) {
  try {
    const text = fs.readFileSync(path.join(root, 'data', 'latest.txt'), 'utf8').trim();
    return /^\d{8}-\d{6}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a snapshot to usable items, skipping empty or broken directories.
 * @returns {{snapshotId: string, file: string, items: Array, skipped: string[], resolvedFrom: 'explicit'|'latest.txt'|'newest'}}
 */
export function resolveSnapshot(root = DEFAULT_ROOT, requestedId) {
  const skipped = [];
  if (requestedId) {
    const loaded = readSnapshotItems(root, requestedId);
    if (!loaded) throw new Error(`快照 ${requestedId} 没有可用的 normalized/items.json`);
    return { snapshotId: requestedId, ...loaded, skipped, resolvedFrom: 'explicit' };
  }

  const primary = primarySnapshotId(root);
  if (primary) {
    const loaded = readSnapshotItems(root, primary);
    if (loaded) return { snapshotId: primary, ...loaded, skipped, resolvedFrom: 'latest.txt' };
    skipped.push(primary);
  }

  for (const id of snapshotIds(root)) {
    if (id === primary) continue;
    const loaded = readSnapshotItems(root, id);
    if (loaded) return { snapshotId: id, ...loaded, skipped, resolvedFrom: 'newest' };
    skipped.push(id);
  }
  throw new Error(
    `没有可用快照：${path.join(root, 'data', 'snapshots')} 下没有含 normalized/items.json 的目录`
  );
}

/** Newest usable snapshot id, or null. */
export function latestSnapshot(root = DEFAULT_ROOT) {
  try {
    return resolveSnapshot(root).snapshotId;
  } catch {
    return null;
  }
}

/**
 * Load normalized items for a snapshot (default: newest usable).
 * Returns { snapshotId, items, file, skipped }.
 */
export function loadItems({ root = DEFAULT_ROOT, snapshotId } = {}) {
  const { snapshotId: id, items, file, skipped, resolvedFrom } = resolveSnapshot(root, snapshotId);
  return { snapshotId: id, items, file, skipped, resolvedFrom };
}

export function findItem(items, { itemKey, slot, name } = {}) {
  if (itemKey) return items.find((item) => item.itemKey === itemKey) || null;
  if (slot) {
    const matches = items.filter((item) => item.slot === slot || item.inventoryId === slot);
    return matches.find((item) => item.rarity === 'rare') || matches[0] || null;
  }
  if (name) {
    const needle = String(name).toLowerCase();
    return items.find((item) => String(item.name || '').toLowerCase().includes(needle)) || null;
  }
  return null;
}

/** Equipment slots in a stable, human-friendly order. */
export function equipmentItems(items) {
  const SLOT_ORDER = [
    'Weapon1', 'Weapon2', 'Helm', 'BodyArmour', 'Gloves', 'Boots', 'Amulet', 'Ring1', 'Ring2', 'Belt',
    'Flask1', 'Flask2', 'Flask3', 'Flask4', 'Flask5'
  ];
  const rank = (slot) => {
    const index = SLOT_ORDER.indexOf(slot);
    return index === -1 ? 99 : index;
  };
  return items
    .filter((item) => item.locationKind === 'equipment')
    .sort((a, b) => rank(a.slot) - rank(b.slot));
}

/** Compact one-line label for --list. */
export function describeItem(item) {
  const mods = (item.explicitMods || []).length + (item.implicitMods || []).length + (item.craftedMods || []).length;
  return `${item.slot || item.inventoryId || '-'}\t${item.rarity || '?'}\t${item.baseType || item.typeLine || '?'}\tilvl=${item.ilvl ?? '?'}\tmods=${mods}\t${item.itemKey}`;
}

/** Candidate appraisal targets: rare equipment plus rare stash items of a base. */
export function listCandidates(items, { base, limit = 40 } = {}) {
  let pool = items.filter((item) => item.rarity === 'rare' && item.baseType);
  if (base) pool = pool.filter((item) => item.baseType === base);
  return pool.slice(0, limit);
}

/**
 * Resolve an item's trade "base type" and catalog group.
 *
 * Snapshot typeLines carry variant prefixes ("次级 灵体兜帽") that the trade
 * catalog does not ("灵体兜帽"), so take the longest catalog type contained in
 * the line rather than trusting typeLine verbatim.
 */
export function resolveTradeType(catalog, item) {
  const index = catalog?.index;
  const candidates = [item?.baseType, item?.typeLine, ...(item?.nameLines || [])].filter(Boolean);
  let best = null;
  for (const candidate of candidates) {
    for (const record of index?.itemTypes || []) {
      if (!record.type) continue;
      if (candidate === record.type) {
        return { type: record.type, group: record.group, groupLabel: record.groupLabel, exact: true };
      }
      if (candidate.includes(record.type) && (!best || record.type.length > best.type.length)) {
        best = { type: record.type, group: record.group, groupLabel: record.groupLabel, exact: false };
      }
    }
  }
  return best || { type: item?.baseType || item?.typeLine || null, group: null, groupLabel: null, exact: false };
}

/** Catalog groups whose items are priced by their mods (equipment). */
export const EQUIPMENT_GROUPS = new Set([
  'weapon',
  'armour',
  'accessory',
  'jewel',
  'flask',
  'tincture'
]);

/** Corpses (灵柩) are the one item kind the CN API reports with the currency
 *  frame type (frameType 5), so `rarity` alone lies about them. The giveaway is
 *  the 灵柩等级 / 怪物类型 property block. */
export function isCorpseItem(item) {
  return (item?.properties || []).some((property) => String(property?.name || '').includes('灵柩等级'));
}

/**
 * What kind of pricing applies to this item.
 * @returns {'currency'|'unique'|'equipment'|'typed'}
 */
export function itemKindOf(item, catalog) {
  const rarity = String(item?.rarity || '').toLowerCase();
  const { group } = resolveTradeType(catalog, item);
  // Corpses must be checked before the currency shortcut: the pipeline labels
  // them `rarity: "currency"` because the API gives them frameType 5.
  if (group === 'corpse' || isCorpseItem(item)) return 'typed';
  if (rarity === 'currency') return 'currency';
  if (rarity === 'unique') return 'unique';
  if (group && EQUIPMENT_GROUPS.has(group)) return 'equipment';
  // Gems, cards, viscera, corpses, charts, ... are priced by type, not by mods.
  return 'typed';
}
export function itemFromApi(apiItem = {}) {
  const flat = (list) => (list || []).map((entry) => (typeof entry === 'string' ? entry : entry?.description)).filter(Boolean);
  return {
    itemKey: `market:${apiItem.id || ''}`,
    name: apiItem.name || null,
    typeLine: apiItem.typeLine,
    baseType: apiItem.baseType || apiItem.typeLine,
    rarity: String(apiItem.rarity || '').toLowerCase(),
    ilvl: apiItem.ilvl,
    corrupted: apiItem.corrupted,
    implicitMods: flat(apiItem.implicitMods),
    explicitMods: flat(apiItem.explicitMods),
    craftedMods: flat(apiItem.craftedMods),
    fracturedMods: flat(apiItem.fracturedMods),
    enchantMods: flat(apiItem.enchantMods)
  };
}
