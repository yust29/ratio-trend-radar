// Local SQLite persistence (Node's built-in node:sqlite, no native build step).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSettings, DEFAULT_SETTINGS } from './config.mjs';
import { DAY } from './forecast.mjs';

export const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
export const DB_PATH = process.env.CSQAQ_DB_PATH || path.join(PROJECT_ROOT, 'data', 'csqaq.db');

let db = null;
let lastOpenedPath = null;

function open() {
  if (db && lastOpenedPath === DB_PATH) return db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  lastOpenedPath = DB_PATH;
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      config_json TEXT NOT NULL,
      stats_json TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY,
      market_hash_name TEXT,
      name TEXT,
      img TEXT,
      buff_id TEXT,
      yyyp_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      run_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      captured_at TEXT NOT NULL,
      buy_platform TEXT,
      buy_price REAL,
      buy_price_alt REAL,
      exit_price REAL,
      exit_key TEXT,
      net_steam REAL,
      ratio REAL,
      steam_buy_price REAL,
      steam_sell_price REAL,
      steam_buy_num INTEGER,
      steam_sell_num INTEGER,
      buff_sell_price REAL,
      buff_buy_price REAL,
      buff_sell_num INTEGER,
      buff_buy_num INTEGER,
      yyyp_sell_price REAL,
      yyyp_buy_price REAL,
      yyyp_sell_num INTEGER,
      yyyp_buy_num INTEGER,
      turnover_number INTEGER,
      max_price REAL,
      spread_pct REAL,
      forecast_json TEXT,
      PRIMARY KEY (run_id, item_id),
      FOREIGN KEY (run_id) REFERENCES sync_runs(id),
      FOREIGN KEY (item_id) REFERENCES items(id)
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_item ON snapshots(item_id, run_id);
    CREATE TABLE IF NOT EXISTS history (
      item_id INTEGER NOT NULL,
      platform INTEGER NOT NULL,
      key TEXT NOT NULL,
      ts INTEGER NOT NULL,
      value REAL NOT NULL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (item_id, platform, key, ts)
    );
    CREATE INDEX IF NOT EXISTS idx_history_lookup ON history(item_id, platform, key, ts);
  `);
  return db;
}

export function resetDbForTests() {
  try { db?.close(); } catch { /* ignore */ }
  db = null;
  lastOpenedPath = null;
}

export function withTx(fn) {
  const d = open();
  d.exec('BEGIN IMMEDIATE');
  try { const res = fn(d); d.exec('COMMIT'); return res; }
  catch (e) { try { d.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
}

// ---------------- settings ----------------

export function getSavedSettings() {
  const d = open();
  const row = d.prepare('SELECT value FROM settings WHERE key = ?').get('settings');
  if (!row) return normalizeSettings(DEFAULT_SETTINGS);
  try { return normalizeSettings(JSON.parse(row.value)); }
  catch { return normalizeSettings(DEFAULT_SETTINGS); }
}

export function saveSavedSettings(input) {
  const next = normalizeSettings({ ...getSavedSettings(), ...input });
  open().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('settings', JSON.stringify(next));
  return next;
}

// ---------------- runs ----------------

export function createRun(config) {
  const d = open();
  const startedAt = new Date().toISOString();
  const res = d.prepare('INSERT INTO sync_runs (started_at, status, config_json) VALUES (?, ?, ?)')
    .run(startedAt, 'running', JSON.stringify(config));
  return Number(res.lastInsertRowid);
}

export function finishRun(runId, status, { stats = null, error = null } = {}) {
  const d = open();
  d.prepare('UPDATE sync_runs SET finished_at = ?, status = ?, stats_json = ?, error = ? WHERE id = ?')
    .run(new Date().toISOString(), status, stats ? JSON.stringify(stats) : null, error ? String(error).slice(0, 2000) : null, runId);
}

export function failInterruptedRuns() {
  const d = open();
  return d.prepare("UPDATE sync_runs SET finished_at = ?, status = 'error', error = COALESCE(error, '服务中断，任务未完成') WHERE status = 'running'")
    .run(new Date().toISOString());
}

function parseRun(row) {
  if (!row) return null;
  let config = null, stats = null;
  try { config = row.config_json ? normalizeSettings(JSON.parse(row.config_json)) : null; } catch { /* ignore */ }
  try { stats = row.stats_json ? JSON.parse(row.stats_json) : null; } catch { /* ignore */ }
  return {
    id: Number(row.id), startedAt: row.started_at, finishedAt: row.finished_at, status: row.status,
    config, stats, error: row.error || null,
  };
}

export function getRun(runId) {
  return parseRun(open().prepare('SELECT * FROM sync_runs WHERE id = ?').get(runId));
}
export function getLatestRun() {
  return parseRun(open().prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get());
}
export function getLatestSuccessRun() {
  return parseRun(open().prepare("SELECT * FROM sync_runs WHERE status = 'success' ORDER BY id DESC LIMIT 1").get());
}
export function getRecentRuns(limit = 8) {
  return open().prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?').all(Math.max(1, limit)).map(parseRun);
}

// ---------------- ingest ----------------

/**
 * Persist current snapshots, item metadata and daily history for a run.
 * records: [{item, buyPlatform, buyPrice, buyPriceAlt, exitPrice, exitKey, netSteam, ratio, snapshot}]
 * histories: Map keyed `${itemId}:${platform}:${key}` -> {timestamps, values}
 */
export function persistRunData(runId, records, histories) {
  const nowIso = new Date().toISOString();
  const d = open();
  withTx(() => {
    const upsertItem = d.prepare(`
      INSERT INTO items (id, market_hash_name, name, img, buff_id, yyyp_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        market_hash_name = excluded.market_hash_name, name = excluded.name, img = excluded.img,
        buff_id = excluded.buff_id, yyyp_id = excluded.yyyp_id, updated_at = excluded.updated_at
    `);
    const insertSnap = d.prepare(`
      INSERT OR REPLACE INTO snapshots (
        run_id, item_id, captured_at, buy_platform, buy_price, buy_price_alt, exit_price, exit_key, net_steam, ratio,
        steam_buy_price, steam_sell_price, steam_buy_num, steam_sell_num,
        buff_sell_price, buff_buy_price, buff_sell_num, buff_buy_num,
        yyyp_sell_price, yyyp_buy_price, yyyp_sell_num, yyyp_buy_num,
        turnover_number, max_price, spread_pct, forecast_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    for (const r of records) {
      const it = r.item;
      upsertItem.run(Number(it.id), it.market_hash_name || '', it.name || '', it.img || '', String(it.buff_id ?? ''), String(it.yyyp_id ?? ''), nowIso, nowIso);
      const s = r.snapshot;
      insertSnap.run(
        runId, Number(it.id), nowIso, r.buyPlatform, r.buyPrice, r.buyPriceAlt ?? null, r.exitPrice, r.exitKey, r.netSteam, r.ratio,
        numOrNull(s.steam_buy_price), numOrNull(s.steam_sell_price), intOrNull(s.steam_buy_num), intOrNull(s.steam_sell_num),
        numOrNull(s.buff_sell_price), numOrNull(s.buff_buy_price), intOrNull(s.buff_sell_num), intOrNull(s.buff_buy_num),
        numOrNull(s.yyyp_sell_price), numOrNull(s.yyyp_buy_price), intOrNull(s.yyyp_sell_num), intOrNull(s.yyyp_buy_num),
        intOrNull(s.turnover_number), numOrNull(s.max_price), numOrNull(r.spreadPct),
      );
    }
    const upsertHist = d.prepare(`
      INSERT INTO history (item_id, platform, key, ts, value, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id, platform, key, ts) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at
    `);
    for (const [mapKey, series] of histories) {
      const [itemId, platform, key] = splitHistoryKey(mapKey);
      if (!itemId || !series) continue;
      const ts = series.timestamps || [], vals = series.values || [];
      const n = Math.min(ts.length, vals.length);
      for (let i = 0; i < n; i++) {
        const t = Number(ts[i]), v = Number(vals[i]);
        if (Number.isFinite(t) && Number.isFinite(v) && v > 0) upsertHist.run(itemId, platform, key, t, v, nowIso);
      }
    }
    // Keep the table bounded to roughly the three-year window we analyse.
    d.prepare('DELETE FROM history WHERE ts < ?').run(Date.now() - 1105 * DAY);
  });
}

export function saveForecasts(runId, forecastsMap) {
  const d = open();
  const stmt = d.prepare('UPDATE snapshots SET forecast_json = ? WHERE run_id = ? AND item_id = ?');
  withTx(() => {
    for (const [itemId, forecast] of forecastsMap) stmt.run(JSON.stringify(forecast), runId, Number(itemId));
  });
}

export const historyKey = (itemId, platform, key) => `${itemId}:${platform}:${key}`;
export function splitHistoryKey(mapKey) {
  const parts = String(mapKey).split(':');
  return [Number(parts[0]), Number(parts[1]), parts.slice(2).join(':')];
}

/**
 * Recent daily history for one series, if it was fetched within ttlMs.
 * CSQAQ daily candles change once a day; intraday live prices come from the exchange
 * snapshot, so reusing a recent history series avoids duplicate chart requests.
 */
export function getCachedHistory(itemId, platform, key, ttlMs) {
  if (!(ttlMs > 0)) return null;
  const rows = open().prepare('SELECT ts, value, fetched_at FROM history WHERE item_id = ? AND platform = ? AND key = ? ORDER BY ts ASC')
    .all(Number(itemId), Number(platform), key);
  if (!rows.length) return null;
  let latest = 0;
  for (const r of rows) { const t = Date.parse(r.fetched_at); if (Number.isFinite(t) && t > latest) latest = t; }
  if (!latest || Date.now() - latest > ttlMs) return null;
  return { timestamps: rows.map((r) => Number(r.ts)), values: rows.map((r) => Number(r.value)) };
}

const numOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const intOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

// ---------------- reads ----------------

function mapSnapshot(row) {
  let forecast = null;
  try { forecast = row.forecast_json ? JSON.parse(row.forecast_json) : null; } catch { forecast = null; }
  const snap = {
    itemId: Number(row.item_id), runId: Number(row.run_id), capturedAt: row.captured_at,
    buyPlatform: row.buy_platform, buyPrice: row.buy_price, buyPriceAlt: row.buy_price_alt,
    exitPrice: row.exit_price, exitKey: row.exit_key, netSteam: row.net_steam, ratio: row.ratio,
    steamBuyPrice: row.steam_buy_price, steamSellPrice: row.steam_sell_price,
    steamBuyNum: row.steam_buy_num, steamSellNum: row.steam_sell_num,
    buffSellPrice: row.buff_sell_price, buffBuyPrice: row.buff_buy_price, buffSellNum: row.buff_sell_num, buffBuyNum: row.buff_buy_num,
    yyypSellPrice: row.yyyp_sell_price, yyypBuyPrice: row.yyyp_buy_price, yyypSellNum: row.yyyp_sell_num, yyypBuyNum: row.yyyp_buy_num,
    turnoverNumber: row.turnover_number, maxPrice: row.max_price, spreadPct: row.spread_pct,
  };
  return { snap, forecast };
}

export function getItemsByRun(runId) {
  const rows = open().prepare(`
    SELECT s.*, i.market_hash_name, i.name, i.img, i.buff_id, i.yyyp_id, i.updated_at
    FROM snapshots s JOIN items i ON i.id = s.item_id
    WHERE s.run_id = ? ORDER BY s.ratio ASC, s.item_id ASC
  `).all(runId);
  return rows.map((row) => {
    const { snap, forecast } = mapSnapshot(row);
    return {
      ...snap,
      marketHashName: row.market_hash_name, name: row.name, img: row.img, buffId: row.buff_id, yyypId: row.yyyp_id,
      itemUpdatedAt: row.updated_at, forecast,
    };
  });
}

export function getActiveData() {
  const activeRun = getLatestSuccessRun();
  const savedConfig = getSavedSettings();
  return {
    activeRun,
    lastAttempt: getLatestRun(),
    savedConfig,
    items: activeRun ? getItemsByRun(activeRun.id) : [],
    runs: getRecentRuns(6),
  };
}

/**
 * Detail data: snapshot + forecast for one item in a run, plus raw history for the
 * Steam exit price and the chosen buy platform, and aligned points for charting.
 */
export function getItemDetail(itemId, runId = null) {
  const d = open();
  const run = runId ? getRun(runId) : getLatestSuccessRun();
  if (!run) return null;
  const id = Number(itemId);
  const row = d.prepare(`
    SELECT s.*, i.market_hash_name, i.name, i.img, i.buff_id, i.yyyp_id, i.updated_at
    FROM snapshots s JOIN items i ON i.id = s.item_id
    WHERE s.run_id = ? AND s.item_id = ?
  `).get(run.id, id);
  if (!row) return null;
  const { snap, forecast } = mapSnapshot(row);
  const cfg = run.config;
  const exitKey = snap.exitKey || (cfg.exitMode === 'buy' ? 'buy_price' : 'sell_price');
  const buyPid = snap.buyPlatform === 'BUFF' ? 1 : 2;
  const readSeries = (platform, key) => {
    const rows = d.prepare('SELECT ts, value FROM history WHERE item_id = ? AND platform = ? AND key = ? ORDER BY ts ASC').all(id, platform, key);
    return { timestamps: rows.map((r) => Number(r.ts)), values: rows.map((r) => Number(r.value)) };
  };
  const steam = readSeries(3, exitKey);
  const buy = readSeries(buyPid, 'sell_price');
  const altSteamKey = exitKey === 'buy_price' ? 'sell_price' : 'buy_price';
  const altSteam = readSeries(3, altSteamKey);
  return {
    run,
    item: {
      ...snap, marketHashName: row.market_hash_name, name: row.name, img: row.img, buffId: row.buff_id, yyypId: row.yyyp_id,
      itemUpdatedAt: row.updated_at, forecast,
      exitKey, buyPlatformId: buyPid,
    },
    history: { steamExit: steam, buyPlatform: buy, altSteam, exitKey, altSteamKey },
  };
}
