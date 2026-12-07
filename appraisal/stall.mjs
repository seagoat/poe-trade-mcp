// Appraise every active stall listing (my_market listings) with the current
// pricing engine, so you can see: my ask vs the engine's floor, and whether the
// floor is stale (an unsold ask) or a live price.
//
// Usage:
//   node appraisal/stall.mjs --account '布萊恩#5012' [--league S31赛季]
//        [--max-items 47] [--only-stagnant] [--selection lift|probe] [--json]
//
// Cost: rare/unique items need a base pool (~25 requests, cached per base for
// 6h); gems/cards/viscera/corpses are type-only (~3 requests). Everything goes
// through the shared rate limiter, so a full stall takes tens of minutes.
import { loadConfig } from '../src/config.mjs';
import { ensureCatalog } from '../src/catalog.mjs';
import { getClient } from '../src/http.mjs';
import { appraise } from './appraise.mjs';
import { itemFromApi } from './source.mjs';
import { loadCurrency } from './currency.mjs';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const arg = (name, fallback = undefined) => {
  const i = argv.indexOf(name);
  return i > -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(name);

const account = arg('--account');
if (!account) {
  console.error("需要 --account '布萊恩#5012'（市集按账号过滤挂单）");
  process.exit(2);
}
const maxItems = Number(arg('--max-items', '999'));
const onlyStagnant = flag('--only-stagnant');
const selection = arg('--selection', 'lift');
const asJson = flag('--json');
const stagnantHours = Number(arg('--stagnant-hours', '48'));
// Long batches get interrupted by the IP budget; append every finished row and
// skip ids already present on the next run.
const outFile = arg('--out');
const resumeFile = arg('--resume');

const doneIds = new Set();
if (resumeFile) {
  try {
    for (const line of fs.readFileSync(resumeFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row.id) doneIds.add(row.id);
      } catch {
        // ignore a truncated last line
      }
    }
  } catch {
    // no resume file yet
  }
}
const outPath = resumeFile || outFile || null;

const FRAME_TYPES = { 0: 'normal', 1: 'magic', 2: 'rare', 3: 'unique', 4: 'gem', 5: 'currency', 6: 'card', 7: 'quest', 8: 'prophecy', 9: 'relic' };

const cfg = loadConfig();
const catalog = await ensureCatalog(cfg, { game: 'poe1' });
const client = getClient(cfg, 'poe1');
const league = await catalog.currentLeague(arg('--league'));
const currency = await loadCurrency({ league });
const divine = currency.chaosPerDivine || 0;

const toChaos = (amount, unit) => (unit === 'divine' ? amount * divine : amount);

function progress(message) {
  process.stderr.write(`[stall] ${message}\n`);
}

progress(`league=${league} account=${account}`);

const search = await client.search(league, {
  query: {
    status: { option: 'any' },
    filters: { trade_filters: { filters: { account: { input: account } } } }
  },
  sort: { price: 'desc' }
});
const ids = search.result || [];
progress(`挂单总数=${search.total ?? ids.length}，本次评估 ${Math.min(ids.length, maxItems)} 条`);

const details = [];
for (let i = 0; i < ids.length && details.length < maxItems; i += 10) {
  const batch = ids.slice(i, i + 10);
  const fetched = await client.fetch(batch, search.id);
  for (const entry of fetched?.result || []) details.push(entry);
}

const now = Date.now();
const rows = [];
const pad = (value, width) => String(value ?? '').padEnd(width);

function printRow(row) {
  if (row.error) {
    console.log(`${pad(`${row.myPrice}${row.myCurrency === 'divine' ? 'd' : 'c'}`, 10)}${pad('ERR', 10)}${pad('-', 7)}${pad('-', 8)}${pad(row.stagnant ? '淤积' : '-', 9)}${row.label}  ${row.error}`);
    return;
  }
  const est = row.estChaos === null ? '-' : `${row.estChaos}c`;
  const delta = row.deltaPct === null ? '-' : `${row.deltaPct > 0 ? '+' : ''}${row.deltaPct}%`;
  const age = row.ageHours === null ? '?' : `${(row.ageHours / 24).toFixed(1)}d`;
  console.log(
    pad(`${row.myChaos}c`, 10) + pad(est, 10) + pad(delta, 7) + pad(row.classification ?? '-', 8) + pad(age, 9) +
      row.label + (row.stagnant ? ' ⏳' : '')
  );
}

if (!asJson) {
  console.log(`\n联盟 ${league}｜挂单 ${details.length} 条（神圣石=${divine}c 换算，逐条输出）\n`);
  console.log(pad('我的价', 10) + pad('估价', 10) + pad('差%', 7) + pad('判定', 8) + pad('挂了', 9) + '物品');
}

for (const entry of details.slice(0, maxItems)) {
  if (doneIds.has(entry.id)) continue;
  const item = entry.item || {};
  const listing = entry.listing || {};
  const price = listing.price || {};
  const indexedHours = listing.indexed ? (now - Date.parse(listing.indexed)) / 3600000 : null;
  const stagnant = indexedHours !== null && indexedHours >= stagnantHours;
  if (onlyStagnant && !stagnant) continue;

  const rarity = String(item.rarity || FRAME_TYPES[item.frameType] || '').toLowerCase();
  const base = item.baseType || item.typeLine;
  const label = `${item.name ? item.name + ' ' : ''}${item.typeLine || base}`;
  progress(`估价中：${label}（挂 ${price.amount} ${price.currency}${stagnant ? '，已淤积' : ''}）`);

  try {
    const target = { ...itemFromApi(item), rarity };
    const result = await appraise({ targetItem: target, league, selection, currency: 'chaos' });
    const estimate = result.estimate || {};
    const mine = toChaos(Number(price.amount || 0), price.currency);
    const theirs = estimate.price == null ? null : toChaos(Number(estimate.price), estimate.currency);
    rows.push({
      id: entry.id,
      label,
      base,
      rarity,
      kind: result.kind,
      myPrice: Number(price.amount || 0),
      myCurrency: price.currency,
      myChaos: Number(mine.toFixed(2)),
      estPrice: estimate.price,
      estCurrency: estimate.currency,
      estChaos: theirs === null ? null : Number(theirs.toFixed(2)),
      deltaPct: theirs ? Number((((mine - theirs) / theirs) * 100).toFixed(0)) : null,
      classification: estimate.classification,
      ageHours: indexedHours === null ? null : Number(indexedHours.toFixed(1)),
      stagnant,
      freshness: estimate.freshness || null,
      note: result.note || null
    });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    rows.push({ id: entry.id, label, base, rarity, error: message, myPrice: price.amount ?? null, myCurrency: price.currency ?? null, stagnant });
    if (!asJson) printRow(rows[rows.length - 1]);
    if (outPath) fs.appendFileSync(outPath, JSON.stringify(rows[rows.length - 1]) + '\n');
    // The IP budget (600/3h) is easy to exhaust with a full stall run; once the
    // limiter refuses to wait, every later item would fail too. Stop and report.
    if (/rate limit/i.test(message)) {
      progress('限流额度耗尽，提前结束（剩余条目未评估）');
      break;
    }
    continue;
  }
  if (!asJson) printRow(rows[rows.length - 1]);
  if (outPath) fs.appendFileSync(outPath, JSON.stringify(rows[rows.length - 1]) + '\n');
}

if (asJson) {
  process.stdout.write(JSON.stringify({ league, account, count: rows.length, rows }, null, 2) + '\n');
} else {
  const ok = rows.filter((row) => !row.error);
  const overpriced = ok.filter((row) => row.deltaPct !== null && row.deltaPct > 100).length;
  const stale = ok.filter((row) => row.classification === 'stale').length;
  console.log(`\n合计 ${rows.length} 条：估价高于基准 2 倍的 ${overpriced} 条；基准已搁置（stale）的 ${stale} 条。`);
}
