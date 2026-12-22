'use strict';
// 2026-12-23：影视站即时触发配置必须进账本配置备份并能恢复，状态可见（不露密钥）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
process.env.DATA_DIR = fs.mkdtempSync(path.join(require('os').tmpdir(), 'movie-refresh-test-'));
const srv = require('../src/server');

const merged = srv.mergeSavedConfigForBackup(
  { movieSiteUrl: '', movieRefreshKey: '', cfHttpKey: '', customLines: [] },
  { movieSiteUrl: 'https://movie.example', movieRefreshKey: 'saved-key', cfHttpKey: 'saved-cf', customLines: [] });
assert.strictEqual(merged.movieSiteUrl, 'https://movie.example', '空地址不得覆盖账本里的影视站地址');
assert.strictEqual(merged.movieRefreshKey, 'saved-key', '空密钥不得覆盖账本里的影视站密钥');
assert.strictEqual(merged.cfHttpKey, 'saved-cf', '空 cf-http 密钥不得覆盖账本');

const kept = srv.mergeSavedConfigForBackup(
  { movieSiteUrl: 'https://new.example', movieRefreshKey: 'new-key', customLines: [] },
  { movieSiteUrl: 'https://old.example', movieRefreshKey: 'old-key', customLines: [] });
assert.strictEqual(kept.movieSiteUrl, 'https://new.example', '新填地址优先');
assert.strictEqual(kept.movieRefreshKey, 'new-key', '新填密钥优先');

const server = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
assert(server.includes("movieSiteUrl: cfg.movieSiteUrl || ''"), '配置备份必须带影视站地址');
assert(server.includes("movieRefreshKey: cfg.movieRefreshKey || ''"), '配置备份必须带影视站密钥');
assert(server.includes("for (const k of ['movieSiteUrl', 'movieRefreshKey', 'cfHttpKey'])"), '启动必须从账本恢复这三项');
assert(server.includes('movieRefresh: { ...movieRefreshState'), 'health 必须暴露即时触发状态');
assert(!/movieRefresh:[^}]*movieRefreshKey/.test(server), 'health 不得露密钥值');
assert(server.includes('triggerMovieRefresh(); // 配置恢复后立刻补触发'), '配置恢复后补触发一次采集');
console.log('MOVIE_REFRESH_CONFIG_TEST_PASS');

// 海报匹配：没季集标记的剧集也要搜 TV（2026-12-23 用户截图 Dexter/新闻女王/龙之家族全占位）
(async () => {
  const automation = require('../movie-site/src/automation');
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    const isTv = String(url).includes('/search/tv');
    const body = String(url).includes('/tv/') && !String(url).includes('/search/')
      ? { id: 1, name: '嗜血法医：杀魔复生', original_name: 'Dexter: Resurrection', first_air_date: '2025-07-11', poster_path: '/p.jpg', backdrop_path: '/b.jpg', credits: { cast: [] } }
      : { results: isTv ? [{ id: 1, name: '嗜血法医：杀魔复生', original_name: 'Dexter: Resurrection', first_air_date: '2025-07-11', poster_path: '/p.jpg', popularity: 40 }] : [] };
    return { ok: true, status: 200, json: async () => body };
  };
  const tmdb = automation.createTmdbClient({ apiKey: 'test-key', fetchImpl, minIntervalMs: 0, sleep: async () => {} });
  const meta = await tmdb.lookup(automation.parseFileName('嗜血法医 杀魔复生 Dexter Resurrection &.mkv'));
  assert(meta && meta.matched && meta.posterPath === '/p.jpg' && meta.tmdbType === 'tv', '剧集文件名无季集标记也必须匹配到 TV 海报');
  assert(seen.some(u => u.includes('/search/tv')), '必须搜过 TV');
  assert.strictEqual(automation.parseFileName('The QUEEN of News 2Audio-BlackTV.mkv').title, 'The QUEEN of News');
  console.log('POSTER_TV_LOOKUP_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
