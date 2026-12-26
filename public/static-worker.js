// Browser Web Worker for the GitHub Pages static edition: selects from the exported
// candidate pool and recomputes forecasts locally. It never calls the CSQAQ API.
import { selectPoolItems, analyzeStaticSelection } from './static-core.mjs';

let baseUrl = '';
const historyCache = new Map();

async function getJson(rel) {
  const res = await fetch(new URL(rel, baseUrl).href, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`加载 ${rel} 失败（HTTP ${res.status}）`);
  return res.json();
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  if (msg.type !== 'recompute') return;
  const started = Date.now();
  try {
    baseUrl = msg.baseUrl;
    const pool = await getJson('data/pool.json');
    const incoming = msg.config || {};
    // The exported base pool is already queried with these fixed conditions; clamp again
    // so a stale localStorage entry cannot pretend the page can widen the pool.
    const config = {
      ...incoming,
      exitMode: 'sell',
      turnoverMin: Math.max(20, Number(incoming.turnoverMin) || 0),
      minPrice: Math.max(5, Number(incoming.minPrice) || 0),
    };
    const selected = selectPoolItems(pool.items || [], config);
    if (!selected.length) throw new Error('当前筛选条件下候选池里没有可用标的，请放宽价格、成交、关键词或平台条件。');
    await mapLimit(selected.map(({ quote }) => Number(quote.itemId)), 6, async (id) => {
      if (historyCache.has(id)) return;
      const raw = await getJson(`data/history/${id}.json`);
      historyCache.set(id, raw.histories || {});
    });
    const histories = new Map();
    for (const { quote } of selected) {
      const id = Number(quote.itemId);
      histories.set(id, historyCache.get(id) || {});
    }
    const now = Date.parse(pool.generatedAt || '') || Date.now();
    const result = analyzeStaticSelection(selected, histories, config, now);
    const available = result.items.filter((it) => it.forecast?.available).length;
    self.postMessage({
      type: 'result',
      items: result.items, details: result.details, summary: result.summary, counts: result.counts,
      config: result.config, poolSize: (pool.items || []).length, poolGeneratedAt: pool.generatedAt || null,
      poolRankedBy: pool.rankedBy || null, itemsAvailable: available,
      durationMs: Date.now() - started, computedAt: new Date().toISOString(),
    });
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err?.message || err) });
  }
};
