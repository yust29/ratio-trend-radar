/* 挂刀雷达 front-end — dependency-free except for locally vendored ECharts. */
(() => {
  'use strict';

  // GitHub Pages build sets these globals before loading app.js. The local server never sets them.
  const STATIC_MODE = window.__RADAR_STATIC__ === true;
  const STATIC_DATA_BASE = String(window.__RADAR_STATIC_BASE__ || 'data/').replace(/\/?$/, '/');

  // ------------------------------------------------------------------ helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const fmtMoney = (v) => (isNum(v) ? `¥${Number(v).toFixed(2)}` : '—');
  const fmtPrice = (v) => (isNum(v) ? `¥${Number(v).toFixed(2)}` : '—');
  const fmtRatio = (v) => {
    if (!isNum(v)) return '—';
    const n = Number(v);
    if (n > 99) return '>99';
    if (n >= 10) return n.toFixed(2);
    return n.toFixed(3);
  };
  const fmtPct = (v, d = 0) => (isNum(v) ? `${(Number(v) * 100).toFixed(d)}%` : '—');
  const fmtSigned = (v, d = 1) => (isNum(v) ? `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(d)}%` : '—');
  const fmtInt = (v) => (isNum(v) ? Math.round(Number(v)).toLocaleString('zh-CN') : '—');
  const sum = (arr, fn) => arr.reduce((s, x) => s + fn(x), 0);
  const median = (arr) => {
    const a = arr.filter(isNum).map(Number).sort((x, y) => x - y);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const TZ = 'Asia/Shanghai';
  const fmtDateTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso); if (Number.isNaN(d.getTime())) return '—';
    const p = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
    const g = (t) => p.find((x) => x.type === t)?.value || '';
    return `${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
  };
  const fmtDate = (ms) => {
    if (!isNum(ms)) return '—';
    const d = new Date(Number(ms)); if (Number.isNaN(d.getTime())) return '—';
    const p = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
    const g = (t) => p.find((x) => x.type === t)?.value || '';
    return `${g('year')}-${g('month')}-${g('day')}`;
  };
  const timeAgo = (iso) => {
    if (!iso) return '尚未同步';
    const t = new Date(iso).getTime(); if (!Number.isFinite(t)) return '尚未同步';
    const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (sec < 60) return '刚刚';
    if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
    return `${Math.floor(sec / 86400)} 天前`;
  };
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const confidenceLabel = { high: '高', medium: '中', low: '低', na: '不足' };
  const severityFlags = new Set(['波动极高', 'Steam价差大', '历史数据滞后', '历史样本不足', '价格过低']);
  const DIR_LABEL = { down: '比例倾向下降', up: '比例倾向上升', range: '区间震荡' };
  const DIR_SUB = { down: '更划算 · 同样成本换到更多余额', up: '成本变贵 · 同样成本换到更少余额', range: '基本维持为主 · 方向不明朗' };
  const STABILITY_LABEL = { stable: '稳定', medium: '中等', volatile: '波动大' };
  const STABILITY_SHORT = { stable: '稳', medium: '中', volatile: '波动' };
  const STABILITY_THRESHOLDS = { stable: 0.30, medium: 0.18 };
  const hasExpected = (f) => !!(f && f.available && isNum(f.expectedRatio) && isNum(f.expectedRatioChangePct));
  function stabilityOf(f) {
    const flat = Number(f?.probabilities?.flat);
    let key = f?.stability;
    if (!STABILITY_LABEL[key]) key = flat >= STABILITY_THRESHOLDS.stable ? 'stable' : flat >= STABILITY_THRESHOLDS.medium ? 'medium' : 'volatile';
    return { key, label: STABILITY_LABEL[key], short: STABILITY_SHORT[key], flat };
  }

  // ------------------------------------------------------------------ state
  const state = {
    status: null, activeRun: null, items: [], savedConfig: null, configMatchesActive: true, runs: [],
    filters: { tab: 'all', search: '', sort: 'stay_desc', excludeWideSpread: false, excludeHighVolatility: false },
    watch: new Set(),
    compare: [],
    selectedId: null, detail: null, detailPeriod: 365, detailLoading: false,
    charts: { price: null, ratio: null },
    decisionChart: null,
    pollTimer: null, sawRunning: false, toastTimer: null,
    settingsSaving: false,
    staticInitialized: false, staticConfig: null, staticPoolSize: null, staticPoolGeneratedAt: null,
    staticBaseRun: null, staticBusy: false, staticVariantCache: new Map(), staticHistoryCache: new Map(),
  };

  function loadWatch() {
    try {
      const raw = JSON.parse(localStorage.getItem('csqaq-radar-watchlist') || '[]');
      state.watch = new Set(Array.isArray(raw) ? raw.map(Number).filter(Number.isFinite) : []);
    } catch { state.watch = new Set(); }
  }
  function saveWatch() { try { localStorage.setItem('csqaq-radar-watchlist', JSON.stringify([...state.watch])); } catch { /* ignore */ } }
  function loadRiskFilters() {
    try {
      const raw = JSON.parse(localStorage.getItem('csqaq-radar-risk-filters') || '{}');
      state.filters.excludeWideSpread = raw?.excludeWideSpread === true;
      state.filters.excludeHighVolatility = raw?.excludeHighVolatility === true;
    } catch { state.filters.excludeWideSpread = false; state.filters.excludeHighVolatility = false; }
  }
  function saveRiskFilters() {
    try { localStorage.setItem('csqaq-radar-risk-filters', JSON.stringify({ excludeWideSpread: !!state.filters.excludeWideSpread, excludeHighVolatility: !!state.filters.excludeHighVolatility })); } catch { /* ignore */ }
  }
  function loadStaticSavedConfig() {
    if (!STATIC_MODE) return null;
    try { const c = JSON.parse(localStorage.getItem('radar-static-config-v4') || 'null'); return c && typeof c === 'object' ? c : null; } catch { return null; }
  }
  function saveStaticSavedConfig(config) {
    if (!STATIC_MODE) return;
    try { localStorage.setItem('radar-static-config-v4', JSON.stringify(config)); } catch { /* ignore */ }
  }

  // Static edition: build the detail drawer payload from precomputed item + raw history.
  // This is pure view assembly (alignment/ratio for charts), NOT model computation.
  async function getStaticRawHistory(id) {
    id = Number(id);
    if (state.staticHistoryCache.has(id)) return state.staticHistoryCache.get(id);
    const res = await fetch(new URL(`data/history/${id}.json`, document.baseURI).href, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`历史数据加载失败（HTTP ${res.status}）`);
    const json = await res.json();
    const raw = json.histories || {};
    state.staticHistoryCache.set(id, raw);
    return raw;
  }
  function cleanStaticSeries(series) {
    if (!series || !Array.isArray(series.timestamps) || !Array.isArray(series.values)) return [];
    const n = Math.min(series.timestamps.length, series.values.length);
    const pts = [];
    for (let i = 0; i < n; i++) {
      const t = Number(series.timestamps[i]), v = Number(series.values[i]);
      if (Number.isFinite(t) && Number.isFinite(v) && v > 0) pts.push({ t, v });
    }
    pts.sort((a, b) => a.t - b.t);
    return pts;
  }
  function alignStaticSeries(steamSeries, buySeries) {
    const s = cleanStaticSeries(steamSeries), b = cleanStaticSeries(buySeries);
    const points = []; let j = -1; const maxGap = 10 * 86400000;
    for (const sp of s) {
      while (j + 1 < b.length && b[j + 1].t <= sp.t) j++;
      let B = null;
      if (j >= 0 && sp.t - b[j].t <= maxGap) B = b[j].v;
      points.push({ t: sp.t, S: sp.v, B });
    }
    return points;
  }
  async function staticDetailPayload(id) {
    const it = state.items.find((x) => Number(x.itemId) === Number(id));
    if (!it) throw new Error('当前筛选结果中没有该标的');
    const raw = await getStaticRawHistory(id);
    const exitBuy = it.exitKey === 'buy_price';
    const empty = { timestamps: [], values: [] };
    const steamExit = raw[exitBuy ? 'steamBuy' : 'steamSell'] || empty;
    const altSteam = raw[exitBuy ? 'steamSell' : 'steamBuy'] || empty;
    const buySeries = raw[it.buyPlatform === 'BUFF' ? 'buffSell' : 'yyypSell'] || empty;
    const points = alignStaticSeries(steamExit, buySeries);
    return {
      run: state.activeRun,
      item: { ...it, exitKey: it.exitKey, buyPlatformId: it.buyPlatform === 'BUFF' ? 1 : 2 },
      history: { steamExit, buyPlatform: buySeries, altSteam, exitKey: it.exitKey, altSteamKey: exitBuy ? 'sell_price' : 'buy_price' },
      aligned: {
        timestamps: points.map((p) => p.t), steam: points.map((p) => p.S), buy: points.map((p) => p.B),
        ratio: points.map((p) => (p.B > 0 && p.S > 0 ? p.B / (p.S * 0.869) : null)),
      },
    };
  }

  async function api(path, options = {}) {
    if (STATIC_MODE) {
      const method = String(options.method || 'GET').toUpperCase();
      if (method !== 'GET') throw new Error('静态快照版只读，不支持修改参数或触发同步。');
      let rel = null;
      if (path === '/api/status') rel = 'status.json';
      else if (path === '/api/items') rel = 'items.json';
      else {
        const m = String(path).match(/^\/api\/items\/(\d+)(?:\?|$)/);
        if (m) return staticDetailPayload(Number(m[1]));
      }
      if (!rel) throw new Error(`静态快照版不支持该接口：${path}`);
      const res = await fetch(STATIC_DATA_BASE + rel, { cache: 'no-store' });
      let data = null;
      try { data = await res.json(); } catch { /* ignore */ }
      if (!res.ok) throw new Error(`静态数据加载失败（HTTP ${res.status}）：${rel}`);
      return data;
    }
    const res = await fetch(path, {
      ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok) {
      const err = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  }

  // ------------------------------------------------------------------ toast
  function showToast(message, type = 'info', ms = 4200) {
    const t = $('#toast');
    t.classList.remove('success', 'error', 'info');
    t.classList.add(type, 'show');
    $('#toastIcon').innerHTML = icon(type === 'success' ? 'check' : type === 'error' ? 'warning' : 'info');
    $('#toastText').textContent = message;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  // ------------------------------------------------------------------ theme
  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const use = $('#themeBtn use');
    if (use) use.setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
    $('#themeBtn')?.setAttribute('title', theme === 'dark' ? '切换到浅色主题' : '切换到深色主题');
    if (state.detail && $('#drawer').classList.contains('open')) renderDetailCharts();
    if ($('#decisionChart') && state.items.length) renderDecisionPanel();
  }
  function toggleTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try { localStorage.setItem('radar-theme', next); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------------ derived data
  const cfgOfActive = () => state.activeRun?.config || state.savedConfig || {};
  function isPick(item) {
    const f = item?.forecast;
    if (!f?.available) return false;
    const conf = f.evidence?.confidence;
    return f.probabilities.stayOrBetter >= 0.5 && f.probabilities.worse <= 0.5 && conf !== 'low' && conf !== 'na' && !(f.flags || []).includes('日成交偏薄');
  }
  const WIDE_SPREAD_FLAG = 'Steam价差大';
  const HIGH_VOL_FLAG = '波动极高';
  function isRiskExcluded(item) {
    const flags = item?.forecast?.flags || [];
    return (state.filters.excludeWideSpread && flags.includes(WIDE_SPREAD_FLAG)) || (state.filters.excludeHighVolatility && flags.includes(HIGH_VOL_FLAG));
  }
  function baseFilteredItems() {
    let list = state.items.filter((it) => !isRiskExcluded(it));
    if (STATIC_MODE) {
      // Static edition: forecasts were computed for the whole fetched pool. Turnover/price/
      // keyword/TopN here are view filters only and never trigger a model recomputation.
      const c = state.staticConfig || {};
      const turnoverMin = Number(c.turnoverMin) || 0;
      const minPrice = Number(c.minPrice) || 0;
      const maxPrice = isNum(c.maxPrice) ? Number(c.maxPrice) : Infinity;
      const kw = String(c.keyword || '').trim().toLowerCase();
      list = list.filter((it) => (Number(it.turnoverNumber) || 0) >= turnoverMin
        && (Number(it.buyPrice) || 0) >= minPrice && (Number(it.buyPrice) || 0) <= maxPrice
        && (!kw || `${it.name || ''} ${it.marketHashName || ''}`.toLowerCase().includes(kw)));
      const topN = Math.max(8, Math.min(200, Number(c.topN) || 200));
      if (list.length > topN) {
        list = [...list].sort((a, b) => a.ratio - b.ratio || Number(a.itemId) - Number(b.itemId)).slice(0, topN);
      }
    }
    return list;
  }
  function filteredItems() {
    let list = baseFilteredItems();
    const q = state.filters.search.trim().toLowerCase();
    if (q) list = list.filter((it) => `${it.name || ''} ${it.marketHashName || ''}`.toLowerCase().includes(q));
    if (state.filters.tab === 'picks') list = list.filter(isPick);
    else if (state.filters.tab === 'watch') list = list.filter((it) => state.watch.has(Number(it.itemId)));
    const avail = (it) => (it.forecast?.available ? 1 : 0);
    const confRank = { high: 4, medium: 3, low: 2, na: 1 };
    const sorters = {
      stay_desc: (a, b) => avail(b) - avail(a) || (b.forecast?.probabilities?.stayOrBetter ?? -1) - (a.forecast?.probabilities?.stayOrBetter ?? -1) || a.ratio - b.ratio,
      improve_desc: (a, b) => avail(b) - avail(a) || (b.forecast?.probabilities?.improve ?? -1) - (a.forecast?.probabilities?.improve ?? -1) || a.ratio - b.ratio,
      expected_asc: (a, b) => (hasExpected(b.forecast) ? 1 : 0) - (hasExpected(a.forecast) ? 1 : 0) || (hasExpected(a.forecast) ? a.forecast.expectedRatio : Infinity) - (hasExpected(b.forecast) ? b.forecast.expectedRatio : Infinity) || a.ratio - b.ratio,
      stable_desc: (a, b) => avail(b) - avail(a) || (b.forecast?.probabilities?.flat ?? -1) - (a.forecast?.probabilities?.flat ?? -1) || (hasExpected(a.forecast) ? a.forecast.expectedRatio : Infinity) - (hasExpected(b.forecast) ? b.forecast.expectedRatio : Infinity),
      ratio_asc: (a, b) => a.ratio - b.ratio,
      range_asc: (a, b) => {
        const wa = avail(a) ? (a.forecast.ratioQuantiles.p90 - a.forecast.ratioQuantiles.p10) / Math.max(0.01, a.ratio) : Infinity;
        const wb = avail(b) ? (b.forecast.ratioQuantiles.p90 - b.forecast.ratioQuantiles.p10) / Math.max(0.01, b.ratio) : Infinity;
        return wa - wb || a.ratio - b.ratio;
      },
      turnover_desc: (a, b) => (b.turnoverNumber ?? 0) - (a.turnoverNumber ?? 0),
      confidence_desc: (a, b) => (confRank[b.forecast?.evidence?.confidence] ?? 0) - (confRank[a.forecast?.evidence?.confidence] ?? 0) || (b.forecast?.probabilities?.stayOrBetter ?? -1) - (a.forecast?.probabilities?.stayOrBetter ?? -1),
    };
    list.sort(sorters[state.filters.sort] || sorters.stay_desc);
    return list;
  }

  // ------------------------------------------------------------------ hero + stats
  function renderHero() {
    const active = state.activeRun;
    const cfg = active?.config || state.savedConfig || {};
    const chips = [];
    const chip = (label, value) => `<button type="button" class="chip" data-open-settings><span class="chip-dot"></span>${esc(label)} <b>${esc(value)}</b></button>`;
    chips.push(chip('出手', cfg.exitMode === 'sell' ? 'Steam 挂底价' : 'Steam 丢求购'));
    chips.push(chip('冷却', `${cfg.cooldownDays ?? 7} 天`));
    chips.push(chip('容忍带', `±${cfg.tolerancePct ?? 1}%`));
    chips.push(chip('平台', cfg.buyPlatform === 'BUFF' ? '仅 BUFF' : cfg.buyPlatform === 'YYYP' ? '仅悠悠有品' : '自动选低价'));
    chips.push(chip('范围', `Top ${cfg.topN ?? 50}${cfg.keyword ? ` · “${cfg.keyword}”` : ''}`));
    if (active && state.configMatchesActive === false) chips.push('<button type="button" class="chip warn" data-open-settings><span class="chip-dot"></span>参数已修改 · 待重新同步</button>');
    const lastFail = state.status?.lastAttempt?.status === 'error' && (!active || state.status.lastAttempt.id > active.id);
    if (lastFail) chips.push(`<button type="button" class="chip warn" data-open-settings title="${esc(state.status.lastAttempt.error || '')}">${icon('warning')} 最近一次同步失败</button>`);
    if (state.status?.api && !state.status.api.configured) chips.push(`<button type="button" class="chip warn" data-open-settings title="在 data/api-config.json 配置 token，或设置环境变量 CSQAQ_API_TOKEN">${icon('warning')} 未配置官方 API Token</button>`);
    if (!active) chips.push(chip('等待首次同步', 'Top ' + (cfg.topN ?? 50)));
    $('#heroChips').innerHTML = chips.join('');
    const dot = $('#heroLiveDot');
    dot.classList.remove('is-off', 'is-error');
    if (!active) dot.classList.add('is-off');
    else if (lastFail) dot.classList.add('is-error');
    if (active) {
      const st = active.stats || {};
      const sub = $('#lastSyncSub');
      sub.classList.remove('warn');
      if (STATIC_MODE) {
        const gen = state.staticPoolGeneratedAt || state.status?.poolGeneratedAt || state.status?.generatedAt || active.finishedAt;
        $('#lastSyncText').textContent = `数据更新于 ${fmtDateTime(gen)}`;
        sub.textContent = `每 45 分钟更新一次 · 北京时间 · 候选池 ${state.staticPoolSize ?? 200} 只 · 日成交≥20 / 最低价≥¥5`;
      } else {
        $('#lastSyncText').textContent = `最近同步：${timeAgo(active.finishedAt)}`;
        let text = `${fmtDateTime(active.finishedAt)} · 分析 ${st.itemsAvailable ?? state.items.length} 个标的 · ${cfg.cooldownDays ?? 7} 天冷却`;
        if (state.configMatchesActive === false) { text = '参数已修改，当前仍展示上次同步结果；点“同步最新行情”应用新参数。'; sub.classList.add('warn'); }
        else if (lastFail) { text = '最近一次同步失败，当前展示上一次成功结果。'; sub.classList.add('warn'); }
        sub.textContent = text;
      }
    } else {
      $('#lastSyncText').textContent = '尚未同步';
      $('#lastSyncSub').textContent = '点击右上角“同步最新行情”；首次全量拉取约 2–6 分钟，日线缓存后仅需数秒';
      $('#lastSyncSub').classList.remove('warn');
    }
  }

  function renderStats() {
    const grid = $('#statGrid');
    if (!state.items.length) {
      const cards = [
        ['SCANNED', '分析标的', '—', '个', '等待首次同步', '', ''],
        ['PROBABILITY', '维持或更好 ≥ 60%', '—', '个', '同步后统计', 'accent-good', ''],
        ['DIRECTION', '方向倾斜', '—', '个', '同步后统计', 'accent-bad', ''],
        ['BACKTEST', '回测技能分', '—', '—', '同步后生成 Walk-forward 指标', 'accent-blue', ''],
      ];
      grid.innerHTML = cards.map((c, i) => `<article class="stat-card ${c[5]}" data-watermark="0${i + 1}"><div class="stat-kicker">${c[0]}</div><div class="stat-label">${c[1]}</div><div class="stat-value-row"><span class="stat-value ${c[6]}">${c[2]}</span><span class="stat-unit">${c[3]}</span></div><div class="stat-note">${c[4]}</div></article>`).join('');
      return;
    }
    const items = baseFilteredItems();
    const hidden = state.items.length - items.length;
    const avail = items.map((it) => it.forecast).filter((f) => f?.available);
    const cfg = cfgOfActive();
    const tol = cfg.tolerancePct ?? 1;
    const stay60 = avail.filter((f) => f.probabilities.stayOrBetter >= 0.6).length;
    const stay50 = avail.filter((f) => f.probabilities.stayOrBetter >= 0.5).length;
    const down = avail.filter((f) => f.direction === 'down').length;
    const up = avail.filter((f) => f.direction === 'up').length;
    const range = avail.filter((f) => f.direction === 'range').length;
    const bt = state.activeRun?.stats?.backtest || null;
    const availCount = avail.length || 1;
    const skill = bt?.brierSkill;
    const skillClass = !bt ? '' : skill > 0.04 ? 'good' : skill < 0 ? 'bad' : 'blue';
    const dirBar = avail.length
      ? `<div class="stat-dirbar"><i class="d-down" style="width:${(down / availCount) * 100}%"></i><i class="d-range" style="width:${(range / availCount) * 100}%"></i><i class="d-up" style="width:${(up / availCount) * 100}%"></i></div><div class="stat-dirlegend"><span>改善 <b>${down}</b></span><span>震荡 <b>${range}</b></span><span>走弱 <b>${up}</b></span></div>`
      : '<div class="stat-note">本次没有可用的预测结果</div>';
    const cards = [
      `<article class="stat-card" data-watermark="01"><div class="stat-kicker">SCANNED · 本次样本</div><div class="stat-label">分析标的</div><div class="stat-value-row"><span class="stat-value">${avail.length}</span><span class="stat-unit">/ ${items.length} 个有效</span></div><div class="stat-note">${hidden > 0 ? `已按${STATIC_MODE ? '当前筛选' : '风险筛选'}隐藏 <b>${hidden}</b> 个 · <b>冷却 ${cfg.cooldownDays ?? 7} 天</b>` : `Top ${cfg.topN ?? items.length} · 3 年日线历史 · <b>冷却 ${cfg.cooldownDays ?? 7} 天</b>`}</div></article>`,
      `<article class="stat-card accent-good" data-watermark="02"><div class="stat-kicker">PROBABILITY · 高胜率机会</div><div class="stat-label">维持或更好 ≥ 60%</div><div class="stat-value-row"><span class="stat-value ${stay60 > 0 ? 'good' : ''}">${stay60}</span><span class="stat-unit">个 · 占 ${fmtPct(stay60 / availCount)}</span></div><div class="stat-note">维持或更好 ≥ 50% 的有 <b>${stay50}</b> 个 · 容忍带 <b>±${tol}%</b></div></article>`,
      `<article class="stat-card accent-bad" data-watermark="03"><div class="stat-kicker">DIRECTION · 方向倾斜</div><div class="stat-label">模型认为比例更可能</div><div class="stat-value-row"><span class="stat-value ${up > 0 ? 'bad' : ''}">${up}</span><span class="stat-unit">个倾向走弱</span></div>${dirBar}</article>`,
      `<article class="stat-card accent-blue" data-watermark="04"><div class="stat-kicker">BACKTEST · 外样本校验</div><div class="stat-label">回测技能分 · Brier Skill</div><div class="stat-value-row"><span class="stat-value ${skillClass}">${bt ? `${(skill * 100).toFixed(1)}%` : '—'}</span><span class="stat-unit">${bt ? `命中率 ${(bt.accuracy * 100).toFixed(1)}%` : '同步后生成'}</span></div><div class="stat-note">${bt ? `Brier <b>${bt.brier.toFixed(3)}</b> · 基准 ${bt.brierBaseline.toFixed(3)} · <b>${bt.nPairs}</b> 对样本` : '等待回测数据'}</div></article>`,
    ];
    grid.innerHTML = cards.join('');
  }

  // ------------------------------------------------------------------ table
  function thumbHtml(it, cls = 'thumb') {
    return `<div class="${cls}">${it.img ? `<img src="${esc(it.img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="thumb-fallback">CS</span></div>`;
  }
  function stayCell(f) {
    if (!f?.available) return `<div class="na-text">样本不足</div><div class="prob-cap">未生成概率</div>`;
    const p = f.probabilities.stayOrBetter;
    const cls = p >= 0.65 ? 'good' : p >= 0.5 ? 'mid' : 'bad';
    const tol = Number(f.tolerancePct ?? 0);
    return `<div class="prob-wrap"><div class="prob-num ${cls}">${fmtPct(p, 0)}</div><div class="prob-cap" title="P(到期比例 ≤ 阈值)，含 ±${tol}% 容忍带">≤ ${fmtRatio(f.thresholds.keepRatio)} <span class="muted">· 含±${tol}%</span></div></div>`;
  }
  function expectedCell(f) {
    if (!hasExpected(f)) return '<div class="na-text">—</div>';
    const chg = Number(f.expectedRatioChangePct);
    const cls = chg > 0.15 ? 'bad' : chg < -0.15 ? 'good' : 'flat';
    const bigCls = chg > 0.5 ? 'bad' : chg < -0.5 ? 'good' : '';
    return `<div class="exp-wrap"><div class="exp-big ${bigCls}">${fmtRatio(f.expectedRatio)}</div><div class="exp-sub" title="三模型集成分布的 5% 截尾期望；负值表示预期比例下降（更划算）"><span>较当前</span><span class="exp-delta ${cls}">${fmtSigned(chg, 1)}</span></div></div>`;
  }
  function distCell(f) {
    if (!f?.available) return '<div class="na-text">—</div>';
    const p = f.probabilities;
    return `<div class="dist-wrap"><div class="stackbar" title="改善 ${fmtPct(p.improve, 1)} · 基本维持 ${fmtPct(p.flat, 1)} · 走弱 ${fmtPct(p.worse, 1)}"><i class="seg-improve" style="width:${(p.improve * 100).toFixed(1)}%"></i><i class="seg-flat" style="width:${(p.flat * 100).toFixed(1)}%"></i><i class="seg-worse" style="width:${(p.worse * 100).toFixed(1)}%"></i></div><div class="dist-legend"><span class="li-imp">改 <b>${fmtPct(p.improve, 0)}</b></span><span class="li-flat">平 <b>${fmtPct(p.flat, 0)}</b></span><span class="li-worse">弱 <b>${fmtPct(p.worse, 0)}</b></span></div></div>`;
  }
  function rangeCell(f) {
    if (!f?.available) return '<div class="na-text">—</div>';
    const q = f.ratioQuantiles;
    const lo = Math.min(q.p10, q.p50), hi = Math.max(q.p90, q.p50);
    const pos = clamp(((f.thresholds.ratio0 - lo) / Math.max(1e-9, hi - lo)) * 100, 0, 100);
    const s = stabilityOf(f);
    const band = isNum(f.ratioBand80RelPct) ? Number(f.ratioBand80RelPct) : ((q.p90 - q.p10) / Math.max(1e-9, f.thresholds.ratio0)) * 100;
    const stab = isNum(s.flat)
      ? `<div class="stability-row"><span class="stability-tag ${s.key}" title="基本维持概率（比例落在 ±${Number(f.tolerancePct ?? 0)}% 内）；稳定 ≥30%，中等 18–30%，波动大 <18%">${s.label} <span class="b">${fmtPct(s.flat, 0)}</span></span><span class="stability-band" title="80% 区间相对宽度：(P90−P10) ÷ 当前比例，越小越集中">带宽 ${band.toFixed(0)}%</span></div>`
      : '';
    return `<div class="range-wrap"><div class="range-nums">${fmtRatio(q.p10)} <span>–</span> ${fmtRatio(q.p90)}</div><div class="range-bar" title="P10–P90；圆点=当前比例 ${fmtRatio(f.thresholds.ratio0)}"><span class="range-marker" style="left:${pos.toFixed(1)}%"></span></div>${stab}</div>`;
  }
  function dirCell(f) {
    if (!f?.available) return '<div class="na-text">—</div>';
    const ic = f.direction === 'down' ? 'arrow-down' : f.direction === 'up' ? 'arrow-up' : 'arrow-right';
    const short = f.direction === 'down' ? '倾向下降' : f.direction === 'up' ? '倾向上升' : '震荡';
    return `<span class="dir-pill dir-${f.direction}">${icon(ic)}${short}</span><div class="dir-sub">${f.direction === 'down' ? '更划算' : f.direction === 'up' ? '成本变贵' : '方向不明朗'}</div>`;
  }
  function confCell(f) {
    const c = f?.evidence?.confidence || 'na';
    const bt = f?.itemBacktest;
    const title = bt ? `本标的回测 ${bt.nPairs} 对 · Brier ${bt.brier.toFixed(3)} · 命中率 ${(bt.accuracy * 100).toFixed(0)}%` : '置信度依据样本量、回测技能与数据质量综合评定';
    const label = f?.available ? confidenceLabel[c] || '—' : '不足';
    return `<span class="conf ${c}" title="${esc(title)}"><span class="conf-bars"><i></i><i></i><i></i><i></i></span>${label}</span>`;
  }
  function rowHtml(it, idx) {
    const f = it.forecast;
    const flags = f?.flags || [];
    const tagHtml = flags.length
      ? flags.slice(0, 2).map((x) => `<span class="${severityFlags.has(x) ? 'tag-bad' : 'tag-risk'}">${esc(x)}</span>`).join(`<span class="sep">/</span>`)
      : '<span>暂无显著风险标签</span>';
    const watched = state.watch.has(Number(it.itemId));
    const compared = state.compare.includes(Number(it.itemId));
    const platClass = it.buyPlatform === 'BUFF' ? 'buff' : 'yyyp';
    const platLabel = it.buyPlatform === 'BUFF' ? 'BUFF' : '悠悠';
    const exitLabel = (f?.exitKey || it.exitKey) === 'buy_price' ? '丢求购' : '挂底价';
    const name = it.name || it.marketHashName || `#${it.itemId}`;
    return `<tr data-id="${Number(it.itemId)}" class="${f?.available ? '' : 'is-na'}">
      <td class="col-item-cell"><div class="col-item"><span class="rank">${String(idx + 1).padStart(2, '0')}</span>${thumbHtml(it)}<div class="item-main"><div class="item-name" title="${esc(name)}">${esc(name)}</div><div class="item-sub"><span>${platLabel} 买入</span><span class="sep">·</span>${tagHtml}</div></div></div></td>
      <td class="col-ratio" data-label="当前比例"><div class="ratio-big">${fmtRatio(it.ratio)}</div><div class="cell-sub">越低越划算</div></td>
      <td class="col-expected" data-label="7 天预期比例">${expectedCell(f)}</td>
      <td class="col-price" data-label="平台买入 → Steam 出手"><div class="price-line"><span class="plat-badge ${platClass}">${platLabel}</span><span>${fmtPrice(it.buyPrice)}</span><span class="arrow">→</span><span>${fmtPrice(it.exitPrice)}</span></div><div class="cell-sub">Steam ${exitLabel} · 到手 ${fmtMoney(it.netSteam)}</div></td>
      <td class="col-turnover" data-label="日成交"><div class="turnover num">${fmtInt(it.turnoverNumber)}</div><div class="cell-sub">件 / 日</div></td>
      <td class="col-stay" data-label="维持或更好">${stayCell(f)}</td>
      <td class="col-dist" data-label="改善 / 维持 / 走弱">${distCell(f)}</td>
      <td class="col-range" data-label="比例区间 / 稳定度">${rangeCell(f)}</td>
      <td class="col-dir" data-label="方向">${dirCell(f)}</td>
      <td class="col-conf" data-label="置信度">${confCell(f)}</td>
      <td class="col-actions"><div class="row-actions"><button type="button" class="compare-btn ${compared ? 'is-selected' : ''}" data-compare="${Number(it.itemId)}" aria-label="${compared ? '取消对比' : '加入对比'}" title="${compared ? '取消对比' : '加入对比'}">${icon('compare')}</button><button type="button" class="star-btn ${watched ? 'is-watched' : ''}" data-star="${Number(it.itemId)}" aria-label="${watched ? '移出自选' : '加入自选'}" title="${watched ? '移出自选' : '加入自选'}">${icon('star')}</button></div></td>
    </tr>`;
  }

  function renderRiskFilterBar() {
    const bar = $('#riskFilterBar'); if (!bar) return;
    bar.hidden = state.items.length === 0;
    const wide = state.items.filter((it) => (it.forecast?.flags || []).includes(WIDE_SPREAD_FLAG)).length;
    const vol = state.items.filter((it) => (it.forecast?.flags || []).includes(HIGH_VOL_FLAG)).length;
    const wideEl = $('#cntWideSpread'), volEl = $('#cntHighVolatility');
    if (wideEl) wideEl.textContent = String(wide);
    if (volEl) volEl.textContent = String(vol);
    const wideCb = $('#excludeWideSpread'), volCb = $('#excludeHighVolatility');
    if (wideCb) wideCb.checked = !!state.filters.excludeWideSpread;
    if (volCb) volCb.checked = !!state.filters.excludeHighVolatility;
    const base = baseFilteredItems();
    const riskHidden = state.items.length - state.items.filter((it) => !isRiskExcluded(it)).length;
    const active = state.filters.excludeWideSpread || state.filters.excludeHighVolatility;
    const reset = $('#riskFilterReset'); if (reset) reset.hidden = !active;
    const result = $('#riskFilterResult');
    if (result) result.innerHTML = `${active ? `风险排除 <b>${riskHidden}</b> 个 · ` : ''}当前显示 <b>${base.length}</b> / ${state.items.length} 个`;
  }
  function clearRiskFilters() {
    state.filters.excludeWideSpread = false;
    state.filters.excludeHighVolatility = false;
    applyRiskFilterChange();
  }
  function applyRiskFilterChange() {
    saveRiskFilters();
    const visibleIds = new Set(baseFilteredItems().map((it) => Number(it.itemId)));
    state.compare = state.compare.filter((id) => visibleIds.has(Number(id)));
    if (!$('#compareModal').hidden) $('#compareModal').hidden = true;
    renderStats(); renderTable(); renderDecisionPanel();
    if (!isModalOpen() && !$('#drawer').classList.contains('open')) document.body.classList.remove('no-scroll');
  }

  function renderTable() {
    const all = state.items;
    const base = baseFilteredItems();
    const visible = filteredItems();
    renderRiskFilterBar();
    $('#countAll').textContent = String(base.length);
    $('#countPicks').textContent = String(base.filter(isPick).length);
    $('#countWatch').textContent = String(base.filter((it) => state.watch.has(Number(it.itemId))).length);
    $$('.tab').forEach((btn) => { const on = btn.dataset.tab === state.filters.tab; btn.classList.toggle('active', on); btn.setAttribute('aria-selected', on ? 'true' : 'false'); });
    const tbody = $('#itemsBody'), table = $('#itemsTable'), scroll = $('.table-scroll'), empty = $('#tableEmpty');
    if (!all.length) {
      table.style.display = 'none'; scroll.style.display = 'none'; empty.hidden = false;
      empty.innerHTML = `<div class="empty-ico">${icon('spark')}</div><h3>还没有同步记录</h3><p>点击“立即同步”，通过 CSQAQ 官方 API 读取挂刀榜与三年日线。官方限速 1 次/秒，首次全量拉取 Top 50 约 2–6 分钟；之后日线命中缓存，仅需数秒。同步完成后这里会列出每个饰品的当前比例、冷却期概率区间与方向判断。</p><button type="button" class="btn primary" id="emptySyncBtn">${icon('refresh')}立即同步</button>`;
      $('#tableFootText').textContent = '尚未同步';
      $('#emptySyncBtn')?.addEventListener('click', () => triggerSync());
      updateCompareUI();
      return;
    }
    table.style.display = ''; scroll.style.display = '';
    if (!visible.length) {
      tbody.innerHTML = ''; empty.hidden = false;
      if (!base.length && all.length) {
        empty.innerHTML = `<div class="empty-ico">${icon('info')}</div><h3>风险筛选后没有剩余标的</h3><p>当前勾选的“排除 Steam价差大 / 波动极高”把本次 ${all.length} 个标的全部隐藏了。取消一个或两个排除条件，即可重新看到机会与决策散点图。</p><button type="button" class="btn ghost" data-clear-risk-filters>清除风险筛选</button>`;
      } else if (state.filters.tab === 'watch') {
        empty.innerHTML = `<div class="empty-ico">${icon('star')}</div><h3>还没有自选标的</h3><p>在表格右侧点击星标，把关注的饰品加入自选。每次同步后仍然保留，方便持续跟踪它的比例变化。</p><button type="button" class="btn ghost" data-goto-tab="all">浏览全部机会</button>`;
      } else if (state.filters.tab === 'picks') {
        empty.innerHTML = `<div class="empty-ico">${icon('spark')}</div><h3>本次暂无“优选信号”</h3><p>“优选信号”要求：维持或更好 ≥ 50%、走弱 ≤ 50%、置信度不为低，且日成交不偏薄。本次榜单里没有同时满足的标的，可以切回“全部机会”查看完整概率分布。</p><button type="button" class="btn ghost" data-goto-tab="all">查看全部机会</button>`;
      } else {
        empty.innerHTML = `<div class="empty-ico">${icon('search')}</div><h3>没有找到匹配“${esc(state.filters.search)}”的标的</h3><p>换一个更短的关键词，或者清空搜索框查看全部机会。</p><button type="button" class="btn ghost" data-clear-search>清空搜索</button>`;
      }
    } else { empty.hidden = true; tbody.innerHTML = visible.map(rowHtml).join(''); }
    const sortLabel = { stay_desc: '维持或更好从高到低', expected_asc: '7天预期比例从低到高', stable_desc: '稳定度从高到低', improve_desc: '改善概率从高到低', ratio_asc: '当前比例从低到高', range_asc: '80%区间相对宽度从窄到宽', turnover_desc: '日成交从高到低', confidence_desc: '置信度优先' }[state.filters.sort];
    const riskHidden = all.length - base.length;
    $('#tableFootText').textContent = `展示 ${visible.length} / ${base.length} 个标的${riskHidden > 0 ? ` · ${STATIC_MODE ? '筛选/TopN' : '风险筛选'}隐藏 ${riskHidden} 个` : ''} · 排序：${sortLabel} · 快照 ${state.activeRun?.finishedAt ? fmtDateTime(state.activeRun.finishedAt) : '—'}`;
    updateCompareUI();
  }

  function handleStar(id) {
    id = Number(id);
    if (state.watch.has(id)) state.watch.delete(id); else state.watch.add(id);
    saveWatch();
    $$(`[data-star="${id}"]`).forEach((b) => { const on = state.watch.has(id); b.classList.toggle('is-watched', on); b.setAttribute('aria-label', on ? '移出自选' : '加入自选'); b.title = on ? '移出自选' : '加入自选'; });
    if (state.selectedId === id) { const b = $('#detailStarBtn'); if (b) { const on = state.watch.has(id); b.classList.toggle('is-watched', on); b.innerHTML = `${icon('star')}<span>${on ? '已自选' : '加自选'}</span>`; } }
    renderTable();
  }

  // ------------------------------------------------------------------ compare
  function itemName(it) { return it?.name || it?.marketHashName || `#${it?.itemId}`; }
  function shortName(name, max = 24) { const s = String(name ?? ''); return s.length > max ? `${s.slice(0, max)}…` : s; }

  function updateCompareUI() {
    const items = state.compare.map((id) => state.items.find((it) => Number(it.itemId) === Number(id))).filter(Boolean);
    if (items.length !== state.compare.length) state.compare = items.map((it) => Number(it.itemId));
    $$('[data-compare]').forEach((btn) => {
      const on = state.compare.includes(Number(btn.dataset.compare));
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-label', on ? '取消对比' : '加入对比');
      btn.title = on ? '取消对比' : '加入对比';
    });
    const detailBtn = $('#detailCompareBtn');
    if (detailBtn && state.selectedId != null) {
      const on = state.compare.includes(Number(state.selectedId));
      detailBtn.classList.toggle('is-compare-selected', on);
      detailBtn.innerHTML = `${icon('compare')}<span>${on ? '已加入对比' : '加入对比'}</span>`;
    }
    const bar = $('#compareBar');
    if (bar) bar.hidden = items.length === 0;
    document.body.classList.toggle('has-compare-bar', items.length > 0 && !isModalOpen());
    const box = $('#compareBarItems');
    if (box) box.innerHTML = items.map((it) => `<span class="compare-chip" title="${esc(itemName(it))}">${esc(shortName(itemName(it), 16))}<button type="button" data-compare-remove="${Number(it.itemId)}" aria-label="移除对比标的">${icon('close')}</button></span>`).join('');
    const openBtn = $('#compareOpenBtn');
    if (openBtn) {
      openBtn.disabled = items.length < 2;
      openBtn.textContent = items.length < 2 ? `再选 1 个（${items.length}/2）` : '开始对比';
    }
    if (items.length !== 2 && !$('#compareModal').hidden) closeCompareModal();
  }

  function toggleCompare(id) {
    id = Number(id);
    const idx = state.compare.indexOf(id);
    if (idx >= 0) state.compare.splice(idx, 1);
    else if (state.compare.length >= 2) { showToast('最多同时对比 2 个标的，请先取消一个。', 'info', 3000); return; }
    else state.compare.push(id);
    updateCompareUI();
    if (state.compare.length === 2 && $('#compareModal').hidden) openCompareModal();
  }

  function clearCompare() {
    state.compare = [];
    if (!$('#compareModal').hidden) closeCompareModal();
    updateCompareUI();
  }

  function closeCompareModal() {
    $('#compareModal').hidden = true;
    updateCompareUI();
    if (!isModalOpen() && !$('#drawer').classList.contains('open')) document.body.classList.remove('no-scroll');
  }

  function compareVerdict(a, b) {
    const fa = a.forecast, fb = b.forecast;
    const expA = Number(fa.expectedRatio), expB = Number(fb.expectedRatio);
    const expWinner = Math.abs(expA - expB) > Math.max(0.0005, 0.002 * Math.min(expA, expB)) ? (expA < expB ? a : b) : null;
    const flatA = Number(fa.probabilities.flat), flatB = Number(fb.probabilities.flat);
    const stabWinner = Math.abs(flatA - flatB) > 0.01 ? (flatA > flatB ? a : b) : null;
    const labelOf = (it) => (Number(it.itemId) === Number(a.itemId) ? 'A' : 'B');
    const nameOf = (it) => `${labelOf(it)}（${esc(shortName(itemName(it), 15))}）`;
    const expLine = `7 天预期比例：${nameOf(a)} <b>${fmtRatio(fa.expectedRatio)}</b>（${fmtSigned(fa.expectedRatioChangePct, 1)}） vs ${nameOf(b)} <b>${fmtRatio(fb.expectedRatio)}</b>（${fmtSigned(fb.expectedRatioChangePct, 1)}）；基本维持概率：A <b>${fmtPct(flatA, 0)}</b> vs B <b>${fmtPct(flatB, 0)}</b>。`;
    if (expWinner && stabWinner && Number(expWinner.itemId) === Number(stabWinner.itemId)) {
      const w = labelOf(expWinner), wn = nameOf(expWinner);
      return {
        title: `${w} 同时占优：预期更低，也更稳`,
        text: `${expLine}<br>按当前模型，<b>${wn}</b> 的 7 天预期比例更低（平均更划算），同时基本维持概率更高（更稳）；在当前这两个选择里，它既占优预期也占优稳定度。`,
      };
    }
    if (expWinner && stabWinner) {
      const ew = labelOf(expWinner), sw = labelOf(stabWinner);
      return {
        title: `取舍：${ew} 预期更优，${sw} 更稳`,
        text: `${expLine}<br>如果更看重“七天后大概能换到多少余额”，选 <b>${ew}</b>（预期比例更低）；如果更怕比例大幅走坏、想少操心，选 <b>${sw}</b>（基本维持概率更高）。可再对比下方的 P90 比例与走弱概率。`,
      };
    }
    return {
      title: '两者在预期与稳定度上接近',
      text: `${expLine}<br>没有一方同时在预期与稳定度上明显占优，请结合下方 P90 比例、走弱概率、置信度与风险标签综合判断。`,
    };
  }

  function openCompareModal() {
    const items = state.compare.map((id) => state.items.find((it) => Number(it.itemId) === Number(id))).filter((it) => it && hasExpected(it.forecast));
    if (items.length !== 2) { showToast('请选择两个有 7 天预期比例的标的再开始对比。', 'info', 3000); return; }
    const [a, b] = items;
    const fa = a.forecast, fb = b.forecast;
    const sa = stabilityOf(fa), sb = stabilityOf(fb);
    const rows = [
      { label: '当前挂刀比例', get: (it) => it.ratio, fmt: fmtRatio, better: 'lower' },
      { label: '7 天预期比例（截尾 5% 均值）', get: (it) => it.forecast.expectedRatio, fmt: fmtRatio, better: 'lower', emphasize: true },
      { label: '预期变化 vs 当前', get: (it) => it.forecast.expectedRatioChangePct, fmt: (v) => fmtSigned(v, 1), better: 'lower' },
      { label: '基本维持概率（稳定度）', get: (it) => it.forecast.probabilities.flat, fmt: (v) => fmtPct(v, 0), better: 'higher', winLabel: '更稳', badge: (it) => { const s = stabilityOf(it.forecast); return `<span class="stability-tag ${s.key}">${s.label}</span>`; } },
      { label: '80% 区间（P10 – P90）', get: (it) => ({ p10: it.forecast.ratioQuantiles.p10, p90: it.forecast.ratioQuantiles.p90 }), fmt: (v) => `${fmtRatio(v.p10)} – ${fmtRatio(v.p90)}`, noCompare: true },
      { label: 'P90 比例（偏悲观情形）', get: (it) => it.forecast.ratioQuantiles.p90, fmt: fmtRatio, better: 'lower' },
      { label: '维持或更好概率', get: (it) => it.forecast.probabilities.stayOrBetter, fmt: (v) => fmtPct(v, 0), better: 'higher' },
      { label: '走弱概率（比例上升）', get: (it) => it.forecast.probabilities.worse, fmt: (v) => fmtPct(v, 0), better: 'lower' },
      { label: '方向 / 置信度', get: (it) => `${it.forecast.directionLabel.replace(' · ', ' · ')} / ${confidenceLabel[it.forecast.evidence?.confidence] || '不足'}`, fmt: (v) => esc(v), noCompare: true },
      { label: '风险标签', get: (it) => ((it.forecast.flags || []).length ? it.forecast.flags.join('、') : '无显著风险标签'), fmt: (v) => esc(v), noCompare: true },
    ];
    const gridRows = rows.map((row) => {
      const cell = (it, other, side) => {
        const val = row.get(it);
        if (typeof val === 'string') return `<div class="compare-cell"><span class="compare-val" style="font-family:var(--font-sans);font-weight:500;font-size:11.5px">${val}</span></div>`;
        let win = false;
        if (!row.noCompare && row.better) {
          const v = Number(val), o = Number(row.get(other));
          if (Number.isFinite(v) && Number.isFinite(o)) win = row.better === 'higher' ? v > o + 1e-9 : v < o - 1e-9;
        }
        return `<div class="compare-cell"><span class="compare-val ${win ? 'best' : ''}">${row.fmt(val)}${row.badge ? row.badge(it) : ''}${win ? `<span class="win">${row.winLabel || '更优'}</span>` : ''}</span></div>`;
      };
      return `<div class="compare-row ${row.emphasize ? 'emph' : ''}"><div class="compare-cell">${esc(row.label)}</div>${cell(a, b, 'a')}${cell(b, a, 'b')}</div>`;
    }).join('');
    const verdict = compareVerdict(a, b);
    const card = (it, side) => {
      const f = it.forecast, s = stabilityOf(f); const chg = Number(f.expectedRatioChangePct);
      return `<div class="compare-card ${side === 'b' ? 'b' : 'a'}">${thumbHtml(it)}<div class="compare-card-main"><div class="compare-card-kicker">${side === 'b' ? '标的 B' : '标的 A'}</div><div class="compare-card-name" title="${esc(itemName(it))}">${esc(itemName(it))}</div><div class="compare-card-tags"><span class="flag neutral">当前 ${fmtRatio(it.ratio)}</span><span class="flag ${chg > 0.15 ? 'bad' : chg < -0.15 ? 'good' : 'neutral'}">预期 ${fmtRatio(f.expectedRatio)} · ${fmtSigned(chg, 1)}</span><span class="flag ${s.key === 'stable' ? 'good' : s.key === 'medium' ? 'warn' : 'bad'}">${s.label} ${fmtPct(s.flat, 0)}</span></div></div></div>`;
    };
    $('#compareBody').innerHTML = `<div class="compare-head-grid">${card(a, 'a')}${card(b, 'b')}</div>
      <div class="compare-verdict"><div class="compare-verdict-label">MODEL VERDICT · 对比结论</div><h3>${verdict.title}</h3><p>${verdict.text}</p></div>
      <div class="compare-table"><div class="compare-row head"><div class="compare-cell">指标</div><div class="compare-cell">A · ${esc(shortName(itemName(a), 18))}</div><div class="compare-cell">B · ${esc(shortName(itemName(b), 18))}</div></div>${gridRows}</div>
      <div class="compare-footnote">7 天预期比例 = 三模型集成分布的 5% 截尾期望（越低越划算）；稳定度按基本维持概率分档（≥30% 稳定、18%–30% 中等、&lt;18% 波动大）；P90 为偏悲观情形的比例上界。以上为统计估计，不保证成交或收益。</div>`;
    $('#compareModal').hidden = false;
    document.body.classList.add('no-scroll');
    updateCompareUI();
  }

  // ------------------------------------------------------------------ decision view (current ratio vs expected ratio)
  function disposeDecisionChart() {
    try { state.decisionChart?.dispose(); } catch { /* ignore */ }
    state.decisionChart = null;
  }
  function decisionRows() {
    return baseFilteredItems().filter((it) => hasExpected(it.forecast)).map((it) => ({ it, f: it.forecast }));
  }
  function renderDecisionSideLists(rows) {
    const bestExpected = [...rows].sort((a, b) => a.f.expectedRatio - b.f.expectedRatio || a.it.ratio - b.it.ratio).slice(0, 4);
    const bestStable = [...rows].sort((a, b) => b.f.probabilities.flat - a.f.probabilities.flat || a.f.expectedRatio - b.f.expectedRatio).slice(0, 4);
    const itemBtn = (x, idx, kind) => {
      const s = stabilityOf(x.f); const chg = Number(x.f.expectedRatioChangePct);
      const cls = chg > 0.15 ? 'bad' : chg < -0.15 ? 'good' : 'flat';
      const badge = kind === 'stable' ? `${s.short} ${fmtPct(s.flat, 0)}` : s.label;
      return `<button type="button" class="decision-item" data-decision-id="${Number(x.it.itemId)}" title="${esc(itemName(x.it))} · 点击查看详情"><span class="decision-item-rank">${idx + 1}</span><span class="decision-item-main"><span class="decision-item-name">${esc(itemName(x.it))}</span><span class="decision-item-meta">当前 <b>${fmtRatio(x.it.ratio)}</b> → 预期 <b>${fmtRatio(x.f.expectedRatio)}</b> <span class="exp-delta ${cls}">${fmtSigned(chg, 1)}</span></span></span><span class="decision-item-badge ${s.key}">${badge}</span></button>`;
    };
    $('#decisionBestExpected').innerHTML = bestExpected.map((x, i) => itemBtn(x, i, 'expected')).join('') || '<div class="small-note">暂无带预期比例的数据</div>';
    $('#decisionBestStable').innerHTML = bestStable.map((x, i) => itemBtn(x, i, 'stable')).join('') || '<div class="small-note">暂无带预期比例的数据</div>';
  }
  function renderDecisionChart(rows) {
    disposeDecisionChart();
    const empty = $('#decisionChartEmpty'); const el = $('#decisionChart');
    if (!el) return;
    if (!rows.length || !window.echarts) { if (empty) empty.hidden = false; return; }
    if (empty) empty.hidden = true;
    const c = chartTheme();
    const colorMap = { stable: c.good, medium: c.accent, volatile: c.bad };
    const allVals = rows.flatMap(({ it, f }) => [Number(it.ratio), Number(f.expectedRatio)]).filter(Number.isFinite);
    if (!allVals.length) { if (empty) empty.hidden = false; return; }
    let lo = Math.min(...allVals), hi = Math.max(...allVals);
    const pad = Math.max((hi - lo) * 0.08, 0.012);
    lo = Math.max(0, lo - pad); hi = hi + pad;
    const data = rows.map(({ it, f }) => {
      const s = stabilityOf(f); const p = f.probabilities;
      return {
        name: itemName(it),
        value: [Number(it.ratio), Number(f.expectedRatio), Number(it.itemId), s.key, Number(f.expectedRatioChangePct), Number(p.flat), Number(p.stayOrBetter), Number(p.worse)],
        symbolSize: s.key === 'stable' ? 14 : s.key === 'medium' ? 12 : 11,
        itemStyle: { color: colorMap[s.key] || c.accent, borderColor: c.panel, borderWidth: 1.5, opacity: 0.9 },
      };
    });
    const option = {
      animationDuration: 500,
      grid: { left: 10, right: 18, top: 34, bottom: 24, containLabel: true },
      tooltip: {
        trigger: 'item', confine: true, backgroundColor: c.panel, borderColor: c.lineStrong, borderWidth: 1, padding: [10, 12],
        textStyle: { color: c.text, fontSize: 12 }, extraCssText: 'border-radius:10px;box-shadow:0 12px 34px rgba(0,0,0,.35);',
        formatter: (p) => {
          const v = p.value || []; const key = v[3]; const sName = STABILITY_LABEL[key] || key;
          return `<div style="min-width:220px"><div style="font-weight:650;margin-bottom:6px">${esc(p.name)}</div><div style="display:flex;justify-content:space-between;gap:18px;color:${c.muted}"><span>当前比例</span><b style="color:${c.text};font-family:var(--font-num)">${fmtRatio(v[0])}</b></div><div style="display:flex;justify-content:space-between;gap:18px;color:${c.muted}"><span>7 天预期比例</span><b style="color:${c.text};font-family:var(--font-num)">${fmtRatio(v[1])}（${fmtSigned(v[4], 1)}）</b></div><div style="display:flex;justify-content:space-between;gap:18px;color:${c.muted}"><span>稳定度</span><b style="color:${colorMap[key] || c.text};font-family:var(--font-num)">${sName} · 基本维持 ${fmtPct(v[5], 0)}</b></div><div style="display:flex;justify-content:space-between;gap:18px;color:${c.muted}"><span>维持或更好 / 走弱</span><b style="color:${c.text};font-family:var(--font-num)">${fmtPct(v[6], 0)} / ${fmtPct(v[7], 0)}</b></div><div style="margin-top:6px;color:${c.faint};font-size:10.5px">点击圆点打开详情；在详情或表格中可加入对比</div></div>`;
        },
      },
      xAxis: {
        type: 'value', min: lo, max: hi, name: '当前比例 →', nameLocation: 'middle', nameGap: 30, nameTextStyle: { color: c.muted, fontSize: 11 },
        axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, axisLabel: { color: c.muted, fontSize: 10.5, formatter: (v) => fmtRatio(v) },
        splitLine: { lineStyle: { color: c.line, type: 'dashed' } },
      },
      yAxis: {
        type: 'value', min: lo, max: hi, name: '7 天预期比例 ↑', nameTextStyle: { color: c.muted, fontSize: 11, padding: [0, 0, 8, 0] },
        axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: c.muted, fontSize: 10.5, formatter: (v) => fmtRatio(v) },
        splitLine: { lineStyle: { color: c.line, type: 'dashed' } },
      },
      series: [
        { type: 'line', data: [[lo, lo], [hi, hi]], showSymbol: false, silent: true, symbol: 'none', lineStyle: { color: c.lineStrong, width: 1.2, type: 'dashed' }, tooltip: { show: false }, z: 1 },
        { type: 'scatter', data, z: 3, cursor: 'pointer', emphasis: { scale: 1.35, itemStyle: { shadowBlur: 12, shadowColor: 'rgba(0,0,0,0.35)' } } },
      ],
    };
    try {
      state.decisionChart = echarts.init(el, null, { renderer: 'canvas' });
      state.decisionChart.setOption(option);
      state.decisionChart.on('click', (p) => { const id = p?.data?.value?.[2]; if (id) openDrawer(Number(id)); });
    } catch (e) { console.warn('decision chart init failed', e); if (empty) empty.hidden = false; }
  }
  function renderDecisionPanel() {
    const rows = decisionRows();
    const empty = $('#decisionChartEmpty');
    if (empty) empty.textContent = state.items.length ? '当前风险筛选下没有可用的预测标的。取消勾选“排除”筛选，或点击表格上方的“清除筛选”。' : '同步数据后，这里会显示每个标的的“当前比例 → 7 天预期比例”分布。';
    renderDecisionSideLists(rows);
    renderDecisionChart(rows);
  }

  // ------------------------------------------------------------------ details
  function openDrawer(id) {
    state.selectedId = Number(id); state.detail = null; state.detailPeriod = 365;
    $('#drawer').classList.add('open'); $('#drawer').setAttribute('aria-hidden', 'false');
    $('#drawerBackdrop').classList.add('open'); document.body.classList.add('no-scroll');
    $('#drawerTitle').textContent = '加载中…';
    $('#drawerBody').innerHTML = `<div class="detail-loading"><div class="skeleton" style="height:80px"></div><div class="skeleton" style="height:64px"></div><div class="skeleton" style="height:190px"></div><div class="skeleton" style="height:280px"></div><div class="skeleton" style="height:160px"></div></div>`;
    loadDetail(state.selectedId);
  }
  async function loadDetail(id) {
    try {
      const detail = await api(`/api/items/${id}`);
      if (state.selectedId !== id) return;
      state.detail = detail; state.detailPeriod = 365;
      renderDetail();
    } catch (e) {
      if (state.selectedId !== id) return;
      $('#drawerBody').innerHTML = `<div class="unavailable-box"><h3>详情加载失败</h3><p>${esc(e.message)}</p><button type="button" class="btn ghost" id="detailRetryBtn" style="margin-top:10px">重新加载</button></div>`;
      $('#detailRetryBtn')?.addEventListener('click', () => { $('#drawerBody').innerHTML = '<div class="detail-loading"><div class="skeleton" style="height:180px"></div></div>'; loadDetail(id); });
    }
  }
  function closeDrawer() {
    state.selectedId = null; state.detail = null;
    $('#drawer').classList.remove('open'); $('#drawer').setAttribute('aria-hidden', 'true');
    $('#drawerBackdrop').classList.remove('open');
    if (!isModalOpen()) document.body.classList.remove('no-scroll');
    disposeCharts();
  }
  async function reloadDetailIfOpen() {
    if (!state.selectedId || !$('#drawer').classList.contains('open')) return;
    try { const detail = await api(`/api/items/${state.selectedId}`); if (state.selectedId !== detail.item.itemId) return; state.detail = detail; renderDetail(); } catch { /* keep the old detail visible */ }
  }
  function isModalOpen() { return !$('#settingsModal').hidden || !$('#methodModal').hidden || !$('#compareModal').hidden; }

  function chartCallout(title, value, cls = '') { return `<div class="fact"><span class="fact-label">${title}</span><span class="fact-value ${cls}">${value}</span></div>`; }

  function forecastHeroHtml(it, f, cfg) {
    const p = f.probabilities;
    const stay = p.stayOrBetter;
    const cls = stay >= 0.65 ? 'good' : stay >= 0.5 ? 'mid' : 'bad';
    const dirIc = f.direction === 'down' ? 'arrow-down' : f.direction === 'up' ? 'arrow-up' : 'arrow-right';
    const dirText = f.direction === 'down' ? '比例倾向下降 · 更划算' : f.direction === 'up' ? '比例倾向上升 · 成本变贵' : '区间震荡 · 方向不明朗';
    const chg = f.medianRatioChangePct;
    const chgCls = chg > 0.05 ? 'bad' : chg < -0.05 ? 'good' : 'flat';
    const tol = Number(f.tolerancePct ?? 0);
    const H = f.horizonDays;
    const s = stabilityOf(f);
    const expChg = hasExpected(f) ? Number(f.expectedRatioChangePct) : null;
    const expCls = expChg == null ? 'flat' : expChg > 0.15 ? 'bad' : expChg < -0.15 ? 'good' : 'flat';
    const stabCls = s.key === 'stable' ? 'good' : s.key === 'medium' ? 'flat' : 'bad';
    return `<div class="forecast-hero">
      <div class="donut" style="--p-improve:${(p.improve * 100).toFixed(1)}%;--p-flat:${((p.improve + p.flat) * 100).toFixed(1)}%" role="img" aria-label="改善 ${fmtPct(p.improve)}，基本维持 ${fmtPct(p.flat)}，走弱 ${fmtPct(p.worse)}">
        <div class="donut-inner"><div class="donut-num ${cls}">${fmtPct(stay, 0)}</div><div class="donut-label">维持或更好</div><div class="donut-sub">含 ±${tol}% 容忍带</div></div>
      </div>
      <div class="forecast-main">
        <div class="forecast-head"><span class="dir-pill dir-${f.direction}">${icon(dirIc)}${dirText}</span><span class="flag neutral">冷却 ${H} 天</span></div>
        <p class="forecast-desc">当前比例 <b>${fmtRatio(f.thresholds.ratio0)}</b> → 模型 <b>${H} 天预期比例 ${hasExpected(f) ? fmtRatio(f.expectedRatio) : '—'}</b>（较当前 <span class="txt-${expCls === 'flat' ? 'flat' : expCls}">${fmtSigned(expChg, 1)}</span>）。到期持仓比例 ≤ <b>${fmtRatio(f.thresholds.keepRatio)}</b> 的概率 <b>${fmtPct(stay, 0)}</b>（含 ±${tol}% 容忍带）。${f.direction === 'up' ? '模型更担心到期时 Steam 价格回落，导致比例上升、换到的余额变少。' : f.direction === 'down' ? '模型更倾向于到期时 Steam 价格走高，比例下降、同样成本换到更多余额。' : '单一最可能的结果落在基本维持区间，或改善/走弱势均力敌，方向性不强。'}</p>
        <div class="breakdown"><div class="breakdown-labels"><span class="bl-imp">改善 ↓ <b>${fmtPct(p.improve, 1)}</b></span><span class="bl-flat">基本维持 <b>${fmtPct(p.flat, 1)}</b></span><span class="bl-worse">走弱 ↑ <b>${fmtPct(p.worse, 1)}</b></span></div><div class="stackbar"><i class="seg-improve" style="width:${(p.improve * 100).toFixed(1)}%"></i><i class="seg-flat" style="width:${(p.flat * 100).toFixed(1)}%"></i><i class="seg-worse" style="width:${(p.worse * 100).toFixed(1)}%"></i></div></div>
        <div class="forecast-facts four">${chartCallout(`${H}天预期比例`, hasExpected(f) ? fmtRatio(f.expectedRatio) : '—', expCls)}${chartCallout('较当前', fmtSigned(expChg, 1), expCls)}${chartCallout('80% 区间', `${fmtRatio(f.ratioQuantiles.p10)} – ${fmtRatio(f.ratioQuantiles.p90)}`)}${chartCallout('稳定度', `${s.label} ${fmtPct(s.flat, 0)}`, stabCls)}</div>
      </div>
    </div>`;
  }

  function outcomeScaleHtml(f) {
    const R0 = f.thresholds.ratio0;
    const q = f.ratioQuantiles;
    const lo0 = Math.min(q.p10, q.p50, q.p90, R0, f.thresholds.improveRatio);
    const hi0 = Math.max(q.p90, q.p50, q.p10, R0, f.thresholds.keepRatio);
    const pad = Math.max((hi0 - lo0) * 0.08, 0.006);
    const lo = Math.max(0, lo0 - pad), hi = hi0 + pad;
    const pos = (v) => `${clamp(((Number(v) - lo) / (hi - lo)) * 100, 0, 100).toFixed(2)}%`;
    const zImp = pos(f.thresholds.improveRatio), zKeep = pos(f.thresholds.keepRatio);
    return `<div class="outcome-scale"><div class="scale-head"><b>比例结果标尺</b><span>越靠左越划算 · 彩色区域为三种结果分区</span></div>
      <div class="scale-track">
        <div class="scale-zone zone-improve" style="left:0;width:${zImp}"></div><div class="scale-zone zone-flat" style="left:${zImp};width:calc(${zKeep} - ${zImp})"></div><div class="scale-zone zone-worse" style="left:${zKeep};right:0"></div>
        <span class="scale-mark is-current" style="left:${pos(R0)}" title="当前比例 ${fmtRatio(R0)}"></span>
        <span class="scale-mark" style="left:${pos(q.p10)}" title="P10 ${fmtRatio(q.p10)}"></span>
        <span class="scale-mark is-median" style="left:${pos(q.p50)}" title="P50 ${fmtRatio(q.p50)}"></span>
        <span class="scale-mark" style="left:${pos(q.p90)}" title="P90 ${fmtRatio(q.p90)}"></span>
      </div>
      <div class="scale-labels"><span>P10 ${fmtRatio(q.p10)}</span><span>当前 ${fmtRatio(R0)}</span><span>P90 ${fmtRatio(q.p90)}</span></div>
      <div class="scale-legend"><span><i class="lg-imp"></i>改善 ≤ ${fmtRatio(f.thresholds.improveRatio)}</span><span><i class="lg-flat"></i>基本维持</span><span><i class="lg-worse"></i>走弱 ≥ ${fmtRatio(f.thresholds.keepRatio)}</span><span><i class="lg-cur"></i>当前</span><span><i class="lg-med"></i>中位预测</span></div>
    </div>`;
  }

  function modelInsightsHtml(detail, f) {
    const models = (f.models || []).map((m) => {
      const raw = m.available && isNum(m.rawKeep) ? fmtPct(m.rawKeep, 1) : '—';
      return `<div class="model-row"><div class="model-name">${esc(m.name)}<em>校准前 P(维持或更好)</em></div><div class="model-prob">${raw}</div><div class="model-note"><span>${esc(m.note || '')}</span><span class="model-weight">权重 ${(m.weight * 100).toFixed(0)}%</span></div></div>`;
    }).join('');
    const cal = f.calibration || { a: 0.85, b: 0, applied: false };
    const ib = f.itemBacktest;
    const g = detail.run?.stats?.backtest;
    const ibSkillCls = ib && ib.brierSkill > 0.02 ? 'good' : ib && ib.brierSkill < 0 ? 'bad' : '';
    return `<div class="detail-section"><div class="section-head"><h3>概率是怎么来的</h3><span class="mini-note">模型 radar-v1 · 本地计算</span></div>
      <div class="insight-grid">
        <div class="insight-card"><div class="insight-k">三模型集成 <span>原始概率 → 校准</span></div>${models}<div class="calib-line">Platt 校准：<b>a=${Number(cal.a ?? 0.85).toFixed(2)}</b>，<b>b=${Number(cal.b ?? 0).toFixed(2)}</b> ${cal.applied ? '（由本轮回测外样本拟合）' : '（回测对不足 60，使用固定温度 0.85）'} → 最终维持或更好 <b>${fmtPct(f.probabilities.stayOrBetter, 1)}</b>。</div></div>
        <div class="insight-card"><div class="insight-k">Walk-forward 回测 <span>仅外样本</span></div>
          <div class="metric-grid">${ib ? `<div class="metric-item"><div class="metric-val">${ib.nPairs}</div><div class="metric-label">本标的有效回测对</div></div><div class="metric-item"><div class="metric-val">${ib.brier.toFixed(3)}</div><div class="metric-label">Brier 分数（越低越好）</div></div><div class="metric-item"><div class="metric-val">${fmtPct(ib.accuracy, 0)}</div><div class="metric-label">方向命中率（50% 分界）</div></div><div class="metric-item"><div class="metric-val ${ibSkillCls}">${fmtPct(ib.brierSkill, 1)}</div><div class="metric-label">本标的 Brier 技能分</div></div>` : '<div class="metric-item" style="grid-column:1/-1"><div class="metric-val">样本不足</div><div class="metric-label">本标的可用回测对不足，请参考本轮全局回测</div></div>'}</div>
          <div class="small-note">${g ? `本轮全局：<b>${g.nPairs}</b> 对 · Brier <b>${g.brier.toFixed(3)}</b>（基准 ${g.brierBaseline.toFixed(3)}）· 技能分 <b>${fmtPct(g.brierSkill, 1)}</b> · 命中率 <b>${fmtPct(g.accuracy, 1)}</b> · 基准频率 <b>${fmtPct(g.baseRate, 1)}</b> · ECE <b>${fmtPct(g.ece, 1)}</b>。` : '本轮无全局回测数据。'}</div>
        </div>
      </div>
    </div>`;
  }

  function marketCardHtml(f) {
    const m = f.marketRatio;
    if (!m) return `<div class="evidence-box" style="margin-top:10px">${icon('info')}<div><b>新买口径参考</b>：历史对齐后的有效窗口不足 20 个，本次未计算“H 天后重新买入同款”的比例变化。</div></div>`;
    const stayCls = m.stayOrBetter >= 0.6 ? 'good' : m.stayOrBetter < 0.5 ? 'bad' : '';
    const ic = m.medianChangePct > 0.2 ? 'arrow-up' : m.medianChangePct < -0.2 ? 'arrow-down' : 'arrow-right';
    return `<div class="market-card"><div class="market-copy"><div class="market-kicker">ALTERNATIVE LENS · 新买口径 · 未校准</div><h4>如果 ${f.horizonDays} 天后才按当时价格重新买同款去挂刀？</h4><p>历史经验显示，新挂刀比例维持或更好约 <b>${fmtPct(m.stayOrBetter, 0)}</b>：改善 <b>${fmtPct(m.improve, 0)}</b> · 基本维持 <b>${fmtPct(m.flat, 0)}</b> · 走弱 <b>${fmtPct(m.worse, 0)}</b>；中位变化 <b class="${m.medianChangePct > 0 ? 'txt-bad' : m.medianChangePct < 0 ? 'txt-good' : ''}">${fmtSigned(m.medianChangePct, 1)}</b>（${m.nWindows} 个历史窗口，180 日半衰期）。它回答的是“到时候再买贵不贵”，不是你已经买入那笔的成本比例。</p><div class="market-bar"><i class="seg-improve" style="width:${(m.improve * 100).toFixed(1)}%"></i><i class="seg-flat" style="width:${(m.flat * 100).toFixed(1)}%"></i><i class="seg-worse" style="width:${(m.worse * 100).toFixed(1)}%"></i></div></div><div class="market-num"><strong class="${stayCls}">${fmtPct(m.stayOrBetter, 0)}</strong><span>维持或更好 · 历史经验</span></div></div>`;
  }

  function chartsSectionHtml(detail) {
    const aligned = detail.aligned || { timestamps: [] };
    if (!aligned.timestamps || aligned.timestamps.length < 2) {
      return `<div class="detail-section"><div class="section-head"><h3>历史走势</h3></div><div class="chart-card"><div class="chart-empty">该标的暂无足够的历史对齐数据（Steam 与平台价需至少各有 2 个有效点）</div></div></div>`;
    }
    return `<div class="detail-section"><div class="section-head"><h3>历史走势</h3><div class="seg-control" id="periodControl" role="group" aria-label="历史区间"><button type="button" data-days="90">90 天</button><button type="button" data-days="365" class="${state.detailPeriod === 365 ? 'active' : ''}">1 年</button><button type="button" data-days="1095" class="${state.detailPeriod === 1095 ? 'active' : ''}">3 年</button></div></div>
      <div class="chart-card"><div class="chart-caption"><span id="priceCaption">价格走势 · 人民币</span><span>日线 · 已对齐到 Steam 交易日</span></div><div id="priceChart" class="chart-lg"></div></div>
      <div class="chart-card"><div class="chart-caption"><span>历史挂刀比例</span><span>${detail.item.buyPlatform === 'BUFF' ? 'BUFF' : '悠悠有品'} 买入价 ÷ Steam 到手余额</span></div><div id="ratioChart" class="chart-sm"></div></div>
    </div>`;
  }

  function methodDetailsHtml(f) {
    return `<details class="method-details"><summary>口径、公式与局限</summary><div class="details-body">
      <b>持仓口径公式</b>：R<sub>t+H</sub> = B<sub>0</sub> ÷ (0.869 · S<sub>t+H</sub>)。概率 P(维持或更好) = P(R<sub>t+H</sub> ≤ R<sub>0</sub>(1+δ))，δ 为容忍带（本次 ±${f.tolerancePct}%）。<br>
      <b>${f.horizonDays ?? 7} 天预期比例</b>：完整三模型集成分布下 R<sub>H</sub> 的 5% 截尾期望（两侧各去 5% 概率权重；<code>E[R<sub>H</sub>|trim5%]</code>），越低越划算；较当前为负表示模型预期比例下降。<br>
      <b>稳定度</b>：按“基本维持”概率分档——比例落在当前 ±δ 内的概率 ≥30% 为稳定、18%–30% 为中等、&lt;18% 为波动大。<br>
      <b>模型</b>：面板 kNN 相似行情类比 + 自身 H 日收益的无条件历史分布 + 按波动率匹配的历史收益分布，加权后经 Walk-forward 外样本 Platt 校准。kNN 用 5 维形态：5/20 日动量、20 日波动、距 90 日高点回撤、相对平台折价的 60 日 z 分数。<br>
      <b>80% 区间</b>：校准后预测分布的 P10–P90；分位数只采用历史收益的两个分量，不使用按当前波动放大的 kNN 标准化分量，避免单日暴涨后外推失真。<br>
      <b>不包含</b>：成交概率与排队时间、求购深度不足造成的滑点、手续费政策变化、平台提现费、账号风控、极端事件。历史相似不代表未来重演；概率不是收益承诺。
    </div></details>`;
  }

  function renderDetail() {
    const d = state.detail; if (!d) return;
    const it = d.item, f = it.forecast, cfg = d.run?.config || {};
    const name = it.name || it.marketHashName || `#${it.itemId}`;
    $('#drawerTitle').textContent = name.length > 26 ? name.slice(0, 26) + '…' : name;
    const conf = f?.evidence?.confidence || 'na';
    const flags = f?.flags || [];
    const tags = [];
    tags.push(`<span class="flag ${conf === 'high' ? 'good' : conf === 'medium' ? 'warn' : 'neutral'}">置信度 · ${confidenceLabel[conf] || '不足'}</span>`);
    tags.push(`<span class="flag neutral">${cfg.exitMode === 'sell' ? 'Steam 挂底价' : 'Steam 丢求购'}</span>`);
    tags.push(`<span class="flag neutral">持仓 ${cfg.cooldownDays ?? 7} 天</span>`);
    flags.forEach((x) => tags.push(`<span class="flag ${severityFlags.has(x) ? 'bad' : 'warn'}">${esc(x)}</span>`));
    const watched = state.watch.has(Number(it.itemId));
    const compared = state.compare.includes(Number(it.itemId));
    const stab = f?.available ? stabilityOf(f) : null;
    if (stab) tags.push(`<span class="flag ${stab.key === 'stable' ? 'good' : stab.key === 'medium' ? 'warn' : 'bad'}">稳定度 · ${stab.label} ${fmtPct(stab.flat, 0)}</span>`);
    const exitLabel = (f?.exitKey || it.exitKey) === 'buy_price' ? '丢求购' : '挂底价';
    const buyLabel = it.buyPlatform === 'BUFF' ? 'BUFF' : '悠悠有品';
    let body = `<div class="detail-top">${thumbHtml(it, 'detail-thumb')}<div class="detail-title-wrap"><div class="detail-tags">${tags.join('')}</div><h2 class="detail-name">${esc(name)}</h2><div class="detail-meta"><span>CSQAQ ID #${Number(it.itemId)}</span><span>·</span><span>快照 ${fmtDateTime(it.capturedAt)}</span><span>·</span><a href="https://csqaq.com/goods/${Number(it.itemId)}" target="_blank" rel="noopener noreferrer">在 CSQAQ 查看 ${icon('external')}</a></div></div><div class="detail-top-actions"><button type="button" class="btn ghost ${compared ? 'is-compare-selected' : ''}" id="detailCompareBtn" style="height:36px;padding:0 11px">${icon('compare')}<span>${compared ? '已加入对比' : '加入对比'}</span></button><button type="button" class="btn ghost ${watched ? 'is-watched' : ''}" id="detailStarBtn" style="height:36px;padding:0 11px">${icon('star')}<span>${watched ? '已自选' : '加自选'}</span></button></div></div>
      <div class="detail-strip">
        <div class="strip-cell"><div class="strip-label">当前挂刀比例</div><div class="strip-value accent">${fmtRatio(it.ratio)}</div><div class="strip-sub">越低越划算 · CSQAQ 0.869</div></div>
        <div class="strip-cell"><div class="strip-label">${buyLabel} 买入成本</div><div class="strip-value">${fmtPrice(it.buyPrice)}</div><div class="strip-sub">平台最低在售 · ${buyLabel}</div></div>
        <div class="strip-cell"><div class="strip-label">Steam 出手价 · ${exitLabel}</div><div class="strip-value">${fmtPrice(it.exitPrice)}</div><div class="strip-sub">到手 ${fmtMoney(it.netSteam)}</div></div>
        <div class="strip-cell"><div class="strip-label">日成交 / Steam 买盘</div><div class="strip-value">${fmtInt(it.turnoverNumber)} <span style="font-size:12px;color:var(--muted);font-weight:500">件</span></div><div class="strip-sub">求购 ${fmtInt(it.steamBuyNum)} 件 · 在售 ${fmtInt(it.steamSellNum)} 件</div></div>
      </div>`;
    if (f?.available) {
      body += forecastHeroHtml(it, f, cfg) + outcomeScaleHtml(f);
    } else {
      body += `<div class="unavailable-box"><h3>这次没有生成概率</h3><p>${esc(f?.reason || '历史数据不足，模型没有足够的 H 日收益样本。')}。当前比例和价格仍然可用，但样本不足时我们不给概率，避免伪精确。</p></div>`;
    }
    body += chartsSectionHtml(d);
    if (f?.available) {
      body += `<div class="detail-section"><div class="section-head"><h3>如果等到冷却结束再重新买</h3><span class="mini-note">辅助视角 · 非主预测</span></div>${marketCardHtml(f)}</div>`;
      body += modelInsightsHtml(d, f);
      const ev = f.evidence || {};
      body += `<div class="evidence-box">${icon('info')}<div><b>决策指标</b> · ${f.horizonDays} 天预期比例 <b>${hasExpected(f) ? fmtRatio(f.expectedRatio) : '—'}</b>（较当前 ${fmtSigned(f.expectedRatioChangePct, 1)}，5% 截尾均值）；稳定度 <b>${stab?.label || '—'}</b>（基本维持概率 ${fmtPct(stab?.flat, 0)}）；80% 区间相对宽度 ${isNum(f.ratioBand80RelPct) ? Number(f.ratioBand80RelPct).toFixed(0) + '%' : '—'}。<br><b>样本与数据</b> · 本标的 ${fmtInt(ev.historyPoints)} 个交易日（${fmtDate(ev.historyStart)} → ${fmtDate(ev.historyEnd)}）· 当前日波动 ${fmtPct(ev.volatilityDaily, 1)} · 训练收益样本 ${fmtInt(ev.trainSamples)} 个 · 面板 ${fmtInt(ev.panelItems)} 个标的 · 平台价覆盖率 ${fmtPct(ev.bCoverage, 0)}。<br><b>风险标签</b>：${flags.length ? flags.map(esc).join('、') : '无显著风险标签'}。${flags.includes('历史数据滞后') ? ' 历史日线超过 3 天未更新，请谨慎使用本次概率。' : ''}</div></div>`;
    } else if (f) {
      body += `<div class="evidence-box">${icon('info')}<div><b>数据质量</b> · 风险标签：${flags.length ? flags.map(esc).join('、') : '无'}。${f.historyPoints ? `本标的历史 ${f.historyPoints} 个交易日。` : ''}</div></div>`;
    }
    body += methodDetailsHtml(f || { tolerancePct: cfg.tolerancePct ?? 1, horizonDays: cfg.cooldownDays ?? 7 });
    $('#drawerBody').innerHTML = body;
    $('#detailStarBtn')?.addEventListener('click', () => handleStar(it.itemId));
    $('#detailCompareBtn')?.addEventListener('click', () => toggleCompare(it.itemId));
    $$('#periodControl button', $('#drawerBody')).forEach((btn) => btn.addEventListener('click', () => {
      state.detailPeriod = Number(btn.dataset.days);
      $$('#periodControl button', $('#drawerBody')).forEach((b) => b.classList.toggle('active', b === btn));
      renderDetailCharts();
    }));
    if ($('#priceChart')) setTimeout(renderDetailCharts, 20);
  }

  // ------------------------------------------------------------------ ECharts
  function disposeCharts() {
    try { state.charts.price?.dispose(); } catch { /* ignore */ }
    try { state.charts.ratio?.dispose(); } catch { /* ignore */ }
    state.charts = { price: null, ratio: null };
  }
  function chartTheme() {
    return {
      text: cssVar('--text'), muted: cssVar('--muted'), faint: cssVar('--faint'), line: cssVar('--line'), lineStrong: cssVar('--line-strong'),
      accent: cssVar('--accent'), good: cssVar('--good'), bad: cssVar('--bad'), flat: cssVar('--flat'), blue: cssVar('--blue'),
      panel: cssVar('--panel'), panel2: cssVar('--panel-2'), flatSoft: cssVar('--flat-soft'), accentSoft: cssVar('--accent-soft'),
      goodSoft: cssVar('--good-soft'), badSoft: cssVar('--bad-soft'),
    };
  }
  function chartDate(ts) { return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(ts)); }
  function tooltipHtml(params, valueFmt, labelFn) {
    const c = chartTheme();
    const arr = Array.isArray(params) ? params : [params];
    const ts = arr.find((p) => Array.isArray(p.value))?.value?.[0];
    let html = `<div style="font-size:11px;color:${c.muted};margin-bottom:5px">${ts ? chartDate(ts) : esc(arr[0]?.axisValueLabel || '')}</div>`;
    let any = false;
    for (const p of arr) {
      const val = Array.isArray(p.value) ? p.value[1] : p.value;
      if (val === null || val === undefined || !Number.isFinite(Number(val))) continue;
      any = true;
      html += `<div style="display:flex;align-items:center;justify-content:space-between;gap:20px;line-height:1.8">${p.marker}<span style="margin-right:auto;color:${c.muted}">${esc(labelFn ? labelFn(p) : p.seriesName)}</span><b style="font-family:var(--font-num);color:${c.text}">${valueFmt(val)}</b></div>`;
    }
    if (!any) html += `<div style="color:${c.faint}">当日无有效数据</div>`;
    return html;
  }
  function renderDetailCharts() {
    disposeCharts();
    if (!state.detail || !window.echarts) return;
    const priceEl = $('#priceChart'), ratioEl = $('#ratioChart');
    if (!priceEl || !ratioEl) return;
    const d = state.detail, it = d.item, f = it.forecast, cfg = d.run?.config || {};
    const aligned = d.aligned || { timestamps: [], steam: [], buy: [], ratio: [] };
    const days = state.detailPeriod || 365;
    const lastT = aligned.timestamps?.[aligned.timestamps.length - 1] ?? Date.now();
    const cutoff = lastT - days * 86400000;
    const idx = (aligned.timestamps || []).map((t, i) => i).filter((i) => aligned.timestamps[i] >= cutoff);
    const c = chartTheme();
    const exitLabel = (f?.exitKey || it.exitKey) === 'buy_price' ? '丢求购' : '挂底价';
    const buyLabel = it.buyPlatform === 'BUFF' ? 'BUFF' : '悠悠有品';
    if ($('#priceCaption')) $('#priceCaption').textContent = `价格走势 · Steam ${exitLabel} vs ${buyLabel} 在售 · 人民币`;
    const steamData = idx.map((i) => [aligned.timestamps[i], aligned.steam[i]]);
    const buyData = idx.filter((i) => aligned.buy[i] !== null && aligned.buy[i] !== undefined).map((i) => [aligned.timestamps[i], aligned.buy[i]]);
    const ratioData = idx.filter((i) => aligned.ratio[i] !== null && aligned.ratio[i] !== undefined).map((i) => [aligned.timestamps[i], aligned.ratio[i]]);
    const tooltipBase = { trigger: 'axis', confine: true, backgroundColor: c.panel, borderColor: c.lineStrong, borderWidth: 1, padding: [9, 11], textStyle: { color: c.text, fontSize: 12 }, extraCssText: 'border-radius:10px;box-shadow:0 12px 34px rgba(0,0,0,.35);' };
    const axisLabel = (val) => { const d = new Date(val); return new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, month: '2-digit', day: '2-digit' }).format(d); };
    const commonX = { type: 'time', boundaryGap: false, axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, axisLabel: { color: c.muted, fontSize: 10.5, hideOverlap: true, formatter: axisLabel }, splitLine: { show: false } };
    const commonY = (formatter) => ({ type: 'value', scale: true, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: c.muted, fontSize: 10.5, formatter }, splitLine: { lineStyle: { color: c.line, type: 'dashed' } } });
    const priceOption = {
      animationDuration: 550, color: [c.accent, c.blue],
      grid: { left: 4, right: 8, top: 28, bottom: 2, containLabel: true },
      legend: { right: 2, top: 0, itemWidth: 12, itemHeight: 3, itemGap: 14, icon: 'roundRect', textStyle: { color: c.muted, fontSize: 11 }, data: [`Steam ${exitLabel}`, `${buyLabel} 在售`] },
      tooltip: { ...tooltipBase, axisPointer: { type: 'line', lineStyle: { color: c.lineStrong, width: 1 } }, formatter: (p) => tooltipHtml(p, (v) => fmtPrice(v)) },
      xAxis: commonX, yAxis: commonY((v) => `¥${v}`),
      series: [
        { name: `Steam ${exitLabel}`, type: 'line', data: steamData, showSymbol: false, smooth: 0.12, symbol: 'circle', symbolSize: 6, lineStyle: { width: 2.4, color: c.accent }, itemStyle: { color: c.accent }, areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: 'rgba(255,180,84,0.20)' }, { offset: 1, color: 'rgba(255,180,84,0.0)' }]) }, z: 3 },
        { name: `${buyLabel} 在售`, type: 'line', data: buyData, showSymbol: false, smooth: 0.12, symbol: 'circle', symbolSize: 5, lineStyle: { width: 1.8, color: c.blue }, itemStyle: { color: c.blue }, z: 2 },
      ],
    };
    const ratioOption = {
      animationDuration: 550, color: [c.good],
      grid: { left: 4, right: 12, top: 16, bottom: 2, containLabel: true },
      tooltip: { ...tooltipBase, axisPointer: { type: 'line', lineStyle: { color: c.lineStrong, width: 1 } }, formatter: (p) => tooltipHtml(p, (v) => fmtRatio(v), () => '挂刀比例') },
      xAxis: commonX, yAxis: commonY((v) => (Number(v) >= 10 ? Number(v).toFixed(1) : Number(v).toFixed(2))),
      series: [{
        name: '挂刀比例', type: 'line', data: ratioData, showSymbol: false, smooth: 0.1, lineStyle: { width: 2.1, color: c.good }, itemStyle: { color: c.good },
        areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: 'rgba(98,226,174,0.16)' }, { offset: 1, color: 'rgba(98,226,174,0.0)' }]) },
        ...(f?.available ? {
          markLine: { silent: true, symbol: ['none', 'none'], animation: false, lineStyle: { color: c.accent, type: 'dashed', width: 1.2 }, label: { show: true, position: 'insideEndTop', color: c.muted, fontSize: 10, formatter: `当前 ${fmtRatio(f.thresholds.ratio0)}` }, data: [{ yAxis: f.thresholds.ratio0 }] },
          markArea: { silent: true, animation: false, itemStyle: { color: c.flatSoft }, data: [[{ yAxis: f.thresholds.improveRatio }, { yAxis: f.thresholds.keepRatio }]] },
        } : {}),
      }],
    };
    try {
      state.charts.price = echarts.init(priceEl, null, { renderer: 'canvas' });
      state.charts.price.setOption(priceOption);
      state.charts.ratio = echarts.init(ratioEl, null, { renderer: 'canvas' });
      state.charts.ratio.setOption(ratioOption);
    } catch (e) { console.warn('chart init failed', e); const el = $('#priceChart'); if (el) el.innerHTML = '<div class="chart-empty">图表渲染失败</div>'; }
  }

  // ------------------------------------------------------------------ sync
  function updateSyncUI(status) {
    const job = status?.sync || state.status?.sync || {};
    const running = !!job.running;
    const btn = $('#syncBtn'), text = $('#syncBtnText'), bar = $('#progressBar'), banner = $('#syncBanner'), btext = $('#syncBannerText');
    btn.disabled = running;
    btn.querySelector('.icon').classList.toggle('is-spinning', running);
    text.textContent = running ? `同步中 ${job.percent ?? 0}%` : (job.stage === 'error' ? '重试同步' : '同步最新行情');
    bar.style.width = running ? `${Math.max(2, job.percent || 0)}%` : '0%';
    bar.classList.toggle('is-active', running);
    if (running) {
      banner.hidden = false; banner.classList.remove('is-error');
      btext.textContent = `${job.message || '正在同步…'} · ${job.percent ?? 0}%`;
    } else if (job.stage === 'error' && job.error && status?.lastAttempt?.status === 'error') {
      // Keep the last failure visible (one line) until the next successful sync.
      banner.hidden = false; banner.classList.add('is-error');
      btext.textContent = `最近一次同步失败：${job.error}`;
    } else { banner.hidden = true; banner.classList.remove('is-error'); }
  }
  async function pollSyncOnce() {
    try {
      const st = await api('/api/status');
      state.status = st; updateSyncUI(st);
      if (st.sync.running) { state.sawRunning = true; return; }
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
      if (state.sawRunning) {
        state.sawRunning = false;
        if (st.sync.stage === 'error') showToast(`同步失败：${st.sync.error || '未知错误'}`, 'error', 8000);
        else if (st.sync.stage === 'done') showToast(`行情已更新 · 分析 ${st.counts.items} 个标的`, 'success', 4500);
        await refreshAll(true);
        await reloadDetailIfOpen();
      }
    } catch (e) { /* transient poll errors are ignored; next tick retries */ }
  }
  function beginSyncPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(pollSyncOnce, 1000);
    pollSyncOnce();
  }
  async function triggerSync() {
    if (STATIC_MODE) {
      showToast('这是 GitHub Pages 静态快照：行情由 GitHub Actions 定时更新，网页上不能立即同步。', 'info', 5200);
      return;
    }
    try {
      const res = await api('/api/sync', { method: 'POST', body: '{}' });
      if (res.sync) { state.status = state.status || {}; state.status.sync = res.sync; updateSyncUI({ ...state.status, sync: res.sync }); }
      state.sawRunning = true;
      beginSyncPolling();
      showToast('已开始同步 CSQAQ 官方 API 行情，完成后自动刷新看板。', 'info', 3200);
    } catch (e) {
      if (e.status === 409 && e.data?.sync) { state.sawRunning = true; updateSyncUI({ ...(state.status || {}), sync: e.data.sync }); beginSyncPolling(); showToast('已有同步任务在运行，正在等待它完成。', 'info', 3000); }
      else showToast(`无法开始同步：${e.message}`, 'error', 6000);
    }
  }

  function updateStaticBanner() {
    if (!STATIC_MODE) return;
    const sb = $('#staticBanner'); if (!sb) return;
    sb.hidden = false;
    const sbText = $('#staticBannerText'); if (!sbText) return;
    const gen = state.staticPoolGeneratedAt || state.status?.poolGeneratedAt || state.status?.generatedAt || state.activeRun?.finishedAt;
    sbText.textContent = `数据更新于 ${fmtDateTime(gen)}（北京时间） · 每 45 分钟更新一次`;
  }

  function applyStaticDisplayConfig(config, toast = true) {
    state.staticConfig = config;
    state.savedConfig = { ...(state.savedConfig || {}), ...config };
    state.activeRun = { ...(state.activeRun || {}), config };
    state.status = { ...(state.status || {}), activeRun: state.activeRun, savedConfig: state.savedConfig, configMatchesActive: true };
    state.configMatchesActive = true;
    saveStaticSavedConfig(config);
    renderHero(); renderStats(); renderTable(); renderDecisionPanel();
    if (toast) showToast('筛选条件已应用。', 'success', 2200);
  }

  async function applyStaticVariant(exitMode, buyPlatform, config, opts = {}) {
    if (state.staticBusy) {
      if (!opts.silent) showToast('正在加载筛选结果，请稍候…', 'info', 2200);
      return;
    }
    state.staticBusy = true;
    const key = `${exitMode}-${buyPlatform}`;
    const banner = $('#syncBanner'), btext = $('#syncBannerText');
    if (banner) { banner.hidden = false; banner.classList.remove('is-error'); }
    if (btext) btext.textContent = '正在加载已计算好的筛选结果…';
    try {
      let variant = state.staticVariantCache.get(key);
      if (!variant) {
        const res = await fetch(new URL(`data/variants/${key}.json`, document.baseURI).href, { cache: 'no-store' });
        if (!res.ok) throw new Error(`加载筛选结果失败（HTTP ${res.status}）`);
        variant = await res.json();
        state.staticVariantCache.set(key, variant);
      }
      const base = state.staticBaseRun || state.activeRun || {};
      const items = variant.items || [];
      const available = variant.available ?? items.filter((it) => it.forecast?.available).length;
      const stats = {
        ...(base.stats || {}), ...(variant.summary || {}),
        itemsRequested: Number(config.topN) || items.length, itemsReturned: state.staticPoolSize ?? items.length,
        itemsAnalysed: items.length, itemsAvailable: available, counts: variant.counts || {},
      };
      const activeRun = { ...base, id: base.id || 1, startedAt: base.startedAt, finishedAt: variant.generatedAt || base.finishedAt, status: 'success', config, stats };
      state.items = items;
      state.activeRun = activeRun;
      state.staticConfig = config;
      state.savedConfig = { ...(state.savedConfig || {}), ...config };
      state.status = { ...(state.status || {}), activeRun, savedConfig: state.savedConfig, configMatchesActive: true, counts: { ...(state.status?.counts || {}), items: items.length } };
      state.configMatchesActive = true;
      saveStaticSavedConfig(config);
      const ids = new Set(items.map((it) => Number(it.itemId)));
      state.compare = state.compare.filter((id) => ids.has(Number(id)));
      if (!$('#compareModal').hidden) $('#compareModal').hidden = true;
      renderHero(); renderStats(); renderTable(); renderDecisionPanel(); updateSyncUI(state.status);
      reloadDetailIfOpen();
      if (!opts.silent) showToast('筛选条件已应用。', 'success', 2200);
    } catch (e) {
      showToast(`加载筛选结果失败：${e.message}`, 'error', 6500);
      updateSyncUI(state.status);
    } finally {
      state.staticBusy = false;
      if (banner) banner.hidden = true;
    }
  }

  async function refreshAll(silent = false) {
    try {
      const [status, data] = await Promise.all([api('/api/status'), api('/api/items')]);
      state.status = status; state.activeRun = status.activeRun; state.savedConfig = data.savedConfig;
      state.configMatchesActive = data.configMatchesActive; state.items = data.items || []; state.runs = data.runs || [];
      if (STATIC_MODE && !state.staticInitialized) {
        state.staticBaseRun = status.activeRun;
        state.staticPoolSize = status.poolSize ?? null;
        state.staticPoolGeneratedAt = status.poolGeneratedAt || status.generatedAt || status.activeRun?.finishedAt || null;
        state.staticConfig = data.savedConfig || state.savedConfig || {};
        state.staticInitialized = true;
      }
      const ids = new Set(state.items.map((it) => Number(it.itemId)));
      state.compare = state.compare.filter((id) => ids.has(Number(id)));
      if (!$('#compareModal').hidden) $('#compareModal').hidden = true;
      renderHero(); renderStats(); renderTable(); renderDecisionPanel(); updateSyncUI(status);
      updateStaticBanner();
      if (!isModalOpen() && !$('#drawer').classList.contains('open')) document.body.classList.remove('no-scroll');
      if (status.sync?.running) { state.sawRunning = true; beginSyncPolling(); }
    } catch (e) {
      if (!silent) showToast(`加载数据失败：${e.message}`, 'error', 6000);
      $('#tableFootText').textContent = STATIC_MODE ? '静态数据加载失败：请确认 Pages 已成功部署，且 data/ 目录完整（可用“使用教程”排查）' : '加载失败：请确认本地服务仍在运行';
    }
  }

  // ------------------------------------------------------------------ settings
  function setRadio(form, name, value) {
    const el = form.querySelector(`input[name="${name}"][value="${value}"]`);
    if (el) el.checked = true;
  }
  function getRadio(form, name) {
    return form.querySelector(`input[name="${name}"]:checked`)?.value || '';
  }
  function updatePresetActive(inputId) {
    const input = $('#' + inputId); if (!input) return;
    const value = Number(input.value);
    $$(`.preset-chips[data-preset-for="${inputId}"] button`).forEach((b) => b.classList.toggle('is-preset-active', Number(b.dataset.value) === value));
  }
  function updateEstimate() {
    const topN = Number($('#topN')?.value || 50);
    const el = $('#requestEstimate');
    if (STATIC_MODE) {
      if (el) el.textContent = '';
      return;
    }
    const n = Math.ceil(topN / 50) + topN * 2;
    if (el) el.textContent = `预计约 ${n} 次 CSQAQ 请求（榜单 ${Math.ceil(topN / 50)} 次 + 历史 K 线 ${topN * 2} 次）`;
  }
  function openSettings() {
    const c = STATIC_MODE ? (state.staticConfig || state.savedConfig || {}) : (state.savedConfig || {});
    const form = $('#settingsForm');
    setRadio(form, 'exitMode', c.exitMode || (STATIC_MODE ? 'sell' : 'buy'));
    setRadio(form, 'buyPlatform', c.buyPlatform || 'auto');
    form.elements.cooldownDays.value = c.cooldownDays ?? 7;
    form.elements.tolerancePct.value = c.tolerancePct ?? 1;
    const topSel = form.elements.topN;
    if (c.topN != null && !Array.from(topSel.options).some((o) => o.value === String(c.topN))) {
      const opt = document.createElement('option'); opt.value = String(c.topN); opt.textContent = `Top ${c.topN}`; topSel.appendChild(opt);
    }
    form.elements.topN.value = String(c.topN ?? (STATIC_MODE ? 200 : 50));
    form.elements.turnoverMin.value = STATIC_MODE ? (c.turnoverMin ?? 0) : (c.turnoverMin ?? 10);
    form.elements.minPrice.value = STATIC_MODE ? (c.minPrice ?? 0) : (c.minPrice ?? 1);
    form.elements.maxPrice.value = STATIC_MODE ? (c.maxPrice ?? 1000000) : (c.maxPrice ?? 5000);
    form.elements.keyword.value = c.keyword || '';
    const autoMin = Number(c.autoSyncMinutes || 0);
    const enabled = autoMin > 0;
    $('#autoSyncEnabled').checked = enabled;
    const sel = $('#autoSyncMinutes');
    if (enabled) { const allowed = ['30', '60', '120', '240']; sel.value = allowed.includes(String(autoMin)) ? String(autoMin) : '60'; }
    sel.disabled = !enabled;
    updatePresetActive('cooldownDays'); updatePresetActive('tolerancePct'); updateEstimate();
    if (STATIC_MODE) {
      form.querySelectorAll('input[name="exitMode"]').forEach((r) => { r.disabled = false; });
      const saveBtn = $('#settingsSave');
      if (saveBtn) saveBtn.innerHTML = `${icon('spark')}应用筛选`;
    }
    $('#settingsModal').hidden = false; document.body.classList.add('no-scroll');
  }
  function closeSettings() { $('#settingsModal').hidden = true; if (!isModalOpen() && !$('#drawer').classList.contains('open')) document.body.classList.remove('no-scroll'); }
  async function saveSettings() {
    if (state.settingsSaving) return;
    if (STATIC_MODE && state.staticBusy) { showToast('正在加载筛选结果，请稍候…', 'info', 2200); return; }
    const form = $('#settingsForm');
    const cooldownDays = Number(form.elements.cooldownDays.value);
    const tolerancePct = Number(form.elements.tolerancePct.value);
    const topN = Number(form.elements.topN.value);
    let turnoverMin = Number(form.elements.turnoverMin.value);
    let minPrice = Number(form.elements.minPrice.value), maxPrice = Number(form.elements.maxPrice.value);
    if (!Number.isFinite(cooldownDays) || cooldownDays < 1 || cooldownDays > 30) return showToast('冷却天数需要在 1–30 天之间。', 'error');
    if (!Number.isFinite(tolerancePct) || tolerancePct < 0 || tolerancePct > 5) return showToast('容忍带需要在 0–5% 之间。', 'error');
    if (!Number.isFinite(turnoverMin) || turnoverMin < 0) return showToast('日成交量下限不能为负。', 'error');
    if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice) || minPrice < 0 || maxPrice <= minPrice) return showToast('价格区间无效：最高价必须大于最低价。', 'error');
    const body = {
      exitMode: getRadio(form, 'exitMode'), buyPlatform: getRadio(form, 'buyPlatform'), cooldownDays, tolerancePct, topN,
      turnoverMin: Math.round(turnoverMin), minPrice, maxPrice,
      keyword: form.elements.keyword.value.trim(),
      autoSyncMinutes: $('#autoSyncEnabled').checked ? Number($('#autoSyncMinutes').value) : 0,
    };
    if (STATIC_MODE) {
      body.turnoverMin = Math.round(turnoverMin);
      body.minPrice = minPrice;
      const prev = state.staticConfig || {};
      // Prediction model settings are fixed at fetch time; only filter/view selections change here.
      body.cooldownDays = prev.cooldownDays ?? 7;
      body.tolerancePct = prev.tolerancePct ?? 1;
      body.autoSyncMinutes = 0;
      const variantChanged = String(body.exitMode) !== String(prev.exitMode ?? 'sell')
        || String(body.buyPlatform) !== String(prev.buyPlatform ?? 'auto');
      const nextConfig = { ...prev, ...body };
      closeSettings();
      if (!variantChanged) {
        applyStaticDisplayConfig(nextConfig, true);
        return;
      }
      // Exit mode / buy platform selects another precomputed variant; no client-side forecast.
      await applyStaticVariant(body.exitMode, body.buyPlatform, nextConfig);
      return;
    }
    state.settingsSaving = true; const btn = $('#settingsSave'); const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> 保存中…';
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
      state.settingsSaving = false; btn.disabled = false; btn.innerHTML = old;
      closeSettings(); showToast('参数已保存，开始按新参数同步。', 'success', 2600);
      await triggerSync();
    } catch (e) {
      state.settingsSaving = false; btn.disabled = false; btn.innerHTML = old;
      showToast(`保存参数失败：${e.message}`, 'error', 6000);
    }
  }

  // ------------------------------------------------------------------ modal helpers
  function openMethod() { $('#methodModal').hidden = false; document.body.classList.add('no-scroll'); }
  function closeMethod() { $('#methodModal').hidden = true; if (!isModalOpen() && !$('#drawer').classList.contains('open')) document.body.classList.remove('no-scroll'); }

  // ------------------------------------------------------------------ events
  function bindEvents() {
    $('#themeBtn').addEventListener('click', toggleTheme);
    $('#syncBtn').addEventListener('click', triggerSync);
    $('#settingsBtn').addEventListener('click', openSettings);
    document.addEventListener('click', (e) => {
      const open = e.target.closest('[data-open-settings]');
      if (open) { e.preventDefault(); openSettings(); return; }
      const goto = e.target.closest('[data-goto-tab]');
      if (goto) { state.filters.tab = goto.dataset.gotoTab; state.filters.search = ''; $('#searchInput').value = ''; renderTable(); return; }
      const decision = e.target.closest('[data-decision-id]');
      if (decision) { openDrawer(Number(decision.dataset.decisionId)); return; }
      if (e.target.closest('[data-clear-risk-filters]')) { clearRiskFilters(); return; }
      if (e.target.closest('[data-clear-search]')) { state.filters.search = ''; $('#searchInput').value = ''; renderTable(); }
    });
    $('#settingsClose').addEventListener('click', closeSettings);
    $('#settingsCancel').addEventListener('click', closeSettings);
    $('#settingsModal').addEventListener('click', (e) => { if (e.target === $('#settingsModal')) closeSettings(); });
    $('#settingsSave').addEventListener('click', saveSettings);
    $('#settingsForm').addEventListener('submit', (e) => { e.preventDefault(); saveSettings(); });
    $('#settingsForm').addEventListener('change', (e) => {
      if (['cooldownDays', 'tolerancePct'].includes(e.target.id)) updatePresetActive(e.target.id);
      if (e.target.id === 'topN') updateEstimate();
      if (e.target.id === 'autoSyncEnabled') $('#autoSyncMinutes').disabled = !e.target.checked;
    });
    $('#settingsForm').addEventListener('input', (e) => {
      if (['cooldownDays', 'tolerancePct'].includes(e.target.id)) updatePresetActive(e.target.id);
      if (e.target.id === 'topN') updateEstimate();
    });
    $$('.preset-chips button').forEach((btn) => btn.addEventListener('click', () => {
      const targetId = btn.closest('.preset-chips').dataset.presetFor; const input = $('#' + targetId);
      if (!input) return; input.value = btn.dataset.value; updatePresetActive(targetId);
    }));
    $('#howItWorksBtn').addEventListener('click', openMethod);
    $('#methodClose').addEventListener('click', closeMethod);
    $('#methodDone').addEventListener('click', closeMethod);
    $('#methodModal').addEventListener('click', (e) => { if (e.target === $('#methodModal')) closeMethod(); });

    $$('.tab').forEach((btn) => btn.addEventListener('click', () => { state.filters.tab = btn.dataset.tab; renderTable(); }));
    $('#searchInput').addEventListener('input', (e) => { state.filters.search = e.target.value; renderTable(); });
    $('#sortSelect').addEventListener('change', (e) => { state.filters.sort = e.target.value; renderTable(); });
    $('#excludeWideSpread').addEventListener('change', (e) => { state.filters.excludeWideSpread = e.target.checked; applyRiskFilterChange(); });
    $('#excludeHighVolatility').addEventListener('change', (e) => { state.filters.excludeHighVolatility = e.target.checked; applyRiskFilterChange(); });
    $('#riskFilterReset').addEventListener('click', clearRiskFilters);
    $('#itemsBody').addEventListener('click', (e) => {
      const cmp = e.target.closest('[data-compare]');
      if (cmp) { e.stopPropagation(); toggleCompare(cmp.dataset.compare); return; }
      const star = e.target.closest('[data-star]');
      if (star) { e.stopPropagation(); handleStar(star.dataset.star); return; }
      const tr = e.target.closest('tr[data-id]');
      if (tr) openDrawer(Number(tr.dataset.id));
    });
    $('#compareBarItems').addEventListener('click', (e) => {
      const rm = e.target.closest('[data-compare-remove]');
      if (rm) { e.stopPropagation(); toggleCompare(rm.dataset.compareRemove); }
    });
    $('#compareClearBtn').addEventListener('click', clearCompare);
    $('#compareClearFoot').addEventListener('click', clearCompare);
    $('#compareOpenBtn').addEventListener('click', openCompareModal);
    $('#compareClose').addEventListener('click', closeCompareModal);
    $('#compareDone').addEventListener('click', closeCompareModal);
    $('#compareModal').addEventListener('click', (e) => { if (e.target === $('#compareModal')) closeCompareModal(); });
    $('#drawerClose').addEventListener('click', closeDrawer);
    $('#drawerBackdrop').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#methodModal').hidden) { closeMethod(); return; }
      if (!$('#compareModal').hidden) { closeCompareModal(); return; }
      if (!$('#settingsModal').hidden) { closeSettings(); return; }
      if ($('#drawer').classList.contains('open')) closeDrawer();
    });
    let resizeTimer = null;
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { try { state.charts.price?.resize(); state.charts.ratio?.resize(); state.decisionChart?.resize(); } catch { /* ignore */ } }, 120); });
  }

  async function init() {
    if (STATIC_MODE) {
      document.body.classList.add('static-mode');
      const sb = $('#settingsBtn span'); if (sb) sb.textContent = '筛选条件';
      const st = $('#settingsTitle'); if (st) st.textContent = '筛选条件';
    }
    loadWatch();
    loadRiskFilters();
    let theme = 'dark';
    try { const saved = localStorage.getItem('radar-theme'); if (saved === 'light' || saved === 'dark') theme = saved; } catch { /* ignore */ }
    setTheme(theme);
    bindEvents();
    await refreshAll(false);
    if (STATIC_MODE) {
      const local = loadStaticSavedConfig();
      if (local) {
        const base = state.staticConfig || {};
        const variantChanged = String(local.exitMode ?? base.exitMode ?? 'sell') !== String(base.exitMode ?? 'sell')
          || String(local.buyPlatform ?? base.buyPlatform ?? 'auto') !== String(base.buyPlatform ?? 'auto');
        const merged = { ...base, ...local, cooldownDays: base.cooldownDays ?? 7, tolerancePct: base.tolerancePct ?? 1, autoSyncMinutes: 0 };
        if (variantChanged) {
          setTimeout(() => { applyStaticVariant(merged.exitMode, merged.buyPlatform, merged, { silent: true }); }, 80);
        } else {
          // Saved changes were filters/TopN only: apply them to the precomputed 200 rows.
          applyStaticDisplayConfig(merged, false);
        }
      }
    }
  }
  init();
})();
