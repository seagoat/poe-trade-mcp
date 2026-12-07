// Audit: do currency names resolve exactly, and how many would the old fuzzy
// matcher have silently swapped for a different item?
//
// Run: node appraisal/audit-currency.mjs [--verbose]
import { loadCurrency, lookupCurrency, suggestCurrency } from './currency.mjs';
import { loadItems, isCorpseItem } from './source.mjs';
import { similarity } from '../src/util.mjs';

const strip = (text) => String(text).replace(/[的之匠]/g, '');

/** What the old lookup did: substring containment, then 0.72 similarity. */
function oldFuzzyMatch(table, name) {
  const needle = String(name).trim();
  const partial = table.rows.find((row) => row.name.includes(needle) || needle.includes(row.name));
  if (partial) return { row: partial, reason: 'substring' };
  let best = null;
  for (const row of table.rows) {
    const score = similarity(strip(needle), strip(row.name));
    if (score >= 0.72 && (!best || score > best.score)) best = { row, score };
  }
  return best ? { row: best.row, reason: `similarity ${best.score}` } : null;
}

const verbose = process.argv.includes('--verbose');
const seasonArg = process.argv.indexOf('--season');
const leagueArg = process.argv.indexOf('--league');
const table = await loadCurrency({
  season: seasonArg > -1 ? process.argv[seasonArg + 1] : undefined,
  league: leagueArg > -1 ? process.argv[leagueArg + 1] : undefined
});
const { items, snapshotId } = loadItems();
const currency = items.filter(
  (item) => String(item.rarity || '').toLowerCase() === 'currency' && !isCorpseItem(item)
);

const miss = [];
const traps = [];
for (const item of currency) {
  const name = item.typeLine || item.baseType;
  if (lookupCurrency(table, name)) continue;
  const suggestions = suggestCurrency(table, name);
  const old = oldFuzzyMatch(table, name);
  miss.push({ name, suggestions });
  if (old) traps.push({ name, wrong: old.row.name, wrongPrice: old.row.buy, reason: old.reason });
}

console.log(`快照 ${snapshotId}：通货 ${currency.length} 件（已排除灵柩）`);
console.log(`行情表：${table.game} / 赛季 ${table.season ?? 'current'}（${table.count} 条）`);
console.log(`精确命中：${currency.length - miss.length} 件`);
console.log(`精确未命中：${miss.length} 件`);
console.log(`其中旧逻辑会错配到别的物品：${traps.length} 件\n`);

if (traps.length) {
  console.log('旧模糊匹配会犯的错：');
  for (const trap of traps) {
    console.log(`  ${trap.name}  →  ${trap.wrong}（${trap.wrongPrice} 混沌石，${trap.reason}）`);
  }
  console.log('');
}

for (const entry of miss) {
  const hint = entry.suggestions.length ? `  相近：${entry.suggestions.join(' / ')}` : '';
  console.log(`  未命中：${entry.name}${hint}`);
}

if (verbose) {
  console.log('\n全部命中项：');
  for (const item of currency) {
    const row = lookupCurrency(table, item.typeLine || item.baseType);
    if (row) console.log(`  ${row.name}  ×${item.stackSize || 1}  ${row.buy} ${row.unit}`);
  }
}
