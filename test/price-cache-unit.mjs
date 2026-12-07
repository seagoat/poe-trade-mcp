import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFreshnessMeta,
  makeSearchCacheKey,
  PriceCacheStore,
  summarizeListingCurrencies
} from '../src/price-cache.mjs';
import {
  MyMarketCacheStore,
  summarizePersonalListings,
  summarizeSalesHistory
} from '../src/my-market.mjs';

test('summarizeListingCurrencies aggregates per currency without inventing FX', () => {
  const stats = summarizeListingCurrencies([
    { price: { amount: 5, currency: 'divine' } },
    { price: { amount: 7, currency: 'divine' } },
    { price: { amount: 9, currency: 'divine' } },
    { price: { amount: 120, currency: 'chaos' } }
  ]);
  assert.deepEqual(stats.divine, { count: 3, min: 5, median: 7, max: 9 });
  assert.deepEqual(stats.chaos, { count: 1, min: 120, median: 120, max: 120 });
});

test('PriceCacheStore persists snapshots, respects maxAgeSec, and appends rolling history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-trade-price-cache-'));
  try {
    const store = new PriceCacheStore(dir, { retentionDays: 30, maxSamples: 10 });
    const query = { name: '王者之刃', status: { option: 'securable' } };
    const t0 = Date.parse('2026-12-05T00:00:00Z');
    const t1 = Date.parse('2026-12-05T02:00:00Z'); // +2h
    const t2 = Date.parse('2026-12-05T10:00:00Z'); // +10h

    assert.equal(
      makeSearchCacheKey({ game: 'poe1', league: 'S31赛季', query, sort: { price: 'asc' } }),
      makeSearchCacheKey({
        game: 'poe1',
        league: 'S31赛季',
        query: { status: { option: 'securable' }, name: '王者之刃' },
        sort: { price: 'asc' }
      })
    );

    store.record({
      game: 'poe1',
      league: 'S31赛季',
      query,
      sort: { price: 'asc' },
      summary: '王者之刃',
      url: 'https://poe.game.qq.com/trade/search/S31/abc',
      total: 12,
      queryId: 'q1',
      listings: [{ price: { amount: 8, currency: 'divine' } }],
      nowMs: t0
    });

    // At +2h with 6h maxAgeSec -> fresh cache hit
    const hit = store.lookup({
      game: 'poe1',
      league: 'S31赛季',
      query,
      sort: { price: 'asc' },
      maxAgeSec: 6 * 3600,
      nowMs: t1
    });
    assert.equal(hit.found, true);
    assert.equal(hit.fresh, true);
    assert.equal(hit.ageSec, 7200);

    // At +10h with 6h maxAgeSec -> found but stale
    const stale = store.lookup({
      game: 'poe1',
      league: 'S31赛季',
      query,
      sort: { price: 'asc' },
      maxAgeSec: 6 * 3600,
      nowMs: t2
    });
    assert.equal(stale.found, true);
    assert.equal(stale.fresh, false);
    const meta = buildFreshnessMeta({
      source: 'cache',
      fetchedAt: stale.entry.latest.fetchedAt,
      ageSec: stale.ageSec,
      maxAgeSec: 6 * 3600,
      cacheMode: 'cache_only',
      history: stale.entry.history
    });
    assert.equal(meta.stale, true);

    // Record second live point at +10h -> history grows to 2
    const rec2 = store.record({
      game: 'poe1',
      league: 'S31赛季',
      query,
      sort: { price: 'asc' },
      summary: '王者之刃',
      url: 'https://poe.game.qq.com/trade/search/S31/def',
      total: 15,
      queryId: 'q2',
      listings: [{ price: { amount: 7, currency: 'divine' } }],
      nowMs: t2
    });
    assert.equal(rec2.history.length, 2);
    assert.equal(rec2.history[0].currencyStats.divine.min, 8);
    assert.equal(rec2.history[1].currencyStats.divine.min, 7);
    assert.equal(store.stats().entries, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeListingCurrencies supports compactResult flat priceAmount/priceCurrency fields', () => {
  const stats = summarizeListingCurrencies([
    { price: '6 神圣石', priceAmount: 6, priceCurrency: 'divine' },
    { price: '8 神圣石', priceAmount: 8, priceCurrency: 'divine' },
    { price: '50 混沌石', priceAmount: 50, priceCurrency: 'chaos' }
  ]);
  assert.deepEqual(stats.divine, { count: 2, min: 6, median: 7, max: 8 });
  assert.deepEqual(stats.chaos, { count: 1, min: 50, median: 50, max: 50 });
});

test('my-market summarizes active listings, stagnant items, and sales since snapshot', () => {
  const nowMs = Date.parse('2026-12-05T12:00:00Z');
  const fakeCatalog = {
    index: {
      staticById: new Map([
        ['divine', { text: '神圣石' }],
        ['chaos', { text: '混沌石' }]
      ])
    }
  };
  const listingsSummary = summarizePersonalListings(
    [
      {
        id: 'l1',
        item: { name: '无常法袍', typeLine: '圣语长袍', frameType: 3, ilvl: 84 },
        listing: {
          indexed: '2026-12-02T00:00:00Z', // 84h -> stagnant
          stash: { name: '11', x: 1, y: 2 },
          price: { amount: 6, currency: 'divine', type: '~price' }
        }
      },
      {
        id: 'l2',
        item: { name: '', typeLine: '钴蓝珠宝', frameType: 2, ilvl: 82 },
        listing: {
          indexed: '2026-12-05T06:00:00Z', // 6h -> fresh
          stash: { name: '11', x: 3, y: 4 },
          price: { amount: 40, currency: 'chaos', type: '~price' }
        }
      }
    ],
    { catalog: fakeCatalog, total: 49, nowMs, stagnantHours: 48 }
  );
  assert.equal(listingsSummary.total, 49);
  assert.equal(listingsSummary.stagnantCount, 1);
  assert.equal(listingsSummary.listings[0].stagnant, true);
  assert.equal(listingsSummary.listings[1].stagnant, false);
  assert.equal(listingsSummary.listingsByCurrency.length, 2);

  const hist = summarizeSalesHistory(
    [
      {
        time: '2026-12-05T11:30:00Z',
        item_id: 's1',
        item: { name: '暴君王冠', typeLine: '行政官王冠', frameType: 3, ilvl: 83 },
        price: { amount: 2, currency: 'divine' }
      },
      {
        time: '2026-12-04T01:16:37Z',
        item_id: 's2',
        item: { name: '无常法袍', typeLine: '圣语长袍', frameType: 3, ilvl: 85 },
        price: { amount: 6, currency: 'divine' }
      }
    ],
    { catalog: fakeCatalog, sinceTimestamp: '2026-12-05T02:24:40Z', nowMs }
  );
  assert.equal(hist.totalRecorded, 2);
  assert.equal(hist.last24hCount, 1);
  assert.equal(hist.salesSinceSnapshotCount, 1);
  assert.equal(hist.possiblyUnclaimedByCurrency[0].currency, 'divine');
  assert.equal(hist.possiblyUnclaimedByCurrency[0].total, 2);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe-my-market-'));
  try {
    const store = new MyMarketCacheStore(dir);
    store.write({
      game: 'poe1',
      league: 'S31赛季',
      accountName: '布萊恩#5012',
      mode: 'both',
      payload: { notes: [] },
      nowMs
    });
    const hit = store.lookup({
      game: 'poe1',
      league: 'S31赛季',
      accountName: '布萊恩#5012',
      mode: 'both',
      maxAgeSec: 900,
      nowMs: nowMs + 60_000
    });
    assert.equal(hit.found, true);
    assert.equal(hit.fresh, true);
    assert.equal(hit.ageSec, 60);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
