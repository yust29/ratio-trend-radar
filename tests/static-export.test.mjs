import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { staticIndexHtml, buildPayloads, writeStaticSite, writeStaticPoolSite } from '../src/static-export.mjs';

test('static index rewrites root-absolute assets and injects the static boot before app.js', () => {
  const html = [
    '<html><head><link rel="stylesheet" href="/styles.css"></head><body>',
    '<a href="/">home</a><a href="tutorial.html">tutorial</a>',
    '<script src="/vendor/echarts.min.js"></script><script src="/app.js" defer></script>',
    '</body></html>',
  ].join('');
  const out = staticIndexHtml(html);
  assert.ok(out.includes('href="styles.css"'));
  assert.ok(out.includes('href="./"'));
  assert.ok(out.includes('src="vendor/echarts.min.js"'));
  assert.ok(out.includes('src="app.js" defer'));
  assert.ok(!out.includes('src="/app.js"'));
  assert.ok(out.includes('href="tutorial.html"'));
  assert.ok(out.includes('window.__RADAR_STATIC__=true'));
  assert.ok(out.indexOf('window.__RADAR_STATIC__=true') < out.indexOf('src="app.js"'), 'boot must run before app.js');
});

test('buildPayloads produces static status/items payloads with no auth secrets', () => {
  const snapshot = {
    run: { id: 7, status: 'success', config: { topN: 50 }, stats: { itemsAvailable: 2 } },
    items: [{ itemId: 1 }, { itemId: 2 }],
    details: {},
    savedConfig: { topN: 50 },
    runs: [{ id: 7 }],
  };
  const p = buildPayloads(snapshot, '2026-12-26T02:30:00.000Z');
  assert.equal(p.status.static, true);
  assert.equal(p.status.sync.running, false);
  assert.equal(p.status.savedConfig.topN, 50);
  assert.equal(p.itemsPayload.items.length, 2);
  assert.equal(p.itemsPayload.static, true);
  const all = JSON.stringify(p);
  assert.ok(!/secret-token-value/.test(all));
  assert.ok(!all.includes('api-config.json'));
  assert.ok(!all.includes('apiToken'));
});

test('writeStaticSite copies public assets and JSON but never copies SQLite or the local API config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-static-'));
  const outDir = path.join(tmp, 'site');
  try {
    const status = { app: 'csqaq-radar', static: true, generatedAt: '2026-12-26T02:30:00.000Z' };
    const itemsPayload = { static: true, items: [{ itemId: 23977, name: 'x' }], savedConfig: { topN: 50 }, runs: [] };
    const details = { 23977: { item: { itemId: 23977 }, history: {} } };
    const r = writeStaticSite({ outDir, status, itemsPayload, details });
    assert.equal(r.items, 1);
    assert.equal(r.details, 1);
    const index = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.ok(index.includes('window.__RADAR_STATIC__=true'));
    assert.ok(index.includes('src="app.js" defer'));
    assert.ok(!index.includes('src="/app.js"'));
    assert.ok(fs.existsSync(path.join(outDir, 'app.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'styles.css')));
    assert.ok(fs.existsSync(path.join(outDir, 'vendor', 'echarts.min.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'tutorial.html')));
    assert.ok(fs.existsSync(path.join(outDir, '.nojekyll')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'status.json'), 'utf8')).static, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'items.json'), 'utf8')).items[0].itemId, 23977);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'details', '23977.json'), 'utf8')).item.itemId, 23977);
    assert.ok(!fs.existsSync(path.join(outDir, 'data', 'api-config.json')));
    assert.ok(!fs.existsSync(path.join(outDir, 'data', 'csqaq.db')));
    assert.ok(!fs.existsSync(path.join(outDir, 'data', 'csqaq.db-wal')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('writeStaticPoolSite writes the 200-pool data files and browser engine modules', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-static-pool-'));
  const outDir = path.join(tmp, 'site');
  try {
    const pool = { generatedAt: '2026-12-26T02:30:00.000Z', sortBy: 1, rankedBy: 'steam_buy', items: [{ itemId: 101 }] };
    const histories = { 101: { steamBuy: { timestamps: [1], values: [10] }, steamSell: { timestamps: [1], values: [11] }, buffSell: { timestamps: [1], values: [7] }, yyypSell: { timestamps: [1], values: [8] } } };
    const r = writeStaticPoolSite({
      outDir, status: { app: 'csqaq-radar', static: true }, itemsPayload: { items: [{ itemId: 101 }] },
      details: { 101: { item: { itemId: 101 } } }, pool, histories,
    });
    assert.equal(r.pool, 1);
    assert.equal(r.histories, 1);
    for (const f of ['config.mjs', 'forecast.mjs', 'static-core.mjs', 'static-worker.js', 'data/pool.json', 'data/status.json', 'data/items.json', 'data/details/101.json', 'data/history/101.json']) {
      assert.ok(fs.existsSync(path.join(outDir, f)), `missing ${f}`);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'pool.json'), 'utf8')).items[0].itemId, 101);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'history', '101.json'), 'utf8')).histories.yyypSell.values[0], 8);
    assert.ok(!fs.existsSync(path.join(outDir, 'data', 'api-config.json')));
    assert.ok(!fs.existsSync(path.join(outDir, 'data', 'csqaq.db')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
