#!/usr/bin/env node
// Appraisal CLI.
//
//   node appraisal/cli.mjs --list                 # your rare equipment
//   node appraisal/cli.mjs --list --stash         # rare stash items too
//   node appraisal/cli.mjs --slot Ring2           # appraise one slot
//   node appraisal/cli.mjs --item <itemKey>
//   node appraisal/cli.mjs --name 灾病
//
// Options: --pool 100 --k 5 --depth 3 --currency chaos|divine --refresh --json
import { loadItems, equipmentItems, describeItem, listCandidates, findItem } from './source.mjs';
import { appraise } from './appraise.mjs';
import { probeMods, PROBE_LABELS } from './probe.mjs';
import { localItemMods } from './mods.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    const boolean = ['list', 'stash', 'refresh', 'json', 'help'].includes(key);
    if (boolean) args[key] = true;
    else if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else args[key] = true;
  }
  return args;
}

function fmtPrice(price) {
  if (!price) return '无价';
  return `${price.amount} ${price.currency}`;
}

function printHuman(result) {
  if (result.kind === 'currency') {
    const { target, currency, total } = result;
    console.log(`目标：${target.baseType} × ${target.stackSize}（通货${target.tab ? `，${target.tab}` : ''}）`);
    if (!currency) {
      console.log('\n行情表里没有这个通货。');
      console.log(result.note);
      return;
    }
    console.log(`单价：${currency.buy.amount} ${currency.buy.currency}（卖一 ${currency.sell?.amount} ${currency.sell?.currency}）`);
    console.log(`合计：${total.amount} ${total.currency}`);
    console.log(
      `来源：${currency.source}（${currency.game || 'poe1'} / 赛季 ${currency.season ?? 'current'}` +
        `${currency.league ? `，${currency.league}` : ''}），更新于 ${currency.updatedAt}，${currency.cached ? '缓存命中' : '刚拉取'}`
    );
    console.log(`\n${result.note}`);
    return;
  }
  if (result.kind === 'typed') {
    const { target, type, estimate, marketQuery, samples } = result;
    console.log(
      `目标：${target.name || '(无前缀)'} / ${target.baseType}（${target.rarityLabel || target.rarity}` +
        `${target.ilvl ? ` ilvl ${target.ilvl}` : ''}${target.tab ? `，${target.tab}` : ''}）`
    );
    console.log(
      `类型定价：${type.base}${type.groupLabel || type.group ? `（目录组 ${type.groupLabel || type.group}）` : ''}` +
        (type.renamed ? ' —— 基底名已按目录校正' : '')
    );
    console.log(`市集：${marketQuery.total} 条在售`);
    console.log(`估价：${estimate.price} ${estimate.currency}（${estimate.label}）`);
    if (estimate.snipe) console.log(`  捡漏提示：最低 ${estimate.snipe.amount}，只有 ${estimate.snipe.listings} 条`);
    for (const sample of samples || []) {
      console.log(`  ${sample.price?.amount} ${sample.price?.currency}  ${sample.name || ''}`);
    }
    console.log(`\n${result.note}`);
    return;
  }
  const { target, mods, pool, estimate, comparable, drivers, effective } = result;
  console.log(
    `目标：${target.name || '(无前缀)'} / ${target.baseType}（${target.rarity} ilvl ${target.ilvl}` +
      `${target.corrupted ? '，已腐化' : ''}）`
  );
  console.log(`词缀：${target.modCount} 条，解析 ${mods.resolved.length}/${target.modCount}`);
  const byDomain = {};
  for (const mod of mods.resolved) byDomain[mod.domain] = (byDomain[mod.domain] || 0) + 1;
  console.log(`      ${Object.entries(byDomain).map(([d, n]) => `${d}×${n}`).join(' ')}`);
  if (mods.unresolved.length) console.log(`      未解析：${mods.unresolved.join(' | ')}`);
  console.log(
    `池：${pool.base} / ${pool.count} 条（总 ${pool.total}）${pool.cached ? '，缓存命中' : '，刚拉取'} — ${result.league}`
  );

  if (effective.baseOnly) {
    console.log(`\n有效词缀：无 —— 没有任何词缀组合能在池内保住 ${effective.depth} 条深度，只能按基底比价`);
  } else {
    console.log(`\n有效词缀（按市场价值排序，加到深度跌破 ${effective.depth} 为止）：`);
    for (const mod of effective.mods) console.log(`  ${mod.weight.toFixed(2)}×  ${mod.text}（${mod.domain}）`);
  }
  console.log(`  可比挂单：${effective.poolMatches} 条`);
  if (result.marketQuery) {
    const mq = result.marketQuery;
    if (mq.mode === 'base') {
      console.log(`\n市集查询：没有 lift ≥ 1 的驱动词缀，按基底整体比价（命中 ${mq.total} 条）`);
    } else if (mq.mode === 'overlap') {
      console.log(
        `\n市集查询（至少命中 ${mq.minMatches} 条词缀，命中 ${mq.total} 条）：` +
          `重叠分布 ${Object.entries(mq.overlap || {}).map(([n, c]) => `${n}条→${c}件`).join('，')}`
      );
      console.log(`  候选词缀：${mq.mods.join(' / ')}`);
    } else {
      console.log(`\n市集查询（${mq.mods.length} 条词缀，命中 ${mq.total} 条）：${mq.mods.join(' + ')}`);
      for (const attempt of mq.tried || []) {
        console.log(`  ${attempt.total} 条 ← ${attempt.mods.length} 条词缀：${attempt.mods.join(' + ') || '(仅基底)'}`);
      }
    }
  }

  if (estimate.classification === 'none') {
    console.log('\n估价：池内没有带价挂单。');
    return;
  }
  console.log(`\n估价：${estimate.price} ${estimate.currency}`);
  console.log(`  ${estimate.label}`);
  console.log(
    `  深度 ${estimate.depthCount} 条 / 样本 ${estimate.samples} 条 / 区间 ${estimate.low}–${estimate.high} ${estimate.currency}`
  );
  if (estimate.snipe) {
    console.log(`  捡漏提示：最低 ${estimate.snipe.amount} ${estimate.currency}，只有 ${estimate.snipe.listings} 条，明显低于密集档`);
  }
  const fresh = estimate.freshness;
  if (fresh?.known) {
    if (fresh.staleCluster) {
      const hint = estimate.freshAbove
        ? `；近 24h 新挂单 ${estimate.freshAbove.price} ${estimate.freshAbove.currency}（更高，不构成成交价）`
        : '；近 24h 无新挂单';
      console.log(
        `  挂单年龄：中位 ${(fresh.medianAgeHours / 24).toFixed(1)} 天（${fresh.staleCount}/${fresh.known} 条超 3 天）` +
          ` → 久挂未成交，这是上限价${hint}`
      );
    } else if (fresh.freshCount) {
      console.log(`  挂单年龄：中位 ${fresh.medianAgeHours} 小时，近 24h ${fresh.freshCount} 条同档挂单`);
    }
  }
  if (estimate.otherCurrencies?.length) {
    console.log(
      `  其他货币：${estimate.otherCurrencies.map((c) => `${c.currency} ${c.price ?? '?'}（${c.samples} 条）`).join('；')}`
    );
  }

  if (comparable.length) {
    console.log(`\n最便宜的 ${comparable.length} 条可比挂单：`);
    for (const entry of comparable) {
      console.log(`  ${String(fmtPrice(entry.price)).padEnd(10)} ilvl ${entry.ilvl}  ${entry.name || ''}`);
      if (entry.diff.missing.length) console.log(`     你多：${entry.diff.missing.map((d) => d.text).join(' / ')}`);
      if (entry.diff.extra.length) console.log(`     它多：${entry.diff.extra.map((d) => d.text).join(' / ')}`);
    }
  }

  if (drivers?.length) {
    console.log(`\n本 base 的价格驱动词缀（带/不带的挂单中位数之比 = lift）：`);
    for (const driver of drivers.slice(0, 6)) {
      const detail = driver.lift !== null ? `lift ${driver.lift}×（${driver.listings} 条）` : `分位法（${driver.listings} 条）`;
      console.log(`  ${driver.weight.toFixed(2)}×  ${driver.text}  ${detail}`);
    }
  }
  console.log(`\n${result.note}`);
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`用法：
  node appraisal/cli.mjs --list [--stash] [--base 大型星团珠宝]
  node appraisal/cli.mjs --slot Ring2
  node appraisal/cli.mjs --item <itemKey>
  node appraisal/cli.mjs --name 灾病
选项：--pool 100 --k 5 --depth 3 --currency chaos|divine --refresh --json`);
  process.exit(0);
}

if (args.list) {
  const { items, snapshotId } = loadItems();
  if (args.currency) {
    const currency = items.filter((item) => String(item.rarity || '').toLowerCase() === 'currency');
    console.log(`快照 ${snapshotId} — 通货 ${currency.length} 叠`);
    for (const item of currency.slice(0, Number(args.limit || 40))) {
      console.log(`${item.typeLine}\t×${item.stackSize || 1}\t${item.tabName || ''}\t${item.itemKey}`);
    }
    process.exit(0);
  }
  const equipment = equipmentItems(items).filter((item) => item.rarity === 'rare');
  console.log(`快照 ${snapshotId} — 稀有装备 ${equipment.length} 件`);
  for (const item of equipment) console.log(describeItem(item));
  if (args.stash || args.base) {
    const stash = listCandidates(items, { base: args.base, limit: 30 }).filter((item) => item.locationKind !== 'equipment');
    console.log(`\n仓库候选 ${stash.length} 件${args.base ? `（base=${args.base}）` : ''}`);
    for (const item of stash) console.log(describeItem(item));
  }
  process.exit(0);
}

if (args.probe) {
  // Per-mod diagnostic: demand (sample size), price distribution, and whether
  // the roll moves the price. No pool needed — each mod is one market query.
  const { loadConfig } = await import('../src/config.mjs');
  const { ensureCatalog } = await import('../src/catalog.mjs');
  const { getClient } = await import('../src/http.mjs');
  const cfg = loadConfig();
  const catalog = await ensureCatalog(cfg, { game: 'poe1' });
  const client = getClient(cfg, 'poe1');
  const league = await catalog.currentLeague(typeof args.league === 'string' ? args.league : undefined);
  const { items, snapshotId } = loadItems();
  const target = findItem(items, {
    itemKey: typeof args.item === 'string' ? args.item : undefined,
    slot: typeof args.slot === 'string' ? args.slot : undefined,
    name: typeof args.name === 'string' ? args.name : undefined
  });
  if (!target) {
    console.error('找不到目标物品');
    process.exit(1);
  }
  const mods = localItemMods(target, catalog).filter((mod) => mod.id);
  console.log(`目标：${target.name || ''} / ${target.baseType}（${mods.length} 条可识别词缀）— 快照 ${snapshotId}`);
  console.log(`逐条探测（单条词缀查全市场，缓存 6 小时）…`);
  const probes = await probeMods({
    client,
    catalog,
    league,
    base: target.baseType,
    mods: mods.slice(0, Number(args.limit || 10)),
    refresh: Boolean(args.refresh),
    deep: Boolean(args.deep),
    onProgress: (message) => process.stderr.write(`[probe] ${message}\n`)
  });
  console.log('');
  const pad = (value, width) => String(value ?? '').padEnd(width);
  console.log(pad('命中', 7) + pad('低价端', 8) + pad('高价端', 8) + pad('相关', 6) + '判定 / 词缀');
  for (const probe of probes.sort((a, b) => (b.total || 0) - (a.total || 0))) {
    if (probe.error) {
      console.log(`${pad('ERR', 7)}${probe.text}  ${probe.error}`);
      continue;
    }
    console.log(
      pad(probe.total, 7) +
        pad(probe.lowMedian ?? '?', 8) +
        pad(probe.highMedian ?? '?', 8) +
        pad(probe.correlation, 6) +
        `${PROBE_LABELS[probe.verdict]} —— ${probe.text}`
    );
    if (probe.trend?.length) console.log(`        roll 分位趋势（价格低→高五等分的该词缀数值中位）：${probe.trend.join(' → ')}`);
  }
  process.exit(0);
}

const result = await (async () => {
  if (args.market) {
    // Appraise a live market listing (no local item needed): useful for testing
    // roll handling and for "what is this listing actually worth".
    const { loadConfig } = await import('../src/config.mjs');
    const { ensureCatalog } = await import('../src/catalog.mjs');
    const { getClient } = await import('../src/http.mjs');
    const { itemFromApi } = await import('./source.mjs');
    const cfg = loadConfig();
    const catalog = await ensureCatalog(cfg, { game: 'poe1' });
    const client = getClient(cfg, 'poe1');
    const league = await catalog.currentLeague(typeof args.league === 'string' ? args.league : undefined);
    const payload = await client.search(league, {
      query: {
        status: { option: 'securable' },
        name: args.market,
        filters: { type_filters: { filters: { rarity: { option: 'unique' } } } }
      },
      sort: { price: args.sort === 'desc' ? 'desc' : 'asc' }
    });
    const pick = Number(args.pick || 0);
    const id = (payload.result || [])[pick];
    if (!id) throw new Error(`没有找到 ${args.market} 的挂单`);
    const fetched = await client.fetch([id], payload.id);
    const target = itemFromApi(fetched.result?.[0]?.item);
    console.error(`[market] ${args.market} #${pick} (${args.sort === 'desc' ? '最贵' : '最便宜'}端) -> ${fetched.result?.[0]?.listing?.price?.amount} ${fetched.result?.[0]?.listing?.price?.currency}`);
    return appraise({
      targetItem: target,
      league,
      poolSize: args.pool ? Number(args.pool) : undefined,
      k: args.k ? Number(args.k) : undefined,
      depth: args.depth ? Number(args.depth) : undefined,
      refresh: Boolean(args.refresh),
      onProgress: (message) => process.stderr.write(`[pool] ${message}\n`)
    });
  }
  return appraise({
    itemKey: typeof args.item === 'string' ? args.item : undefined,
    slot: typeof args.slot === 'string' ? args.slot : undefined,
    name: typeof args.name === 'string' ? args.name : undefined,
    snapshot: typeof args.snapshot === 'string' ? args.snapshot : undefined,
    league: typeof args.league === 'string' ? args.league : undefined,
    mods: typeof args.mods === 'string' ? args.mods.split(',').map((part) => part.trim()).filter(Boolean) : undefined,
    mode: typeof args.mode === 'string' ? args.mode : undefined,
    selection: typeof args.selection === 'string' ? args.selection : undefined,
    deep: Boolean(args.deep),
    poolSize: args.pool ? Number(args.pool) : undefined,
    k: args.k ? Number(args.k) : undefined,
    depth: args.depth ? Number(args.depth) : undefined,
    currency: typeof args.currency === 'string' ? args.currency : undefined,
    refresh: Boolean(args.refresh),
    onProgress: (message) => process.stderr.write(`[pool] ${message}\n`)
  });
})();

if (args.json) console.log(JSON.stringify(result, null, 2));
else printHuman(result);
