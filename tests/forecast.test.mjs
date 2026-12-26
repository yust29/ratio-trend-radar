import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, netSteam, exitPriceForNet, ratioOf, ratioTargets, analyzeRecords, alignSeries, anchorPoints, featuresAt, CSQAQ_STEAM_NET_FACTOR,
  fitCalibration, applyCalibration, backtestMetrics, marketRatioStats, MODEL_META,
  trimmedExpectedRatioMultiple, STABILITY_LABELS, STABILITY_FLAT_THRESHOLDS,
} from '../src/forecast.mjs';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b)), `${a} != ${b}`);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function makeSeries({ n = 820, drift = 0, sigma = 0.01, start = 100, seed = 1, now = Date.now(), ratioNoise = 0.02, baseRatio = 1.55, endOffsetHours = 12 }) {
  const rnd = mulberry32(seed);
  const gauss = () => { const u = Math.max(1e-9, rnd()), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  let x = Math.log(start);
  const timestamps = [], steam = [], buy = [];
  const endT = now - endOffsetHours * 3600_000;
  for (let i = 0; i < n; i++) {
    x += (drift - 0.5 * sigma * sigma) + sigma * gauss();
    const S = Math.exp(x);
    timestamps.push(endT - (n - 1 - i) * DAY);
    steam.push(S);
    buy.push(S / baseRatio * Math.exp(ratioNoise * gauss()));
  }
  return { timestamps, steam, buy };
}

function makeRecord(id, gen, { livePremium = 1.01 } = {}) {
  const lastS = gen.steam[gen.steam.length - 1];
  const lastB = gen.buy[gen.buy.length - 1];
  return {
    id, name: `Synthetic ${id}`,
    steamSeries: { timestamps: gen.timestamps, values: gen.steam },
    buySeries: { timestamps: gen.timestamps, values: gen.buy },
    liveS: lastS * livePremium, liveB: lastB * livePremium,
    meta: { turnoverNumber: 100, steamBuyNum: 500, steamSellNum: 50, steamSpreadPct: 5 },
  };
}

test('CSQAQ 0.869 Steam conversion factor, ratio formula and inverse exit price are consistent', () => {
  assert.equal(CSQAQ_STEAM_NET_FACTOR, 0.869);
  near(netSteam(10), 8.69, 1e-12);
  near(netSteam(1), 0.869, 1e-12);
  near(netSteam(0.9), 0.7821, 1e-12);
  near(netSteam(0.1), 0.0869, 1e-12); // flat multiplier: no separate minimum-fee floor
  // CSQAQ data notes: ratio = platform price / (Steam price × 0.869)
  near(ratioOf(1.3, 4.44), 1.3 / (4.44 * 0.869), 1e-12);
  near(ratioOf(1.3, 1.56), 1.3 / (1.56 * 0.869), 1e-12);
  for (const p of [0.1, 0.9, 1.1, 2, 4.44, 20, 1000]) near(exitPriceForNet(netSteam(p)), p, 1e-9);
  assert.equal(exitPriceForNet(0), 0);
  assert.equal(ratioOf(0, 0), Infinity);
});

test('ratio targets map to the right exit-price thresholds', () => {
  const B = 0.7, S = 3.0, tol = 0.01;
  const th = ratioTargets(B, S, tol);
  near(th.ratio0, B / netSteam(S), 1e-12);
  const Skeep = exitPriceForNet(th.net0 / (1 + tol));
  const Simp = exitPriceForNet(th.net0 / (1 - tol));
  near(ratioOf(B, Skeep), th.keepRatio, 1e-10);
  near(ratioOf(B, Simp), th.improveRatio, 1e-10);
  near(Math.exp(th.qKeep), Skeep / S, 1e-10);
  assert.ok(th.qImprove > th.qKeep, 'improving ratio needs a higher price threshold');
  // Tolerance 0 collapses keep and improve thresholds.
  const zero = ratioTargets(B, S, 0);
  near(zero.qKeep, 0, 1e-12); near(zero.qImprove, 0, 1e-12);
});

test('trimmed expected ratio multiple trims equal probability weight from both tails', () => {
  const aR = Float64Array.from([-0.5, 0, 0.5]);
  const w = Float64Array.from([1, 1, 1]);
  const ctx = { components: {
    aR, aW: w, dR: aR, dW: w, denA: 3, denD: 3,
    weights: { panel: 0, unconditional: 0.68, fhs: 0.32 }, neighbors: null, neighborDen: 0, volScale: 1,
  } };
  const expectedNoTrim = (Math.exp(0.5) + 1 + Math.exp(-0.5)) / 3;
  near(trimmedExpectedRatioMultiple(ctx, 0), expectedNoTrim, 1e-12);
  // Remove 0.2 of the 3.0 total weight from each tail (0.4 of the -0.5 atom and 0.4 of the +0.5 atom).
  const expectedTrim = (0.4 * Math.exp(0.5) + 1 + 0.4 * Math.exp(-0.5)) / 1.8;
  near(trimmedExpectedRatioMultiple(ctx, 0.2), expectedTrim, 1e-12);
  assert.ok(trimmedExpectedRatioMultiple(ctx, 0.2) < expectedNoTrim, 'right-skewed exp(-r) tails are trimmed');
  assert.equal(trimmedExpectedRatioMultiple(null), null);
});

test('alignment forward-fills platform prices up to the gap limit and anchors the live quote', () => {
  const now = Date.UTC(2026, 5, 10, 8);
  const steam = { timestamps: [now - 3 * DAY, now - 2 * DAY, now - DAY], values: [10, 11, 12] };
  const buy = { timestamps: [now - 3 * DAY, now - 2 * DAY, now - DAY], values: [6, 6.2, 6.5] };
  const aligned = alignSeries(steam, buy, { maxGapDays: 2 });
  assert.equal(aligned.points.length, 3);
  near(aligned.points[2].B, 6.5);
  const sparse = alignSeries(steam, { timestamps: [now - 10 * DAY], values: [5] }, { maxGapDays: 2 });
  assert.equal(sparse.points[0].B, null);

  // Same UTC day: replace last close with live quote; older day: append.
  const same = anchorPoints(aligned.points, 13, 7, aligned.points[2].t + 3600_000);
  assert.equal(same.length, 3);
  assert.equal(same[2].S, 13); assert.equal(same[2].B, 7);
  const next = anchorPoints(aligned.points, 13, 7, aligned.points[2].t + 2 * DAY);
  assert.equal(next.length, 4);
  assert.equal(next[3].S, 13);
  assert.equal(featuresAt(aligned.points, 2), null, 'too few observations for features');
  const longGen = makeSeries({ n: 30, drift: 0.001, sigma: 0.01, start: 10, seed: 2, now });
  const longAligned = alignSeries({ timestamps: longGen.timestamps, values: longGen.steam }, { timestamps: longGen.timestamps, values: longGen.buy });
  const f = featuresAt(longAligned.points, longAligned.points.length - 1);
  assert.equal(f.f.length, 5);
  assert.ok(f.f.every(Number.isFinite));
});

test('upward-trending series: ratio more likely to improve (fall), probabilities coherent', () => {
  const now = Date.UTC(2026, 11, 25, 16, 0);
  const gen = makeSeries({ n: 840, drift: 0.004, sigma: 0.006, start: 20, seed: 7, now });
  const rec = makeRecord(1, gen);
  const { forecasts, summary } = analyzeRecords([rec], { cooldownDays: 7, tolerancePct: 1.0 }, { now });
  const f = forecasts.get(1);
  assert.ok(f && f.available, 'forecast should be available');
  const p = f.probabilities;
  near(p.improve + p.flat + p.worse, 1, 1e-9);
  near(p.improve + p.flat, p.stayOrBetter, 1e-9);
  assert.ok(p.improve > 0.75, `expected high improvement probability, got ${p.improve}`);
  assert.equal(f.direction, 'down');
  assert.ok(f.ratioQuantiles.p10 <= f.ratioQuantiles.p50 && f.ratioQuantiles.p50 <= f.ratioQuantiles.p90);
  assert.ok(f.priceQuantiles.p10 <= f.priceQuantiles.p50 && f.priceQuantiles.p50 <= f.priceQuantiles.p90);
  assert.ok(f.ratioQuantiles.p10 > 0 && f.ratioQuantiles.p90 < 99);
  assert.ok(Number.isFinite(f.expectedRatio) && f.expectedRatio > 0);
  near(f.expectedRatioChangePct, (f.expectedRatio / f.thresholds.ratio0 - 1) * 100, 1e-9);
  assert.ok(f.expectedRatio < f.thresholds.ratio0, 'uptrend: expected 7-day ratio should be better (lower) than current');
  assert.ok(f.expectedRatioChangePct < 0);
  near(f.ratioBand80RelPct, (f.ratioQuantiles.p90 - f.ratioQuantiles.p10) / f.thresholds.ratio0 * 100, 1e-9);
  assert.ok(['stable', 'medium', 'volatile'].includes(f.stability));
  assert.equal(f.stabilityLabel, STABILITY_LABELS[f.stability]);
  assert.equal(f.stability, p.flat >= STABILITY_FLAT_THRESHOLDS.stable ? 'stable' : p.flat >= STABILITY_FLAT_THRESHOLDS.medium ? 'medium' : 'volatile');
  assert.equal(f.expectedRatioTrimPct, 5);
  assert.ok(summary.backtest && summary.backtest.nPairs > 10);
  near(f.models.reduce((s, m) => s + m.weight, 0), 1, 1e-9);
  assert.equal(f.models.find((m) => m.key === 'panel').available, false, 'single-item panel must disable kNN');
  assert.ok(f.evidence.historyPoints > 700);
  assert.ok(['high', 'medium', 'low'].includes(f.evidence.confidence));
});

test('downward-trending series: ratio more likely to worsen (rise)', () => {
  const now = Date.UTC(2026, 11, 25, 16, 0);
  const gen = makeSeries({ n: 840, drift: -0.004, sigma: 0.006, start: 50, seed: 11, now });
  const rec = makeRecord(2, gen);
  const { forecasts } = analyzeRecords([rec], { cooldownDays: 7, tolerancePct: 1.0 }, { now });
  const f = forecasts.get(2);
  assert.ok(f.available);
  assert.ok(f.probabilities.worse > 0.75, `expected high worsening probability, got ${f.probabilities.worse}`);
  assert.equal(f.direction, 'up');
  assert.ok(f.medianRatioChangePct >= 0);
  assert.ok(f.expectedRatio > f.thresholds.ratio0, 'downtrend: expected 7-day ratio should be worse (higher) than current');
  assert.ok(f.expectedRatioChangePct > 0);
});

test('panel of several items enables kNN and remains coherent', () => {
  const now = Date.UTC(2026, 11, 25, 16, 0);
  const records = [];
  for (let i = 0; i < 8; i++) {
    const drift = [-0.001, 0, 0.001, 0.0015, -0.0005, 0.0008, 0, 0.002][i];
    records.push(makeRecord(10 + i, makeSeries({ n: 700, drift, sigma: 0.008 + i * 0.001, start: 10 + i * 5, seed: 20 + i, now, ratioNoise: 0.03 })));
  }
  const { forecasts, summary } = analyzeRecords(records, { cooldownDays: 7, tolerancePct: 1.5 }, { now });
  assert.equal(forecasts.size, 8);
  const avail = [...forecasts.values()].filter((f) => f.available);
  assert.equal(avail.length, 8);
  for (const f of avail) {
    const p = f.probabilities;
    near(p.improve + p.flat + p.worse, 1, 1e-9);
    assert.ok(p.stayOrBetter > 0 && p.stayOrBetter < 1);
    assert.ok(f.models.find((m) => m.key === 'panel').available, 'panel >= 6 and enough samples should enable kNN');
    near(f.models.reduce((s, m) => s + m.weight, 0), 1, 1e-9);
    assert.ok(f.ratioQuantiles.p10 <= f.ratioQuantiles.p50 && f.ratioQuantiles.p50 <= f.ratioQuantiles.p90);
    assert.ok(Number.isFinite(f.expectedRatio) && f.expectedRatio > 0);
    near(f.expectedRatioChangePct, (f.expectedRatio / f.thresholds.ratio0 - 1) * 100, 1e-9);
    near(f.ratioBand80RelPct, (f.ratioQuantiles.p90 - f.ratioQuantiles.p10) / f.thresholds.ratio0 * 100, 1e-9);
    assert.ok(['stable', 'medium', 'volatile'].includes(f.stability));
    assert.equal(f.stabilityLabel, STABILITY_LABELS[f.stability]);
    assert.equal(f.stability, f.probabilities.flat >= STABILITY_FLAT_THRESHOLDS.stable ? 'stable' : f.probabilities.flat >= STABILITY_FLAT_THRESHOLDS.medium ? 'medium' : 'volatile');
    assert.ok(f.marketRatio === null || (f.marketRatio.improve + f.marketRatio.flat + f.marketRatio.worse > 0.999 && f.marketRatio.nWindows >= 20));
    if (f.direction === 'down') assert.ok(f.probabilities.improve > f.probabilities.worse && f.probabilities.improve > f.probabilities.flat);
    if (f.direction === 'up') assert.ok(f.probabilities.worse > f.probabilities.improve && f.probabilities.worse > f.probabilities.flat);
    if (f.direction === 'range') assert.ok(f.probabilities.flat >= f.probabilities.improve && f.probabilities.flat >= f.probabilities.worse);
  }
  assert.ok(summary.backtest.nPairs > 30);
  assert.ok(Number.isFinite(summary.backtest.brier) && summary.backtest.brier >= 0 && summary.backtest.brier <= 1);
});

test('short/empty history degrades to unavailable instead of inventing precision', () => {
  const now = Date.UTC(2026, 11, 25, 16, 0);
  const shortGen = makeSeries({ n: 12, drift: 0, sigma: 0.01, start: 10, seed: 3, now });
  const rec = makeRecord(99, shortGen);
  const { forecasts } = analyzeRecords([rec], { cooldownDays: 7, tolerancePct: 1.0 }, { now });
  const f = forecasts.get(99);
  assert.equal(f.available, false);
  assert.ok(/历史|价格|样本/.test(f.reason));
  assert.ok(f.flags.length >= 1);
  const empty = analyzeRecords([{ id: 100, steamSeries: null, buySeries: null, liveS: 10, liveB: 5, meta: {} }], { cooldownDays: 7, tolerancePct: 1 }, { now });
  assert.equal(empty.forecasts.get(100).available, false);
});

test('calibration improves or preserves Brier vs raw on overconfident synthetic pairs', () => {
  // Raw forecasts are overconfident: true rate is 0.5 while raw says 0.9/0.1.
  const pairs = [];
  for (let i = 0; i < 200; i++) pairs.push({ p: i % 2 ? 0.9 : 0.1, y: i % 2 ? (i % 4 === 0 ? 0 : 1) : (i % 4 === 0 ? 1 : 0) });
  const cal = fitCalibration(pairs);
  assert.equal(cal.applied, true);
  const m = backtestMetrics(pairs, cal);
  assert.ok(m.brier <= m.brierRaw + 1e-9, `calibrated Brier ${m.brier} should beat raw ${m.brierRaw}`);
  assert.ok(m.accuracy >= 0.5);
  assert.ok(m.brierSkill > 0);
  // Too few pairs: no fit, fixed temperature only.
  const small = fitCalibration(pairs.slice(0, 30));
  assert.equal(small.applied, false);
  assert.ok(applyCalibration(0.8, small) < 0.8);
});

test('market-ratio history statistic returns a valid distribution', () => {
  const now = Date.UTC(2026, 11, 25, 16, 0);
  const gen = makeSeries({ n: 500, drift: 0, sigma: 0.01, start: 30, seed: 5, now });
  const aligned = alignSeries({ timestamps: gen.timestamps, values: gen.steam }, { timestamps: gen.timestamps, values: gen.buy });
  const m = marketRatioStats(aligned.points, 7, 0.01, now);
  assert.ok(m && m.nWindows > 400);
  near(m.improve + m.flat + m.worse, 1, 1e-9);
  near(m.stayOrBetter, m.improve + m.flat, 1e-12);
  assert.ok(Number.isFinite(m.medianChangePct));
});

test('version metadata exists', () => {
  assert.ok(MODEL_META && MODEL_META.version);
});
