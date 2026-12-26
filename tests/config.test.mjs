import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, normalizeSettings, configFingerprint, estimateRequestCount, describeConfig } from '../src/config.mjs';

test('normalizeSettings clamps and validates unsafe inputs', () => {
  const s = normalizeSettings({
    exitMode: 'weird', cooldownDays: 0, buyPlatform: 'C5', topN: 999, tolerancePct: 99,
    turnoverMin: -5, minPrice: -3, maxPrice: -10, keyword: '  AK-47 | 红线  ', autoSyncMinutes: 99999,
  });
  assert.equal(s.exitMode, 'buy');
  assert.equal(s.buyPlatform, 'auto');
  assert.equal(s.cooldownDays, 1);
  assert.equal(s.topN, 200);
  assert.equal(s.tolerancePct, 5);
  assert.equal(s.turnoverMin, 0);
  assert.equal(s.minPrice, 0);
  assert.equal(s.maxPrice, 1);
  assert.equal(s.keyword, 'AK-47 | 红线');
  assert.equal(s.autoSyncMinutes, 1440);
  // valid values survive
  const v = normalizeSettings({ exitMode: 'sell', cooldownDays: 10, buyPlatform: 'BUFF', topN: 16, tolerancePct: 0.5, autoSyncMinutes: 60 });
  assert.deepEqual({ ...v, keyword: '', turnoverMin: 10, minPrice: 1, maxPrice: 5000 }, { exitMode: 'sell', cooldownDays: 10, buyPlatform: 'BUFF', topN: 16, tolerancePct: 0.5, turnoverMin: 10, minPrice: 1, maxPrice: 5000, keyword: '', autoSyncMinutes: 60 });
});

test('defaults are sensible and request estimate matches 2 series per item', () => {
  assert.equal(DEFAULT_SETTINGS.topN, 50);
  assert.equal(DEFAULT_SETTINGS.cooldownDays, 7);
  assert.equal(estimateRequestCount({ topN: 24 }), 1 + 48);
  assert.equal(estimateRequestCount({ topN: 50 }), 1 + 100);
  assert.equal(estimateRequestCount({}), 1 + 100, 'default full leaderboard');
  assert.equal(estimateRequestCount({ topN: 60 }), 2 + 60 * 2, 'Top 60 spans two leaderboard pages');
  assert.equal(estimateRequestCount({ topN: 999 }), 4 + 200 * 2, 'topN is clamped to 200');
});

test('fingerprint ignores irrelevant fields and reflects forecast-relevant changes', () => {
  const a = normalizeSettings({ topN: 24, autoSyncMinutes: 0 });
  const b = normalizeSettings({ topN: 24, autoSyncMinutes: 120, extra: 'ignored' });
  assert.equal(configFingerprint(a), configFingerprint(b));
  assert.notEqual(configFingerprint(a), configFingerprint({ ...a, tolerancePct: 2 }));
  assert.notEqual(configFingerprint(a), configFingerprint({ ...a, cooldownDays: 10 }));
  assert.notEqual(configFingerprint(a), configFingerprint({ ...a, keyword: '红线' }));
});

test('describeConfig produces Chinese labels', () => {
  const d = describeConfig({ exitMode: 'sell', buyPlatform: 'YYYP', tolerancePct: 1, cooldownDays: 7 });
  assert.match(d.exitModeLabel, /挂底价/);
  assert.match(d.buyPlatformLabel, /悠悠/);
  assert.equal(d.toleranceLabel, '±1%');
});
