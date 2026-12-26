'use strict';
/* 个人影视站：片名清洗/分类/渲染/未登录保护 */
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const m = require('../src/movie-site');

// 分类
assert.strictEqual(m.classify('某剧.S02E05.1080p.WEB-DL.mkv'), 'series');
assert.strictEqual(m.classify('某剧 第12集.mp4'), 'series');
assert.strictEqual(m.classify('某剧 EP03.mp4'), 'series');
assert.strictEqual(m.classify('某电影.2024.2160p.BluRay.x265.mkv'), 'movie');
assert.strictEqual(m.classify('随便一个文件.mp4'), 'movie');

// 片名清洗：去噪音、不编造
assert.strictEqual(m.cleanTitle('[字幕组] 某电影.2024.2160p.BluRay.x265.中字.mkv'), '某电影');
assert.strictEqual(m.cleanTitle('My.Movie.2023.1080p.WEB-DL.H264.AAC.mp4'), 'My Movie');
assert.strictEqual(m.cleanTitle('某剧.S02E05.1080p.mkv'), '某剧');
assert.strictEqual(m.cleanTitle('普通视频.mp4'), '普通视频');
assert.strictEqual(m.yearOf('某电影.2024.1080p.mkv'), '2024');
assert.strictEqual(m.yearOf('没年份.mp4'), '');
assert.strictEqual(m.qualityOf('a.2160p.mkv'), '4K');
assert.strictEqual(m.qualityOf('a.mkv'), '');
assert.strictEqual(m.episodeLabel('a.S02E05.mkv'), 'S02E05');
assert.strictEqual(m.episodeLabel('a 第3集.mp4'), '第3集');

// 占位封面：转义、防注入
const svg = m.placeholderSvg('<script>alert(1)</script>');
assert(svg.includes('&lt;script&gt;') && !svg.includes('<script>alert'), 'placeholder must escape');

// 渲染：效果图要素齐全、四圆点只一处、无假评分
const items = [
  { code: 'AAA', fileName: '电影甲.2024.1080p.mkv', title: '电影甲', year: '2024', quality: '1080p', episode: '', cat: 'movie', kind: 'video', sizeLabel: '3.20 GB', createdAt: new Date() },
  { code: 'BBB', fileName: '剧集乙.S01E02.mp4', title: '剧集乙', year: '', quality: '', episode: 'S1E02', cat: 'series', kind: 'video', sizeLabel: '800 MB', createdAt: new Date() },
];
const html = m.renderCinemaPage({ items, logo: 'data:,', cat: 'home', q: '' });
for (const k of ['极速影音中心', '离线下载 · 高清播放 · 电视直播', '首页', '电影', '剧集', '电视直播', '我的片库',
  '正在播放', '今日推荐', '立即播放', '热门电影', '热播剧集', '最近下载完成', '/s/AAA', '/cinema/poster/AAA',
  'watch-progress', '继续观看', '3.20 GB'])
  assert(html.includes(k), 'missing: ' + k);
assert.strictEqual((html.match(/class="eq"/g) || []).length, 1, 'four dots only once');
assert(!/豆瓣|评分|8\.\d/.test(html), 'no fake rating');
// 内联脚本语法
const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
new vm.Script(js);
// 搜索/分类/空状态
const search = m.renderCinemaPage({ items: [items[0]], logo: 'data:,', cat: 'home', q: '电影甲' });
assert(search.includes('搜索「电影甲」') && search.includes('1 个结果'));
const empty = m.renderCinemaPage({ items: [], logo: 'data:,', cat: 'home', q: '' });
assert(empty.includes('片库还是空的') && empty.includes('去离线下载'));

// server 接线：路由受保护、首页入口、进度记录
const s = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
for (const k of ["app.get('/cinema', requireAuthPage", "app.get('/cinema/poster/:code', requireAuthPage",
  '🎬 影视站', "localStorage.getItem('watch-progress')", 'queuePoster'])
  assert(s.includes(k), 'server missing: ' + k);

// 影视站片库上限：账本已超500，LIMIT 2000 防数量卡500（字段轻量+5分钟缓存）
const ms = fs.readFileSync(__dirname + '/../movie-site/src/server.js', 'utf8');
assert(ms.includes('ORDER BY "createdAt" DESC LIMIT 2000'), 'movie-site FileShare LIMIT must be 2000');
assert(!ms.includes('ORDER BY "createdAt" DESC LIMIT 500'), 'movie-site FileShare LIMIT 500 must be gone');

console.log('MOVIE_SITE_TEST_PASS');
