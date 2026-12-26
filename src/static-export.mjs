#!/usr/bin/env node
// Export the current active run to a fully static GitHub Pages site (public/ + data/*.json).
// No server, token, or SQLite database is copied into the published output.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT, getActiveData, getItemDetail } from './db.mjs';
import { alignSeries, ratioOf, MODEL_META } from './forecast.mjs';

const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const DEFAULT_OUT = path.join(PROJECT_ROOT, 'dist', 'pages');
const ENGINE_FILES = ['config.mjs', 'forecast.mjs', 'static-core.mjs'];

/** Build the JSON payloads that mirror GET /api/status, /api/items and /api/items/:id. */
export function buildStaticSnapshotFromDb() {
  const data = getActiveData();
  const activeRun = data.activeRun;
  if (!activeRun) throw new Error('没有成功的同步记录，无法导出静态站点。请先运行一次同步。');
  const items = data.items || [];
  const details = {};
  for (const it of items) {
    const d = getItemDetail(it.itemId, activeRun.id);
    if (!d) continue;
    const aligned = alignSeries(d.history.steamExit, d.history.buyPlatform);
    details[it.itemId] = {
      ...d,
      aligned: {
        timestamps: aligned.points.map((p) => p.t),
        steam: aligned.points.map((p) => p.S),
        buy: aligned.points.map((p) => p.B),
        ratio: aligned.points.map((p) => (p.B > 0 ? ratioOf(p.B, p.S) : null)),
      },
    };
  }
  return { run: activeRun, items, details, savedConfig: data.savedConfig, runs: data.runs };
}

export function buildPayloads(snapshot, generatedAt = new Date().toISOString()) {
  const { run: activeRun, items, details, savedConfig, runs } = snapshot;
  const status = {
    app: 'csqaq-radar', static: true, generatedAt,
    api: { configured: true },
    activeRun,
    lastAttempt: null,
    savedConfig,
    configMatchesActive: true,
    estimateRequests: 0,
    sync: { running: false, stage: 'idle', percent: 100, message: '静态快照 · 由 GitHub Actions 更新' },
    scheduler: { minutes: 0, nextAt: null, running: false },
    counts: { items: items.length, runs: runs?.length || 0 },
    model: MODEL_META,
  };
  const itemsPayload = {
    static: true, generatedAt, activeRun, savedConfig, items, runs: runs || [],
    configMatchesActive: true, now: generatedAt,
  };
  return { status, itemsPayload, details };
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

/** Rewrite the local-server index into a subpath-safe GitHub Pages entry. */
export function staticIndexHtml(html) {
  let out = String(html);
  out = out.replace(/href="\/"/g, 'href="./"');
  out = out.replace(/(href|src)="\/(?![\/])/g, '$1="');
  const boot = '<script>window.__RADAR_STATIC__=true;window.__RADAR_STATIC_BASE__=\'data/\';</script>';
  if (!out.includes('__RADAR_STATIC__=true')) {
    out = out.replace(/<script src="app\.js" defer><\/script>/, `${boot}\n  <script src="app.js" defer></script>`);
  }
  return out;
}

function prepareOut(outDir) {
  const out = path.resolve(outDir);
  const root = path.resolve(PROJECT_ROOT);
  if (out === root || out === path.parse(out).root) throw new Error('拒绝写入项目根目录或磁盘根目录，请指定 dist/pages 之类的输出目录。');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  copyDir(PUBLIC_DIR, out);
  const indexFile = path.join(out, 'index.html');
  fs.writeFileSync(indexFile, staticIndexHtml(fs.readFileSync(indexFile, 'utf8')), 'utf8');
  // Browser-side model engine for static parameter recomputation (no Node imports).
  for (const name of ENGINE_FILES) fs.copyFileSync(path.join(PROJECT_ROOT, 'src', name), path.join(out, name));
  fs.writeFileSync(path.join(out, '.nojekyll'), '', 'utf8');
  return { out, indexFile };
}

/**
 * Write a complete static site. Only public assets and exported JSON are written;
 * data/api-config.json and data/csqaq.db are never copied.
 */
export function writeStaticSite({ outDir = DEFAULT_OUT, status, itemsPayload, details }) {
  const { out, indexFile } = prepareOut(outDir);
  fs.mkdirSync(path.join(out, 'data', 'details'), { recursive: true });
  fs.writeFileSync(path.join(out, 'data', 'status.json'), JSON.stringify(status), 'utf8');
  fs.writeFileSync(path.join(out, 'data', 'items.json'), JSON.stringify(itemsPayload), 'utf8');
  let detailCount = 0;
  for (const [id, detail] of Object.entries(details || {})) {
    if (!/^\d+$/.test(String(id))) continue;
    fs.writeFileSync(path.join(out, 'data', 'details', `${id}.json`), JSON.stringify(detail), 'utf8');
    detailCount++;
  }
  return { outDir: out, items: (itemsPayload.items || []).length, details: detailCount, indexFile };
}

/**
 * Write the pool-based GitHub Pages edition: default forecasts + 200-item raw pool +
 * per-item raw histories for browser-side filtering and Web Worker recomputation.
 */
export function writeStaticPoolSite({ outDir = DEFAULT_OUT, status, itemsPayload, details, pool, histories }) {
  const { out, indexFile } = prepareOut(outDir);
  fs.mkdirSync(path.join(out, 'data', 'details'), { recursive: true });
  fs.mkdirSync(path.join(out, 'data', 'history'), { recursive: true });
  fs.writeFileSync(path.join(out, 'data', 'status.json'), JSON.stringify(status), 'utf8');
  fs.writeFileSync(path.join(out, 'data', 'items.json'), JSON.stringify(itemsPayload), 'utf8');
  fs.writeFileSync(path.join(out, 'data', 'pool.json'), JSON.stringify(pool), 'utf8');
  let detailCount = 0;
  for (const [id, detail] of Object.entries(details || {})) {
    if (!/^\d+$/.test(String(id))) continue;
    fs.writeFileSync(path.join(out, 'data', 'details', `${id}.json`), JSON.stringify(detail), 'utf8');
    detailCount++;
  }
  let historyCount = 0;
  for (const [id, rawHistories] of Object.entries(histories || {})) {
    if (!/^\d+$/.test(String(id))) continue;
    fs.writeFileSync(path.join(out, 'data', 'history', `${id}.json`), JSON.stringify({ id: Number(id), histories: rawHistories }), 'utf8');
    historyCount++;
  }
  return { outDir: out, items: (itemsPayload.items || []).length, pool: (pool?.items || []).length, details: detailCount, histories: historyCount, indexFile };
}

function dirBytes(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return total;
}

export function exportStaticSite(outDir = DEFAULT_OUT) {
  const snapshot = buildStaticSnapshotFromDb();
  const payloads = buildPayloads(snapshot);
  const result = writeStaticSite({ outDir, ...payloads });
  return { ...result, bytes: dirBytes(result.outDir), runId: snapshot.run.id, finishedAt: snapshot.run.finishedAt };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const outArg = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_OUT;
  const distRoot = path.join(PROJECT_ROOT, 'dist');
  if (!(outArg + path.sep).startsWith(distRoot + path.sep) && outArg !== distRoot) {
    console.error('为了安全，命令行导出的输出目录必须位于项目的 dist/ 下，例如：node src/static-export.mjs dist/pages');
    process.exit(1);
  }
  try {
    const r = exportStaticSite(outArg);
    console.log(`静态站点已导出：${r.outDir}`);
    console.log(`来源 run#${r.runId}（${r.finishedAt}）· ${r.items} 个标的 · ${r.details} 份详情 · 约 ${(r.bytes / 1024 / 1024).toFixed(2)} MB`);
    console.log('入口：index.html（含 data/status.json、data/items.json、data/details/*.json）');
  } catch (e) {
    console.error('导出失败：' + (e?.message || e));
    process.exit(1);
  }
}
