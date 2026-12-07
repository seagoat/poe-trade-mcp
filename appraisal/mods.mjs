// Mod extraction for both sides of an appraisal:
//  * the player's item (local snapshot: mod text grouped by origin)
//  * a market listing (trade API: item.extended.mods with stat hashes + domains)
//
// Both end up as [{ id, domain, text, value?, tier? }] so similarity can work on
// stat ids instead of text.
import { resolveStat } from '../src/stats.mjs';
import { firstNumber } from '../src/util.mjs';

/** How much each mod origin contributes to "is this the same item". */
export const DOMAIN_WEIGHTS = {
  fractured: 1.4,
  enchant: 1.2,
  explicit: 1.0,
  scourge: 0.9,
  implicit: 0.6,
  crafted: 0.5,
  veiled: 0.8,
  desecrated: 0.8,
  utility: 0.7
};

const LOCAL_ORIGINS = [
  ['fracturedMods', 'fractured'],
  ['enchantMods', 'enchant'],
  ['explicitMods', 'explicit'],
  ['implicitMods', 'implicit'],
  ['craftedMods', 'crafted'],
  ['veiledMods', 'veiled'],
  ['desecratedMods', 'desecrated'],
  ['scourgeMods', 'scourge'],
  ['utilityMods', 'utility']
];

// Cluster-jewel notables render as "…为[affliction_notable_x|屠夫呼唤]"; the
// bracket carries a stable id and the CN name. Neither side resolves this text
// to a trade stat id, so we key on the bracket itself.
//
// Other brackets are stat references, not notables: "[PlayerItemRarity|物品稀有度] +26%"
// must resolve to the real stat, otherwise it becomes `notable:物品稀有度` and the
// trade API rejects the query ("Invalid stat provided").
const BRACKET = /\[([a-z0-9_]+)\|([^\]]+)\]/i;
const NOTABLE_BRACKET = /^affliction_notable_/i;

export function bracketKey(text) {
  const match = String(text || '').match(BRACKET);
  if (!match) return null;
  if (!NOTABLE_BRACKET.test(match[1])) return null;
  return { key: `notable:${match[2]}`, rawId: match[1], name: match[2] };
}

/** "[PlayerItemRarity|物品稀有度] +26%" -> "物品稀有度 +26%" */
export function stripBracketText(text) {
  return String(text || '').replace(/\[[a-z0-9_]+\|([^\]]+)\]/gi, '$1');
}

function toMod({ text, domain, id, value, tier, score }) {
  const bracket = bracketKey(text);
  if (bracket) {
    return { id: bracket.key, domain, text: bracket.name, raw: text, value, tier, score: 1, notable: true };
  }
  return { id, domain, text, value, tier, score };
}

/**
 * Local snapshot item -> mod list. Origins let us resolve against the matching
 * stat bucket (crafted text resolves to crafted.stat_*, not the explicit one).
 */
export function localItemMods(item, catalog) {
  const out = [];
  for (const [field, domain] of LOCAL_ORIGINS) {
    for (const text of item?.[field] || []) {
      const resolved = resolveStat(catalog, stripBracketText(text), { type: domain });
      out.push(
        toMod({
          text,
          domain,
          id: resolved?.id || null,
          value: firstNumber(text),
          score: resolved?.score ?? 0
        })
      );
    }
  }
  return out;
}

/** Trade API item -> mod list. CN PoE1 returns mod *objects* with stat hashes. */
export function apiItemMods(apiItem, catalog) {
  const out = [];
  for (const [field, domain] of LOCAL_ORIGINS) {
    for (const entry of apiItem?.[field] || []) {
      const objectForm = entry && typeof entry === 'object';
      const text = objectForm ? entry.description : String(entry);
      const hash = objectForm ? String(entry.hash || '') : '';
      const id = hash.replace(/^(stat|mod)\./, '');
      let resolvedId = /^[a-z_]+\.[a-z0-9_|]+$/i.test(id) ? id : null;
      // Older payloads (or plain-string mods) carry no hash: fall back to text.
      if (!resolvedId && text && catalog) {
        resolvedId = resolveStat(catalog, stripBracketText(text), { type: domain })?.id || null;
      }
      const magnitudes = objectForm ? entry.mods?.[0]?.magnitudes || [] : [];
      // `description` carries the ROLLED value ("+24 敏捷"); `magnitudes` is the
      // tier range ("23-27"), so it must not be used as the roll.
      const rolled = firstNumber(text);
      let value = Number.isFinite(rolled) ? rolled : null;
      if (value === null && magnitudes.length === 1) value = Number(magnitudes[0].min);
      if (value === null && magnitudes.length > 1) {
        const nums = magnitudes.map((m) => Number(m.min)).filter((n) => Number.isFinite(n));
        if (nums.length) value = nums.reduce((a, b) => a + b, 0) / nums.length;
      }
      out.push(
        toMod({
          text,
          domain: (objectForm && entry.domain) || domain,
          id: resolvedId,
          value: Number.isFinite(value) ? value : null,
          tier: objectForm ? entry.mods?.[0]?.tier : undefined
        })
      );
    }
  }
  return out;
}

/** True when every mod resolved to a stat id (i.e. nothing fell back to text). */
export function unresolvedMods(mods) {
  return mods.filter((mod) => !mod.id).map((mod) => mod.text);
}

/** Human label for a stat id, via the trade catalog. */
export function statLabel(catalog, id) {
  return catalog?.index?.statById?.get(id)?.text || id;
}
