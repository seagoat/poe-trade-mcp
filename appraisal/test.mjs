// Offline tests for the appraisal maths (no network).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { similarity, ilvlFactor } from './similarity.mjs';
import { computeModValues } from './value.mjs';
import { depthFloor, byCurrency, ageHours, freshness, freshFloor } from './estimate.mjs';
import { apiItemMods, bracketKey, stripBracketText } from './mods.mjs';
import { variantStats } from './appraise.mjs';
import { normalizeSummary, formatChaos, lookupCurrency, suggestCurrency, resolveCurrency, parentHint, resolveSeason, currencyCacheFile, gameVersion } from './currency.mjs';
import { spearman, classifyProbe } from './probe.mjs';
import { resolveTradeType, itemKindOf, isCorpseItem, latestSnapshot, loadItems } from './source.mjs';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n     ${error.message}`);
    process.exitCode = 1;
  }
}

const mod = (id, domain = 'explicit') => ({ id, domain, text: id });

test('identical mod sets score 1', () => {
  const a = [mod('explicit.stat_1'), mod('explicit.stat_2')];
  assert.equal(similarity(a, a).score, 1);
});

test('extra filler mods do not destroy similarity (overlap coefficient)', () => {
  const target = [mod('explicit.stat_1'), mod('explicit.stat_2'), mod('explicit.stat_3')];
  const withFiller = [mod('explicit.stat_1'), mod('explicit.stat_2'), mod('explicit.stat_9')];
  const result = similarity(target, withFiller);
  // 2 of 3 shared -> overlap ~0.67, jaccard 0.5
  assert.ok(result.overlap > 0.6, `overlap=${result.overlap}`);
  assert.ok(result.score > 0.55, `score=${result.score}`);
});

test('crafted mods weigh less than explicit ones', () => {
  const target = [mod('explicit.stat_1'), mod('crafted.stat_2', 'crafted')];
  const explicitReplace = [mod('explicit.stat_1'), mod('explicit.stat_2')];
  const craftedMatch = [mod('explicit.stat_1'), mod('crafted.stat_2', 'crafted')];
  assert.ok(similarity(target, craftedMatch).score > similarity(target, explicitReplace).score);
});

test('market value weights make a missing price driver hurt more', () => {
  const target = [mod('explicit.stat_life'), mod('explicit.stat_driver')];
  const withoutDriver = [mod('explicit.stat_life')];
  const statWeights = new Map([
    ['explicit.stat_life', 1.0],
    ['explicit.stat_driver', 2.0]
  ]);
  const plain = similarity(target, withoutDriver).score;
  const weighted = similarity(target, withoutDriver, { statWeights }).score;
  assert.ok(weighted < plain, `weighted=${weighted} plain=${plain}`);
});

test('ilvl proximity caps the penalty at 40%', () => {
  assert.equal(ilvlFactor(80, 80), 1);
  assert.equal(ilvlFactor(80, 90), 0.6);
  assert.equal(ilvlFactor(80, 40), 0.6);
});

test('computeModValues ranks a high-price-only mod above a spread-out mod', () => {
  // 24 listings, prices 1..24 chaos. "driver" only appears on the 8 most expensive.
  const items = Array.from({ length: 24 }, (_, index) => ({
    id: `item${index}`,
    price: { amount: index + 1, currency: 'chaos' },
    mods: [
      ...(index >= 16 ? [mod('explicit.stat_driver')] : []),
      ...(index % 2 === 0 ? [mod('explicit.stat_common')] : [mod('explicit.stat_filler')])
    ]
  }));
  const { weights, stats } = computeModValues(items);
  assert.ok(weights.has('explicit.stat_driver'));
  assert.ok(weights.get('explicit.stat_driver') > 1.5, `driver=${weights.get('explicit.stat_driver')}`);
  assert.equal(stats.get('explicit.stat_driver').method, 'lift');
  assert.ok(
    (weights.get('explicit.stat_driver') ?? 0) > (weights.get('explicit.stat_common') ?? 0),
    'driver should outweigh the evenly spread mod'
  );
});

test('computeModValues stays empty for tiny samples', () => {
  const items = [
    { id: 'a', price: { amount: 1, currency: 'chaos' }, mods: [mod('explicit.stat_1')] },
    { id: 'b', price: { amount: 2, currency: 'chaos' }, mods: [mod('explicit.stat_2')] }
  ];
  assert.equal(computeModValues(items).weights.size, 0);
});

// ---- depth-based estimate ---------------------------------------------------

const listing = (amount, currency = 'chaos') => ({ id: `${amount}-${Math.random()}`, price: { amount, currency } });

test('depth: the floor is the lowest price level with K listings', () => {
  const floor = depthFloor([listing(1), listing(1), listing(1), listing(5), listing(9)], 3);
  assert.equal(floor.classification, 'depth');
  assert.equal(floor.price, 1);
  assert.equal(floor.depthCount, 3);
  assert.equal(floor.samples, 5);
});

test('depth ignores the mirror-tier noise at the top', () => {
  // 12 real listings 90..134 plus one troll listing.
  const real = Array.from({ length: 12 }, (_, index) => listing(90 + index * 4));
  const floor = depthFloor([...real, listing(999999)], 3);
  // K-th cheapest of the real cluster, not dragged by the troll listing.
  assert.equal(floor.price, 98);
  assert.equal(floor.high, 999999);
  assert.equal(floor.classification, 'depth');
});

test('snipe: one cheap listing far below the dense cluster is flagged, not used', () => {
  const floor = depthFloor([listing(1), listing(50), listing(50), listing(55), listing(60)], 3);
  assert.equal(floor.price, 50);
  assert.deepEqual(floor.snipe, { amount: 1, listings: 1 });
});

test('thin and scarce fall back to a range instead of a price claim', () => {
  const thin = depthFloor([listing(10), listing(20)], 3);
  assert.equal(thin.classification, 'thin');
  assert.equal(thin.price, 20);

  const scarce = depthFloor([listing(10)], 3);
  assert.equal(scarce.classification, 'scarce');
  assert.equal(scarce.price, 10);

  assert.equal(depthFloor([], 3).classification, 'none');
});

test('byCurrency never mixes currencies (the API sorts by raw amount)', () => {
  const buckets = byCurrency([listing(90, 'chrome'), listing(93, 'chaos'), listing(95, 'chrome'), listing(100, 'chaos')]);
  assert.deepEqual(buckets.map((b) => b.currency), ['chrome', 'chaos']);
  assert.equal(buckets[0].entries.length, 2);
  assert.equal(buckets[0].entries[0].price.amount, 90);
});

// ---- mod extraction ---------------------------------------------------------

test('apiItemMods reads the rolled value from the description, not the tier range', () => {
  const [mod] = apiItemMods({
    explicitMods: [
      {
        description: '+24 敏捷',
        domain: 'explicit',
        hash: 'stat.explicit.stat_3261801346',
        mods: [{ tier: 'S6', magnitudes: [{ min: '23', max: '27' }] }]
      }
    ]
  });
  assert.equal(mod.id, 'explicit.stat_3261801346');
  assert.equal(mod.value, 24, 'must use the roll (24), not the tier minimum (23)');
});

test('apiItemMods keeps cluster notables as bracket keys', () => {
  const [mod] = apiItemMods({
    explicitMods: [{ description: '其中 1 个增加的天赋为[affliction_notable_x|屠夫呼唤]', domain: 'explicit', hash: 'stat.explicit.stat_1' }]
  });
  assert.equal(mod.id, 'notable:屠夫呼唤');
  assert.equal(mod.text, '屠夫呼唤');
});

test('variantStats separates a discrete roll from a continuous stat', () => {
  const item = (roll, hp) => ({
    mods: [
      { id: 'explicit.stat_roll', value: roll },
      { id: 'explicit.stat_life', value: hp }
    ]
  });
  const items = Array.from({ length: 20 }, (_, index) => item(5 + (index % 6), 80 + index));
  const variants = variantStats(items);
  assert.equal(variants.has('explicit.stat_roll'), true, '5..10 is a discrete variant');
  assert.equal(variants.has('explicit.stat_life'), false, '80..99 is continuous');
});

test('variantStats ignores a rare mod that only appears a couple of times', () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    mods: [
      { id: 'explicit.stat_common', value: index },
      ...(index < 2 ? [{ id: 'explicit.stat_rare', value: index }] : [])
    ]
  }));
  const variants = variantStats(items);
  assert.equal(variants.has('explicit.stat_rare'), false, '2 occurrences is noise, not a variant');
});

// ---- currency ---------------------------------------------------------------

test('currency: divine-priced rows are converted to chaos', () => {
  const groups = [
    {
      category_label: '通货仓库',
      items: [
        { item_name: '神圣石', latest_buy1: 400, latest_sell1: 390, currency_unit: 'c', latest_datetime: '2026-12-02 23:00:00' },
        { item_name: '卡兰德的魔镜', latest_buy1: 2, latest_sell1: 1.9, currency_unit: 'd', latest_datetime: '2026-12-02 23:00:00' },
        { item_name: '玻璃弹珠', latest_buy1: 3, currency_unit: 'c' }
      ]
    }
  ];
  const { rows, chaosPerDivine } = normalizeSummary(groups);
  assert.equal(chaosPerDivine, 400);
  assert.equal(rows.find((row) => row.name === '卡兰德的魔镜').chaos, 800);
  assert.equal(rows.find((row) => row.name === '玻璃弹珠').chaos, 3);
});

test('currency: formatting picks divine above half a divine', () => {
  const table = { chaosPerDivine: 400 };
  assert.equal(formatChaos(table, 800).currency, '神圣石');
  assert.equal(formatChaos(table, 3).currency, '混沌石');
  assert.equal(formatChaos(table, 0), null);
});

test('currency: lookup never substitutes a different item', () => {
  const table = {
    rows: [
      { name: '神圣石', en: 'Divine Orb' },
      { name: '金色圣油', en: 'Golden Oil' },
      { name: '永恒马拉克斯印记', en: 'Eternal Maraketh Emblem' },
      { name: '污秽护甲片', en: 'Tainted Armourer Scrap' },
      { name: '污秽磨刀石', en: 'Tainted Whetstone' },
      { name: '改造石', en: 'Orb of Alteration' },
      { name: '梦魇拟像', en: 'Simulacrum' }
    ]
  };
  // Exact hits still work, including the English name.
  assert.equal(lookupCurrency(table, '神圣石').name, '神圣石');
  assert.equal(lookupCurrency(table, 'Divine Orb').name, '神圣石');

  // Cross-item near misses must return null, not a neighbour with a different price.
  for (const name of [
    '墨色圣油',
    '紫色圣油',
    '永恒马拉克斯裂片',
    '护甲片',
    '磨刀石',
    '改造石碎片',
    '梦魇拟像裂片'
  ]) {
    assert.equal(lookupCurrency(table, name), null, `${name} must not resolve`);
    const suggestions = suggestCurrency(table, name);
    assert.ok(Array.isArray(suggestions), `${name} should offer suggestions`);
  }
  // resolveCurrency reports the miss instead of guessing.
  const miss = resolveCurrency(table, '墨色圣油');
  assert.equal(miss.row, null);
  assert.ok(miss.suggestions.includes('金色圣油'));
});

// ---- per-mod probe ----------------------------------------------------------

test('spearman detects monotone and flat relationships', () => {
  assert.ok(spearman([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) > 0.99);
  assert.ok(spearman([1, 2, 3, 4, 5], [50, 40, 30, 20, 10]) < -0.99);
  assert.equal(spearman([1, 2, 3], [5, 5, 5]), 0);
});

test('classifyProbe separates demand+value from demand-flat and no-demand', () => {
  assert.equal(classifyProbe({ total: 0, sampled: 0, correlation: 0 }), 'scarce');
  assert.equal(classifyProbe({ total: 20, sampled: 10, correlation: 0.8 }), 'thin');
  assert.equal(classifyProbe({ total: 800, sampled: 30, correlation: 0.45 }), 'demand+value');
  assert.equal(classifyProbe({ total: 800, sampled: 30, correlation: 0.05 }), 'demand-flat');
});

// ---- item classification ----------------------------------------------------

test('resolveTradeType strips variant prefixes the catalog does not carry', () => {
  const catalog = {
    index: {
      itemTypes: [
        { type: '灵体兜帽', group: 'viscera' },
        { type: '兜帽', group: 'armour' },
        { type: '骨环', group: 'accessory' },
        { type: '灵体火球', group: 'gem' }
      ]
    }
  };
  const resolved = resolveTradeType(catalog, { baseType: '次级 灵体兜帽', typeLine: '次级 灵体兜帽', rarity: 'viscera' });
  assert.equal(resolved.type, '灵体兜帽', 'longest catalog match wins over the shorter 兜帽');
  assert.equal(resolved.group, 'viscera');
  assert.equal(resolved.exact, false);

  assert.equal(resolveTradeType(catalog, { baseType: '骨环' }).exact, true);
});

test('itemKindOf routes by catalog group, not by rarity alone', () => {
  const catalog = {
    index: {
      itemTypes: [
        { type: '灵体兜帽', group: 'viscera' },
        { type: '骨环', group: 'accessory' },
        { type: '灵体火球', group: 'gem' },
        { type: '圣人之礼', group: 'card' },
        { type: '完美森林战士', group: 'corpse' }
      ]
    }
  };
  assert.equal(itemKindOf({ baseType: '次级 灵体兜帽', rarity: 'viscera' }, catalog), 'typed');
  assert.equal(itemKindOf({ baseType: '灵体火球', rarity: 'gem' }, catalog), 'typed');
  assert.equal(itemKindOf({ baseType: '圣人之礼', rarity: 'divinationcard' }, catalog), 'typed');
  assert.equal(itemKindOf({ baseType: '骨环', rarity: 'rare' }, catalog), 'equipment');
  assert.equal(itemKindOf({ typeLine: '增幅石', rarity: 'currency' }, catalog), 'currency');
});

test('corpses are typed even though the API labels them currency', () => {
  const catalog = { index: { itemTypes: [{ type: '完美森林战士', group: 'corpse', groupLabel: '灵柩物品' }] } };
  const corpse = {
    baseType: '完美森林战士',
    typeLine: '完美森林战士',
    rarity: 'currency', // API frameType 5
    properties: [{ name: '灵柩等级', value: '85' }, { name: '怪物类型', value: '人形' }]
  };
  assert.equal(isCorpseItem(corpse), true);
  assert.equal(itemKindOf(corpse, catalog), 'typed');
  assert.equal(itemKindOf(corpse, { index: { itemTypes: [] } }), 'typed', 'property alone is enough');
});

test('currency: fragments point at their parent instead of inventing a price', () => {
  const table = {
    rows: [
      { name: '改造石', en: 'Orb of Alteration', buy: 0.14, unit: 'c', chaos: 0.14 },
      { name: '梦魇拟像', en: 'Simulacrum', buy: 0, unit: 'c', chaos: 0 }
    ]
  };
  const hint = parentHint(table, '改造石碎片');
  assert.equal(hint.parent, '改造石');
  assert.equal(hint.suffix, '碎片');
  assert.equal(hint.buy, 0.14);
  assert.equal(parentHint(table, '不存在碎片'), null);
  assert.equal(parentHint(table, '改造石'), null, 'the parent itself is not a fragment');
});

// ---- snapshot resolution (defensive) ---------------------------------------

test('latestSnapshot skips empty / truncated snapshot directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-snap-'));
  const dir = path.join(root, 'data', 'snapshots');
  const write = (id, body) => {
    fs.mkdirSync(path.join(dir, id, 'normalized'), { recursive: true });
    if (body !== undefined) fs.writeFileSync(path.join(dir, id, 'normalized', 'items.json'), body);
  };

  write('20261201-000000', JSON.stringify({ items: [{ itemKey: 'a', typeLine: '旧' }] }));
  write('20261202-000000'); // empty dir: pipeline killed before writing
  write('20261203-000000', '{"items": [{"itemKey":'); // truncated JSON
  assert.equal(latestSnapshot(root), '20261201-000000');

  const loaded = loadItems({ root });
  assert.equal(loaded.snapshotId, '20261201-000000');
  assert.deepEqual(loaded.skipped, ['20261203-000000', '20261202-000000']);
  assert.equal(loaded.items.length, 1);

  // A snapshot with an empty item array is also unusable.
  write('20261204-000000', JSON.stringify({ items: [] }));
  assert.equal(latestSnapshot(root), '20261201-000000');
  assert.deepEqual(loadItems({ root }).skipped, ['20261204-000000', '20261203-000000', '20261202-000000']);

  // Explicitly requesting the broken one must fail loudly, not silently fall back.
  assert.throws(() => loadItems({ root, snapshotId: '20261202-000000' }), /没有可用/);

  fs.rmSync(root, { recursive: true, force: true });
});

test('season resolution: permanent leagues map to standard', () => {
  assert.equal(resolveSeason({ league: '永久' }), 'standard');
  assert.equal(resolveSeason({ league: '永久（专家）' }), 'standard');
  assert.equal(resolveSeason({ league: 'S31赛季' }), null, 'current season is the endpoint default');
  assert.equal(resolveSeason({ league: 'S31赛季', season: 'standard' }), 'standard', 'explicit season wins');
  assert.equal(resolveSeason({}), null);
});

test('currency cache is keyed per game and season', () => {
  assert.match(currencyCacheFile('poe1', 'standard'), /currency-poe1-standard\.json$/);
  assert.match(currencyCacheFile('poe1', null), /currency-poe1-current\.json$/);
  assert.match(currencyCacheFile('poe2', null), /currency-poe2-current\.json$/);
  assert.notEqual(currencyCacheFile('poe1', 'standard'), currencyCacheFile('poe1', null));
  assert.equal(gameVersion('poe2'), 2);
  assert.equal(gameVersion('poe1'), 1);
});

test('latestSnapshot prefers the primary character pointer over the newest dir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-snap-primary-'));
  const dir = path.join(root, 'data', 'snapshots');
  const write = (id, items) => {
    fs.mkdirSync(path.join(dir, id, 'normalized'), { recursive: true });
    fs.writeFileSync(path.join(dir, id, 'normalized', 'items.json'), JSON.stringify({ items }));
  };
  write('20261201-000000', [{ itemKey: 'main', typeLine: '主角' }]);
  write('20261202-000000', [{ itemKey: 'alt', typeLine: '小号' }]); // newer, but an alt
  fs.writeFileSync(path.join(root, 'data', 'latest.txt'), '20261201-000000\n');

  const loaded = loadItems({ root });
  assert.equal(loaded.snapshotId, '20261201-000000', 'latest.txt wins over the newer alt snapshot');
  assert.equal(loaded.resolvedFrom, 'latest.txt');

  // A broken primary pointer falls back to the newest usable snapshot.
  fs.writeFileSync(path.join(root, 'data', 'latest.txt'), '20261203-000000\n');
  const fallback = loadItems({ root });
  assert.equal(fallback.snapshotId, '20261202-000000');
  assert.equal(fallback.resolvedFrom, 'newest');
  assert.deepEqual(fallback.skipped, ['20261203-000000']);

  // An explicit snapshot always wins, even if it is not the primary.
  const explicit = loadItems({ root, snapshotId: '20261202-000000' });
  assert.equal(explicit.resolvedFrom, 'explicit');

  fs.rmSync(root, { recursive: true, force: true });
});

// ---- listing freshness -------------------------------------------------------

const NOW = Date.parse('2026-12-06T12:00:00Z');
const aged = (hours, amount, currency = 'chaos') => ({
  price: { amount, currency },
  indexed: new Date(NOW - hours * 3600000).toISOString()
});

test('ageHours parses ISO timestamps and rejects junk', () => {
  assert.equal(ageHours(new Date(NOW - 5 * 3600000).toISOString(), NOW), 5);
  assert.equal(ageHours('not-a-date', NOW), null);
  assert.equal(ageHours(null, NOW), null);
});

test('freshness separates a fresh cluster from a stale one', () => {
  const freshSet = freshness([aged(1, 10), aged(2, 10), aged(3, 11)], { now: NOW });
  assert.equal(freshSet.freshCount, 3);
  assert.equal(freshSet.staleCluster, false);

  const staleSet = freshness([100, 101, 102, 103, 104].map((h) => aged(h, 20)), { now: NOW });
  assert.equal(staleSet.freshCount, 0);
  assert.equal(staleSet.staleCount, 5);
  assert.equal(staleSet.staleCluster, true);
});

test('a dense but stale cluster is an upper bound, not a price', () => {
  // 5 old askers at 20c (nobody bought), 3 fresh sellers asking 30c.
  const entries = [
    ...[2, 3, 4, 5, 6].map((d) => aged(d * 24, 20)),
    aged(2, 30),
    aged(3, 30),
    aged(4, 30)
  ];
  const floor = depthFloor(entries, 3, { now: NOW });
  assert.equal(floor.price, 20, 'the raw floor is still the old cluster');
  assert.equal(floor.classification, 'stale', 'unsold for days is its own classification');
  assert.equal(floor.freshness.staleCluster, true);
  assert.equal(floor.freshness.staleCount, 3, 'only the >72h ones count as stale');
  assert.equal(floor.freshAbove.price, 30, 'fresh asks above it are context, not a target');
});

test('fresh listings that undercut simply become the floor', () => {
  // Two fresh sellers at 15c are cheaper than the old 20c asks, so they ARE the
  // floor: the market already moved down and the price follows it.
  const entries = [...[5, 6, 7].map((d) => aged(d * 24, 20)), aged(2, 15), aged(3, 15)];
  const floor = depthFloor(entries, 2, { now: NOW });
  assert.equal(floor.price, 15);
  assert.equal(floor.classification, 'depth');
  assert.equal(floor.freshness.staleCluster, false);
  assert.equal(floor.freshAbove, null);
});

test('a fresh dense cluster reads as the live market', () => {
  const entries = [aged(1, 10), aged(2, 10), aged(3, 10), aged(4, 11)];
  const floor = depthFloor(entries, 3, { now: NOW });
  assert.equal(floor.price, 10);
  assert.equal(floor.classification, 'depth', 'fresh enough to be a real price');
  assert.equal(floor.freshness.staleCluster, false);
  // The cluster is "listings at or below the floor", i.e. the three 10c ones.
  assert.equal(floor.freshness.freshCount, 3);
  assert.equal(floor.freshAbove, null);
});

test('freshFloor needs enough fresh listings to have depth', () => {
  const entries = [aged(1, 10), aged(2, 11), ...Array.from({ length: 5 }, (_, i) => aged(96 + i, 20))];
  assert.equal(freshFloor(entries, 3, { now: NOW }), null, 'only 2 fresh listings');
});

test('only affliction notables become notable: keys', () => {
  // Cluster notables are the one bracket family that is keyed by itself.
  assert.equal(bracketKey('[affliction_notable_call_to_the_slaughter|屠夫呼唤]')?.key, 'notable:屠夫呼唤');
  // Stat-reference brackets must NOT become notables: the trade API rejects
  // "notable:物品稀有度" with "Invalid stat provided".
  assert.equal(bracketKey('[PlayerItemRarity|物品稀有度] +26%'), null);
  assert.equal(stripBracketText('[PlayerItemRarity|物品稀有度] +26%'), '物品稀有度 +26%');
  assert.equal(
    stripBracketText('+30 全属性 [affliction_notable_x|屠夫呼唤]'),
    '+30 全属性 屠夫呼唤'
  );
});

console.log(`\n${passed} appraisal test groups passed${process.exitCode ? ' (with failures)' : ''}`);