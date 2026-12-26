// Pure helpers used by the Node static collector at fetch time.
// The published static site only contains precomputed JSON; this module is not shipped.
import { normalizeSettings } from './config.mjs';
import { alignSeries, ratioOf, analyzeRecords } from './forecast.mjs';

export const STATIC_NET_FACTOR = 0.869;

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const intOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export function emptySeries() { return { timestamps: [], values: [] }; }
function clean(series) {
  if (!series || !Array.isArray(series.timestamps) || !Array.isArray(series.values)) return emptySeries();
  return { timestamps: series.timestamps, values: series.values };
}

/** Normalize a raw CSQAQ exchange_detail row into the candidate-pool quote shape. */
export function quoteFromApi(it) {
  return {
    itemId: Number(it.id), name: it.name || it.market_hash_name || `#${it.id}`, marketHashName: it.market_hash_name || '', img: it.img || '',
    buffId: String(it.buff_id ?? ''), yyypId: String(it.yyyp_id ?? ''),
    steamBuyPrice: num(it.steam_buy_price), steamSellPrice: num(it.steam_sell_price),
    steamBuyNum: intOrNull(it.steam_buy_num), steamSellNum: intOrNull(it.steam_sell_num),
    buffSellPrice: num(it.buff_sell_price), buffBuyPrice: num(it.buff_buy_price), buffSellNum: intOrNull(it.buff_sell_num), buffBuyNum: intOrNull(it.buff_buy_num),
    yyypSellPrice: num(it.yyyp_sell_price), yyypBuyPrice: num(it.yyyp_buy_price), yyypSellNum: intOrNull(it.yyyp_sell_num), yyypBuyNum: intOrNull(it.yyyp_buy_num),
    turnoverNumber: intOrNull(it.turnover_number), maxPrice: numOrNull(it.max_price),
  };
}

/** Choose exit price, buy platform/price and derived ratio for one pool quote under a config. */
export function selectionOf(quote, configInput) {
  const config = normalizeSettings(configInput || {});
  const exitBuy = config.exitMode === 'buy';
  const S = num(exitBuy ? quote.steamBuyPrice : quote.steamSellPrice);
  const exitKey = exitBuy ? 'buy_price' : 'sell_price';
  const buffSell = num(quote.buffSellPrice), yyypSell = num(quote.yyypSellPrice);
  let buyPlatform = null, B = 0, alt = null;
  if (config.buyPlatform === 'BUFF') { buyPlatform = 'BUFF'; B = buffSell; alt = yyypSell; }
  else if (config.buyPlatform === 'YYYP') { buyPlatform = 'YYYP'; B = yyypSell; alt = buffSell; }
  else if (buffSell > 0 && (yyypSell <= 0 || buffSell <= yyypSell)) { buyPlatform = 'BUFF'; B = buffSell; alt = yyypSell; }
  else if (yyypSell > 0) { buyPlatform = 'YYYP'; B = yyypSell; alt = buffSell; }
  const netSteam = S * STATIC_NET_FACTOR;
  const valid = !!(buyPlatform && B > 0 && S > 0 && Number.isFinite(B / netSteam));
  const spreadPct = quote.steamSellPrice > 0 && quote.steamBuyPrice > 0 ? (quote.steamSellPrice / quote.steamBuyPrice - 1) * 100 : null;
  return {
    exitBuy, exitKey, exitPrice: S, buyPlatform, buyPrice: B, buyPriceAlt: alt, netSteam,
    ratio: valid ? B / netSteam : Infinity, spreadPct, valid, config,
  };
}

/**
 * Apply the page-level filters (keyword, daily turnover, chosen buy price range) to the
 * raw pool, sort by live ratio (lower is better), and keep Top N for model analysis.
 */
export function selectPoolItems(poolItems, configInput) {
  const config = normalizeSettings(configInput || {});
  const q = String(config.keyword || '').trim().toLowerCase();
  const picked = [];
  for (const quote of poolItems || []) {
    if (!quote || !Number(quote.itemId)) continue;
    const turnover = quote.turnoverNumber == null ? 0 : Number(quote.turnoverNumber);
    if (!(turnover >= config.turnoverMin)) continue;
    if (q && !`${quote.name || ''} ${quote.marketHashName || ''}`.toLowerCase().includes(q)) continue;
    const selection = selectionOf(quote, config);
    if (!selection.valid) continue;
    if (!(selection.buyPrice >= config.minPrice && selection.buyPrice <= config.maxPrice)) continue;
    picked.push({ quote, selection });
  }
  picked.sort((a, b) => a.selection.ratio - b.selection.ratio || Number(a.quote.itemId) - Number(b.quote.itemId));
  return picked.slice(0, Math.max(1, Math.min(config.topN, picked.length)));
}

/** Pick the four possible history series for the currently selected exit/buy mode. */
export function historyForSelection(rawHistory, configInput, selection = null) {
  const h = rawHistory || {};
  const exitBuy = selection ? selection.exitBuy : (normalizeSettings(configInput || {}).exitMode === 'buy');
  const buyPlatform = selection ? selection.buyPlatform : (() => {
    const cfg = normalizeSettings(configInput || {});
    if (cfg.buyPlatform === 'BUFF' || cfg.buyPlatform === 'YYYP') return cfg.buyPlatform;
    return null;
  })();
  const exitKey = exitBuy ? 'buy_price' : 'sell_price';
  const altSteamKey = exitBuy ? 'sell_price' : 'buy_price';
  const steamExit = clean(exitBuy ? h.steamBuy : h.steamSell);
  const altSteam = clean(exitBuy ? h.steamSell : h.steamBuy);
  let buyPlatformSeries = emptySeries();
  if (buyPlatform === 'BUFF') buyPlatformSeries = clean(h.buffSell);
  else if (buyPlatform === 'YYYP') buyPlatformSeries = clean(h.yyypSell);
  // In auto mode the worker passes selection so buyPlatform is resolved; fall back to BUFF if unavailable.
  else buyPlatformSeries = clean(h.buffSell && h.buffSell.timestamps?.length ? h.buffSell : h.yyypSell);
  return { steamExit, buyPlatform: buyPlatformSeries, altSteam, exitKey, altSteamKey };
}

export function buildEngineRecord(quote, selection, rawHistory) {
  const hist = historyForSelection(rawHistory, selection.config, selection);
  return {
    id: Number(quote.itemId), name: quote.name,
    steamSeries: hist.steamExit, buySeries: hist.buyPlatform,
    liveS: selection.exitPrice, liveB: selection.buyPrice,
    meta: {
      turnoverNumber: quote.turnoverNumber, steamBuyNum: quote.steamBuyNum, steamSellNum: quote.steamSellNum,
      steamSpreadPct: selection.spreadPct,
    },
  };
}

export function buildAppItem(quote, selection, forecast, capturedAt, runId = 1) {
  return {
    itemId: Number(quote.itemId), runId, capturedAt,
    buyPlatform: selection.buyPlatform, buyPrice: selection.buyPrice, buyPriceAlt: selection.buyPriceAlt,
    exitPrice: selection.exitPrice, exitKey: selection.exitKey, netSteam: selection.netSteam, ratio: selection.ratio,
    spreadPct: selection.spreadPct,
    steamBuyPrice: quote.steamBuyPrice, steamSellPrice: quote.steamSellPrice, steamBuyNum: quote.steamBuyNum, steamSellNum: quote.steamSellNum,
    buffSellPrice: quote.buffSellPrice, buffBuyPrice: quote.buffBuyPrice, buffSellNum: quote.buffSellNum, buffBuyNum: quote.buffBuyNum,
    yyypSellPrice: quote.yyypSellPrice, yyypBuyPrice: quote.yyypBuyPrice, yyypSellNum: quote.yyypSellNum, yyypBuyNum: quote.yyypBuyNum,
    turnoverNumber: quote.turnoverNumber, maxPrice: quote.maxPrice,
    marketHashName: quote.marketHashName, name: quote.name, img: quote.img, buffId: quote.buffId, yyypId: quote.yyypId,
    itemUpdatedAt: capturedAt, forecast,
  };
}

/** Build the drawer payload for one selected item (mirrors server /api/items/:id shape). */
export function buildDetailPayload(quote, selection, rawHistory, forecast, capturedAt) {
  const item = buildAppItem(quote, selection, forecast, capturedAt, 1);
  const hist = historyForSelection(rawHistory, selection.config, selection);
  const aligned = alignSeries(hist.steamExit, hist.buyPlatform);
  return {
    run: null,
    item: { ...item, exitKey: selection.exitKey, buyPlatformId: selection.buyPlatform === 'BUFF' ? 1 : 2 },
    history: hist,
    aligned: {
      timestamps: aligned.points.map((p) => p.t), steam: aligned.points.map((p) => p.S), buy: aligned.points.map((p) => p.B),
      ratio: aligned.points.map((p) => (p.B > 0 ? ratioOf(p.B, p.S) : null)),
    },
  };
}

/** Summarize forecast counts for the run object used by the UI. */
export function countForecasts(forecasts) {
  const available = [...forecasts.values()].filter((f) => f.available);
  return {
    directionDown: available.filter((f) => f.direction === 'down').length,
    directionUp: available.filter((f) => f.direction === 'up').length,
    directionRange: available.filter((f) => f.direction === 'range').length,
    highConfidence: available.filter((f) => f.evidence?.confidence === 'high').length,
    mediumConfidence: available.filter((f) => f.evidence?.confidence === 'medium').length,
    lowConfidence: available.filter((f) => f.evidence?.confidence === 'low').length,
    stay60: available.filter((f) => f.probabilities.stayOrBetter >= 0.6).length,
  };
}

/**
 * Analyze selected pool items. Returns app items, drawer details, summary and counts.
 * Single computation path used by static-sync.mjs when building precomputed variants.
 */
export function analyzeStaticSelection(selected, historiesByItem, configInput, now = Date.now(), opts = {}) {
  const config = normalizeSettings(configInput || {});
  const capturedAt = new Date(now).toISOString();
  const engineInputs = selected.map(({ quote, selection }) => buildEngineRecord(quote, selection, historiesByItem.get(Number(quote.itemId)) || {}));
  const { forecasts, summary } = analyzeRecords(engineInputs, config, { now });
  const items = selected.map(({ quote, selection }) => {
    const id = Number(quote.itemId);
    return buildAppItem(quote, selection, forecasts.get(id), capturedAt, 1);
  });
  const details = {};
  if (opts.includeDetails !== false) {
    for (const { quote, selection } of selected) {
      const id = Number(quote.itemId);
      details[id] = buildDetailPayload(quote, selection, historiesByItem.get(id) || {}, forecasts.get(id), capturedAt);
    }
  }
  return { items, details, forecasts, summary, counts: countForecasts(forecasts), config, now, capturedAt, engineInputs };
}
