import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteFromApi, selectionOf, selectPoolItems, historyForSelection, buildEngineRecord,
  buildAppItem, buildDetailPayload, countForecasts, STATIC_NET_FACTOR,
} from '../src/static-core.mjs';

const sampleQuote = {
  itemId: 101, name: 'AK-47 | 红线 (久经沙场)', marketHashName: 'AK-47 | Redline (Field-Tested)', img: '',
  steamBuyPrice: 10, steamSellPrice: 12, steamBuyNum: 100, steamSellNum: 50,
  buffSellPrice: 7.2, buffBuyPrice: 6.9, buffSellNum: 10, buffBuyNum: 5,
  yyypSellPrice: 7.0, yyypBuyPrice: 6.8, yyypSellNum: 20, yyypBuyNum: 8,
  turnoverNumber: 30, maxPrice: 8,
};

test('quoteFromApi normalizes CSQAQ exchange_detail fields', () => {
  const q = quoteFromApi({ id: 101, name: 'AK-47 | 红线 (久经沙场)', market_hash_name: 'AK-47 | Redline (Field-Tested)', steam_buy_price: '10', steam_sell_price: 12, buff_sell_price: 7.2, yyyp_sell_price: 7, turnover_number: '30', buff_id: 9, yyyp_id: 8, img: 'x' });
  assert.equal(q.itemId, 101);
  assert.equal(q.steamBuyPrice, 10);
  assert.equal(q.steamSellPrice, 12);
  assert.equal(q.buffSellPrice, 7.2);
  assert.equal(q.yyypSellPrice, 7);
  assert.equal(q.turnoverNumber, 30);
  assert.equal(q.marketHashName, 'AK-47 | Redline (Field-Tested)');
});

test('selectionOf picks the cheaper platform in auto mode and switches exit price by exitMode', () => {
  assert.equal(STATIC_NET_FACTOR, 0.869);
  const sell = selectionOf(sampleQuote, { exitMode: 'sell', buyPlatform: 'auto' });
  assert.equal(sell.buyPlatform, 'YYYP');
  assert.equal(sell.buyPrice, 7.0);
  assert.equal(sell.exitPrice, 12);
  assert.equal(sell.exitKey, 'sell_price');
  assert.ok(Math.abs(sell.ratio - 7.0 / (12 * 0.869)) < 1e-12);
  assert.ok(Math.abs(sell.spreadPct - 20) < 1e-12);

  const buy = selectionOf(sampleQuote, { exitMode: 'buy', buyPlatform: 'BUFF' });
  assert.equal(buy.buyPlatform, 'BUFF');
  assert.equal(buy.buyPrice, 7.2);
  assert.equal(buy.exitPrice, 10);
  assert.equal(buy.exitKey, 'buy_price');
  assert.ok(Math.abs(buy.ratio - 7.2 / (10 * 0.869)) < 1e-12);
});

test('selectPoolItems filters by keyword, turnover and buy price, sorts by ratio and keeps Top N', () => {
  const pool = [
    sampleQuote,
    { ...sampleQuote, itemId: 102, name: 'M4A1 | 二西莫夫', marketHashName: 'M4A1-S | Hyper Beast', buffSellPrice: 5, yyypSellPrice: 6, turnoverNumber: 5 },
    { ...sampleQuote, itemId: 103, name: 'AWP | 二西莫夫', marketHashName: 'AWP | Asiimov', buffSellPrice: 20, yyypSellPrice: 21, turnoverNumber: 100 },
    { ...sampleQuote, itemId: 104, name: 'USP | 二西莫夫', marketHashName: 'USP-S | Neo-Noir', buffSellPrice: 8, yyypSellPrice: 8.5, turnoverNumber: 50 },
  ];
  const filtered = selectPoolItems(pool, { exitMode: 'sell', turnoverMin: 10, minPrice: 5, maxPrice: 15, keyword: '红线' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].quote.itemId, 101);
  const allQualified = selectPoolItems(pool, { exitMode: 'sell', turnoverMin: 10, minPrice: 5, maxPrice: 15, keyword: '' });
  assert.deepEqual(allQualified.map((x) => x.quote.itemId), [101, 104]);
  assert.ok(allQualified[0].selection.ratio <= allQualified[1].selection.ratio);
});

test('historyForSelection maps exit/buy modes to the correct raw history slots', () => {
  const series = (n) => ({ timestamps: [n], values: [n] });
  const raw = { steamBuy: series(1), steamSell: series(2), buffSell: series(3), yyypSell: series(4) };
  const sellYYYP = selectionOf(sampleQuote, { exitMode: 'sell', buyPlatform: 'auto' });
  const h1 = historyForSelection(raw, sellYYYP.config, sellYYYP);
  assert.deepEqual(h1.steamExit, series(2));
  assert.deepEqual(h1.buyPlatform, series(4));
  assert.deepEqual(h1.altSteam, series(1));
  assert.equal(h1.exitKey, 'sell_price');
  assert.equal(h1.altSteamKey, 'buy_price');
  const buyBUFF = selectionOf(sampleQuote, { exitMode: 'buy', buyPlatform: 'BUFF' });
  const h2 = historyForSelection(raw, buyBUFF.config, buyBUFF);
  assert.deepEqual(h2.steamExit, series(1));
  assert.deepEqual(h2.buyPlatform, series(3));
  const rec = buildEngineRecord(sampleQuote, buyBUFF, raw);
  assert.equal(rec.id, 101);
  assert.equal(rec.liveS, 10);
  assert.equal(rec.liveB, 7.2);
  assert.deepEqual(rec.steamSeries, series(1));
});

test('buildAppItem/buildDetailPayload keep app-facing fields and aligned ratio series', () => {
  const sel = selectionOf(sampleQuote, { exitMode: 'sell', buyPlatform: 'auto' });
  const raw = {
    steamBuy: { timestamps: [1, 2], values: [10, 11] },
    steamSell: { timestamps: [1, 2], values: [12, 13] },
    buffSell: { timestamps: [1, 2], values: [7, 7.5] },
    yyypSell: { timestamps: [1, 2], values: [6.9, 7.1] },
  };
  const forecast = { available: true, direction: 'range', probabilities: { stayOrBetter: 0.6 }, evidence: { confidence: 'high' } };
  const item = buildAppItem(sampleQuote, sel, forecast, '2026-12-26T00:00:00.000Z', 1);
  assert.equal(item.itemId, 101);
  assert.equal(item.buyPlatform, 'YYYP');
  assert.equal(item.exitPrice, 12);
  assert.equal(item.forecast, forecast);
  const detail = buildDetailPayload(sampleQuote, sel, raw, forecast, '2026-12-26T00:00:00.000Z');
  assert.equal(detail.item.buyPlatformId, 2);
  assert.equal(detail.history.exitKey, 'sell_price');
  assert.equal(detail.aligned.timestamps.length, 2);
  assert.ok(Math.abs(detail.aligned.ratio[0] - 6.9 / (12 * 0.869)) < 1e-12);
  assert.deepEqual(countForecasts(new Map([[101, forecast]])), { directionDown: 0, directionUp: 0, directionRange: 1, highConfidence: 1, mediumConfidence: 0, lowConfidence: 0, stay60: 1 });
});
