'use strict';
/* 独立影视站：渲染/分类/未登录保护/Video.js 本地资源/线路配置 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const m = require('../src/movie-site');

assert.strictEqual(m.classify('某剧.S02E05.1080p.mkv'), 'series');
assert.strictEqual(m.classify('某电影.2024.2160p.mkv'), 'movie');
assert.strictEqual(m.cleanTitle('[字幕组] 某电影.2024.2160p.BluRay.x265.中字.mkv'), '某电影');

const items = [
  { code: 'AAA', fileName: '电影甲.2024.1080p.mkv', title: '电影甲', year: '2024', quality: '1080p', episode: '', cat: 'movie', kind: 'video', sizeLabel: '3.20 GB', createdAt: new Date() },
  { code: 'BBB', fileName: '剧集乙.S01E02.mp4', title: '剧集乙', year: '', quality: '', episode: 'S1E02', cat: 'series', kind: 'video', sizeLabel: '800 MB', createdAt: new Date() },
];
const html = m.renderCinemaPage({ items, logo: 'data:,', cat: 'home', q: '', sourceBase: 'https://example.invalid' });
for (const k of ['极速影音中心', '首页', '电影', '剧集', '电视直播', '我的片库', '正在播放',
  '今日推荐', '立即播放', '热门电影', '热播剧集', '最近下载完成', '/watch/AAA', '/poster/AAA',
  'href="/tv"', 'watch-progress'])
  assert(html.includes(k), 'missing: ' + k);
assert.strictEqual((html.match(/class="eq"/g) || []).length, 1, 'four dots only once');
assert(!html.includes('/cinema'), 'no washington /cinema links in standalone');
for (const k of ['orientation:landscape', 'safe-area-inset-left', '100dvh']) assert(html.includes(k), 'cinema landscape missing: ' + k);
new vm.Script(html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>')));
const detailHtml = m.renderDetailPage({ work: { id:'AAA', title:'电影甲', year:'2024', quality:'1080p', cat:'movie', episodeCount:0, primary:items[0], versions:[{...items[0], episodeLabel:''}], episodeList:[], codes:['AAA'], meta:null }, logo:'data:,', sourceBase:'https://example.invalid' });
assert(detailHtml.includes('orientation:landscape') && detailHtml.includes('safe-area-inset'), 'detail landscape missing');
assert(m.renderCinemaPage({ items: [], logo: 'data:,', sourceBase: 'https://example.invalid' }).includes('片库还是空的'));

// server 逻辑（不起监听）
process.env.SITE_PASSWORD = 'test-only';
process.env.SOURCE_BASE = 'https://example.invalid';
process.env.PLAY_LINES = '[{"name":"线路甲","base":"https://a.example.invalid/"},{"name":"坏线路","base":"http://insecure.invalid"},{"name":"ProductEcho线路","base":"https://productecho-line.example.invalid"}]';
delete require.cache[require.resolve('../src/server')];
const srv = require('../src/server');
assert.strictEqual(srv.playLines().length, 1, 'only https lines kept');
assert.strictEqual(srv.playLines()[0].base, 'https://a.example.invalid');
assert.strictEqual(srv.mediaKind('a.mkv'), 'video');
assert.strictEqual(srv.fmtSize(1073741824), '1.00 GB');
const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '../src/fullscreen.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '../src/effects.js'), 'utf8');
for (const k of ['/vendor/video.min.js', '/vendor/video-js.min.css', 'videojs(', 'playbackRates',
  'com.kmplayer', 'watch-progress', 'SITE_PASSWORD', 'DATABASE_URL', 'FROM "FileShare"',
  "screen.orientation.lock('landscape')", 'orientation.unlock', 'fullscreenchange', 'orientation:landscape', 'safe-area-inset',
  'applyOverscan', 'readInsets', '--overscan-left', '.vwrap:fullscreen .vjs-tech', '100dvw + env(safe-area-inset-left',
  // 源站全横屏整套：六档（含新增填充）+ 全屏容器 + 浮层 + 小锁 + 详细统计
  '🖼️ 原屏', '🔲 填满', '↔️ 宽屏', '🧲 填充', '✋ 手动', 'fs-stretch', 'stretch',
  'wrap.requestFullscreen', 'fsoverlay', 'fslock', 'fs-locked', '锁定屏幕观看',
  'fsstats', '📊 详细', '详细统计', 'getVideoPlaybackQuality', '测不到',
  'fs-mode', 'fsmodebar', '⛶ 宽屏观看（详情+小锁）', 'object-fit:fill',
  '视频解码', '音频解码', '时速/下载率', '码率', 'MEDIA_INFO', 'codecInfo', '📺 原生全屏', '纯满屏备选', 'wideNativeBtn', '原生宽屏满屏无黑边', '原生满屏无黑边 · 宽屏观看内详情+小锁',
  // 自定义档已剔除（减负提速）；宽屏只用 object-fit、原生全屏停后台活
  '-20dvw', 'iw*0.20', 'native-fs', 'is-playing',
  'setInterval(updateStats,2000)', 'dns-prefetch', 'startAutoPing',
  // 海报分片：源站代转存电报频道 + 账本记录 + 本地热缓存恢复
  'MoviePosterShard', '/api/poster-store', '/api/poster-file', 'queuePosterShard',
  'restorePosterShard', 'posterShards',
  // 原生全屏：旧版右下角按钮恢复可见 + 📺入口 + 直达 video 本身 + 宽屏组合 + 退出恢复控件
  'pureNativeBtn', 'nativeFsBtn', 'el.requestFullscreen', 'webkitEnterFullscreen', 'webkitendfullscreen',
  '.vjs-tech:fullscreen', 'vjs-fullscreen-control', '原生宽屏满屏无黑边；长按3秒上详情', "setMode('wide')",
  'el.controls=true', 'restoreNative', 'statsBarBtn',
  // 长按 3 秒上详情：画面/原生按钮长按、松手切满屏+小锁详情、抑制误触 click
  // 全屏底部提示字已剔除（用户 2026-12-19 不需要提示），长按只震动不显字
  'LP_MS=3000', '长按3秒上详情', 'lpBindButton', '全屏底部提示字已剔除',
  'lpSuppressClickUntil', 'statsAfterNativeExit', '松手上详情',
  // 原生宽屏小锁：🔒入口直达满屏上锁、长按切档详情+小锁一起上
  'nativeLockBtn', '🔒 小锁', 'lockAfterFs', 'lockAfterNativeExit'])
  assert(src.includes(k), 'server missing: ' + k);
assert(!/postgres:\/\/[^\s"']+:[^\s"']+@/.test(src), 'no real db string in code');
for (const k of ['bestUntriedLine', 'switchLine', 'lineScores', '缓冲慢，自动切到', '限并发1条顺序测', 'switchingUntil', '进度保留'])
  assert(src.includes(k), 'stall line-switch missing: ' + k);
// 手动点失效线先探活（2026-12-19 IDX 掉线）：不切过去再跳回、不打断播放，置灰+提示+2分钟重测
for (const k of ['manualSwitchLine', 'probeLineOnce', 'markLineBad', 'scheduleBadRetest',
  '探活未通过，已按你的选择保留', '已恢复，可切换', 'manualLine=true', 'manualLockAt', 'keepScroll', '手动绝对锁定', '.chip.bad', 'grayscale(1)', 'linetoast', '探活中…', '120000', 'lineProbeUrl', "'/p/'+CODE", 'bytes=0-1023', '/api/line-probe', 'serverProbe', 'phonePing', 'probeLineRetry', 'noteLineFail', 'lineFails', '连续3次才标失效'])
  assert(src.includes(k), 'manual bad-line probe missing: ' + k);
assert(!src.includes('fslongpress'), 'fullscreen bottom hint removed');
assert(!src.includes('fscustombar') && !src.includes('fs-custom'), 'custom mode removed');
assert(!src.includes("data-fsmode=\"custom\""), 'custom button removed');
// 播放器重叠修复 + 消失事故防复发（2026-12-18 22:22）：
// 详情 join('\n') 在模板字符串里变真实换行曾让整个内联脚本语法错误、
// 播放器从未初始化；去掉原生控件后页面上完全看不到播放器。
for (const k of ['controls:true', '/backdrop/', 'el.controls=false',
  'orientation:portrait', 'object-fit:contain!important', 'background-size:cover!important', 'placeholderSvg'])
  assert(src.includes(k), 'overlap fix missing: ' + k);
assert(!src.includes('poster="/poster/'), 'portrait poster attr removed from watch page');
// 原生兜底：Video.js 初始化失败/脚本出错时播放器仍可见可播，初始化成功后关原生防重叠
assert(src.includes('controls playsinline'), 'native fallback controls present');
assert(src.includes('poster="/backdrop/'), 'native fallback poster present');
assert(src.includes("querySelector('.vjs-tech').controls=false"), 'native controls off after Video.js init');
assert(src.includes('aspect-ratio:16/9;min-height:180px'), 'player container height guaranteed');
// 整页内联脚本语法必须正确（根因回归测试）
const watchHtml = srv.watchPage({ code: 'AAA', title: '电影甲', displayTitle: '电影甲', year: '2024', quality: '1080p', sizeLabel: '3.20 GB', fileName: '电影甲.2024.1080p.mkv', autoQuality: '', meta: null });
assert(/<video id="player"[^>]*controls/.test(watchHtml), 'watch page has visible native fallback player');
assert(watchHtml.includes('<source src="https://a.example.invalid/p/AAA"'), 'watch page has fallback source');
const inlineScripts = [...watchHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(x => x[1]);
assert(inlineScripts.length >= 1, 'watch page inline script present');
inlineScripts.forEach(s => new vm.Script(s)); // 语法错误直接抛，防播放器再次消失
// 线路国旗/延迟整套（移植源站）：国旗图片+国家城市IP+延迟点颜色+实测ms+记住选择
for (const k of ['flagcdn.com/w40/', 'flagimg', 'latdot', 'latms', 'linenow', '当前线路：',
  "ms<=400?'#22c55e':ms<=800?'#f97316':'#ef4444'", '#94a3b8', '/api/line-geo', 'lineGeoInfo',
  'ip-api.com', 'ipwho.is', 'KNOWN_LINE_GEO', 'renderLineBar', 'movie-line-manual',
  "mode:'no-cors'", 'latpulse', '延迟自动监测'] )
  assert(src.includes(k), 'line flag/latency missing: ' + k);
assert(watchHtml.includes('id="linenow"'), 'watch page has current-line badge');
for (const k of ['id="latbadge"', 'latbadgeTxt', '自动监测', "ld.style.background"])
  assert(src.includes(k), 'latency badge missing: ' + k);
// 延迟去重：只留带闪烁点的独立徽章，剔除无图标纯文字延迟
assert(!watchHtml.includes('id="lat"'), 'plain latency display removed');
assert(!src.includes("getElementById('lat')"), 'plain latency references removed');
assert(watchHtml.includes('id="latbadge"'), 'icon latency badge kept');
// 延迟图标青色亮芯+白环+深描边，与绿/橙/红/灰四档底色都可区分
assert(src.includes('#latbadge .latdot{width:15px;height:15px;background:#00e5ff;border:2px solid #fff;box-shadow:0 0 0 2px #0a1f44,0 0 16px #00e5ff}'), 'latency icon cyan core missing');
// 线路栏波浪闪烁加强（旧版分层极光）：高对比条纹快速流动+极光呼吸+边框/选中呼吸
for (const k of ['.region-panel::before', '.region-panel::after', 'rgba(125,211,252,.55)',
  'rgba(255,255,255,.5)', 'regionstripes 1.7s', 'regionaurora 1.5s', 'regionborder 1.8s', 'chipglow 1.5s',
  'line-scroll', 'id="lineScroll"', 'data-wave="v4-fine"', 'animation-play-state:running!important', 'mix-blend-mode:screen'])
  assert(src.includes(k), 'line wave glow missing: ' + k);
// 动态闪烁不能被系统减弱动态关掉（旧版无此守卫，用户明确要闪烁）；外层裁切、内层滚动，伪元素不被滚动内容盖住
assert(!src.includes('@media(prefers-reduced-motion:reduce){.region-panel'), 'region wave must not be disabled by reduced-motion');
assert(!src.includes('@media(prefers-reduced-motion:reduce){.chip.on'), 'chip glow must not be disabled by reduced-motion');
assert(watchHtml.includes('id="lineScroll"'), 'watch page line scroll inner layer');
// 播放器下方功能折叠+自动隐藏（2026-12-18 23:16）：默认收起、开关/延迟徽章常驻、
// 播放自动收、暂停/点按展开、面板内操作续命；全部功能入口仍在面板内可达
for (const k of ['id="funcToggle"', 'id="funcPanel"', 'aria-controls="funcPanel"', '⚙️ 播放功能',
  'func-panel', 'setFunc', 'scheduleFuncHide', 'movie-func-open', '播放时自动隐藏'])
  assert(src.includes(k), 'func fold missing: ' + k);
assert(watchHtml.includes('class="func-panel" id="funcPanel" aria-hidden="true"'), 'func panel collapsed by default');
assert(watchHtml.indexOf('id="funcToggle"') < watchHtml.indexOf('id="funcPanel"'), 'func toggle before panel');
assert(watchHtml.indexOf('id="latbadge"') < watchHtml.indexOf('id="funcPanel"'), 'latency badge stays visible outside panel');
for (const k of ['id="lineBar"', 'id="qBar"', 'id="fitBar"', 'id="fxBar"', 'id="volbar"', 'id="kmBtn"', 'id="copyBtn"'])
  assert(watchHtml.indexOf(k) > watchHtml.indexOf('id="funcPanel"'), 'func entry inside panel: ' + k);
console.log('MOVIE_SITE_TEST_PASS');

// HD增强/家庭影音/杜比音效（模拟）整套移植源站 cinema.js + 延迟保留
for (const k of ['hdsharpen', '✨ HD 增强', 'hd-enhance', 'body.hd-sharp', 'contrast(1.03) saturate(1.05)',
  '🎬 家庭影音', '🔊 杜比音效（模拟）', '非真杜比解码', '默认直通', 'volslider', 'max="160"',
  'createMediaElementSource', 'createDynamicsCompressor', 'limiter.threshold.value=-1',
  'createChannelSplitter', 'createConvolver', 'k:0.08', 'k:0.14', 'crossorigin="anonymous"',
  'fxBar', 'fxScript', 'effects extras failed'])
  assert(src.includes(k), 'effects missing: ' + k);
for (const k of ['id="hdbtn"', 'id="cinemabtn"', 'id="dolbybtn"', 'id="volslider"', 'id="linenow"', 'latdot'])
  assert(watchHtml.includes(k), 'watch page effects/latency missing: ' + k);

// 新版电视台 /tv（2026-12-19）：本站页面、播放器整套移植、频道分组、四圆点一处
const { tvPage } = require('../src/tv-page');
const tvHtml = tvPage({
  channels: [
    { id: 'c1', name: '湖南卫视高清', url: 'https://example.invalid/hn.m3u8', logo: '', group: '卫视', favorite: true },
    { id: 'c2', name: 'BBC News HD', url: 'https://example.invalid/bbc.m3u8', logo: '', group: '五国HD', favorite: false },
  ],
  proxyToken: 'tok123',
  lines: [{ name: '华盛顿', base: 'https://example.invalid', cc: 'us', country: '美国', city: '华盛顿' }],
  logo: 'data:,', error: '',
});
for (const k of ['电视直播', '湖南卫视高清', '五国HD', 'videojs(', 'hls.js', 'Hls.isSupported',
  '/tv/proxy?u=', 'proxyToken', 'tok123', 'lineBar', 'latbadge', '播放功能', 'HD 增强',
  '家庭影音', '杜比音效', '📊 详情', 'flagcdn.com', 'allow-hide', 'showUi', 'preferDirect',
  'class="eq"', 'href="/tv" class="on"', '只看收藏', '搜索频道'])
  assert(tvHtml.includes(k), 'tv missing: ' + k);
assert.strictEqual((tvHtml.match(/class="eq"/g) || []).length, 1, 'tv four dots only once');
for (const m of tvHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
const tvEmpty = tvPage({ channels: [], proxyToken: '', lines: [], logo: 'data:,', error: '频道没取到' });
assert(tvEmpty.includes('频道没取到') && tvEmpty.includes('电视直播'), 'tv empty state ok');
for (const k of ['华语频道','电影频道','音乐频道','catOf','hdScore','tv-hero','华语优先'])
  assert(tvHtml.includes(k), 'tv sort missing: ' + k);
// 台标 + 折叠式列表（2026-12-19）：真实 logo 优先、首字徽章兜底、分组折叠记住状态
for (const k of ['chlogo', 'badgeText', 'badgeHue', 'grpsec', 'grphead', 'grpbody',
  'tv-open-groups', 'openGroups', '个频道', 'aria-expanded', '正在播放 ', 'width:56px;height:38px'])
  assert(tvHtml.includes(k), 'tv logo/fold missing: ' + k);
// 实时同步（2026-12-19）：60 秒后台对列表、收藏写回、同步状态可见
for (const k of ['syncNow', 'setInterval(syncNow,60000)', '/api/tv/channels', '/api/tv/favorite',
  'toggleFav', 'data-fav', 'syncState', '已同步 ', 'normalizeChannels', 'visibilitychange'])
  assert(tvHtml.includes(k), 'tv sync missing: ' + k);
for (const k of ['manualSwitchLine','probeLineOnce','markLineBad','scheduleBadRetest','探活未通过，已按你的选择保留','manualLine=true','keepScroll','.chip.bad','linetoast','lineProbeUrl','/tv/proxy?u=','/api/line-probe','probeLineRetry','noteLineFail'])
  assert(tvHtml.includes(k), 'tv manual bad-line probe missing: ' + k);
console.log('TV_PAGE_TEST_PASS');
// 电视台同线中继+令牌刷新（2026-12-19 IDX 锁定拉不到流）
assert.strictEqual(
  srv.relayRewriteM3u8('/tv/proxy?u=https%3A%2F%2Fx%2Fa.ts&t=tok&via=IDX', 'IDX线路'),
  '/api/tv/relay?name=IDX%E7%BA%BF%E8%B7%AF&u=https%3A%2F%2Fx%2Fa.ts&t=tok&via=IDX');
assert.ok(srv.relayRewriteDirectM3u8('#EXTM3U\nseg1.ts\nhttps://x/y.ts','https://cdn.example.com/live/index.m3u8','IDX线路')
  .includes('/api/tv/relay?name=IDX%E7%BA%BF%E8%B7%AF&u=https%3A%2F%2Fcdn.example.com%2Flive%2Fseg1.ts'));
assert.ok(srv.relayRewriteM3u8('https://line.example.com/tv/proxy?u=https%3A%2F%2Fx%2Fa.ts&t=tok','IDX线路')
  .startsWith('/api/tv/relay?name='));
for (const k of ['relaySrc', '/api/tv/relay', 'refreshProxyToken', 'modeExplicit', '手机直连：手机直接拉源', '服务器代理：经所选线路拉源'])
  assert(tvHtml.includes(k), 'tv relay missing: ' + k);
for (const k of ['tvRelay', 'relayRewriteM3u8', 'tvTokenOk'])
  assert(src.includes(k), 'server relay missing: ' + k);
console.log('TV_RELAY_TEST_PASS');


assert((src.match(/manualLine=false/g)||[]).length===1&&(tvHtml.match(/manualLine=false/g)||[]).length===1,'manual lock must never auto-clear');
assert(src.includes('_oldChips')&&tvHtml.includes('_oldChips'),'chips must be reused not recreated');
// 四圆点播放时必须闪烁跳动（2026-12-19 全屏优化误暂停动画）
const fsCssSrc = require('fs').readFileSync(__dirname + '/../src/fullscreen.js', 'utf8');
assert(!/\.eq i\{animation-play-state:paused/.test(fsCssSrc), 'eq dots must not be paused');
assert(tvHtml.includes('animation:eqbounce') && tvHtml.includes('animation-play-state:running!important'), 'tv eq must bounce while playing');
console.log('EQ_DOTS_TEST_PASS');

// 自动分类筛选：TMDB 类型/地区/年份自动识别，未匹配文件名兜底
const fw=[
 {id:'1',cat:'movie',title:'甲',year:'2025',primary:{code:'A1',fileName:'甲.2025.mkv'},meta:{genres:['科幻','冒险'],countries:['美国']},episodeCount:0},
 {id:'2',cat:'series',title:'乙',year:'2024',primary:{code:'A2',fileName:'乙.S01E01.mkv'},meta:{genres:['动画'],countries:['日本']},episodeCount:12},
 {id:'3',cat:'series',title:'丙',year:'',primary:{code:'A3',fileName:'丙.韩语.S01E01.mkv'},meta:null,episodeCount:8},
 {id:'4',cat:'movie',title:'丁',year:'2009',primary:{code:'A4',fileName:'丁.2009.mkv'},meta:{genres:['纪录'],countries:['英国']},episodeCount:0},
];
assert.strictEqual(m.workCategory(fw[0]),'电影');
assert.strictEqual(m.workCategory(fw[1]),'动漫');
assert.strictEqual(m.workCategory(fw[3]),'纪录片');
assert.deepStrictEqual(m.workRegions(fw[2]),['韩国']);
assert.strictEqual(m.workYearBucket(fw[3]),'更早');
const facets=m.filterFacets(fw);
assert(facets.cats.includes('动漫')&&facets.genres.includes('科幻')&&facets.regions.includes('美国')&&facets.years.includes('2025'));
const fhtml=m.renderCinemaPage({items:[],works:fw,heroWork:fw[0],logo:'data:,',cat:'library',sourceBase:'https://example.invalid'});
for(const k of ['filterPanel','分类：','类型：','地区：','年代：','data-fcat="动漫"','data-fregion="韩国"','清除筛选','筛选结果'])
  assert(fhtml.includes(k),'filter missing: '+k);
new vm.Script(fhtml.slice(fhtml.indexOf('<script>')+8,fhtml.lastIndexOf('</script>')));
console.log('FILTER_TEST_PASS');

// 搜索精准+详情 id 不丢失（2026-12-19 搜索结果点进 /detail/ not found）
const sw=[
 {id:'W1',cat:'movie',title:'沙丘2',year:'2024',primary:{code:'C1',fileName:'沙丘2.Dune.Part.Two.2024.mkv'},versions:[{code:'C1',fileName:'沙丘2.Dune.Part.Two.2024.mkv'}],meta:{originalTitle:'Dune: Part Two',rating:8.2,cast:['提莫西'],genres:['科幻']},episodeCount:0},
 {id:'W2',cat:'movie',title:'沙漠之花',year:'2009',primary:{code:'C2',fileName:'沙漠之花.mkv'},versions:[{code:'C2',fileName:'沙漠之花.mkv'}],meta:{originalTitle:'Desert Flower'},episodeCount:0},
 {id:'W3',cat:'series',title:'奇思妙探',year:'2024',primary:{code:'C3',fileName:'奇思妙探.S04E08.mkv'},versions:[{code:'C3',fileName:'奇思妙探.S04E08.mkv'}],meta:{originalTitle:'Elsbeth'},episodeCount:1},
];
assert.deepStrictEqual(m.searchWorks(sw,'沙丘').map(w=>w.id),['W1']);
assert.deepStrictEqual(m.searchWorks(sw,'Dune Part').map(w=>w.id),['W1']);
assert.deepStrictEqual(m.searchWorks(sw,'elsbeth').map(w=>w.id),['W3']);
assert.deepStrictEqual(m.searchWorks(sw,'不存在的片').map(w=>w.id),[]);
const shtml=m.renderCinemaPage({items:[{code:'C1',fileName:'x.mkv',title:'沙丘2',kind:'video'}],works:m.searchWorks(sw,'沙丘'),logo:'data:,',q:'沙丘',sourceBase:'https://example.invalid'});
assert(shtml.includes('href="/detail/W1"'),'search card detail id kept');
assert(!shtml.includes('href="/detail/"'),'search card must not lose detail id');
assert(!shtml.includes('奇思妙探'),'search results only relevant works');
const ehtml=m.renderCinemaPage({items:[],works:[],logo:'data:,',q:'不存在的片',sourceBase:'https://example.invalid'});
assert(ehtml.includes('0 个结果')&&ehtml.includes('没找到相关片子'),'empty search state');
console.log('SEARCH_TEST_PASS');
