// Small shared helpers: timing, hashing, text normalisation, statistics.
import crypto from 'node:crypto';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

export function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Median of a numeric array; returns null for an empty array. */
export function median(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function quantile(values, q) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const pos = (nums.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return nums[lo];
  return nums[lo] + (nums[hi] - nums[lo]) * (pos - lo);
}

/** First number found in a string, as a number. */
export function firstNumber(text) {
  const match = String(text).match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Fold full-width ASCII (U+FF01..U+FF5E) and a few typographic variants. */
function normalizeWidth(text) {
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\uFB01]/g, 'fi');
}

/**
 * Normalise a stat template or a rolled mod line so both sides compare equal.
 *
 * PoE2 templates omit the leading sign ("# 生命上限") while the item line keeps
 * it ("+55 生命上限"), so a leading "+" is dropped on both sides.
 *
 * "＋25 最大生命"      -> "# 最大生命"
 * "+# 最大生命"         -> "# 最大生命"
 * "增加 45% 火焰伤害"   -> "增加 #% 火焰伤害"
 * "附加 (5-11) 基础物理伤害" -> "附加 # 基础物理伤害"
 */
export function normalizeStatText(text) {
  if (text == null) return '';
  let s = text === null || text === undefined ? '' : String(text).replace(/\r/g, '');
  s = normalizeWidth(s);
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^\+\s*/, '');
  // Ranges such as (20-30) or ( 5 - 11 ) collapse to a single placeholder.
  s = s.replace(/\(\s*\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*\)/g, '#');
  // Remaining rolled numbers become the same placeholder used by templates.
  s = s.replace(/\d+(?:\.\d+)?/g, '#');
  return s.replace(/\s+/g, ' ').trim();
}

/** Strip trade-site markup such as "(augmented)" / "(implicit)" from a line. */
export function stripMarkup(text) {
  return String(text).replace(/\s*\((?:augmented|implicit|explicit|enchant|crafted|fractured|scourge|crucible|unscalable[^)]*)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
}

/** Longest common subsequence ratio, cheap fuzzy score for short strings. */
export function similarity(a, b) {
  if (a === b) return 1;
  const s1 = [...a];
  const s2 = [...b];
  if (!s1.length || !s2.length) return 0;
  const width = s2.length;
  let previous = new Uint32Array(width + 1);
  let current = new Uint32Array(width + 1);
  for (let i = 1; i <= s1.length; i += 1) {
    for (let j = 1; j <= width; j += 1) {
      current[j] = s1[i - 1] === s2[j - 1]
        ? previous[j - 1] + 1
        : Math.max(previous[j], current[j - 1]);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[width] / Math.max(s1.length, s2.length);
}

/** Format a number with at most `digits` decimals and no trailing zeros. */
export function num(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return null;
  const rounded = Number(value.toFixed(digits));
  return Number.isInteger(rounded) ? rounded : rounded;
}
