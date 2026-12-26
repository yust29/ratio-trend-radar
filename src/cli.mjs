#!/usr/bin/env node
// Command line helper: sync now / show status / reset saved settings.
import { runSync } from './sync.mjs';
import { getSavedSettings, saveSavedSettings, getActiveData } from './db.mjs';
import { DEFAULT_SETTINGS, normalizeSettings, estimateRequestCount } from './config.mjs';
import { getApiPublicInfo } from './csqaq-api.mjs';

const cmd = (process.argv[2] || 'help').toLowerCase();
const argJson = process.argv[3];

async function main() {
  if (cmd === 'sync') {
    let settings = getSavedSettings();
    if (process.env.SYNC_CFG) settings = saveSavedSettings(JSON.parse(process.env.SYNC_CFG));
    else if (argJson && argJson !== '{}') settings = saveSavedSettings(JSON.parse(argJson));
    console.log('参数:', settings);
    console.log(`预计请求：榜单 ${Math.ceil(settings.topN / 50)} 次 + 历史 ${settings.topN * 2} 次（官方 API ≤ 1 次/秒；日线 4 小时内命中缓存则跳过）`);
    const res = await runSync(settings, {
      onStage: (s) => console.log(`[${String(s.percent ?? 0).padStart(3)}%] ${s.message}`),
      onLog: (m) => console.log('  ·', m),
    });
    const b = res.stats.backtest;
    console.log('\n同步成功 run#' + res.runId);
    console.log(`分析 ${res.stats.itemsAvailable}/${res.stats.itemsAnalysed} 个标的，历史日线：缓存命中 ${res.stats.cacheHits ?? 0} 组，官方 API ${res.stats.chartsOk}/${res.stats.chartsTotal}，总请求 ${res.stats.apiRequests ?? 0} 次，耗时 ${(res.stats.durationMs / 1000).toFixed(1)}s（CSQAQ 到手折算系数 ${res.stats.steamNetFactor ?? 0.869}）`);
    if (b) console.log(`回测：${b.nPairs} 对样本，Brier ${b.brier.toFixed(4)}，技能分 ${(b.brierSkill * 100).toFixed(2)}%，命中率 ${(b.accuracy * 100).toFixed(1)}%`);
    console.log('方向分布:', res.stats.counts);
  } else if (cmd === 'status') {
    const data = getActiveData();
    console.log(JSON.stringify({ api: getApiPublicInfo(), activeRun: data.activeRun, lastAttempt: data.lastAttempt, savedConfig: data.savedConfig, itemCount: data.items.length }, null, 2));
  } else if (cmd === 'config') {
    const settings = argJson ? saveSavedSettings(JSON.parse(argJson)) : getSavedSettings();
    console.log(JSON.stringify(settings, null, 2));
  } else if (cmd === 'reset-config') {
    console.log(JSON.stringify(saveSavedSettings(DEFAULT_SETTINGS), null, 2));
  } else {
    console.log(`用法:
  node src/cli.mjs sync [JSON设置]   立即同步（例如 '{"topN":16,"exitMode":"buy"}'）
  node src/cli.mjs status            查看最近成功同步与当前配置
  node src/cli.mjs config [JSON]     查看/修改保存的设置
  node src/cli.mjs reset-config      恢复默认设置
默认设置: ${JSON.stringify(normalizeSettings(DEFAULT_SETTINGS))}
预计请求数（默认）: ${estimateRequestCount(DEFAULT_SETTINGS)}`);
  }
}
main().catch((e) => { console.error('失败：' + (e?.message || e)); process.exit(1); });
