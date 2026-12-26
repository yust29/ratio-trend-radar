// Forecast engine for CSQAQ "挂刀" (Steam wallet arbitrage) opportunities.
//
// Primary ("holding-cost") definition:
//   ratio(t) = buyPrice(t) / netSteam(exitPrice(t)).
//   CSQAQ data notes define Steam wallet proceeds as Steam price × 0.869:
//   https://docs.csqaq.com/doc-4589773  →  "Steam求购/在售挂刀 = 平台最低价 / (Steam价 × 0.869)".
//   All ratio values, thresholds, ranks and backtests follow this CSQAQ conversion factor.
//   Lower ratio = cheaper Steam balance = better.
// If you buy now at B0 and sell after H days at S_H, the realised ratio is B0 / netSteam(S_H).
// So the ratio can only improve (fall) if the Steam exit price rises, and worsens (rises) if it falls.
//
// The probability engine blends:
//   1) panel kNN analog model on volatility-normalised H-day returns,
//   2) recency-weighted unconditional historical H-day returns,
//   3) volatility-kernel weighted historical H-day returns (filtered historical simulation style).
// It is walk-forward backtested and optionally Platt-calibrated on the out-of-sample pairs.

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const CSQAQ_STEAM_NET_FACTOR = 0.869; // CSQAQ's official Steam proceeds multiplier
export const FEE_RATE = 1 - CSQAQ_STEAM_NET_FACTOR; // ≈ 0.131 effective fee
export const FEE_MIN = 0; // CSQAQ's published formula uses a flat 0.869 multiplier, no separate minimum fee

// "Expected ratio" = 5% trimmed expectation of R_H (full three-component ensemble).
// Stability grade = probability that the ratio stays inside the ±tolerance band ("基本维持").
export const EXPECTED_RATIO_TRIM = 0.05;
export const STABILITY_FLAT_THRESHOLDS = Object.freeze({ stable: 0.30, medium: 0.18 });
export const STABILITY_LABELS = Object.freeze({ stable: '稳定', medium: '中等', volatile: '波动大' });

export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const clamp01 = (x) => clamp(x, 1e-5, 1 - 1e-5);
export const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
export function std(arr, m = mean(arr)) {
  if (arr.length < 2) return 0;
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1));
}
export const logit = (p) => Math.log(clamp01(p) / (1 - clamp01(p)));
export const sigmoid = (z) => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

export function feeOf(price) {
  return price * FEE_RATE;
}
export function netSteam(price) {
  if (!Number.isFinite(price) || price <= 0) return 0;
  return price * CSQAQ_STEAM_NET_FACTOR;
}
/** Exit price S required to net a given Steam balance. */
export function exitPriceForNet(net) {
  if (!(net > 0)) return 0;
  return net / CSQAQ_STEAM_NET_FACTOR;
}
export function ratioOf(buyPrice, exitPrice) {
  const net = netSteam(exitPrice);
  return net > 0 ? buyPrice / net : Infinity;
}
export function ratioTargets(buyPrice, exitPrice, tolerance) {
  const net0 = netSteam(exitPrice);
  const ratio0 = buyPrice / net0;
  const netKeep = net0 / (1 + tolerance); // ratio <= ratio0 * (1 + tolerance)
  const netImprove = net0 / (1 - tolerance); // ratio < ratio0 * (1 - tolerance)
  const qKeep = Math.log(exitPriceForNet(netKeep) / exitPrice);
  const qImprove = Math.log(exitPriceForNet(netImprove) / exitPrice);
  return { ratio0, net0, qKeep, qImprove, keepRatio: ratio0 * (1 + tolerance), improveRatio: ratio0 * (1 - tolerance) };
}

/** Normalise a series from either {timestamps, values} or [{t, v}] to sorted, cleaned pairs. */
export function cleanSeries(series) {
  const pairs = [];
  if (!series) return pairs;
  if (Array.isArray(series.timestamps) && Array.isArray(series.values)) {
    const n = Math.min(series.timestamps.length, series.values.length);
    for (let i = 0; i < n; i++) {
      const t = Number(series.timestamps[i]);
      const v = Number(series.values[i]);
      if (Number.isFinite(t) && Number.isFinite(v) && v > 0) pairs.push({ t, v });
    }
  } else if (Array.isArray(series)) {
    for (const p of series) {
      const t = Number(p.t ?? p.ts ?? p.timestamp);
      const v = Number(p.v ?? p.value);
      if (Number.isFinite(t) && Number.isFinite(v) && v > 0) pairs.push({ t, v });
    }
  }
  pairs.sort((a, b) => a.t - b.t);
  const out = [];
  for (const p of pairs) {
    if (out.length && out[out.length - 1].t === p.t) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

/** Align a platform price series to the Steam daily dates, forward-filling up to maxGapDays. */
export function alignSeries(steamSeries, buySeries, { maxGapDays = 10 } = {}) {
  const s = cleanSeries(steamSeries);
  const b = cleanSeries(buySeries);
  const points = [];
  let j = -1;
  for (const sp of s) {
    while (j + 1 < b.length && b[j + 1].t <= sp.t) j++;
    let B = null;
    if (j >= 0 && sp.t - b[j].t <= maxGapDays * DAY) B = b[j].v;
    points.push({ t: sp.t, S: sp.v, B });
  }
  return { points, steamCount: s.length, buyCount: b.length };
}

/** Replace/extend the last daily close with the live quote so the forecast anchors on "now". */
export function anchorPoints(historyPoints, liveS, liveB, now = Date.now()) {
  const pts = historyPoints.filter((p) => p.t <= now && p.S > 0).map((p) => ({ ...p, B: p.B > 0 ? p.B : null }));
  if (!(liveS > 0)) return pts;
  let B = liveB > 0 ? liveB : null;
  if (B == null) {
    for (let k = pts.length - 1; k >= 0; k--) {
      if (pts[k].B > 0 && now - pts[k].t <= 14 * DAY) { B = pts[k].B; break; }
    }
  }
  const anchor = { t: now, S: liveS, B };
  if (pts.length && Math.floor(pts[pts.length - 1].t / DAY) === Math.floor(now / DAY)) pts[pts.length - 1] = anchor;
  else pts.push(anchor);
  return pts;
}

/** Date-aware H-day target: the history point nearest to t + H days (within ±2 days). */
export function targetIndex(pts, i, H) {
  const target = pts[i].t + H * DAY;
  let lo = i + 1, hi = pts.length - 1, pos = pts.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t >= target) { pos = mid; hi = mid - 1; } else lo = mid + 1;
  }
  let best = -1, bestDiff = Infinity;
  for (const j of [pos - 1, pos]) {
    if (j > i && j < pts.length) {
      const d = Math.abs(pts[j].t - target);
      if (d < bestDiff) { bestDiff = d; best = j; }
    }
  }
  return best >= 0 && bestDiff <= 2 * DAY ? best : -1;
}

/**
 * Feature vector at history point i. Uses only points[0..i].
 * Features: [mom5/0.12, mom20/0.18, ln(vol20/0.02), drawdown90/0.25, relative-value z-score/1.5].
 */
export function featuresAt(points, i) {
  if (i < 6 || i >= points.length) return null;
  const x = new Array(i + 1);
  for (let k = 0; k <= i; k++) x[k] = Math.log(points[k].S);
  const now = x[i];
  const scaledMom = (lag) => {
    const j = Math.max(0, i - lag), span = i - j;
    if (span <= 0) return 0;
    const raw = now - x[j];
    return span < lag ? raw * lag / span : raw;
  };
  const mom5 = scaledMom(5), mom20 = scaledMom(20), mom60 = scaledMom(60);
  const rets = [];
  for (let k = Math.max(1, i - 19); k <= i; k++) rets.push(x[k] - x[k - 1]);
  if (rets.length < 5) return null;
  const vol = clamp(std(rets), 0.003, 0.50);
  const start90 = Math.max(0, i - 89);
  let peak = -Infinity;
  for (let k = start90; k <= i; k++) if (x[k] > peak) peak = x[k];
  const dd90 = now - peak;
  let relZ = 0;
  if (points[i].B > 0) {
    const rel = [];
    for (let k = Math.max(0, i - 59); k <= i; k++) {
      if (points[k].B > 0) rel.push(Math.log(netSteam(points[k].S) / points[k].B));
    }
    if (rel.length >= 8) {
      const m = mean(rel), sd = Math.max(0.02, std(rel, m));
      relZ = clamp((rel[rel.length - 1] - m) / sd, -4, 4);
    }
  }
  const f = [
    clamp(mom5 / 0.12, -4, 4),
    clamp(mom20 / 0.18, -4, 4),
    clamp(Math.log(vol / 0.02), -3, 3),
    clamp(dd90 / 0.25, -4, 4),
    clamp(relZ / 1.5, -4, 4),
  ];
  return { vol, f, raw: { mom5, mom20, mom60, dd90, relZ } };
}

/**
 * Prepare reusable CDF context over a training set for one "current" feature point.
 * cdf(q) = blended P(H-day log return >= q). All model components are computed from the same weights.
 */
export function prepareContext(train, current, H, { panelItems = 0, K = 200, bandwidth = 0.9 } = {}) {
  const aR = new Float64Array(train.length), aW = new Float64Array(train.length);
  const dR = new Float64Array(train.length), dW = new Float64Array(train.length);
  let denA = 0, denD = 0;
  const logCurVol = Math.log(current.vol);
  for (let i = 0; i < train.length; i++) {
    const s = train[i];
    const ageDays = Math.max(0, (current.t - s.t) / DAY);
    const wa = Math.pow(0.5, ageDays / 180);
    const wd = Math.pow(0.5, ageDays / 365) * Math.exp(-0.5 * ((Math.log(s.vol) - logCurVol) / 0.5) ** 2);
    aR[i] = s.r; aW[i] = wa; dR[i] = s.r; dW[i] = wd;
    denA += wa; denD += wd;
  }
  let neighbors = null;
  let neighborDen = 0;
  let usedPanel = false;
  let usedBandwidth = bandwidth;
  if (panelItems >= 6 && train.length >= 120) {
    const dist = new Array(train.length);
    for (let i = 0; i < train.length; i++) {
      const f = train[i].f;
      let dd = 0;
      for (let k = 0; k < 5; k++) dd += (f[k] - current.f[k]) ** 2;
      dist[i] = { d: Math.sqrt(dd), i };
    }
    dist.sort((a, b) => a.d - b.d);
    const kk = Math.min(K, dist.length);
    neighbors = new Array(kk);
    let den = 0;
    for (let j = 0; j < kk; j++) {
      const s = train[dist[j].i];
      const ageDays = Math.max(0, (current.t - s.t) / DAY);
      const bw = Math.pow(0.5, ageDays / 365) * Math.exp(-0.5 * (dist[j].d / bandwidth) ** 2);
      neighbors[j] = { zr: s.zr, w: bw };
      den += bw;
    }
    if (den > 1e-9 && kk >= 60) { usedPanel = true; neighborDen = den; }
    else neighbors = null;
  }
  const volScale = current.vol * Math.sqrt(H);
  const modelWeights = usedPanel ? { panel: 0.65, unconditional: 0.22, fhs: 0.13 } : { panel: 0, unconditional: 0.68, fhs: 0.32 };
  const wSum = usedPanel ? 1.0 : 1.0;

  const evalAt = (q) => {
    let numA = 0, numD = 0, denP = 0, numP = 0;
    for (let i = 0; i < train.length; i++) {
      if (aR[i] >= q) numA += aW[i];
      if (dR[i] >= q) numD += dW[i];
    }
    const pA = (numA + 1) / (denA + 2);
    const pD = (numD + 0.5) / (denD + 1);
    let pP = null;
    if (usedPanel) {
      const zq = q / volScale;
      for (const nb of neighbors) {
        denP += nb.w;
        if (nb.zr >= zq) numP += nb.w;
      }
      pP = (numP + 0.5) / (denP + 1);
    }
    const raw = clamp01(wSum > 0
      ? (modelWeights.panel * (pP ?? 0) + modelWeights.unconditional * pA + modelWeights.fhs * pD) /
        (modelWeights.panel + modelWeights.unconditional + modelWeights.fhs)
      : pA);
    return { raw, pA, pD, pP, weights: modelWeights };
  };

  return {
    evalAt, cdf: (q) => evalAt(q).raw, usedPanel, bandwidth: usedBandwidth, neighbors: neighbors?.length || 0, denA, denD,
    components: {
      aR, aW, dR, dW, denA, denD, weights: modelWeights,
      neighbors, neighborDen, volScale,
    },
  };
}

/** Raw quantile: find q such that context.cdf(q) = targetRawProb. CDF is decreasing in q. */
export function rawQuantile(context, targetRawProb, lo = -4, hi = 4) {
  const target = clamp(targetRawProb, 1e-5, 1 - 1e-5);
  for (let it = 0; it < 36; it++) {
    const mid = (lo + hi) / 2;
    if (context.cdf(mid) > target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Trimmed expectation of R_H / R_0 = exp(-r_H) under the full three-component ensemble.
 * The lower `trim` and upper `trim` tails (by probability weight of r_H) are removed and the
 * remaining probability weight is renormalised. This is the "expected ratio" shown in the UI:
 * a robust expected value that includes the panel kNN, unconditional and volatility-kernel
 * components, without letting a handful of extreme historical returns dominate the average.
 */
export function trimmedExpectedRatioMultiple(context, trim = 0.05) {
  const comp = context?.components;
  if (!comp) return null;
  const t = clamp(trim, 0, 0.45);
  const items = [];
  const wA = comp.weights.unconditional, wD = comp.weights.fhs, wP = comp.weights.panel;
  const denA = comp.denA > 0 ? comp.denA : 1, denD = comp.denD > 0 ? comp.denD : 1;
  for (let i = 0; i < comp.aR.length; i++) {
    const w = wA * comp.aW[i] / denA + wD * comp.dW[i] / denD;
    if (w > 0) items.push({ r: comp.aR[i], w });
  }
  if (comp.neighbors && comp.neighbors.length && wP > 0 && comp.neighborDen > 0) {
    for (const nb of comp.neighbors) {
      const w = wP * nb.w / comp.neighborDen;
      if (w > 0) items.push({ r: nb.zr * comp.volScale, w });
    }
  }
  if (!items.length) return null;
  items.sort((a, b) => a.r - b.r);
  let totalW = 0;
  for (const it of items) totalW += it.w;
  if (!(totalW > 0)) return null;
  const low = totalW * t, high = totalW * (1 - t);
  let cum = 0, sumW = 0, sum = 0;
  for (const it of items) {
    const a = cum, b = cum + it.w;
    cum = b;
    const w = Math.min(b, high) - Math.max(a, low);
    if (w > 0) { sum += w * Math.exp(-it.r); sumW += w; }
  }
  return sumW > 0 ? sum / sumW : null;
}

export function applyCalibration(raw, cal) {
  const a = cal?.a ?? 0.85, b = cal?.b ?? 0;
  return clamp01(sigmoid(a * logit(raw) + b));
}
export function inverseCalibration(p, cal) {
  const a = cal?.a ?? 0.85, b = cal?.b ?? 0;
  return clamp01(sigmoid((logit(p) - b) / a));
}

/** Fit 1-D Platt/temperature calibration on out-of-sample (raw prob, binary outcome) pairs. */
export function fitCalibration(pairs) {
  const n = pairs.length;
  if (n < 60) return { a: 0.85, b: 0, applied: false, n };
  let a = 0.85, b = -0.03;
  const lambda = 0.012, lr = 0.12;
  const items = pairs.map((p) => ({ z: logit(p.p), y: p.y ? 1 : 0 }));
  for (let it = 0; it < 260; it++) {
    let ga = 0, gb = 0;
    for (const itm of items) {
      const s = sigmoid(a * itm.z + b) - itm.y;
      ga += s * itm.z; gb += s;
    }
    ga = ga / n + 2 * lambda * (a - 0.85);
    gb = gb / n + 2 * lambda * b;
    a = clamp(a - lr * ga, 0.25, 1.35);
    b = clamp(b - lr * gb, -0.8, 0.8);
  }
  return { a, b, applied: true, n };
}

function logLoss(p, y) {
  const q = clamp(p, 1e-5, 1 - 1e-5);
  return -(y * Math.log(q) + (1 - y) * Math.log(1 - q));
}

export function backtestMetrics(pairs, cal) {
  const n = pairs.length;
  if (!n) return null;
  const ys = pairs.map((p) => (p.y ? 1 : 0));
  const baseRate = mean(ys);
  const rawProbs = pairs.map((p) => p.p);
  const probs = rawProbs.map((p) => applyCalibration(p, cal));
  const brier = mean(probs.map((p, i) => (p - ys[i]) ** 2));
  const brierRaw = mean(rawProbs.map((p, i) => (p - ys[i]) ** 2));
  const brierBaseline = mean(ys.map((y) => (baseRate - y) ** 2));
  const brierSkill = brierBaseline > 1e-9 ? 1 - brier / brierBaseline : 0;
  const brierSkillRaw = brierBaseline > 1e-9 ? 1 - brierRaw / brierBaseline : 0;
  const logloss = mean(probs.map((p, i) => logLoss(p, ys[i])));
  const accuracy = mean(probs.map((p, i) => ((p >= 0.5 ? 1 : 0) === ys[i] ? 1 : 0)));
  // Expected calibration error over 5 fixed bins.
  const bins = Array.from({ length: 5 }, () => ({ n: 0, sumP: 0, sumY: 0 }));
  probs.forEach((p, i) => { const k = Math.min(4, Math.floor(p * 5)); const bn = bins[k]; bn.n++; bn.sumP += p; bn.sumY += ys[i]; });
  let ece = 0;
  for (const bn of bins) if (bn.n) ece += (bn.n / n) * Math.abs(bn.sumP / bn.n - bn.sumY / bn.n);
  return { nPairs: n, baseRate, brier, brierRaw, brierBaseline, brierSkill, brierSkillRaw, logloss, accuracy, ece };
}

/** Weighted empirical distribution helper for the secondary "market ratio at exit" statistic. */
function weightedMean(pairs) {
  let sw = 0, s = 0;
  for (const p of pairs) { sw += p.w; s += p.w * p.v; }
  return sw > 0 ? s / sw : 0;
}
function weightedQuantile(pairs, q) {
  const arr = [...pairs].sort((a, b) => a.v - b.v);
  const total = arr.reduce((s, p) => s + p.w, 0);
  if (total <= 0) return 0;
  let acc = 0;
  for (const p of arr) { acc += p.w; if (acc >= total * q) return p.v; }
  return arr[arr.length - 1].v;
}

/**
 * If one instead waits H days and buys a fresh copy at the then-prevailing platform price,
 * how has the available ratio changed? Unconditional, recency-weighted history (not calibrated).
 */
export function marketRatioStats(historyPoints, H, tolerance, now) {
  const pts = historyPoints;
  const events = [];
  for (let i = 0; i < pts.length; i++) {
    if (!(pts[i].B > 0) || !(pts[i].S > 0)) continue;
    const j = targetIndex(pts, i, H);
    if (j < 0 || !(pts[j].B > 0) || !(pts[j].S > 0)) continue;
    const r0 = ratioOf(pts[i].B, pts[i].S), r1 = ratioOf(pts[j].B, pts[j].S);
    if (!Number.isFinite(r0) || !Number.isFinite(r1) || r0 <= 0 || r1 <= 0) continue;
    const ch = r1 / r0 - 1;
    const ageDays = Math.max(0, (now - pts[i].t) / DAY);
    events.push({ v: ch, w: Math.pow(0.5, ageDays / 180) });
  }
  if (events.length < 20) return null;
  let nImprove = 0, nFlat = 0, nWorse = 0;
  for (const e of events) { if (e.v < -tolerance) nImprove += e.w; else if (e.v <= tolerance) nFlat += e.w; else nWorse += e.w; }
  const total = nImprove + nFlat + nWorse;
  const improve = (nImprove + 0.5) / (total + 1.5);
  const flat = (nFlat + 0.5) / (total + 1.5);
  const worse = (nWorse + 0.5) / (total + 1.5);
  return {
    nWindows: events.length,
    improve,
    flat,
    worse,
    stayOrBetter: improve + flat,
    medianChangePct: weightedQuantile(events, 0.5) * 100,
    meanChangePct: weightedMean(events) * 100,
  };
}

/**
 * Run the full forecast engine for a set of records.
 * @param {Array} records [{id, name, steamSeries, buySeries, liveS, liveB, meta:{turnoverNumber, steamBuyNum, steamSellNum, steamSpreadPct, exitMode}}]
 * @param {Object} config {cooldownDays, tolerancePct}
 * @param {Object} opts {now}
 */
export function analyzeRecords(records, config, opts = {}) {
  const now = opts.now ?? Date.now();
  const H = Number(config.cooldownDays) || 7;
  const tolerance = clamp((Number(config.tolerancePct) || 0) / 100, 0, 0.08);
  const datasets = [];
  for (const r of records) {
    const aligned = alignSeries(r.steamSeries, r.buySeries);
    const historyPoints = aligned.points.filter((p) => p.t <= now);
    const points = anchorPoints(historyPoints, r.liveS, r.liveB, now);
    datasets.push({ ...r, aligned, historyPoints, points });
  }

  // ---- Build training samples (features use only data up to the sample date). ----
  const samples = [];
  for (const ds of datasets) {
    const pts = ds.historyPoints;
    for (let i = 24; i < pts.length; i++) {
      const f = featuresAt(pts, i);
      if (!f) continue;
      const j = targetIndex(pts, i, H);
      if (j < 0) continue;
      if (!(pts[i].B > 0) || !(pts[j].S > 0)) continue;
      const r = Math.log(pts[j].S / pts[i].S);
      if (!Number.isFinite(r)) continue;
      samples.push({
        itemId: ds.id, t: pts[i].t, end: pts[i].t + H * DAY,
        S: pts[i].S, B: pts[i].B, vol: f.vol, f: f.f, r,
        zr: clamp(r / (f.vol * Math.sqrt(H)), -8, 8),
      });
    }
  }
  samples.sort((a, b) => a.end - b.end || a.t - b.t);
  samples.forEach((s, idx) => { s.order = idx; });
  const totalSamples = samples.length;
  const trainStride = Math.max(1, Math.ceil(totalSamples / 14000));

  // ---- Walk-forward backtest pairs (last ~180 calendar days, spaced by item). ----
  const byItem = new Map();
  for (const s of samples) { if (!byItem.has(s.itemId)) byItem.set(s.itemId, []); byItem.get(s.itemId).push(s); }
  for (const arr of byItem.values()) arr.sort((a, b) => a.t - b.t);
  const itemCount = byItem.size;
  const evalStepDays = itemCount > 44 ? 13 : itemCount > 30 ? 10 : 7;
  const evals = [];
  for (const [itemId, arr] of byItem) {
    if (!arr.length) continue;
    const lastT = arr[arr.length - 1].t;
    let nextAllowed = lastT - 180 * DAY;
    for (const s of arr) {
      if (s.t < lastT - 180 * DAY) continue;
      if (s.t + 1e-6 < nextAllowed) continue;
      evals.push(s);
      nextAllowed = s.t + evalStepDays * DAY;
    }
  }
  evals.sort((a, b) => a.t - b.t || a.itemId - b.itemId);

  const pairsKeep = [];
  const pairsImprove = [];
  const itemPairCounts = new Map();
  let ptr = 0;
  const stridePool = [];
  const strideItemSeen = new Set();
  for (const ev of evals) {
    while (ptr < samples.length && samples[ptr].end <= ev.t + 1) {
      if (samples[ptr].order % trainStride === 0) {
        stridePool.push(samples[ptr]);
        strideItemSeen.add(samples[ptr].itemId);
      }
      ptr++;
    }
    if (stridePool.length < 40) continue;
    const th = ratioTargets(ev.B, ev.S, tolerance);
    const ctx = prepareContext(stridePool, { id: ev.itemId, t: ev.t, vol: ev.vol, f: ev.f }, H, { panelItems: strideItemSeen.size });
    const rKeep = ctx.cdf(th.qKeep);
    const rImp = ctx.cdf(th.qImprove);
    const yKeep = ev.r >= th.qKeep ? 1 : 0;
    const yImp = ev.r >= th.qImprove ? 1 : 0;
    pairsKeep.push({ itemId: ev.itemId, t: ev.t, p: rKeep, y: yKeep });
    pairsImprove.push({ itemId: ev.itemId, t: ev.t, p: rImp, y: yImp });
    itemPairCounts.set(ev.itemId, (itemPairCounts.get(ev.itemId) || 0) + 1);
  }
  const calibration = fitCalibration(pairsKeep);
  const backtest = backtestMetrics(pairsKeep, calibration);
  const btImprove = backtestMetrics(pairsImprove, calibration);
  const perItemBt = {};
  {
    const grouped = new Map();
    for (const p of pairsKeep) { if (!grouped.has(p.itemId)) grouped.set(p.itemId, []); grouped.get(p.itemId).push(p); }
    for (const [id, arr] of grouped) {
      const m = backtestMetrics(arr, calibration);
      perItemBt[id] = m ? { nPairs: m.nPairs, brier: m.brier, accuracy: m.accuracy, baseRate: m.baseRate, brierSkill: m.brierSkill } : null;
    }
  }

  // ---- Current prediction per item. ----
  const trainCurrentAll = samples.filter((s) => s.end <= now + 1);
  const currentItemSeen = new Set(trainCurrentAll.map((s) => s.itemId));
  const forecasts = new Map();
  const modelVersion = 'radar-v4';

  for (const ds of datasets) {
    const pts = ds.points;
    const CF = featuresAt(pts, pts.length - 1);
    const liveS = ds.liveS, liveB = ds.liveB;
    const base = {
      version: modelVersion, horizonDays: H, tolerancePct: tolerance * 100, computedAt: new Date(now).toISOString(),
      historyPoints: ds.historyPoints.length, trainSamples: trainCurrentAll.length, panelItems: currentItemSeen.size,
    };
    if (!(liveS > 0) || !(liveB > 0) || !CF) {
      forecasts.set(ds.id, { ...base, available: false, reason: !(liveS > 0) || !(liveB > 0) ? '缺少当前买入价或出手价' : '历史行情不足，无法构造特征', confidence: 'na', flags: ['历史数据不足'] });
      continue;
    }
    const th = ratioTargets(liveB, liveS, tolerance);
    if (!(th.net0 > 0) || !Number.isFinite(th.ratio0)) {
      forecasts.set(ds.id, { ...base, available: false, reason: '当前价格过低，扣费后余额为 0', confidence: 'na', flags: ['价格过低'] });
      continue;
    }
    if (trainCurrentAll.length < 40) {
      forecasts.set(ds.id, { ...base, available: false, reason: `可用于训练的 H 日样本仅 ${trainCurrentAll.length} 个（至少需要 40 个）`, confidence: 'na', flags: ['历史数据不足'] });
      continue;
    }
    const ctx = prepareContext(trainCurrentAll, { id: ds.id, t: now, vol: CF.vol, f: CF.f }, H, { panelItems: currentItemSeen.size });
    const cKeepRaw = ctx.evalAt(th.qKeep);
    const cImpRaw = ctx.evalAt(th.qImprove);
    const rawKeep = cKeepRaw.raw, rawImprove = cImpRaw.raw;
    let calKeep = applyCalibration(rawKeep, calibration);
    let calImprove = applyCalibration(rawImprove, calibration);
    if (calImprove > calKeep) calImprove = calKeep;
    const stayOrBetter = clamp(calKeep, 0.0001, 0.9999);
    const improve = clamp(calImprove, 0, stayOrBetter);
    const flat = Math.max(0, stayOrBetter - improve);
    const worse = Math.max(0, 1 - stayOrBetter);

    // Quantiles of the calibrated predictive distribution.
    // Quantiles / intervals use the two raw-return components (unconditional + volatility-kernel
    // historical simulation). The panel kNN component is scaled by *current* volatility, which can
    // explode after a one-day price jump; that is useful for tail-event probabilities around q≈0,
    // but extrapolating its far quantiles would produce meaningless ±several-hundred-percent ranges.
    const empiricalCtx = prepareContext(trainCurrentAll, { id: ds.id, t: now, vol: CF.vol, f: CF.f }, H, { panelItems: 0 });
    const quantileRatios = {};
    const quantilePrices = {};
    for (const [key, tailProb] of [['p10', 0.10], ['p50', 0.50], ['p90', 0.90]]) {
      // cdf(q) is the survival probability P(r >= q), so the tailProb quantile needs
      // calibrated survival target 1 - tailProb.
      const rawTarget = inverseCalibration(1 - tailProb, calibration);
      const q = rawQuantile(empiricalCtx, rawTarget);
      const price = liveS * Math.exp(q);
      quantilePrices[key] = price;
      quantileRatios[key] = ratioOf(liveB, Math.max(price, 1e-6));
    }
    // Lower return quantiles mean higher (worse) ratios.
    if (quantileRatios.p10 > quantileRatios.p90) [quantileRatios.p10, quantileRatios.p90] = [quantileRatios.p90, quantileRatios.p10];
    const medianRatioChangePct = (quantileRatios.p50 / th.ratio0 - 1) * 100;

    // Robust 7-day expected ratio (trimmed mean of R_H / R0 under the full ensemble).
    const expectedMultiple = trimmedExpectedRatioMultiple(ctx, EXPECTED_RATIO_TRIM);
    const expectedRatio = Number.isFinite(expectedMultiple) && expectedMultiple > 0 ? th.ratio0 * expectedMultiple : null;
    const expectedRatioChangePct = expectedRatio != null ? (expectedRatio / th.ratio0 - 1) * 100 : null;
    // Stability: probability that the ratio stays within the ±tolerance band.
    // 80% interval relative width is kept as a separate descriptive spread number.
    const ratioBand80RelPct = ((quantileRatios.p90 - quantileRatios.p10) / th.ratio0) * 100;
    const stability = flat >= STABILITY_FLAT_THRESHOLDS.stable ? 'stable' : flat >= STABILITY_FLAT_THRESHOLDS.medium ? 'medium' : 'volatile';

    // Direction = the single most likely outcome band. If no band is strictly the largest
    // (e.g. a tie, or flat is largest), call it range-bound. This keeps the direction label
    // consistent with "维持或更好" when "基本维持" itself is the dominant outcome.
    let direction = 'range', directionLabel = '区间震荡';
    if (improve > flat && improve > worse) { direction = 'down'; directionLabel = '比例倾向下降 · 更划算'; }
    else if (worse > improve && worse > flat) { direction = 'up'; directionLabel = '比例倾向上升 · 成本变贵'; }

    // Risk / data-quality flags.
    const flags = [];
    const lastHistT = ds.historyPoints.length ? ds.historyPoints[ds.historyPoints.length - 1].t : 0;
    if (ds.historyPoints.length < 60) flags.push('历史样本不足');
    else if (ds.historyPoints.length < 180) flags.push('历史较短');
    if (now - lastHistT > 3 * DAY) flags.push('历史数据滞后');
    const meta = ds.meta || {};
    if (meta.turnoverNumber != null && meta.turnoverNumber < 20) flags.push('日成交偏薄');
    if (meta.steamBuyNum != null && meta.steamBuyNum < 20) flags.push('Steam求购盘薄');
    if (meta.steamSpreadPct != null && meta.steamSpreadPct > 30) flags.push('Steam价差大');
    if (CF.vol > 0.08) flags.push('波动极高');
    const bCoverage = ds.historyPoints.length ? ds.historyPoints.filter((p) => p.B > 0).length / ds.historyPoints.length : 0;
    if (bCoverage < 0.8) flags.push('平台历史缺失');
    if (currentItemSeen.size < 6) flags.push('面板样本较少');

    const hardFlags = flags.some((f) => ['历史数据滞后', '历史样本不足'].includes(f));
    let confidence = 'low';
    if (backtest && backtest.nPairs >= 120 && backtest.brierSkill >= 0.02 && ds.historyPoints.length >= 180 && currentItemSeen.size >= 6 && !hardFlags) confidence = 'high';
    else if (trainCurrentAll.length >= 200 && backtest && backtest.nPairs >= 40 && ds.historyPoints.length >= 60 && backtest.brierSkill > 0.005) confidence = 'medium';

    const modelBreakdown = [
      { key: 'panel', name: '相似行情类比', weight: ctx.usedPanel ? 0.65 : 0, rawKeep: cKeepRaw.pP, rawImprove: cImpRaw.pP, available: ctx.usedPanel, neighbors: ctx.neighbors, note: ctx.usedPanel ? '近邻 K=200 · 5 维形态特征' : '面板标的/样本不足，已自动让位给历史分布' },
      { key: 'unconditional', name: '无条件历史分布', weight: ctx.usedPanel ? 0.22 : 0.68, rawKeep: cKeepRaw.pA, rawImprove: cImpRaw.pA, available: true, note: '该标的 H 日收益 · 180 日半衰期' },
      { key: 'fhs', name: '波动率缩放经验分布', weight: ctx.usedPanel ? 0.13 : 0.32, rawKeep: cKeepRaw.pD, rawImprove: cImpRaw.pD, available: true, note: '按当前波动率与历史波动率接近程度加权' },
    ];
    const weightsTotal = modelBreakdown.reduce((s, m) => s + m.weight, 0);
    modelBreakdown.forEach((m) => { m.weight = m.weight / weightsTotal; });

    const marketRatio = marketRatioStats(ds.historyPoints, H, tolerance, now);
    const flagsDedup = [...new Set(flags)];
    forecasts.set(ds.id, {
      ...base,
      available: true,
      thresholds: {
        qKeepLogReturn: th.qKeep, qImproveLogReturn: th.qImprove,
        keepRatio: th.keepRatio, improveRatio: th.improveRatio,
        ratio0: th.ratio0, net0: th.net0,
      },
      probabilities: { stayOrBetter, improve, flat, worse },
      rawProbabilities: { keep: rawKeep, improve: rawImprove },
      ratioQuantiles: quantileRatios,
      priceQuantiles: quantilePrices,
      medianRatioChangePct,
      expectedRatio, expectedRatioChangePct, expectedRatioTrimPct: EXPECTED_RATIO_TRIM * 100,
      ratioBand80RelPct, stability, stabilityLabel: STABILITY_LABELS[stability],
      direction, directionLabel,
      calibration: { a: calibration.a, b: calibration.b, applied: calibration.applied },
      backtest: perItemBt[ds.id] || null,
      itemBacktest: perItemBt[ds.id] || null,
      models: modelBreakdown,
      marketRatio,
      evidence: {
        trainSamples: trainCurrentAll.length,
        panelItems: currentItemSeen.size,
        historyPoints: ds.historyPoints.length,
        historyStart: ds.historyPoints[0]?.t || null,
        historyEnd: lastHistT || null,
        volatilityDaily: CF.vol,
        features: CF.f,
        bCoverage,
        confidence,
      },
      flags: flagsDedup,
    });
  }

  return {
    forecasts,
    summary: {
      modelVersion, horizonDays: H, tolerancePct: tolerance * 100, computedAt: new Date(now).toISOString(),
      samples: totalSamples, items: datasets.length, evaluationPairs: pairsKeep.length,
      backtest, backtestImprove: btImprove, calibration,
      trainStride, evalStepDays,
    },
  };
}

export const MODEL_META = {
  version: 'radar-v4',
  horizonDefaultDays: 7,
  feeRate: FEE_RATE,
  feeMin: FEE_MIN,
  steamNetFactor: CSQAQ_STEAM_NET_FACTOR,
  expectedRatioTrimPct: EXPECTED_RATIO_TRIM * 100,
  stabilityFlatThresholds: STABILITY_FLAT_THRESHOLDS,
  description: '面板 kNN 相似行情类比 + 条件/无条件历史收益分布，Walk-forward 回测后用一维 Platt 校准。',
};
