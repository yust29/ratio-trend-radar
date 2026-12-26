// Sync / forecast settings shared by CLI, server and tests.
export const DEFAULT_SETTINGS = Object.freeze({
  exitMode: 'buy',        // buy = Steam 丢求购 (highest buy order); sell = Steam 挂底价 (lowest listing)
  cooldownDays: 7,        // horizon in calendar days
  buyPlatform: 'auto',    // auto | BUFF | YYYP
  topN: 50,               // number of CSQAQ exchange items to analyse (8..50); full leaderboard by default
  tolerancePct: 1.0,      // ± band that counts as "基本维持" in ratio terms
  turnoverMin: 10,        // CSQAQ daily turnover filter
  minPrice: 1,
  maxPrice: 5000,
  keyword: '',            // optional CSQAQ search keyword; blank = whole exchange leaderboard
  autoSyncMinutes: 0,     // 0 = manual only
});

const toNum = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const toInt = (v, fallback) => Math.round(toNum(v, fallback));

export function normalizeSettings(input = {}) {
  const base = { ...DEFAULT_SETTINGS, ...(input || {}) };
  const exitMode = ['buy', 'sell'].includes(base.exitMode) ? base.exitMode : 'buy';
  const buyPlatform = ['auto', 'BUFF', 'YYYP'].includes(base.buyPlatform) ? base.buyPlatform : 'auto';
  const cooldownDays = Math.min(30, Math.max(1, toInt(base.cooldownDays, 7)));
  const topN = Math.min(50, Math.max(8, toInt(base.topN, 50)));
  const tolerancePct = Math.min(5, Math.max(0, Math.round(toNum(base.tolerancePct, 1) * 100) / 100));
  const turnoverMin = Math.min(10_000_000, Math.max(0, Math.round(toNum(base.turnoverMin, 10))));
  let minPrice = Math.max(0, toNum(base.minPrice, 1));
  let maxPrice = Math.max(0, toNum(base.maxPrice, 5000));
  if (maxPrice <= minPrice) maxPrice = minPrice + 1;
  const keyword = String(base.keyword ?? '').trim().slice(0, 60);
  const autoSyncMinutes = Math.min(1440, Math.max(0, toInt(base.autoSyncMinutes, 0)));
  return { exitMode, cooldownDays, buyPlatform, topN, tolerancePct, turnoverMin, minPrice, maxPrice, keyword, autoSyncMinutes };
}

export function configFingerprint(config) {
  const c = normalizeSettings(config);
  return JSON.stringify([c.exitMode, c.cooldownDays, c.buyPlatform, c.topN, c.tolerancePct, c.turnoverMin, c.minPrice, c.maxPrice, c.keyword]);
}

export function estimateRequestCount(config) {
  const c = normalizeSettings(config);
  return Math.ceil(c.topN / 50) + c.topN * 2;
}

export function describeConfig(config) {
  const c = normalizeSettings(config);
  return {
    exitModeLabel: c.exitMode === 'buy' ? 'Steam 丢求购' : 'Steam 挂底价',
    buyPlatformLabel: c.buyPlatform === 'auto' ? '自动选低价' : c.buyPlatform === 'BUFF' ? '仅 BUFF' : '仅悠悠有品',
    toleranceLabel: `±${c.tolerancePct}%`,
    cooldownLabel: `${c.cooldownDays} 天`,
  };
}
