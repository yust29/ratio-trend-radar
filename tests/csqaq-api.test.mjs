import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CsqaqApiClient, CsqaqApiError, loadApiConfig, maskToken } from '../src/csqaq-api.mjs';

const BASE = 'https://example.test/api/v1';
const cfg = (extra = {}) => ({ token: 'TEST_TOKEN_123456789', baseUrl: BASE, minIntervalMs: 0, autoBindIp: true, ...extra });
const resp = (status, body, headers = {}) => ({
  status, headers: new Headers(headers),
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});
const noSleep = async () => {};

test('loadApiConfig: file token, env/override priority and masked public info', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csqaq-config-test-'));
  const file = path.join(dir, 'api-config.json');
  fs.writeFileSync(file, JSON.stringify({ token: 'FILE_TOKEN_ABCDEFGH', baseUrl: 'https://file.example/api/v1', minIntervalMs: 1200, ipWhitelistHint: '203.0.113.9' }));
  try {
    const fromFile = loadApiConfig({ configFile: file, token: undefined, baseUrl: undefined, minIntervalMs: undefined });
    // env may override in a developer shell; only assert the file path when env is absent.
    if (!process.env.CSQAQ_API_TOKEN) {
      assert.equal(fromFile.source, 'file');
      assert.equal(fromFile.token, 'FILE_TOKEN_ABCDEFGH');
      assert.equal(fromFile.baseUrl, 'https://file.example/api/v1');
      assert.equal(fromFile.minIntervalMs, 1200);
      assert.equal(fromFile.ipWhitelistHint, '203.0.113.9');
      assert.equal(fromFile.autoBindIp, true);
    }
    const over = loadApiConfig({ configFile: file, token: 'OVERRIDE_TOKEN_XYZ', baseUrl: BASE + '/', minIntervalMs: 100 });
    assert.equal(over.source, 'override');
    assert.equal(over.token, 'OVERRIDE_TOKEN_XYZ');
    assert.equal(over.baseUrl, BASE);
    assert.equal(over.minIntervalMs, 100);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(maskToken(''), '');
  assert.equal(maskToken('short'), '••••');
  assert.equal(maskToken('TESTTOKEN_ABCDEFGH_1234'), 'TEST••••1234');
  assert.ok(!maskToken('TESTTOKEN_ABCDEFGH_1234').includes('ABCDEFGH_12'));
});

test('exchangeList sends official endpoint, ApiToken header and JSON body', async () => {
  const calls = [];
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: false }), sleep: noSleep,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return resp(200, { code: 200, msg: 'Success', data: [{ id: 1597, name: 'MP9 | 致命毒药' }] }); },
  });
  const rows = await client.exchangeList({ page_index: 1, res: 0, platforms: 'BUFF-YYYP', sort_by: 1, min_price: 1, max_price: 5000, turnover: 10, text: '' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 1597);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/info/exchange_detail`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.ApiToken, 'TEST_TOKEN_123456789');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { page_index: 1, res: 0, platforms: 'BUFF-YYYP', sort_by: 1, min_price: 1, max_price: 5000, turnover: 10, text: '' });
  assert.equal(client.requestCount, 1);
});

test('chart maps good_id/period/platform and treats empty data as null (not an error)', async () => {
  const bodies = [];
  const replies = [
    resp(200, { code: 200, msg: 'Success', data: { timestamp: [1, 2], num_data: [3, 4], main_data: [10, 11] } }),
    resp(200, { code: 200, msg: 'Success', data: { timestamp: [], num_data: [], main_data: [] } }),
  ];
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: false }), sleep: noSleep,
    fetchImpl: async (url, init) => { bodies.push({ url, body: JSON.parse(init.body), auth: init.headers.ApiToken }); return replies.shift(); },
  });
  const c1 = await client.chart({ goodId: 7310, platform: 3, key: 'buy_price', period: '1095' });
  assert.deepEqual(c1, { timestamp: [1, 2], main_data: [10, 11], num_data: [3, 4] });
  assert.equal(bodies[0].url, `${BASE}/info/chart`);
  assert.deepEqual(bodies[0].body, { good_id: '7310', key: 'buy_price', platform: 3, period: '1095', style: 'all_style' });
  assert.equal(bodies[0].auth, 'TEST_TOKEN_123456789');
  const c2 = await client.chart({ goodId: 999999999, platform: 3, key: 'buy_price', period: '1095' });
  assert.equal(c2, null);
});

test('429 rate limit backs off and retries without dropping the original error type', async () => {
  let n = 0; const sleeps = [];
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: false, minIntervalMs: 100 }), sleep: async (ms) => { sleeps.push(ms); },
    fetchImpl: async () => {
      n++;
      if (n === 1) return resp(429, { code: 429, msg: '请求过快' }, { 'retry-after': '1' });
      return resp(200, { code: 200, msg: 'Success', data: [{ id: 1 }] });
    },
  });
  const rows = await client.exchangeList({ page_index: 1, res: 0, platforms: 'BUFF-YYYP', sort_by: 1 });
  assert.equal(rows.length, 1);
  assert.equal(n, 2);
  assert.ok(sleeps.includes(1000), 'honours Retry-After: 1 second');
  assert.equal(client.rateLimitRetries, 1);
});

test('persistent 429 exhausts retries and raises a rate-limit error', async () => {
  let n = 0;
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: false }), sleep: noSleep,
    fetchImpl: async () => { n++; return resp(429, { code: 429, msg: '请求过快' }); },
  });
  await assert.rejects(() => client.exchangeList({ page_index: 1, res: 0, platforms: 'BUFF-YYYP', sort_by: 1 }), (e) => e instanceof CsqaqApiError && e.kind === 'rate');
  assert.equal(n, 4, '1 initial + 3 retries');
});

test('auth failure automatically calls bind_local_ip once and retries the original request', async () => {
  const calls = [];
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: true }), sleep: noSleep,
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.ApiToken, body: init.body });
      if (calls.length === 1) return resp(401, { code: 401, msg: '当前IP不在白名单中' });
      if (calls.length === 2) return resp(200, { code: 200, msg: 'Success', data: '绑定IP更新成功，当前绑定IP为：203.0.113.9' });
      return resp(200, { code: 200, msg: 'Success', data: [{ id: 7 }] });
    },
  });
  const rows = await client.exchangeList({ page_index: 1, res: 0, platforms: 'BUFF-YYYP', sort_by: 1 });
  assert.equal(rows[0].id, 7);
  assert.deepEqual(calls.map((c) => c.url), [`${BASE}/info/exchange_detail`, `${BASE}/sys/bind_local_ip`, `${BASE}/info/exchange_detail`]);
  assert.ok(calls.every((c) => c.auth === 'TEST_TOKEN_123456789'));
  assert.equal(calls[1].body, '{}');
  assert.equal(client.boundIpTried, true);
});

test('auth failure with autoBindIp disabled raises auth error without calling bind endpoint', async () => {
  const calls = [];
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: false }), sleep: noSleep,
    fetchImpl: async (url) => { calls.push(url); return resp(401, { code: 401, msg: 'Token 无效' }); },
  });
  await assert.rejects(() => client.exchangeList({ page_index: 1, res: 0, platforms: 'BUFF-YYYP', sort_by: 1 }), (e) => e instanceof CsqaqApiError && e.kind === 'auth');
  assert.deepEqual(calls, [`${BASE}/info/exchange_detail`]);
});

test('missing token fails fast as a config error and sends no HTTP request', async () => {
  let requested = 0;
  const client = new CsqaqApiClient({
    config: cfg({ token: '', autoBindIp: false }), sleep: noSleep,
    fetchImpl: async () => { requested++; return resp(200, { code: 200, data: [] }); },
  });
  assert.equal(client.configured, false);
  await assert.rejects(() => client.exchangeList({}), (e) => e instanceof CsqaqApiError && e.kind === 'config');
  assert.equal(requested, 0);
});

test('serialised requests respect the configured minimum interval', async () => {
  const times = [];
  const client = new CsqaqApiClient({
    config: cfg({ autoBindIp: false, minIntervalMs: 60 }),
    fetchImpl: async () => { times.push(Date.now()); return resp(200, { code: 200, msg: 'Success', data: [] }); },
  });
  await client.exchangeList({});
  await client.exchangeList({});
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 50, `expected >= ~60ms spacing, got ${times[1] - times[0]}ms`);
});
