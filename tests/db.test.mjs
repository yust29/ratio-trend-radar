import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csqaq-radar-test-'));
const dbFile = path.join(tmpDir, 'test.db');
process.env.CSQAQ_DB_PATH = dbFile;

const db = await import('../src/db.mjs');
const { normalizeSettings } = await import('../src/config.mjs');

const itemA = {
  id: 111, market_hash_name: 'AK-47 | Redline (Field-Tested)', name: 'AK-47 | 红线 (久经沙场)', img: 'https://example.invalid/a.png',
  buff_id: '1', yyyp_id: '2', buff_sell_price: 100, yyyp_sell_price: 101, buff_buy_price: 95, yyyp_buy_price: 96,
  buff_sell_num: 50, yyyp_sell_num: 30, buff_buy_num: 40, yyyp_buy_num: 20, steam_buy_price: 150, steam_sell_price: 165,
  steam_buy_num: 2000, steam_sell_num: 100, turnover_number: 80, max_price: 1.27,
};
const itemB = {
  id: 222, market_hash_name: 'Sticker | Test', name: '印花 | 测试', img: '', buff_id: '3', yyyp_id: '4',
  buff_sell_price: 5, yyyp_sell_price: 4.9, buff_buy_price: 4.5, yyyp_buy_price: 4.4, buff_sell_num: 20, yyyp_sell_num: 22,
  buff_buy_num: 10, yyyp_buy_num: 8, steam_buy_price: 8, steam_sell_price: 9, steam_buy_num: 500, steam_sell_num: 50,
  turnover_number: 30, max_price: 0.7,
};

test('schema, settings and saved settings round-trip', () => {
  db.failInterruptedRuns();
  const defaults = db.getSavedSettings();
  assert.equal(defaults.topN, 50);
  const saved = db.saveSavedSettings({ topN: 16, tolerancePct: 2, keyword: '红线' });
  assert.equal(saved.topN, 16); assert.equal(saved.tolerancePct, 2); assert.equal(saved.keyword, '红线');
  assert.deepEqual(db.getSavedSettings(), saved);
});

test('run lifecycle: snapshots, histories, forecasts and active-run fallback', () => {
  const config = normalizeSettings({ topN: 12, cooldownDays: 7, tolerancePct: 1 });
  const runId = db.createRun(config);
  const T0 = Date.UTC(2026, 11, 20);
  const histories = new Map();
  histories.set(db.historyKey(111, 3, 'buy_price'), { timestamps: [T0, T0 + 86400000], values: [148, 150] });
  histories.set(db.historyKey(111, 1, 'sell_price'), { timestamps: [T0, T0 + 86400000], values: [99, 100] });
  const records = [
    { item: itemA, buyPlatform: 'BUFF', buyPrice: 100, buyPriceAlt: 101, exitPrice: 150, exitKey: 'buy_price', netSteam: 130.5, ratio: 100 / 130.5, spreadPct: 10, snapshot: itemA },
    { item: itemB, buyPlatform: 'YYYP', buyPrice: 4.9, buyPriceAlt: 5, exitPrice: 8, exitKey: 'buy_price', netSteam: 6.96, ratio: 4.9 / 6.96, spreadPct: 12.5, snapshot: itemB },
  ];
  db.persistRunData(runId, records, histories);
  const forecasts = new Map([
    [111, { available: true, probabilities: { stayOrBetter: 0.61, improve: 0.3, flat: 0.31, worse: 0.39 }, thresholds: { ratio0: 100 / 130.5, keepRatio: 0.7 } }],
    [222, { available: false, reason: '历史行情不足' }],
  ]);
  db.saveForecasts(runId, forecasts);
  db.finishRun(runId, 'success', { stats: { marker: 42 } });

  const latest = db.getLatestSuccessRun();
  assert.equal(latest.id, runId); assert.equal(latest.status, 'success'); assert.equal(latest.stats.marker, 42);
  assert.equal(latest.config.topN, 12);

  const items = db.getItemsByRun(runId);
  assert.equal(items.length, 2);
  assert.ok(items[0].ratio <= items[1].ratio, 'items are ordered by ratio ascending');
  const rowA = items.find((x) => x.itemId === 111);
  const rowB = items.find((x) => x.itemId === 222);
  assert.ok(rowA && rowB);
  assert.ok(Math.abs(rowA.ratio - 100 / 130.5) < 1e-12);
  assert.equal(rowA.buyPlatform, 'BUFF');
  assert.equal(rowA.forecast.available, true);
  assert.equal(rowB.forecast.available, false);
  assert.equal(rowA.name, itemA.name);

  const detail = db.getItemDetail(111, runId);
  assert.equal(detail.item.forecast.probabilities.stayOrBetter, 0.61);
  assert.equal(detail.history.steamExit.timestamps.length, 2);
  assert.equal(detail.history.steamExit.values[1], 150);
  assert.equal(detail.history.buyPlatform.values[1], 100);
  assert.equal(detail.history.exitKey, 'buy_price');
  assert.equal(detail.item.buyPlatformId, 1);
  assert.equal(db.getItemDetail(999, runId), null);
  const cached = db.getCachedHistory(111, 1, 'sell_price', 60_000);
  assert.ok(cached && cached.timestamps.length === 2 && cached.values[1] === 100, 'recent history should be reusable within TTL');
  assert.equal(db.getCachedHistory(111, 1, 'sell_price', 0), null, 'TTL 0 disables cache');

  const data = db.getActiveData();
  assert.equal(data.activeRun.id, runId);
  assert.equal(data.items.length, 2);
  assert.equal(data.runs[0].id, runId);
});

test('a failed or running run never replaces the last successful snapshot', () => {
  const activeBefore = db.getLatestSuccessRun().id;
  const badRun = db.createRun(normalizeSettings({ topN: 8 }));
  db.finishRun(badRun, 'error', { error: 'CSQAQ API 鉴权失败' });
  assert.equal(db.getLatestRun().id, badRun); assert.equal(db.getLatestRun().status, 'error');
  assert.equal(db.getLatestSuccessRun().id, activeBefore, 'active run must stay on the previous success');
  assert.equal(db.getActiveData().items.length, 2);
  assert.equal(db.getActiveData().lastAttempt.status, 'error');

  const running = db.createRun(normalizeSettings({ topN: 8 }));
  assert.equal(db.getLatestRun().status, 'running');
  db.failInterruptedRuns();
  assert.equal(db.getRun(running).status, 'error');
  assert.equal(db.getLatestSuccessRun().id, activeBefore);
});

test('history upsert refreshes values without duplicating points and saveForecasts updates rows', () => {
  const runId = db.createRun(normalizeSettings({ topN: 8 }));
  const T0 = Date.UTC(2026, 11, 20);
  const h1 = new Map([[db.historyKey(111, 3, 'buy_price'), { timestamps: [T0 + 86400000], values: [151] }]]);
  const rec = [{ item: itemA, buyPlatform: 'BUFF', buyPrice: 100, exitPrice: 151, exitKey: 'buy_price', netSteam: 131.37, ratio: 100 / 131.37, snapshot: itemA }];
  db.persistRunData(runId, rec, h1);
  db.persistRunData(runId, rec, new Map([[db.historyKey(111, 3, 'buy_price'), { timestamps: [T0 + 86400000], values: [152] }]]));
  const detail = db.getItemDetail(111, runId);
  assert.equal(detail.history.steamExit.timestamps.length, 2, 'same timestamp should be upserted, new timestamp appended');
  assert.ok(detail.history.steamExit.values.includes(152));
  db.saveForecasts(runId, new Map([[111, { available: true, marker: 'updated' }]]));
  assert.equal(db.getItemDetail(111, runId).item.forecast.marker, 'updated');
  db.finishRun(runId, 'success', { stats: {} });
});

after(() => {
  try { db.resetDbForTests(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows may briefly lock WAL files */ }
});
