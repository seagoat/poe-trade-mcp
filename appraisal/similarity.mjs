// Similarity between two mod sets.
//
// Jaccard alone punishes extra "filler" mods, which is exactly backwards for
// appraisal: a listing that shares every mod the target has, plus two junk
// mods, is a good comparable. So the score leans on the overlap coefficient
// (|A∩B| / min(|A|,|B|)) with Jaccard as a secondary term.
//
// Weights combine two things:
//  * domain  — fractured/enchant mods matter more than implicit/crafted ones
//  * value   — market-derived weight per stat id (see value.mjs), so missing a
//              price-driving mod costs more than missing filler
import { DOMAIN_WEIGHTS } from './mods.mjs';

function weightMap(mods, weightOf) {
  const map = new Map();
  for (const mod of mods) {
    if (!mod.id) continue;
    const weight = weightOf(mod);
    if (!map.has(mod.id) || map.get(mod.id) < weight) map.set(mod.id, weight);
  }
  return map;
}

/**
 * @param {Array} targetMods
 * @param {Array} candidateMods
 * @param {object} [options]
 * @param {Record<string,number>} [options.domainWeights]
 * @param {Map<string,number>}   [options.statWeights] market-derived per-stat value
 * @returns {{score:number, overlap:number, jaccard:number}}
 */
export function similarity(targetMods, candidateMods, options = {}) {
  const { domainWeights = DOMAIN_WEIGHTS, statWeights } = options;
  const weightOf = (mod) => (domainWeights[mod.domain] ?? 1) * (statWeights?.get(mod.id) ?? 1);
  const a = weightMap(targetMods, weightOf);
  const b = weightMap(candidateMods, weightOf);
  if (!a.size || !b.size) return { score: 0, overlap: 0, jaccard: 0 };

  let intersection = 0;
  let union = 0;
  let sumA = 0;
  let sumB = 0;
  for (const [id, weight] of a) {
    sumA += weight;
    union += weight;
    if (b.has(id)) intersection += weight;
  }
  for (const [id, weight] of b) {
    sumB += weight;
    if (!a.has(id)) union += weight;
  }

  const jaccard = union ? intersection / union : 0;
  const overlap = intersection / Math.min(sumA, sumB);
  const score = 0.55 * overlap + 0.45 * jaccard;
  return {
    score: Number(score.toFixed(3)),
    overlap: Number(overlap.toFixed(3)),
    jaccard: Number(jaccard.toFixed(3))
  };
}

/**
 * Item level proximity multiplier: an ilvl 85 listing should not anchor an
 * ilvl 68 item just because the mods look alike. Penalty is capped at 40%.
 */
export function ilvlFactor(targetIlvl, candidateIlvl) {
  if (!Number.isFinite(targetIlvl) || !Number.isFinite(candidateIlvl)) return 1;
  const gap = Math.abs(targetIlvl - candidateIlvl);
  return Number((1 - Math.min(gap / 25, 0.4)).toFixed(3));
}

/** Stat ids present on one side only, for explaining the neighbour. */
export function modDiff(targetMods, candidateMods, labelOf = (id) => id) {
  const target = new Map(targetMods.filter((m) => m.id).map((m) => [m.id, m]));
  const candidate = new Map(candidateMods.filter((m) => m.id).map((m) => [m.id, m]));
  const missing = [];
  const extra = [];
  for (const [id, mod] of target) {
    if (!candidate.has(id)) missing.push({ id, domain: mod.domain, text: mod.text || labelOf(id) });
  }
  for (const [id, mod] of candidate) {
    if (!target.has(id)) extra.push({ id, domain: mod.domain, text: mod.text || labelOf(id) });
  }
  return { missing, extra };
}
