#!/usr/bin/env node
// GitHub Pages static collector:
//   1) fetch an UNFILTERED Top-N candidate pool (default 200) from CSQAQ exchange_detail;
//   2) fetch/cached four raw history series per pool item (Steam buy/sell, BUFF sell, YYYP sell);
//   3) precompute default forecasts, export raw pool + histories for browser-side recomputation.
// No SQLite is used here; Actions caches cache/history.json by calendar day.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCsqaqClient, CsqaqApiError } from './csqaq-api.mjs';
import { normalizeSettings } from './config.mjs';
import { quoteFromApi, selectPoolItems, analyzeStaticSelection, emptySeries } from './static-core.mjs';
import { writeStaticPoolSite } from './static-export.mjs';
import { FEE_RATE, CSQAQ_STEAM_NET_FACTOR, MODEL_META } from './forecast.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = process.env.STATIC_OUT_DIR || path.join(ROOT, 'dist', 'pages');
const CACHE_FILE = process.env.STATIC_HISTORY_CACHE || path.join(ROOT, 'cache', 'history.json');
const POOL_SIZE = Math.max(1, Math.min(1000, Math.round(Number(process.env.STATIC_POOL_SIZE) || 200)));
const TTL_MIN = Math.max(0, Number(process.env.CSQAQ_HISTORY_TTL_MINUTES ?? 1440) || 0);
const REQUEST_GAP = 1100;

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readConfig() {
  let raw = {};
  if (process.env.SYNC_CFG) {
    try { raw = JSON.parse(process.env.SYNC_CFG); } catch { throw new Error('SYNC_CFG 不是有效 JSON'); }
  }
  // The base universe is fixed: Steam 挂底价, daily turnover >= 20, minimum price >= 5.
  // The repository variable may only change page-side model defaults (cooldown/tolerance/TopN/platform).
  return normalizeSettings({
    cooldownDays: raw.cooldownDays ?? 7, tolerancePct: raw.tolerancePct ?? 1,
    topN: raw.topN ?? 50, buyPlatform: raw.buyPlatform ?? 'auto',
    exitMode: 'sell', turnoverMin: 20, minPrice: 5, maxPrice: 1000000, keyword: '', autoSyncMinutes: 0,
  });
}

function loadCache() {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (j && j.version === 1 && j.entries && typeof j.entries === 'object') return j;
  } catch { /* first run */ }
  return { version: 1, entries: {} };
}
function saveCache(cache, poolIds) {
  const entries = {};
  for (const [k, v] of Object.entries(cache.entries || {})) {
    const id = Number(k.split(':')[0]);
    if (!poolIds.has(id)) continue;
    if (!v || !v.series || !Array.isArray(v.series.timestamps) || !Array.isArray(v.series.values)) continue;
    entries[k] = v;
  }
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ version: 1, entries }), 'utf8');
}

async function fetchPool(api) {
  const sortBy = 0; // Steam 挂底价
  const pages = Math.ceil(POOL_SIZE / 50);
  const quotes = [];
  const seen = new Set();
  for (let page = 1; page <= pages; page++) {
    // Fixed base conditions are applied here; the browser can only narrow further.
    const rows = await api.exchangeList({
      page_index: page, res: 0, platforms: 'BUFF-YYYP', sort_by: sortBy,
      text: '', turnover: 20, min_price: 5, max_price: 1000000,
    });
    if (!Array.isArray(rows) || !rows.length) break;
    for (const row of rows) {
      const q = quoteFromApi(row);
      if (!q.itemId || seen.has(q.itemId)) continue;
      seen.add(q.itemId); quotes.push(q);
      if (quotes.length >= POOL_SIZE) break;
    }
    if (rows.length < 50 || quotes.length >= POOL_SIZE) break;
  }
  if (!quotes.length) throw new Error('CSQAQ 挂刀榜没有返回任何标的，无法构建候选池。');
  return { quotes, sortBy, rankedBy: sortBy === 1 ? 'steam_buy' : 'steam_sell' };
}

const HISTORY_JOBS = [
  ['steamBuy', 3, 'buy_price'],
  ['steamSell', 3, 'sell_price'],
  ['buffSell', 1, 'sell_price'],
  ['yyypSell', 2, 'sell_price'],
];

async function fetchHistories(api, quotes, cache, nowMs) {
  const ttlMs = TTL_MIN * 60000;
  const byItem = new Map();
  for (const q of quotes) byItem.set(q.itemId, { steamBuy: emptySeries(), steamSell: emptySeries(), buffSell: emptySeries(), yyypSell: emptySeries() });
  let cacheHits = 0, chartsOk = 0, chartsTotal = 0, chartsFailed = 0, done = 0;
  const jobs = [];
  for (const q of quotes) {
    for (const [slot, platform, key] of HISTORY_JOBS) {
      const ck = `${q.itemId}:${platform}:${key}`;
      const cached = cache.entries[ck];
      if (ttlMs > 0 && cached && Array.isArray(cached.series?.timestamps) && cached.series.timestamps.length && nowMs - Number(cached.fetchedAt || 0) <= ttlMs) {
        byItem.get(q.itemId)[slot] = { timestamps: cached.series.timestamps, values: cached.series.values };
        cacheHits++;
      } else jobs.push({ q, slot, platform, key, ck });
    }
  }
  chartsTotal = jobs.length;
  const runJob = async (job, isRetry = false) => {
    try {
      const chart = await api.chart({ goodId: job.q.itemId, platform: job.platform, key: job.key, period: '1095' });
      if (chart && Array.isArray(chart.timestamp) && chart.timestamp.length && Array.isArray(chart.main_data) && chart.main_data.length) {
        const series = { timestamps: chart.timestamp, values: chart.main_data };
        byItem.get(job.q.itemId)[job.slot] = series;
        cache.entries[job.ck] = { fetchedAt: nowMs, series };
        if (!isRetry) chartsOk++;
        return true;
      }
      if (!isRetry) chartsFailed++;
      return false;
    } catch (e) {
      if (e instanceof CsqaqApiError && e.kind === 'auth') throw e;
      if (!isRetry) { chartsFailed++; log(`  · 历史获取失败 #${job.q.itemId} / ${job.slot}：${e?.message || e}`); }
      return false;
    }
  };
  for (const job of jobs) {
    await runJob(job, false);
    done++;
    if (done % 25 === 0 || done === jobs.length) log(`[历史] ${done}/${jobs.length}（缓存命中 ${cacheHits}，失败 ${chartsFailed}）`);
  }
  // One retry pass for transient network/server failures (never retry auth errors).
  const failedJobs = jobs.filter((job) => !(byItem.get(job.q.itemId)[job.slot]?.timestamps?.length));
  if (failedJobs.length) {
    log(`[历史] 重试 ${failedJobs.length} 组失败序列…`);
    for (const job of failedJobs) { await sleep(REQUEST_GAP); const ok = await runJob(job, true); if (ok) chartsOk++; }
  }
  for (const job of jobs) if (!(byItem.get(job.q.itemId)[job.slot]?.timestamps?.length)) delete cache.entries[job.ck];
  log(`[历史] 完成：${quotes.length} 只 × 4 组序列；缓存命中 ${cacheHits}，本次成功 ${chartsOk}/${chartsTotal}。`);
  return { byItem, cacheHits, chartsOk, chartsTotal, chartsFailed };
}

async function main() {
  const startedMs = Date.now();
  const config = readConfig();
  log('静态候选池参数（默认显示/预测）:', JSON.stringify(config));
  log(`候选池大小：${POOL_SIZE}；历史 TTL：${TTL_MIN} 分钟；历史缓存：${path.relative(ROOT, CACHE_FILE)}`);
  const api = createCsqaqClient({ onLog: (m) => log('  ·', m) });
  if (!api.configured) throw new Error('未配置 CSQAQ官方 API Token（环境变量 CSQAQ_API_TOKEN 或本机 data/api-config.json）。');
  log('正在按基础条件读取候选池：Steam 挂底价 · 日成交≥20 · 最低价≥¥5…');
  const { quotes, sortBy, rankedBy } = await fetchPool(api);
  log(`已获取候选池 ${quotes.length} / ${POOL_SIZE} 只（排序：${rankedBy === 'steam_buy' ? 'Steam 丢求购' : 'Steam 挂底价'}）。`);

  // Select the default display set BEFORE fetching histories so a bad default filter
  // configuration fails in seconds instead of after hundreds of chart requests.
  const selected = selectPoolItems(quotes, config);
  if (!selected.length) throw new Error('默认参数下候选池里没有可用标的，请检查候选池数据。');
  log(`默认参数下选中 ${selected.length} / ${quotes.length} 只，开始拉取/缓存候选池历史…`);

  const cache = loadCache();
  const hist = await fetchHistories(api, quotes, cache, startedMs);
  saveCache(cache, new Set(quotes.map((q) => q.itemId)));

  const poolItems = quotes;
  log(`历史就绪，开始预计算默认预测（${selected.length} / ${poolItems.length} 只）…`);
  const result = analyzeStaticSelection(selected, hist.byItem, config, startedMs);

  const finishedAt = new Date().toISOString();
  const poolGeneratedAt = new Date(startedMs).toISOString();
  const activeRun = {
    id: 1, startedAt: poolGeneratedAt, finishedAt, status: 'success', config: result.config,
    stats: {
      ...result.summary,
      itemsRequested: config.topN, itemsReturned: poolItems.length, itemsAnalysed: selected.length,
      itemsAvailable: result.items.filter((it) => it.forecast?.available).length, skippedInvalid: 0,
      chartsOk: hist.chartsOk, chartsTotal: hist.chartsTotal, cacheHits: hist.cacheHits,
      historySeriesTotal: poolItems.length * 4, listRequests: Math.ceil(quotes.length / 50) || 1,
      apiRequests: api.requestCount, rateLimitRetries: api.rateLimitRetries, dataSource: 'api.csqaq.com',
      feeRate: FEE_RATE, steamNetFactor: CSQAQ_STEAM_NET_FACTOR, counts: result.counts,
      durationMs: Date.now() - startedMs, poolSize: poolItems.length, poolRankedBy: rankedBy, staticPool: true,
    },
  };
  for (const d of Object.values(result.details)) d.run = activeRun;
  const generatedAt = new Date().toISOString();
  const status = {
    app: 'csqaq-radar', static: true, generatedAt, poolGeneratedAt,
    api: { configured: true }, activeRun, lastAttempt: null,
    savedConfig: result.config, configMatchesActive: true, estimateRequests: 0,
    sync: { running: false, stage: 'idle', percent: 100, message: '静态候选池快照 · 由 GitHub Actions 更新' },
    scheduler: { minutes: 0, nextAt: null, running: false },
    counts: { items: result.items.length, runs: 1 }, model: MODEL_META,
    poolSize: poolItems.length, poolSortBy: sortBy, poolRankedBy: rankedBy,
  };
  const itemsPayload = {
    static: true, generatedAt, poolGeneratedAt, activeRun, savedConfig: result.config, items: result.items, runs: [activeRun],
    configMatchesActive: true, now: generatedAt, poolSize: poolItems.length, poolRankedBy: rankedBy,
  };
  const poolPayload = { generatedAt: poolGeneratedAt, sortBy, rankedBy, poolSize: poolItems.length, items: poolItems };
  const historiesOut = {};
  for (const [id, h] of hist.byItem) historiesOut[id] = h;

  const r = writeStaticPoolSite({ outDir: OUT_DIR, status, itemsPayload, details: result.details, pool: poolPayload, histories: historiesOut });
  const totalBytes = (() => { const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((s, e) => s + (e.isDirectory() ? walk(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0); return walk(r.outDir); })();
  log(`静态站点已导出：${r.outDir}`);
  log(`候选池 ${quotes.length} 只 · 默认显示 ${result.items.length} 只 · 详情 ${r.details} 份 · 历史 ${r.histories} 份 · 约 ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
  log(`API 请求 ${api.requestCount} 次（榜单 ${Math.ceil(quotes.length / 50) || 1} + 历史本次 ${hist.chartsTotal}）；耗时 ${(Date.now() - startedMs) / 1000}s`);
  log(`回测：${result.summary.backtest?.nPairs ?? 0} 对，Brier ${result.summary.backtest ? result.summary.backtest.brier.toFixed(4) : '—'}，技能分 ${result.summary.backtest ? (result.summary.backtest.brierSkill * 100).toFixed(2) : '—'}%`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    const msg = String(e?.message || e).replace(/[\r\n]+/g, ' ').replace(/%/g, '%25');
    console.error('静态同步失败：' + msg);
    console.error('::error::静态同步失败：' + msg);
    process.exit(1);
  });
}
