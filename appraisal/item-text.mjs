// Parsing of in-game clipboard item text (Ctrl+C) and PoB <Item> text.
// Chinese and English clients are both understood because the key names are
// matched in either language.
import { firstNumber, stripMarkup } from '../src/util.mjs';

const RARITY = {
  普通: 'normal',
  normal: 'normal',
  魔法: 'magic',
  magic: 'magic',
  稀有: 'rare',
  rare: 'rare',
  传奇: 'unique',
  unique: 'unique',
  唯一: 'unique',
  通货: 'currency',
  currency: 'currency',
  技能宝石: 'gem',
  gem: 'gem',
  宝石: 'gem',
  地图: 'map',
  map: 'map'
};

const FLAGS = [
  ['已腐化', 'corrupted'],
  ['Corrupted', 'corrupted'],
  ['已鉴定', 'identified'],
  ['未鉴定', 'unidentified'],
  ['Unidentified', 'unidentified'],
  ['复制品', 'mirrored'],
  ['Mirrored', 'mirrored'],
  ['分裂', 'split'],
  ['Split', 'split'],
  ['预知未来', 'foreseeing'],
  ['Foreseeing', 'foreseeing'],
  ['无形', 'intangibility'],
  ['Intangibility', 'intangibility']
];

const REQUIREMENT_KEYS = /^(等级|Level|力量|Str|Strength|敏捷|Dex|Dexterity|智慧|Int|Intelligence)$/i;

const SECTION_SPLIT = /^\s*[-–—]{6,}\s*$/;

function keyValue(line) {
  const match = line.match(/^([^:：]{1,24})[:：]\s*(.*)$/);
  if (!match) return null;
  return { key: match[1].trim(), value: match[2].trim() };
}

export function splitSections(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const sections = [];
  let current = [];
  for (const line of lines) {
    if (SECTION_SPLIT.test(line)) {
      if (current.some((l) => l.trim())) sections.push(current);
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.some((l) => l.trim())) sections.push(current);
  return sections;
}

export function parseRarity(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (RARITY[text]) return RARITY[text];
  const lower = text.toLowerCase();
  if (RARITY[lower]) return RARITY[lower];
  for (const [key, code] of Object.entries(RARITY)) {
    if (text.includes(key)) return code;
  }
  return null;
}

export function parseSockets(value) {
  const text = String(value || '').trim();
  if (!text) return { sockets: null, links: null, socketText: null };
  const groups = text.split(/\s+/).filter(Boolean);
  let total = 0;
  let links = 1;
  for (const group of groups) {
    const count = group.split('-').length;
    total += count;
    links = Math.max(links, count);
  }
  return { sockets: total, links: total ? links : null, socketText: text };
}

/**
 * Parse clipboard/PoB item text into a structured description.
 * Returns null when the text does not look like an item.
 */
export function parseItemText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const sections = splitSections(raw);
  if (!sections.length) return null;

  const header = sections[0].map((l) => l.trim()).filter(Boolean);
  const result = {
    itemClass: null,
    rarity: null,
    rarityCode: null,
    name: null,
    baseType: null,
    nameLines: [],
    itemLevel: null,
    quality: null,
    sockets: null,
    links: null,
    socketText: null,
    stackSize: null,
    corrupted: false,
    identified: true,
    mirrored: false,
    split: false,
    properties: {},
    requirements: {},
    mods: [],
    sections
  };

  let consumed = 0;
  for (const line of header) {
    const kv = keyValue(line);
    if (kv && /^(物品类别|Item Class)$/i.test(kv.key)) {
      result.itemClass = kv.value;
      consumed += 1;
      continue;
    }
    if (kv && /^(稀有度|Rarity)$/i.test(kv.key)) {
      result.rarity = kv.value;
      result.rarityCode = parseRarity(kv.value);
      consumed += 1;
      continue;
    }
    result.nameLines.push(line);
  }
  if (!result.itemClass && !result.rarity) return null;

  if (result.nameLines.length >= 2) {
    result.name = result.nameLines[0].replace(/\s*<<.*?>>\s*/g, '').trim();
    result.baseType = result.nameLines[result.nameLines.length - 1].trim();
  } else if (result.nameLines.length === 1) {
    result.baseType = result.nameLines[0].trim();
  }

  for (const section of sections.slice(1)) {
    let inRequirements = false;
    for (const rawLine of section) {
      const line = rawLine.trim();
      if (!line) continue;

      const flag = FLAGS.find(([label]) => line === label || line.startsWith(`${label} `));
      if (flag) {
        const [, name] = flag;
        if (name === 'unidentified') result.identified = false;
        else if (name === 'identified') result.identified = true;
        else result[name] = true;
        continue;
      }

      const kv = keyValue(line);
      if (kv) {
        if (/^(需求|Requirements?)$/i.test(kv.key)) {
          inRequirements = true;
          // PoE2 writes requirements inline: "需求: 等级 65, 力量 30"
          if (kv.value) {
            const pairs = /(等级|Level|力量|Str(?:ength)?|敏捷|Dex(?:terity)?|智慧|Int(?:elligence)?)\s*[:：]?\s*(\d+)/gi;
            let match;
            while ((match = pairs.exec(kv.value)) !== null) {
              result.requirements[match[1]] = Number(match[2]);
            }
          }
          continue;
        }
        if (inRequirements && REQUIREMENT_KEYS.test(kv.key)) {
          result.requirements[kv.key] = firstNumber(kv.value);
          continue;
        }
        const cleanValue = stripMarkup(kv.value);
        const key = kv.key;
        if (/^(物品等级|Item Level)$/i.test(key)) result.itemLevel = firstNumber(cleanValue);
        else if (/^(品质|Quality)$/i.test(key)) result.quality = firstNumber(cleanValue);
        else if (/^(插槽|Sockets)$/i.test(key)) Object.assign(result, parseSockets(cleanValue));
        else if (/^(堆叠数量|Stack Size)$/i.test(key)) result.stackSize = firstNumber(cleanValue);
        else if (/^(等级|Level)$/i.test(key)) result.requirements[key] = firstNumber(cleanValue);
        else if (/^(地图阶级|Map Tier)$/i.test(key)) result.properties.mapTier = firstNumber(cleanValue);
        else result.properties[key] = cleanValue;
        continue;
      }

      const requirement = line.match(/^(等级|Level|力量|Str(?:ength)?|敏捷|Dex(?:terity)?|智慧|Int(?:elligence)?)\s*[:：]?\s*(\d+)/i);
      if (inRequirements && requirement) {
        result.requirements[requirement[1]] = Number(requirement[2]);
        continue;
      }
      if (/^(注意|Note)[:：]/i.test(line)) continue;

      result.mods.push({ text: line, cleaned: stripMarkup(line) });
    }
  }

  if (result.quality === null) result.quality = 0;
  if (result.rarityCode === 'unique' && result.nameLines.length === 1) result.name = result.baseType;
  return result;
}

/**
 * Find the catalog base type for the item. Magic items put prefix/suffix on the
 * same line as the base ("灼热的 铁弓"), so the longest catalog type contained
 * in any candidate line wins.
 */
export function resolveBaseType(catalog, parsed) {
  const index = catalog?.index;
  if (!index) return parsed?.baseType || null;
  const candidates = [parsed?.baseType, ...(parsed?.nameLines || [])].filter(Boolean);
  for (const candidate of candidates) {
    if (index.itemTypeMap.has(candidate)) return candidate;
  }
  let best = null;
  for (const candidate of candidates) {
    for (const entry of index.itemTypes) {
      if (!entry.type) continue;
      if (candidate.includes(entry.type) && (!best || entry.type.length > best.length)) best = entry.type;
    }
  }
  return best || parsed?.baseType || null;
}

/** True when the text plausibly is an item rather than something else. */
export function looksLikeItemText(text) {
  const raw = String(text || '');
  return /(物品类别|Item Class)[:：]/.test(raw) || /(稀有度|Rarity)[:：]/.test(raw);
}
