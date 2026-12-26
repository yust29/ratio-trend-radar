// One complete sync: official CSQAQ API exchange list -> daily histories -> SQLite -> forecast/backtest.
// Official API limits: 1 request / second / IP. The API client serialises every request and spaces them out.
import { normalizeSettings } from './config.mjs';
import { createCsqaqClient, CsqaqApiError, maskToken } from './csqaq-api.mjs';
import { createRun, finishRun, persistRunData, saveForecasts, historyKey, getCachedHistory } from './db.mjs';
import { analyzeRecords, netSteam, ratioOf, FEE_RATE, CSQAQ_STEAM_NET_FACTOR } from './forecast.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export function friendlySyncError(e) {
  const kind = e instanceof CsqaqApiError ? e.kind : null;
  if (kind === 'config') {
    return '未配置 CSQAQ 官方 API Token。请在 data/api-config.json 中写入 {"token":"你的 ApiToken"}，或设置环境变量 CSQAQ_API_TOKEN 后重试。';
  }
  if (kind === 'auth') {
    return 'CSQAQ 官方 API 鉴权失败：ApiToken 无效，或当前出口 IP 不在令牌白名单中。官方 API 已尝试自动调用 bind_local_ip 绑定当前 IP；仍失败时请到 CSQAQ 用户中心确认令牌/白名单，或检查出口 IP 是否变化。';
  }
  if (kind === 'rate') {
    return 'CSQAQ 官方 API 限流（限制 1 次/秒），自动退避重试后仍未成功。请稍等几秒再同步，并避免同时运行其他消耗同一令牌的脚本。';
  }
  if (kind === 'network') return '连接 CSQAQ 官方 API 失败：请检查当前网络或稍后重试。';
  return String(e?.message || e);
}

/**
 * @param {Object} inputSettings raw/partial settings
 * @param {Object} hooks {onStage({stage,message,done,total,percent}), onLog(message)}
 */
export async function runSync(inputSettings, hooks = {}) {
  const config = normalizeSettings(inputSettings);
  const onStage = typeof hooks.onStage === 'function' ? hooks.onStage : () => {};
  const onLog = typeof hooks.onLog === 'function' ? hooks.onLog : () => {};
  const startedMs = Date.now();
  const runId = createRun(config);
  let api = null;
  let chartsOk = 0, chartsTotal = 0, listRequests = 0, cacheHits = 0;
  const ttlMinutes = Math.max(0, Number(process.env.CSQAQ_HISTORY_TTL_MINUTES ?? 240));
  const historyTtlMs = ttlMinutes * 60_000;
  try {
    onStage({ stage: 'boot', message: '连接 CSQAQ 官方 API…', percent: 2 });
    api = createCsqaqClient({ onLog });
    if (!api.configured) {
      throw new CsqaqApiError('未配置 CSQAQ 官方 API Token', { kind: 'config' });
    }
    onLog(`CSQAQ 官方 API 就绪：${api.cfg.baseUrl} · 令牌 ${maskToken(api.cfg.token)} · 限速 ${(api.minIntervalMs / 1000).toFixed(2)} 秒/次`);

    // ---------- 1) Exchange list ----------
    const platforms = config.buyPlatform === 'auto' ? 'BUFF-YYYP' : config.buyPlatform;
    const sortBy = config.exitMode === 'buy' ? 1 : 0;
    const pages = Math.ceil(config.topN / 50);
    let list = [];
    for (let page = 1; page <= pages; page++) {
      const payload = {
        page_index: page, res: 0, platforms, sort_by: sortBy, text: config.keyword || '',
        turnover: Math.trunc(config.turnoverMin), min_price: config.minPrice, max_price: config.maxPrice,
      };
      const rows = await api.exchangeList(payload);
      listRequests++;
      if (!Array.isArray(rows) || rows.length === 0) break;
      list.push(...rows);
      if (rows.length < 50) break;
    }
    const seen = new Set();
    list = list.filter((it) => { const id = Number(it.id); if (!id || seen.has(id)) return false; seen.add(id); return true; }).slice(0, config.topN);
    if (!list.length) {
      throw new Error('CSQAQ 官方 API 没有返回符合条件的饰品。请放宽价格区间、日成交量或关键词筛选。');
    }
    onStage({ stage: 'list', message: `已读取 ${list.length} 个挂刀标的，准备读取历史 K 线…`, percent: 12 });

    // ---------- 2) Build current records ----------
    const exitKey = config.exitMode === 'buy' ? 'buy_price' : 'sell_price';
    const records = [];
    let skippedInvalid = 0;
    for (const it of list) {
      const S = num(exitKey === 'buy_price' ? it.steam_buy_price : it.steam_sell_price);
      const buffSell = num(it.buff_sell_price), yyypSell = num(it.yyyp_sell_price);
      let buyPlatform = null, B = 0, alt = null;
      if (config.buyPlatform === 'BUFF') { buyPlatform = 'BUFF'; B = buffSell; alt = yyypSell; }
      else if (config.buyPlatform === 'YYYP') { buyPlatform = 'YYYP'; B = yyypSell; alt = buffSell; }
      else {
        if (buffSell > 0 && (yyypSell <= 0 || buffSell <= yyypSell)) { buyPlatform = 'BUFF'; B = buffSell; alt = yyypSell; }
        else if (yyypSell > 0) { buyPlatform = 'YYYP'; B = yyypSell; alt = buffSell; }
      }
      const net = netSteam(S);
      if (!buyPlatform || !(B > 0) || !(S > 0) || !(net > 0) || !Number.isFinite(B / net)) { skippedInvalid++; continue; }
      const steamBuy = num(it.steam_buy_price), steamSell = num(it.steam_sell_price);
      records.push({
        item: it, buyPlatform, buyPrice: B, buyPriceAlt: alt, exitPrice: S, exitKey, netSteam: net,
        ratio: ratioOf(B, S),
        spreadPct: steamBuy > 0 && steamSell > 0 ? (steamSell / steamBuy - 1) * 100 : null,
        snapshot: it,
      });
    }
    if (!records.length) throw new Error('本次榜单标的均缺少有效的买入价或 Steam 出手价，无法分析。');

    // ---------- 3) Histories (cache first, then official chart API, one request at a time) ----------
    const exitPlatform = 3;
    const buyPid = (p) => (p === 'BUFF' ? 1 : 2);
    const histories = new Map();
    const allJobs = [];
    for (const rec of records) {
      allJobs.push({ rec, platform: exitPlatform, key: exitKey, essential: true });
      allJobs.push({ rec, platform: buyPid(rec.buyPlatform), key: 'sell_price', essential: false });
    }
    // Reuse recent daily candles from SQLite; only fetch series that are missing or stale.
    // Set CSQAQ_HISTORY_TTL_MINUTES=0 to force a full refresh from the official API.
    const jobs = [];
    for (const job of allJobs) {
      const cached = getCachedHistory(job.rec.item.id, job.platform, job.key, historyTtlMs);
      if (cached && cached.timestamps.length) {
        histories.set(historyKey(job.rec.item.id, job.platform, job.key), cached);
        cacheHits++;
      } else {
        jobs.push(job);
      }
    }
    chartsTotal = jobs.length;
    let done = 0, lastProgress = 0;
    const storeChart = (job, chart) => {
      if (!chart) return false;
      histories.set(historyKey(job.rec.item.id, job.platform, job.key), { timestamps: chart.timestamp, values: chart.main_data });
      return true;
    };
    const failedEssential = [];
    if (jobs.length) {
      onStage({ stage: 'history', message: `拉取 Steam 与平台历史价格 0/${jobs.length}（另有 ${cacheHits} 组命中缓存）…`, done: 0, total: jobs.length, percent: 14 });
    } else {
      onLog(`历史日线全部命中本地缓存（${cacheHits} 组，${ttlMinutes} 分钟内有效），跳过重复拉取。`);
      onStage({ stage: 'history', message: `历史日线命中本地缓存（${cacheHits} 组），无需重复拉取`, done: 0, total: 0, percent: 88 });
    }
    for (const job of jobs) {
      let chart = null, failed = false;
      try {
        chart = await api.chart({ goodId: job.rec.item.id, platform: job.platform, key: job.key, period: '1095' });
      } catch (e) {
        failed = true;
        if (e instanceof CsqaqApiError && e.kind === 'auth') throw e;
        onLog(`历史序列获取失败（#${job.rec.item.id} · platform ${job.platform} · ${job.key}）：${e?.message || e}`);
      }
      if (storeChart(job, chart)) chartsOk++;
      else if (failed && job.essential) failedEssential.push(job);
      done++;
      if (done - lastProgress >= 1 || done === jobs.length) {
        lastProgress = done;
        onStage({
          stage: 'history', message: `拉取 Steam 与平台历史价格 ${done}/${jobs.length}${cacheHits ? `（缓存命中 ${cacheHits} 组）` : ''}…`, done, total: jobs.length,
          percent: 14 + Math.round(74 * done / jobs.length),
        });
      }
    }
    // One extra retry for essential Steam series that failed with a non-auth error.
    for (let i = 0; i < failedEssential.length; i++) {
      const job = failedEssential[i];
      onLog(`重试历史序列 #${job.rec.item.id}（${i + 1}/${failedEssential.length}）…`);
      await sleep(1100);
      try {
        const chart = await api.chart({ goodId: job.rec.item.id, platform: job.platform, key: job.key, period: '1095' });
        if (storeChart(job, chart)) chartsOk++;
      } catch (e) {
        onLog(`重试仍失败（#${job.rec.item.id}）：${e?.message || e}`);
      }
      onStage({ stage: 'history', message: `补拉失败的历史序列 ${i + 1}/${failedEssential.length}…`, percent: 88 });
    }
    onLog(`历史日线完成：缓存命中 ${cacheHits} 组，官方 API 成功 ${chartsOk}/${chartsTotal} 组，标的 ${records.length} 个。`);

    // ---------- 4) Persist snapshots + histories ----------
    onStage({ stage: 'save', message: '写入本地 SQLite 数据库…', percent: 90 });
    persistRunData(runId, records, histories);

    // ---------- 5) Forecast engine ----------
    onStage({ stage: 'model', message: '三模型集成、Walk-forward 回测与概率校准中…', percent: 94 });
    const engineInput = records.map((rec) => ({
      id: Number(rec.item.id), name: rec.item.name,
      steamSeries: histories.get(historyKey(rec.item.id, exitPlatform, exitKey)) || null,
      buySeries: histories.get(historyKey(rec.item.id, buyPid(rec.buyPlatform), 'sell_price')) || null,
      liveS: rec.exitPrice, liveB: rec.buyPrice,
      meta: {
        turnoverNumber: num(rec.item.turnover_number), steamBuyNum: num(rec.item.steam_buy_num), steamSellNum: num(rec.item.steam_sell_num),
        steamSpreadPct: rec.spreadPct,
      },
    }));
    const { forecasts, summary } = analyzeRecords(engineInput, config, { now: startedMs });
    saveForecasts(runId, forecasts);

    const available = [...forecasts.values()].filter((f) => f.available);
    const counts = {
      directionDown: available.filter((f) => f.direction === 'down').length,
      directionUp: available.filter((f) => f.direction === 'up').length,
      directionRange: available.filter((f) => f.direction === 'range').length,
      highConfidence: available.filter((f) => f.evidence?.confidence === 'high').length,
      mediumConfidence: available.filter((f) => f.evidence?.confidence === 'medium').length,
      lowConfidence: available.filter((f) => f.evidence?.confidence === 'low').length,
      stay60: available.filter((f) => f.probabilities.stayOrBetter >= 0.6).length,
    };
    const stats = {
      ...summary, itemsRequested: config.topN, itemsReturned: list.length, itemsAnalysed: records.length,
      itemsAvailable: available.length, skippedInvalid, chartsOk, chartsTotal, cacheHits, historySeriesTotal: chartsTotal + cacheHits,
      historyTtlMinutes: ttlMinutes, listRequests,
      dataSource: 'api.csqaq.com', apiRequests: api.requestCount, rateLimitRetries: api.rateLimitRetries,
      feeRate: FEE_RATE, steamNetFactor: CSQAQ_STEAM_NET_FACTOR,
      counts, durationMs: Date.now() - startedMs,
    };
    finishRun(runId, 'success', { stats });
    onStage({ stage: 'done', message: `同步完成：分析 ${available.length} 个标的，用时 ${Math.round((Date.now() - startedMs) / 1000)} 秒`, percent: 100 });
    return { runId, stats, config };
  } catch (e) {
    const msg = friendlySyncError(e);
    try { finishRun(runId, 'error', { error: msg }); } catch { /* ignore */ }
    throw new Error(msg);
  }
}
