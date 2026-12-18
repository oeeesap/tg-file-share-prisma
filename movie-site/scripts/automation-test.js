'use strict';
/* 自动化流水线：文件名识别 / 合并去重 / TMDB mock 匹配与降级 / 自动选线画质 / 扫描状态 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const a = require('../src/automation');

// --- 文件名识别 ---
let p = a.parseFileName('[字幕组] 沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.x265.中字.mkv');
assert.strictEqual(p.cat, 'movie'); assert.strictEqual(p.year, '2024'); assert.strictEqual(p.quality, '4K');
assert(p.title.includes('沙丘2'), p.title);
p = a.parseFileName('庆余年第二季.S02E05.1080p.WEB-DL.mp4');
assert.strictEqual(p.cat, 'series'); assert.strictEqual(p.season, 2); assert.strictEqual(p.episode, 5);
assert.strictEqual(p.episodeLabel, 'S2E05');
p = a.parseFileName('长安十二时辰 第12集 720p 国语.mp4');
assert.strictEqual(p.cat, 'series'); assert.strictEqual(p.episode, 12); assert(p.title.includes('长安十二时辰'));
p = a.parseFileName('Some Show EP03 1080p.mkv');
assert.strictEqual(p.cat, 'series'); assert.strictEqual(p.episode, 3);
p = a.parseFileName('流浪地球2 (2023) 1080p BluRay.mkv');
assert.strictEqual(p.year, '2023'); assert.strictEqual(p.title, '流浪地球2');
p = a.parseFileName('电影甲.2024.HEVC.10bit.mkv');
assert.strictEqual(p.codec, 'hevc');

// --- 合并去重 ---
const mk = (code, fileName, extra = {}) => {
  const parsed = a.parseFileName(fileName);
  return { code, fileName, kind: 'video', sizeBytes: 1000, createdAt: new Date(), uniqueId: '', ...parsed, displayTitle: parsed.title, meta: null, workKey: a.workKeyOf(parsed), ...extra };
};
let works = a.groupWorks([
  mk('A1', '庆余年.S01E01.720p.mp4'), mk('A2', '庆余年.S01E02.720p.mp4'),
  mk('A3', '庆余年.S01E02.1080p.mp4'), mk('B1', '沙丘2.2024.720p.mkv'),
  mk('B2', '沙丘2.2024.2160p.mkv'), mk('B3', '沙丘2.2024.2160p.mkv', { uniqueId: 'u1' }),
  mk('B4', '沙丘2.2024.2160p.mkv', { uniqueId: 'u1' }),
]);
assert.strictEqual(works.length, 2, 'series merged + movie merged');
const series = works.find(w => w.cat === 'series'), movie = works.find(w => w.cat === 'movie');
assert.strictEqual(series.episodeCount, 2);
assert.strictEqual(series.episodeList[1].versions[0].code, 'A3', 'episode picks highest quality');
assert.strictEqual(movie.primary.quality, '4K', 'movie picks highest quality version');
assert(movie.versions.some(v => v.dup), 'duplicate flagged, kept in versions');
assert.strictEqual(a.pickHero(works).id, works[0].id);

// --- 自动画质/选线 ---
assert.strictEqual(a.pickQuality(a.parseFileName('x.2024.1080p.mkv')), '1080');
assert.strictEqual(a.pickQuality(a.parseFileName('x.2024.1080p.mp4')), '');
assert.strictEqual(a.pickQuality({ ...a.parseFileName('x.2024.HEVC.mp4'), fileName: 'x.2024.HEVC.mp4' }), '1080');
assert.strictEqual(a.pickFastestLine([{ name: '甲', ms: 900 }, { name: '乙', ms: 300 }, { name: '丙', ms: null }]), 1);
assert.strictEqual(a.pickFastestLine([{ name: '甲', ms: 900 }, { name: '乙', ms: 300 }], '甲'), 0, 'manual respected');
assert.strictEqual(a.pickFastestLine([{ name: '甲', ms: null }]), 0);

// --- TMDB 匹配（mock，不真调 API） ---
const parsed = a.parseFileName('沙丘2.2024.2160p.mkv');
const hit = a.chooseTmdbMatch([
  { id: 1, title: '沙丘', release_date: '2021-10-22', poster_path: '/a.jpg', popularity: 50 },
  { id: 2, title: '沙丘2', release_date: '2024-03-01', poster_path: '/b.jpg', popularity: 80 },
], parsed);
assert.strictEqual(hit.r.id, 2);
assert.strictEqual(a.chooseTmdbMatch([{ id: 3, title: '完全无关', release_date: '1999-01-01' }], parsed), null, 'low confidence no match');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-auto-'));
  // 无 key 降级
  const noKey = a.createTmdbClient({ apiKey: '' });
  assert.strictEqual(noKey.enabled, false);
  assert.strictEqual(await noKey.lookup(parsed), null);

  // mock TMDB：搜索+详情+图片缓存
  const calls = [];
  const mockFetch = async url => {
    calls.push(String(url));
    if (String(url).includes('image.tmdb.org')) {
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(4096, 7) };
    }
    if (String(url).includes('/search/movie')) {
      return { ok: true, status: 200, json: async () => ({ results: [
        { id: 2, title: '沙丘2', original_title: 'Dune: Part Two', release_date: '2024-03-01', poster_path: '/b.jpg', backdrop_path: '/bg.jpg', popularity: 80 },
      ] }) };
    }
    if (String(url).includes('/movie/2')) {
      return { ok: true, status: 200, json: async () => ({
        id: 2, title: '沙丘2', original_title: 'Dune: Part Two', release_date: '2024-03-01',
        overview: '保罗的复仇之路。', vote_average: 8.16, genres: [{ name: '科幻' }, { name: '冒险' }],
        poster_path: '/b.jpg', backdrop_path: '/bg.jpg',
        credits: { cast: [{ name: '提莫西' }, { name: '赞达亚' }] },
      }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const tmdb = a.createTmdbClient({ apiKey: 'test-key', fetchImpl: mockFetch, minIntervalMs: 0, sleep: async () => {} });
  const rows = [
    { shortCode: 'M1', fileName: '沙丘2.2024.2160p.mkv', mimeType: 'video/x-matroska', sizeBytes: 100, createdAt: new Date(), telegramFileUniqueId: 'u-m1' },
    { shortCode: 'M2', fileName: '沙丘2.2024.1080p.mp4', mimeType: 'video/mp4', sizeBytes: 50, createdAt: new Date(), telegramFileUniqueId: 'u-m2' },
  ];
  let r = await a.scanOnce(rows, { dataDir: dir, tmdb, fetchImpl: mockFetch, now: 1000000 });
  assert.strictEqual(r.stats.matched, 2);
  assert.strictEqual(calls.filter(u => u.includes('/search/')).length, 1, 'same work collected once');
  assert(fs.existsSync(a.cachedImagePath(dir, '/b.jpg', 'w780')), 'poster cached locally');
  assert(fs.existsSync(a.cachedImagePath(dir, '/bg.jpg', 'w1280')), 'backdrop cached locally');
  // 重启不重复采集
  const state2 = a.loadState(dir);
  r = await a.scanOnce(rows, { dataDir: dir, tmdb, fetchImpl: mockFetch, state: state2, now: 2000000 });
  assert.strictEqual(r.stats.skipped, 2); assert.strictEqual(r.stats.processed, 0);
  // enrich 带元数据
  const items = a.enrichItems(rows, state2, { mediaKind: () => 'video', fmtSize: () => '1 GB' });
  assert.strictEqual(items[0].meta.rating, 8.2);
  assert.strictEqual(items[0].displayTitle, '沙丘2');
  const grouped = a.groupWorks(items);
  assert.strictEqual(grouped.length, 1); assert.strictEqual(grouped[0].hasBackdrop, true);

  // 失败退避
  const failTmdb = { enabled: true, lookup: async () => { throw new Error('tmdb 500'); } };
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb: failTmdb, state: { entries: {}, overrides: {}, lastScanAt: 0 }, now: 3000000 });
  assert.strictEqual(r.stats.failed, 1);
  assert(r.state.entries.M1.nextRetryAt > 3000000, 'backoff scheduled');
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb: failTmdb, state: r.state, now: 3001000 });
  assert.strictEqual(r.stats.skipped, 1, 'not retried before backoff');

  // 401 不吞：记录 tmdbErr 且条目进 failed 退避，不标记 done
  const badKey = a.createTmdbClient({ apiKey: 'bad', minIntervalMs: 0, sleep: async () => {},
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb: badKey, state: { entries: {}, overrides: {}, lastScanAt: 0 }, now: 4000000 });
  assert.strictEqual(r.stats.failed, 1); assert.strictEqual(r.stats.tmdbErr, 'tmdb-auth-401');
  assert.strictEqual(badKey.lastError, 'tmdb-auth-401');
  // Read Access Token 自动走 Bearer
  let seenAuth = '';
  const rat = a.createTmdbClient({ apiKey: 'eyJ' + 'x'.repeat(80), minIntervalMs: 0, sleep: async () => {},
    fetchImpl: async (u, o) => { seenAuth = (o.headers || {}).Authorization || '';
      assert(!String(u).includes('api_key='), 'bearer mode no api_key param');
      return { ok: true, status: 200, json: async () => ({ results: [] }) }; } });
  assert.strictEqual(rat.bearer, true);
  await rat.lookup(parsed); assert(seenAuth.startsWith('Bearer eyJ'));
  // 未匹配旧条目（无 nextRematchAt）部署后首扫强制重匹配
  const oldState = { entries: { M1: { status: 'done', matched: false, meta: null, attempts: 1 } }, overrides: {}, lastScanAt: 0 };
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb, fetchImpl: mockFetch, state: oldState, now: 5000000 });
  assert.strictEqual(r.stats.matched, 1, 'unmatched rematched');
  // 未匹配新条目 1 小时内不重复、到期重试
  const noHit = { enabled: true, lastError: null, lookup: async () => ({ matched: false }) };
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb: noHit, state: { entries: {}, overrides: {}, lastScanAt: 0 }, now: 6000000 });
  assert.strictEqual(r.stats.unmatched, 1);
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb: noHit, state: r.state, now: 6001000 });
  assert.strictEqual(r.stats.skipped, 1, 'rematch not before due');
  r = await a.scanOnce([rows[0]], { dataDir: dir, tmdb: noHit, state: r.state, now: 6000000 + 3600e3 + 1 });
  assert.strictEqual(r.stats.processed, 1, 'rematch after due');

  // 图片缓存上限清理
  const total = a.pruneImageCache(dir, 5000);
  assert(total <= 5000, 'cache pruned to cap');

  // 页面渲染：详情选集/简介/纠错 + 海报墙评分
  const m = require('../src/movie-site');
  const detail = m.renderDetailPage({ work: { ...grouped[0], episodeList: [{ label: 'S1E01', code: 'M1', versions: [items[0]] }], episodeCount: 1 }, logo: 'data:,' });
  for (const k of ['沙丘2', '保罗的复仇之路', '★ 8.2', '科幻', '提莫西', '选集', '全部版本', '手动纠错', '/fix'])
    assert(detail.includes(k), 'detail missing: ' + k);
  const home = m.renderCinemaPage({ items, works: grouped, heroWork: grouped[0], logo: 'data:,' });
  for (const k of ['/detail/' + grouped[0].id, '★ 8.2', '保罗的复仇之路', '/backdrop/M1'])
    assert(home.includes(k), 'home missing: ' + k);
  assert.strictEqual((home.match(/class="eq"/g) || []).length, 1, 'four dots only once');

  console.log('AUTOMATION_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
