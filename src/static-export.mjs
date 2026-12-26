#!/usr/bin/env node
// Write the precomputed GitHub Pages edition. Forecasts are computed once by
// static-sync.mjs for every allowed exitMode × buyPlatform variant; the browser
// only filters/selects among those JSON results and never runs the prediction engine.
import fs from 'node:fs';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const DEFAULT_OUT = path.join(PROJECT_ROOT, 'dist', 'pages');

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
  fs.writeFileSync(path.join(out, '.nojekyll'), '', 'utf8');
  return { out, indexFile };
}

/**
 * Write status/items + candidate pool + raw histories + precomputed forecast variants.
 * No model code, Web Worker, token, SQLite DB or local API config is published.
 */
export function writeStaticVariantsSite({ outDir = DEFAULT_OUT, status, itemsPayload, pool, histories, variants, defaultVariant = 'sell-auto' }) {
  const { out, indexFile } = prepareOut(outDir);
  const dataDir = path.join(out, 'data');
  fs.mkdirSync(path.join(dataDir, 'history'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'variants'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'status.json'), JSON.stringify(status), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'items.json'), JSON.stringify(itemsPayload), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'pool.json'), JSON.stringify(pool), 'utf8');

  const variantList = Object.values(variants || {});
  const index = {
    generatedAt: status?.generatedAt || null, defaultKey: defaultVariant,
    variants: variantList.map((v) => ({
      key: v.key, exitMode: v.exitMode, buyPlatform: v.buyPlatform,
      cooldownDays: v.cooldownDays, tolerancePct: v.tolerancePct,
      count: v.items?.length || 0, available: v.available ?? null,
    })),
  };
  fs.writeFileSync(path.join(dataDir, 'variants', 'index.json'), JSON.stringify(index), 'utf8');
  let variantCount = 0;
  for (const v of variantList) {
    if (!/^[a-z]+-[A-Za-z]+$/.test(String(v.key))) continue;
    fs.writeFileSync(path.join(dataDir, 'variants', `${v.key}.json`), JSON.stringify(v), 'utf8');
    variantCount++;
  }
  let historyCount = 0;
  for (const [id, rawHistories] of Object.entries(histories || {})) {
    if (!/^\d+$/.test(String(id))) continue;
    fs.writeFileSync(path.join(dataDir, 'history', `${id}.json`), JSON.stringify({ id: Number(id), histories: rawHistories }), 'utf8');
    historyCount++;
  }
  return {
    outDir: out, items: itemsPayload.items?.length || 0, pool: pool?.items?.length || 0,
    variants: variantCount, histories: historyCount, indexFile,
  };
}
