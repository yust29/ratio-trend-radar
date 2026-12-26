#!/usr/bin/env node
// Local web application: static dashboard + JSON API + background sync + optional auto-sync timer.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DB_PATH, getActiveData, getSavedSettings, saveSavedSettings, getItemDetail,
  failInterruptedRuns, getLatestSuccessRun,
} from './db.mjs';
import { configFingerprint, estimateRequestCount, normalizeSettings } from './config.mjs';
import { runSync } from './sync.mjs';
import { MODEL_META, alignSeries, ratioOf } from './forecast.mjs';
import { getApiPublicInfo } from './csqaq-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

let syncJob = {
  running: false, stage: 'idle', message: '尚未同步', percent: 0, done: 0, total: 0,
  startedAt: null, finishedAt: null, error: null, logs: [], reason: null, runId: null,
};
let schedulerNextAt = null;
let schedulerTimer = null;

failInterruptedRuns();

function nowIso() { return new Date().toISOString(); }
function logSync(message) {
  const line = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })}  ${message}`;
  syncJob.logs.push(line);
  if (syncJob.logs.length > 30) syncJob.logs.splice(0, syncJob.logs.length - 30);
}
function scheduleNextFrom(config) {
  const m = normalizeSettings(config).autoSyncMinutes;
  schedulerNextAt = m > 0 ? Date.now() + m * 60_000 : null;
}
function publicJob() {
  return {
    running: syncJob.running, stage: syncJob.stage, message: syncJob.message, percent: syncJob.percent,
    done: syncJob.done, total: syncJob.total, startedAt: syncJob.startedAt, finishedAt: syncJob.finishedAt,
    error: syncJob.error, logs: syncJob.logs.slice(-8), reason: syncJob.reason, runId: syncJob.runId,
  };
}
function startSync(reason = 'manual') {
  if (syncJob.running) return false;
  const config = getSavedSettings();
  syncJob = {
    running: true, stage: 'boot', message: '准备同步…', percent: 0, done: 0, total: 0,
    startedAt: nowIso(), finishedAt: null, error: null, logs: [], reason, runId: null,
  };
  logSync('开始同步 CSQAQ 挂刀行情');
  runSync(config, {
    onStage: (s) => {
      syncJob.stage = s.stage || syncJob.stage;
      syncJob.message = s.message || syncJob.message;
      if (typeof s.percent === 'number') syncJob.percent = s.percent;
      if (typeof s.done === 'number') syncJob.done = s.done;
      if (typeof s.total === 'number') syncJob.total = s.total;
      logSync(s.message || '');
    },
    onLog: (m) => logSync(m),
  }).then((res) => {
    syncJob.running = false; syncJob.stage = 'done'; syncJob.percent = 100; syncJob.runId = res.runId;
    syncJob.message = `同步完成 · 分析 ${res.stats.itemsAvailable} 个标的 · 用时 ${Math.round(res.stats.durationMs / 1000)} 秒`;
    syncJob.finishedAt = nowIso();
    logSync(syncJob.message);
    scheduleNextFrom(config);
  }).catch((e) => {
    syncJob.running = false; syncJob.stage = 'error'; syncJob.error = String(e?.message || e);
    syncJob.message = '同步失败：' + syncJob.error; syncJob.finishedAt = nowIso();
    logSync(syncJob.message);
    scheduleNextFrom(config);
  });
  return true;
}

function startScheduler() {
  if (schedulerTimer) return;
  const cfg = getSavedSettings();
  if (cfg.autoSyncMinutes > 0) scheduleNextFrom(cfg);
  schedulerTimer = setInterval(() => {
    const current = getSavedSettings();
    if (current.autoSyncMinutes <= 0) { schedulerNextAt = null; return; }
    if (!syncJob.running && (!schedulerNextAt || Date.now() >= schedulerNextAt)) {
      schedulerNextAt = Date.now() + current.autoSyncMinutes * 60_000;
      startSync('auto');
    }
  }, 30_000);
  schedulerTimer.unref?.();
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}
function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('JSON 格式错误')); } });
    req.on('error', reject);
  });
}

function statusPayload() {
  const data = getActiveData();
  const savedConfig = data.savedConfig;
  return {
    app: 'csqaq-radar', now: nowIso(), dbPath: DB_PATH, api: getApiPublicInfo(),
    activeRun: data.activeRun, lastAttempt: data.lastAttempt, savedConfig,
    configMatchesActive: data.activeRun ? configFingerprint(data.activeRun.config) === configFingerprint(savedConfig) : false,
    estimateRequests: estimateRequestCount(savedConfig),
    sync: publicJob(),
    scheduler: { minutes: savedConfig.autoSyncMinutes, nextAt: schedulerNextAt ? new Date(schedulerNextAt).toISOString() : null, running: savedConfig.autoSyncMinutes > 0 },
    counts: { items: data.items.length, runs: data.runs.length },
    model: MODEL_META,
  };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { res.writeHead(400); return res.end('Bad Request'); }
  const file = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not Found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': path.extname(file) === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    fs.createReadStream(file).pipe(res);
  });
}

function openBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      // rundll32 avoids cmd.exe quote-escaping pitfalls with `start "" "url"`.
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', (e) => console.error(`无法自动打开浏览器：${e.message}。请手动打开 ${url}`));
    child.unref();
  } catch (e) {
    console.error(`无法自动打开浏览器：${e?.message || e}。请手动打开 ${url}`);
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`); } catch { return sendJson(res, 400, { error: 'bad url' }); }
  const pathname = url.pathname;
  try {
    if (pathname === '/api/status' && req.method === 'GET') return sendJson(res, 200, statusPayload());
    if (pathname === '/api/items' && req.method === 'GET') {
      const data = getActiveData();
      return sendJson(res, 200, {
        activeRun: data.activeRun, savedConfig: data.savedConfig, items: data.items, runs: data.runs,
        configMatchesActive: data.activeRun ? configFingerprint(data.activeRun.config) === configFingerprint(data.savedConfig) : false,
        now: nowIso(),
      });
    }
    const itemMatch = pathname.match(/^\/api\/items\/(\d+)$/);
    if (itemMatch && req.method === 'GET') {
      const runParam = url.searchParams.get('run');
      const detail = getItemDetail(Number(itemMatch[1]), runParam ? Number(runParam) : null);
      if (!detail) return sendJson(res, 404, { error: '未找到该标的或同步记录' });
      const aligned = alignSeries(detail.history.steamExit, detail.history.buyPlatform);
      const alignedOut = {
        timestamps: aligned.points.map((p) => p.t),
        steam: aligned.points.map((p) => p.S),
        buy: aligned.points.map((p) => p.B),
        ratio: aligned.points.map((p) => (p.B > 0 ? ratioOf(p.B, p.S) : null)),
      };
      return sendJson(res, 200, { ...detail, aligned: alignedOut });
    }
    if (pathname === '/api/sync' && req.method === 'POST') {
      if (syncJob.running) return sendJson(res, 409, { started: false, error: '已有同步任务在运行', sync: publicJob() });
      startSync('manual');
      return sendJson(res, 202, { started: true, sync: publicJob() });
    }
    if (pathname === '/api/settings' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const saved = saveSavedSettings(body);
      const active = getLatestSuccessRun();
      scheduleNextFrom(saved);
      return sendJson(res, 200, {
        saved: true, savedConfig: saved,
        configMatchesActive: active ? configFingerprint(active.config) === configFingerprint(saved) : false,
        estimateRequests: estimateRequestCount(saved),
      });
    }
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'API 不存在' });
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method Not Allowed'); }
    return serveStatic(req, res, pathname);
  } catch (e) {
    console.error('[server]', e);
    return sendJson(res, 500, { error: String(e?.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  startScheduler();
  const base = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
  console.log('挂刀雷达 CSQAQ Exchange Radar');
  console.log(`本地看板: ${base}`);
  console.log(`数据库:   ${DB_PATH}`);
  const apiInfo = getApiPublicInfo();
  console.log(`CSQAQ 官方 API: ${apiInfo.baseUrl} · Token ${apiInfo.configured ? `已配置（${apiInfo.tokenMasked}，来源 ${apiInfo.source}）` : '未配置'} · 限速 ${apiInfo.minIntervalMs}ms/次`);
  const run = getLatestSuccessRun();
  if (run) console.log(`最近成功同步: run#${run.id} · ${run.finishedAt}`);
  else console.log('尚无成功同步记录，请在看板右上角点击“同步最新行情”。');
  if (process.env.CSQAQ_NO_OPEN !== '1') {
    setTimeout(() => openBrowser(base), 450);
  }
});

process.on('SIGINT', () => { try { server.close(); } catch { /* ignore */ } process.exit(0); });
process.on('SIGTERM', () => { try { server.close(); } catch { /* ignore */ } process.exit(0); });
