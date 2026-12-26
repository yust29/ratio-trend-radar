// Official CSQAQ Open API client.
// Docs: https://docs.csqaq.com/  (base: https://api.csqaq.com/api/v1)
// Auth: ApiToken header + whitelisted/bound IP. Rate limit: 1 request / second / IP.
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
export const DEFAULT_API_BASE = 'https://api.csqaq.com/api/v1';
export const DEFAULT_API_CONFIG_FILE = path.join(ROOT_DIR, 'data', 'api-config.json');
const DEFAULT_MIN_INTERVAL_MS = 1050;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CsqaqApiError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'CsqaqApiError';
    this.kind = info.kind || 'api'; // config | auth | rate | network | server | http | business | format
    this.code = info.code ?? null;
    this.httpStatus = info.httpStatus ?? null;
    this.requestId = info.requestId ?? null;
    this.businessCode = info.businessCode ?? null;
  }
}

/**
 * Resolve API credentials. Priority: explicit overrides > environment > data/api-config.json.
 * Never logs or returns the full token to the browser; /api/status only exposes a masked form.
 */
export function loadApiConfig(overrides = {}) {
  const configFile = overrides.configFile || process.env.CSQAQ_API_CONFIG || DEFAULT_API_CONFIG_FILE;
  let fileCfg = {};
  try {
    if (fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (parsed && typeof parsed === 'object') fileCfg = parsed;
    }
  } catch { fileCfg = {}; }

  const envToken = process.env.CSQAQ_API_TOKEN;
  let token = '', source = 'missing';
  if (overrides.token) { token = String(overrides.token); source = 'override'; }
  else if (envToken) { token = String(envToken); source = 'env'; }
  else if (fileCfg.token) { token = String(fileCfg.token); source = 'file'; }
  token = token.trim();

  const baseUrl = String(overrides.baseUrl ?? process.env.CSQAQ_API_BASE_URL ?? fileCfg.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const rawInterval = overrides.minIntervalMs ?? process.env.CSQAQ_API_MIN_INTERVAL_MS ?? fileCfg.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const minIntervalMs = Math.max(0, Number.isFinite(Number(rawInterval)) ? Number(rawInterval) : DEFAULT_MIN_INTERVAL_MS);
  const autoBindIp = overrides.autoBindIp ?? (process.env.CSQAQ_AUTO_BIND_IP != null ? process.env.CSQAQ_AUTO_BIND_IP !== '0' : fileCfg.autoBindIp !== false);
  const ipWhitelistHint = overrides.ipWhitelistHint ?? fileCfg.ipWhitelistHint ?? null;

  return { token, source, tokenConfigured: !!token, baseUrl, minIntervalMs, autoBindIp, ipWhitelistHint, configFile };
}

export function maskToken(token) {
  const t = String(token || '');
  if (!t) return '';
  if (t.length <= 8) return '••••';
  return `${t.slice(0, 4)}••••${t.slice(-4)}`;
}

export function getApiPublicInfo() {
  const c = loadApiConfig();
  return {
    configured: c.tokenConfigured,
    baseUrl: c.baseUrl,
    source: c.source,
    tokenMasked: maskToken(c.token),
    minIntervalMs: c.minIntervalMs,
    autoBindIp: c.autoBindIp,
    ipWhitelistHint: c.ipWhitelistHint,
    configFile: c.configFile.startsWith(ROOT_DIR) ? path.relative(ROOT_DIR, c.configFile) : c.configFile,
  };
}

function isAuthFailure(httpStatus, code, msg) {
  if (httpStatus === 401 || httpStatus === 403) return true;
  if (Number(code) === 400 || Number(code) === 401 || Number(code) === 403) return true;
  return /白名单|whitelist|未授权|unauthor|token.{0,12}(无效|错误|失效|不存在)|令牌.{0,12}(无效|错误|失效)/i.test(String(msg || ''));
}

export class CsqaqApiClient {
  constructor(opts = {}) {
    const cfg = opts.config ? { ...opts.config } : loadApiConfig(opts);
    this.cfg = {
      token: String(cfg.token || '').trim(),
      baseUrl: String(cfg.baseUrl || DEFAULT_API_BASE).replace(/\/+$/, ''),
      minIntervalMs: Math.max(0, Number.isFinite(Number(cfg.minIntervalMs)) ? Number(cfg.minIntervalMs) : DEFAULT_MIN_INTERVAL_MS),
      autoBindIp: cfg.autoBindIp !== false,
    };
    this.onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.sleep = opts.sleep || defaultSleep;
    this.queue = Promise.resolve();
    this.lastFinished = 0;
    this.boundIpTried = false;
    this.requestCount = 0;
    this.rateLimitRetries = 0;
  }

  get configured() { return !!this.cfg.token; }
  get minIntervalMs() { return this.cfg.minIntervalMs; }

  /** Serialise every HTTP request and keep at least minIntervalMs between response and next request. */
  _enqueue(task) {
    const run = async () => {
      const wait = this.cfg.minIntervalMs - (Date.now() - this.lastFinished);
      if (wait > 0) await this.sleep(wait);
      try { return await task(); }
      finally { this.lastFinished = Date.now(); }
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  async _raw(method, apiPath, body) {
    if (!this.cfg.token) throw new CsqaqApiError('未配置 CSQAQ 官方 API Token。请设置环境变量 CSQAQ_API_TOKEN，或在 data/api-config.json 中写入 {"token":"你的令牌"}。', { kind: 'config' });
    return this._enqueue(async () => {
      this.requestCount++;
      const init = {
        method,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ApiToken: this.cfg.token,
          'User-Agent': 'csqaq-radar/2.0 (local research dashboard)',
        },
        signal: AbortSignal.timeout(30_000),
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await this.fetchImpl(this.cfg.baseUrl + apiPath, init);
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON response */ }
      return { httpStatus: res.status, headers: res.headers, json, text };
    });
  }

  async bindLocalIp() {
    if (!this.cfg.token) return false;
    try {
      const r = await this._raw('POST', '/sys/bind_local_ip', {});
      const j = r.json;
      if (j && Number(j.code) === 200) {
        this.onLog(`CSQAQ 官方 API 已绑定当前出口 IP：${j.data || '成功'}`);
        return true;
      }
      this.onLog(`CSQAQ 官方 API 自动绑定 IP 失败：${j?.msg || j?.data || `HTTP ${r.httpStatus}`}`);
      return false;
    } catch (e) {
      this.onLog(`CSQAQ 官方 API 自动绑定 IP 失败：${e?.message || e}`);
      return false;
    }
  }

  async _request(apiPath, { method = 'POST', body, retries = 3, allowNotFound = false } = {}) {
    let authRetried = false;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let r;
      try {
        r = await this._raw(method, apiPath, body);
      } catch (e) {
        if (e instanceof CsqaqApiError) throw e;
        if (attempt < retries) {
          const wait = Math.max(this.cfg.minIntervalMs, 1200) * (attempt + 1);
          this.onLog(`CSQAQ API 网络异常（${e?.name === 'TimeoutError' ? '超时' : (e?.message || e)}），${Math.ceil(wait / 1000)} 秒后重试…`);
          await this.sleep(wait);
          continue;
        }
        throw new CsqaqApiError(`CSQAQ API 网络请求失败：${e?.message || e}`, { kind: 'network' });
      }

      const j = r.json;
      const code = j ? Number(j.code) : null;
      const msg = j?.msg || j?.message || '';
      const requestId = j?.request_id || null;

      if (r.httpStatus === 429 || r.httpStatus === 503 || code === 429 || code === 503) {
        this.rateLimitRetries++;
        if (attempt < retries) {
          const retryAfter = Number(r.headers?.get?.('retry-after'));
          const wait = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.max(this.cfg.minIntervalMs, 1800 * (attempt + 1));
          this.onLog(`CSQAQ API 限流（官方限制 1 次/秒），${Math.ceil(wait / 1000)} 秒后重试…`);
          await this.sleep(wait);
          continue;
        }
        throw new CsqaqApiError(`CSQAQ API 请求过频（官方限制 1 次/秒），重试后仍未成功：${msg || `HTTP ${r.httpStatus}`}`, { kind: 'rate', code, httpStatus: r.httpStatus, requestId, businessCode: code });
      }

      if ([500, 502, 504].includes(r.httpStatus) || (code != null && code >= 500 && code < 600)) {
        if (attempt < retries) {
          const wait = Math.max(this.cfg.minIntervalMs, 1500 * (attempt + 1));
          this.onLog(`CSQAQ API 服务端异常（${msg || `HTTP ${r.httpStatus}`}），${Math.ceil(wait / 1000)} 秒后重试…`);
          await this.sleep(wait);
          continue;
        }
        throw new CsqaqApiError(`CSQAQ API 服务端异常：${msg || `HTTP ${r.httpStatus}`}`, { kind: 'server', code, httpStatus: r.httpStatus, requestId, businessCode: code });
      }

      if (isAuthFailure(r.httpStatus, code, msg)) {
        if (!this.boundIpTried && this.cfg.autoBindIp && !authRetried) {
          this.boundIpTried = true;
          authRetried = true;
          this.onLog(`CSQAQ API 鉴权失败（${msg || `code ${code}`}），尝试用 ApiToken 绑定当前出口 IP…`);
          const bound = await this.bindLocalIp();
          if (bound) {
            await this.sleep(Math.max(this.cfg.minIntervalMs, 1100));
            attempt--; // give the original request one more chance
            continue;
          }
        }
        throw new CsqaqApiError(`CSQAQ API 鉴权失败：${msg || `code ${code ?? r.httpStatus}`}。请检查 ApiToken 是否有效、当前出口 IP 是否在令牌白名单中（官方允许通过 bind_local_ip 接口绑定当前 IP）。`, { kind: 'auth', code, httpStatus: r.httpStatus, requestId, businessCode: code });
      }

      if (allowNotFound && (r.httpStatus === 404 || code === 404)) return null;
      if (r.httpStatus < 200 || r.httpStatus >= 300 || !j) {
        throw new CsqaqApiError(`CSQAQ API 返回异常（HTTP ${r.httpStatus}${msg ? ` · ${msg}` : ''}）`, { kind: 'http', code, httpStatus: r.httpStatus, requestId, businessCode: code });
      }
      if (code !== 200) {
        throw new CsqaqApiError(`CSQAQ API 业务错误（code ${code ?? '?'}）：${msg || '未知错误'}`, { kind: 'business', code, httpStatus: r.httpStatus, requestId, businessCode: code });
      }
      return j.data;
    }
    throw new CsqaqApiError('CSQAQ API 请求失败（未知原因）', { kind: 'unknown' });
  }

  async exchangeList(payload) {
    const data = await this._request('/info/exchange_detail', { method: 'POST', body: payload });
    if (!Array.isArray(data)) throw new CsqaqApiError('CSQAQ 挂刀行情响应格式异常（data 不是数组）', { kind: 'format' });
    return data;
  }

  /**
   * @returns {{timestamp:number[], main_data:number[], num_data:any[]}|null} null when there is no history
   */
  async chart({ goodId, platform, key, period = '1095', style = 'all_style' }) {
    const data = await this._request('/info/chart', {
      method: 'POST',
      body: { good_id: String(goodId), key, platform: Number(platform), period: String(period), style },
    });
    if (!data || !Array.isArray(data.timestamp) || !Array.isArray(data.main_data)) return null;
    if (!data.timestamp.length) return null;
    return { timestamp: data.timestamp, main_data: data.main_data, num_data: Array.isArray(data.num_data) ? data.num_data : [] };
  }
}

export function createCsqaqClient(opts = {}) {
  return new CsqaqApiClient(opts);
}
