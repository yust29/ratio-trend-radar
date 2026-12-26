import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { staticIndexHtml, writeStaticVariantsSite } from '../src/static-export.mjs';

test('static index rewrites root-absolute assets and injects the static boot before app.js', () => {
  const html = [
    '<html><head><link rel="stylesheet" href="/styles.css"></head><body>',
    '<a href="/">home</a>',
    '<script src="/vendor/echarts.min.js"></script><script src="/app.js" defer></script>',
    '</body></html>',
  ].join('');
  const out = staticIndexHtml(html);
  assert.ok(out.includes('href="styles.css"'));
  assert.ok(out.includes('href="./"'));
  assert.ok(out.includes('src="vendor/echarts.min.js"'));
  assert.ok(out.includes('src="app.js" defer'));
  assert.ok(!out.includes('src="/app.js"'));
  assert.ok(out.includes('window.__RADAR_STATIC__=true'));
  assert.ok(out.indexOf('window.__RADAR_STATIC__=true') < out.indexOf('src="app.js"'), 'boot must run before app.js');
});

test('writeStaticVariantsSite publishes precomputed variants, pool, raw histories and no engine/worker code', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-static-variants-'));
  const outDir = path.join(tmp, 'site');
  try {
    const variants = {
      'sell-auto': {
        key: 'sell-auto', exitMode: 'sell', buyPlatform: 'auto', cooldownDays: 7, tolerancePct: 1,
        generatedAt: '2026-12-26T02:30:00.000Z', summary: { backtest: { nPairs: 10 } }, counts: { directionUp: 1 }, available: 1,
        items: [{ itemId: 101, ratio: 0.7, forecast: { available: true } }],
      },
      'buy-auto': {
        key: 'buy-auto', exitMode: 'buy', buyPlatform: 'auto', cooldownDays: 7, tolerancePct: 1,
        generatedAt: '2026-12-26T02:30:00.000Z', summary: {}, counts: {}, available: 1,
        items: [{ itemId: 101, ratio: 0.75, forecast: { available: true } }],
      },
    };
    const pool = { generatedAt: '2026-12-26T02:30:00.000Z', sortBy: 0, rankedBy: 'steam_sell', items: [{ itemId: 101 }] };
    const histories = { 101: {
      steamBuy: { timestamps: [1], values: [10] }, steamSell: { timestamps: [1], values: [11] },
      buffSell: { timestamps: [1], values: [7] }, yyypSell: { timestamps: [1], values: [8] },
    } };
    const r = writeStaticVariantsSite({
      outDir, status: { app: 'csqaq-radar', static: true, generatedAt: '2026-12-26T02:30:00.000Z' },
      itemsPayload: { static: true, items: variants['sell-auto'].items, savedConfig: { topN: 200 } },
      pool, histories, variants, defaultVariant: 'sell-auto',
    });
    assert.equal(r.pool, 1);
    assert.equal(r.histories, 1);
    assert.equal(r.variants, 2);
    for (const f of ['index.html', 'app.js', 'styles.css', '.nojekyll', 'data/status.json', 'data/items.json', 'data/pool.json', 'data/history/101.json', 'data/variants/index.json', 'data/variants/sell-auto.json', 'data/variants/buy-auto.json']) {
      assert.ok(fs.existsSync(path.join(outDir, f)), `missing ${f}`);
    }
    const index = JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'variants', 'index.json'), 'utf8'));
    assert.equal(index.defaultKey, 'sell-auto');
    assert.deepEqual(index.variants.map((v) => v.key).sort(), ['buy-auto', 'sell-auto']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'variants', 'buy-auto.json'), 'utf8')).items[0].ratio, 0.75);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'data', 'history', '101.json'), 'utf8')).histories.yyypSell.values[0], 8);
    // The browser must only read precomputed data; no forecasting code or worker is published.
    for (const f of ['static-worker.js', 'forecast.mjs', 'static-core.mjs', 'config.mjs', 'data/details', 'data/api-config.json', 'data/csqaq.db']) {
      assert.ok(!fs.existsSync(path.join(outDir, f)), `unexpected published file ${f}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
