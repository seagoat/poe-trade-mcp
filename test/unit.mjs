// Offline unit tests: no network, no catalog download.
import assert from 'node:assert/strict';
import { decodeTradeCode, encodeTradeCode, splitTradeUrl, buildQuery } from '../src/query.mjs';
import { parseItemText, splitSections, parseRarity, parseSockets } from '../appraisal/item-text.mjs';
import { normalizeStatText, similarity, median, quantile } from '../src/util.mjs';
import { loadConfig, listGames, resolveGame } from '../src/config.mjs';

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

const TRADE_URL =
  'https://poe.game.qq.com/trade/search/S31%E8%B5%9B%E5%AD%A3/H4sIAAAAAAAACqtWKi5JLCktVrKqVsovKMnMz1OyUkrMq1Sq1QHLFCtZRVcrlVQWpILFU5R0lNIyc0pSi0ASsbWxtQADy6BQQQAAAA';
const CODE = 'H4sIAAAAAAAACqtWKi5JLCktVrKqVsovKMnMz1OyUkrMq1Sq1QHLFCtZRVcrlVQWpILFU5R0lNIyc0pSi0ASsbWxtQADy6BQQQAAAA';

test('normalizeStatText folds rolled numbers and drops the leading sign', () => {
  assert.equal(normalizeStatText('+25 最大生命'), '# 最大生命');
  assert.equal(normalizeStatText('+# 最大生命'), '# 最大生命');
  assert.equal(normalizeStatText('# 生命上限'), normalizeStatText('+55 生命上限'));
  assert.equal(normalizeStatText('增加 45% 火焰伤害'), '增加 #% 火焰伤害');
  assert.equal(normalizeStatText('附加 (5-11) 基础物理伤害'), '附加 # 基础物理伤害');
  assert.equal(normalizeStatText('＋２５ 最大生命'), '# 最大生命');
});

test('splitTradeUrl understands URLs, codes and league/code pairs', () => {
  const fromUrl = splitTradeUrl(TRADE_URL);
  assert.equal(fromUrl.league, 'S31赛季');
  assert.equal(fromUrl.code, CODE);
  assert.equal(splitTradeUrl(CODE).code, CODE);
  assert.equal(splitTradeUrl(`S31赛季/${CODE}`).league, 'S31赛季');
  assert.equal(splitTradeUrl('nonsense'), null);
});

test('decodeTradeCode returns the query JSON', () => {
  assert.deepEqual(decodeTradeCode(CODE), { status: { option: 'any' }, stats: [{ type: 'and', filters: [] }] });
});

test('encodeTradeCode round-trips through the same compression', () => {
  const query = { status: { option: 'online' }, type: '灵绣细剑', stats: [] };
  const code = encodeTradeCode(query);
  assert.deepEqual(decodeTradeCode(code), query);
  assert.match(code, /^[A-Za-z0-9_-]+$/);
});

test('buildQuery prefers an explicit raw query', () => {
  const raw = { status: { option: 'any' }, stats: [] };
  assert.equal(buildQuery({ query: raw }).query, raw);
});

test('buildQuery turns shorthand into a valid request body', () => {
  const { query, sort } = buildQuery({
    type: '宝饰细剑',
    rarity: 'rare',
    ilvl: { min: 80, max: 86 },
    price: { max: 5, currency: 'chaos' },
    corrupted: false,
    stats: [{ id: 'explicit.stat_3299347043', min: 80 }]
  });
  assert.equal(query.status.option, 'securable'); // CN default: online is not supported
  assert.equal(query.type, '宝饰细剑');
  assert.deepEqual(query.filters.type_filters.filters.rarity, { option: 'rare' });
  assert.deepEqual(query.filters.misc_filters.filters.ilvl, { min: 80, max: 86 });
  assert.deepEqual(query.filters.misc_filters.filters.corrupted, { option: 'false' });
  assert.deepEqual(query.filters.trade_filters.filters.price, { max: 5, option: 'chaos' });
  assert.deepEqual(query.stats[0].filters[0], { id: 'explicit.stat_3299347043', value: { min: 80 } });
  assert.deepEqual(sort, { price: 'asc' });
});

test('buildQuery decodes a URL given as url', () => {
  const { query, meta } = buildQuery({ url: TRADE_URL });
  assert.equal(meta.league, 'S31赛季');
  assert.equal(query.status.option, 'any');
});

test('parseSockets counts links', () => {
  assert.deepEqual(parseSockets('R-G-B B-B').links, 3);
  assert.deepEqual(parseSockets('R G B B B B').links, 1);
});

test('parseRarity maps CN and EN rarities', () => {
  assert.equal(parseRarity('稀有'), 'rare');
  assert.equal(parseRarity('传奇'), 'unique');
  assert.equal(parseRarity('Rare'), 'rare');
});

test('splitSections separates item sections', () => {
  const sections = splitSections('a\n--------\nb\n--------\n');
  assert.equal(sections.length, 2);
});

test('parseItemText extracts the fields a price check needs', () => {
  const text = [
    '物品类别: 单手剑',
    '稀有度: 稀有',
    '毁灭之刺',
    '灵绣细剑',
    '--------',
    '物理伤害: 32-61 (augmented)',
    '暴击几率: 6.50%',
    '每秒攻击次数: 1.60',
    '--------',
    '需求:',
    '等级 68',
    '敏捷 121',
    '--------',
    '插槽: R-G-B',
    '--------',
    '物品等级: 83',
    '--------',
    '增加 91% 物理伤害',
    '+25% 火焰抗性 (implicit)',
    '--------',
    '已腐化'
  ].join('\n');
  const parsed = parseItemText(text);
  assert.equal(parsed.itemClass, '单手剑');
  assert.equal(parsed.rarityCode, 'rare');
  assert.equal(parsed.name, '毁灭之刺');
  assert.equal(parsed.baseType, '灵绣细剑');
  assert.equal(parsed.itemLevel, 83);
  assert.equal(parsed.links, 3);
  assert.equal(parsed.corrupted, true);
  assert.equal(parsed.requirements['等级'], 68);
  assert.deepEqual(parsed.mods.map((m) => m.cleaned), ['增加 91% 物理伤害', '+25% 火焰抗性']);
});

test('parseItemText handles single-line names (normal items)', () => {
  const parsed = parseItemText('物品类别: 弓\n稀有度: 普通\n铁弓\n--------\n物品等级: 5');
  assert.equal(parsed.baseType, '铁弓');
  assert.equal(parsed.name, null);
});

test('similarity and statistics helpers behave', () => {
  assert.equal(similarity('abc', 'abc'), 1);
  assert.ok(similarity('最大生命', '最大生命值') >= 0.8);
  assert.equal(median([1, 2, 3]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
});

test('buildQuery honours an explicit status default and explicit status', () => {
  assert.equal(buildQuery({}, { defaultStatus: 'online' }).query.status.option, 'online');
  assert.equal(buildQuery({ status: 'any' }, { defaultStatus: 'online' }).query.status.option, 'any');
});

const POE2_URL =
  'https://poe.game.qq.com/trade2/search/poe2/%E5%91%A8%E5%B9%B4%E5%BA%86%E5%B7%85%E5%B3%B0%E6%8C%91%E6%88%98/H4sIAAAAAAAACpWQzWrEMAyE30XnUCTLsmW_SllKmrqtIU3CxukPwe9edruH0m5gc9Xom2Fmhbm0ZZkhrjBOJY8DRJhTtxzbxz5Bbc76DPF-hfI1JYjQjctQoIHn3Jd0_JHyE0RIn1Ofu1zuTsgDGUtMyggNvLf9kk4Rb3mA6GptriLGiLWKLHo7I4EIRXAHQmJFRdmEa8zh743OPpfyHym_vN7Qno1XYueD_Z1xoSNvLiAoqlaC34UxkjgX0Mm-tOCtJU82wJaxCeRE0cvWhzFMJI6RNz2CM8YrBoX_41rEWg_1G2Zzt1OHAgAA';

test('splitTradeUrl tags PoE2 URLs with game "poe2"', () => {
  const split = splitTradeUrl(POE2_URL);
  assert.equal(split.game, 'poe2');
  assert.equal(split.league, '周年庆巅峰挑战');
  assert.equal(splitTradeUrl(TRADE_URL).game, 'poe1');
  assert.equal(splitTradeUrl(CODE).game, undefined);
});

test('buildQuery follows the per-game filter map (PoE2)', () => {
  const poe2 = resolveGame(loadConfig(), 'poe2');
  const { query, meta } = buildQuery(
    { type: '皮革背心', rarity: 'rare', ilvl: { min: 80 }, quality: 20, links: 6, corrupted: false },
    { filterMap: poe2.filterMap, game: 'poe2' }
  );
  // PoE2 keeps ilvl/quality in type_filters ...
  assert.deepEqual(query.filters.type_filters.filters.ilvl, { min: 80 });
  assert.deepEqual(query.filters.type_filters.filters.quality, { min: 20 });
  assert.deepEqual(query.filters.misc_filters.filters.corrupted, { option: 'false' });
  // ... and has no link filter at all
  assert.equal(query.filters.socket_filters, undefined);
  assert.equal((meta.warnings || []).some((w) => w.includes('links')), true);
});

test('buildQuery keeps PoE1 placement (ilvl in misc_filters)', () => {
  const poe1 = resolveGame(loadConfig(), 'poe1');
  const { query } = buildQuery({ ilvl: 80, links: 6 }, { filterMap: poe1.filterMap, game: 'poe1' });
  assert.deepEqual(query.filters.misc_filters.filters.ilvl, { min: 80 });
  assert.deepEqual(query.filters.socket_filters.filters.links, { min: 6 });
});

test('resolveGame rejects unknown games and lists both', () => {
  const cfg = loadConfig();
  assert.deepEqual(listGames(cfg).map((g) => g.id).sort(), ['poe1', 'poe2']);
  assert.equal(resolveGame(cfg, 'poe2').supportsLinks, false);
  assert.throws(() => resolveGame(cfg, 'poe3'), /unknown game/);
});

test('parseItemText reads PoE2 inline requirements', () => {
  const parsed = parseItemText(
    ['物品类别: 护甲', '稀有度: 稀有', '魔域防身甲', '简朴束衣', '--------', '需求: 等级 65, 力量 30', '--------', '物品等级: 82', '--------', '+55 生命上限'].join('\n')
  );
  assert.equal(parsed.baseType, '简朴束衣');
  assert.equal(parsed.requirements['等级'], 65);
  assert.equal(parsed.requirements['力量'], 30);
  assert.equal(parsed.itemLevel, 82);
});

console.log(`\n${passed} test groups passed${process.exitCode ? ' (with failures)' : ''}`);
