// 横屏全屏本地测试：按钮/样式/脚本齐全且脚本语法正确，模拟点击进/退全屏锁横屏
const assert = require('assert');
const { cinemaBarHtml, cinemaScript } = require('../src/cinema');

assert(cinemaBarHtml.includes('id="fsbtn"'), 'missing fsbtn');
assert(cinemaBarHtml.includes('横屏全屏'), 'missing label');
assert(cinemaBarHtml.includes('.vwrap:fullscreen'), 'missing fullscreen css');
assert(cinemaBarHtml.includes('object-fit:contain'), 'missing contain');
assert(cinemaBarHtml.includes('data-fsmode="original"') && cinemaBarHtml.includes('data-fsmode="fill"')
  && cinemaBarHtml.includes('data-fsmode="wide"') && cinemaBarHtml.includes('data-fsmode="manual"')
  && cinemaBarHtml.includes('data-fsmode="custom"'), 'missing five modes');
assert(cinemaBarHtml.includes('原屏') && cinemaBarHtml.includes('填满') && cinemaBarHtml.includes('宽屏') && cinemaBarHtml.includes('手动') && cinemaBarHtml.includes('自定义'), 'missing mode labels');
assert(cinemaBarHtml.includes('object-fit:cover'), 'missing fill cover');
// 填满按 3200×1440（20:9）横屏 cover 直接铺满实际屏幕四边，不用 min() 舞台（会留黑边）
assert(cinemaBarHtml.includes('.vwrap.fs-fill:fullscreen video') && cinemaBarHtml.includes('3200×1440'), 'missing fill mode');
assert(!cinemaBarHtml.includes('aspect-ratio:3200/1440') && !cinemaBarHtml.includes('calc(100vh*3200/1440)'), 'fill stage should be gone (black bars)');
// 横屏区小字+图标排版
assert(cinemaBarHtml.includes('🖼️ 原屏') && cinemaBarHtml.includes('🔲 填满') && cinemaBarHtml.includes('↔️ 宽屏') && cinemaBarHtml.includes('✋ 手动') && cinemaBarHtml.includes('🤲 自定义'), 'missing mode icons');
 // 双手自定义满屏：横拉宽/纵拉高独立缩放+拖动+滑杆精调+记住设置
 assert(cinemaBarHtml.includes('.vwrap.fs-custom:fullscreen video') && cinemaBarHtml.includes('#fscustombar'), 'custom mode css missing');
 assert(cinemaScript.includes('pinchDX') && cinemaScript.includes('pinchDY') && cinemaScript.includes("localStorage.setItem('fs-custom'"), 'custom pinch/persist missing');
 assert(cinemaScript.includes('双指横拉宽') && cinemaScript.includes('fscustomw') && cinemaScript.includes('fscustomh'), 'custom bar missing');
// 宽屏填满：绝对定位 inset:0 贴满四边拉伸（object-fit:fill），区别于填满裁切；
// 全屏容器清卡片负边距、页面 viewport-fit=cover 延伸进挖孔区，左边不再留黑边
assert(cinemaBarHtml.includes('.vwrap.fs-wide:fullscreen video') && cinemaBarHtml.includes('object-fit:fill'), 'wide mode css missing');
// 挖孔超扫描：env(safe-area-inset-*) 外扩 + JS 按 screen/inner 差值兜底，左边摄像头黑边贴满
assert(cinemaBarHtml.includes('env(safe-area-inset-left,0px)') && cinemaBarHtml.includes('calc(100dvw + env(safe-area-inset-left,0px)'), 'safe-area overscan css missing');
assert(cinemaScript.includes('applyOverscan') && cinemaScript.includes('readInsets') && cinemaScript.includes('fullW-iw'), 'overscan js missing');
// 全屏容器不能 contain:paint 裁切（外扩画面会被裁掉、左边黑边修不掉）；宽屏大量向左外扩 8dvw/8%
assert(!cinemaBarHtml.includes('{contain:layout paint}'), 'fullscreen contain paint clips overscan');
assert(cinemaBarHtml.includes('overflow:visible!important'), 'fullscreen overflow visible missing');
assert(cinemaBarHtml.includes('left:calc(-8dvw - env(safe-area-inset-left,0px))') && cinemaBarHtml.includes('width:calc(108dvw'), 'wide aggressive left overscan css missing');
assert(cinemaScript.includes("Math.round(iw*0.08)"), 'wide aggressive overscan js missing');
assert(cinemaBarHtml.includes('margin:0!important;padding:0!important') && cinemaBarHtml.includes('100dvw') && cinemaBarHtml.includes('100dvh'), 'fullscreen margin reset missing');
assert(require('fs').readFileSync(__dirname + '/../src/server.js', 'utf8').includes('viewport-fit=cover'), 'viewport-fit=cover missing');
assert(cinemaScript.includes("wrap.classList.toggle('fs-wide',m==='wide')"), 'wide mode class toggle missing');
// 详细统计：浮层按钮+面板+实测字段（分辨率/帧/缓冲/连接速度），测不到如实标注
assert(cinemaScript.includes('id="fsstatsbtn"') && cinemaScript.includes('📊 详细'), 'stats button missing');
assert(cinemaBarHtml.includes('#fsstats{') && cinemaScript.includes("statsEl.id='fsstats'"), 'stats panel missing');
for (const k of ['分辨率','帧率','缓冲','连接速度','getVideoPlaybackQuality','getEntriesByType','测不到'])
  assert(cinemaScript.includes(k), 'stats field missing: ' + k);
assert(cinemaScript.includes("localStorage.setItem('fs-stats'"), 'stats preference not remembered');
assert(cinemaBarHtml.includes('#fsmodebar .fsmode,#fsmodeToggle{padding:3px 7px;min-height:24px;font-size:10px'), 'mode buttons not compact');
// 折叠式：默认收起、点开展开、选完收起
assert(cinemaBarHtml.includes('id="fsmodeToggle"') && cinemaBarHtml.includes('id="fsmodeOpts"'), 'missing fold toggle');
assert(cinemaBarHtml.includes('#fsmodeOpts{display:none') && cinemaBarHtml.includes('#fsmodebar.open #fsmodeOpts{display:inline-flex}'), 'fold css missing');
assert(cinemaBarHtml.includes('#fsoverlay button{') && cinemaBarHtml.includes('font-size:10px'), 'overlay not compact');
assert(cinemaScript.includes("modeBar.classList.remove('open')"), 'select should collapse fold');
// 卡顿优化：浮层无毛玻璃、全屏去 SVG 滤镜/暗角、rAF 合并 transform、全屏不测延迟、防连点
assert(!cinemaBarHtml.includes('backdrop-filter:blur(6px)'), 'overlay backdrop blur should be gone');
assert(cinemaBarHtml.includes('body.hd-sharp .vwrap:fullscreen video'), 'fullscreen should drop svg filter');
assert(cinemaBarHtml.includes('body.cinema .vwrap:fullscreen::after'), 'fullscreen should drop vignette');
assert(cinemaScript.includes('requestAnimationFrame') && cinemaScript.includes('translate3d'), 'rAF transform missing');
assert(cinemaScript.includes('document.fullscreenElement||document.webkitFullscreenElement)return;pinging=true'), 'ping should skip fullscreen');
assert(cinemaScript.includes('if(fsBusy)return'), 'fs double-tap guard missing');
// 小锁：左上角、很小、锁定时只剩小锁
assert(cinemaBarHtml.includes('#fslock{position:absolute;top:8px;left:8px'), 'lock should be top-left');
assert(cinemaBarHtml.includes('width:20px;height:20px'), 'lock should be extra small');
assert(cinemaBarHtml.includes('.vwrap.fs-locked #fsoverlay'), 'locked should hide overlay');
assert(cinemaScript.includes("lockBtn.id='fslock'") && cinemaScript.includes('锁定屏幕观看'), 'lock button missing');
new Function(cinemaScript); // 语法检查

// 模拟 DOM 跑脚本，只验证全屏按钮逻辑（其余模块容错跳过）
const listeners = {};
const mkEl = id => ({
  id, tagName: id === 'player' ? 'VIDEO' : 'DIV', style: {}, dataset: {},
  classList: { toggle() {}, contains: () => false, add() {}, remove() {} },
  setAttribute() {}, addEventListener(ev, fn) { (listeners[id + ':' + ev] ||= []).push(fn); },
  closest: () => wrap, querySelector: () => null, querySelectorAll: () => [],
});
const els = {};
['volslider','volnow','player','cinemabtn','cinemanow','hdbtn','pingnow','pingdot','pingtxt','fsbtn']
  .forEach(id => els[id] = mkEl(id));
let fsReq = 0, locked = null, unlocked = 0;
const modeBtns = ['original', 'fill', 'wide', 'manual', 'custom'].map(m => {
  const b = mkEl('mode-' + m); b.dataset = { fsmode: m }; return b;
});
const overlayBtns = ['original', 'fill', 'wide', 'manual', 'custom'].map(m => {
  const b = mkEl('ov-' + m); b.dataset = { fsmode: m }; return b;
});
const wrapClasses = new Set();
const wrapListeners = {};
const appended = [];
const wrap = {
  requestFullscreen: async () => { fsReq++; global.document.fullscreenElement = wrap; },
  classList: { toggle: (c, on) => on ? wrapClasses.add(c) : wrapClasses.delete(c),
    contains: c => wrapClasses.has(c), add: c => wrapClasses.add(c), remove: c => wrapClasses.delete(c) },
  appendChild(el) { appended.push(el); },
  addEventListener(ev, fn, opts) { (wrapListeners[ev + ':' + (opts === true ? 'capture' : 'bubble')] ||= []).push(fn); },
};
global.document = {
  getElementById: id => els[id] || null,
  addEventListener(ev, fn) { (listeners['doc:' + ev] ||= []).push(fn); },
  body: mkEl('body'), fullscreenElement: null,
  exitFullscreen: async () => { global.document.fullscreenElement = null; },
  querySelector: () => null,
  querySelectorAll: sel => sel === '[data-fsmode]' ? [...modeBtns, ...overlayBtns] : [],
  createElement: tag => {
    if (tag === 'button') return mkEl('fslock-created');
    const o = mkEl('fsoverlay');
    o.querySelectorAll = () => overlayBtns;
    o.querySelector = sel => mkEl(sel);
    return o;
  },
};
global.window = global;
global.location = { pathname: '/s/test', href: 'https://yss.xccde.nyc.mn/s/test', origin: 'https://yss.xccde.nyc.mn' };
const lsStore = {}; global.localStorage = { getItem: k => lsStore[k] ?? null, setItem(k, v) { lsStore[k] = v; } };
global.navigator = { userAgent: 'Android' };
global.screen = { width: 1600, height: 720, orientation: { angle: 90, lock: async o => { locked = o; }, unlock: () => { unlocked++; } } };
global.innerWidth = 1560; global.innerHeight = 720; // 视口被挖孔安全区缩进 40px
global.addEventListener = () => {};
global.fetch = async () => ({});
global.requestAnimationFrame = fn => { fn(); return 1; };
els.player.controls = true;
els.player.videoWidth = 1920; els.player.videoHeight = 1080;
els.player.currentTime = 83; els.player.duration = 2700; els.player.playbackRate = 1;
els.player.volume = 1; els.player.muted = false; els.player.paused = false; els.player.ended = false;
els.player.readyState = 4; els.player.currentSrc = 'https://yss.xccde.nyc.mn/p/test';
els.player.buffered = { length: 1, start: () => 0, end: () => 115 };
els.player.getBoundingClientRect = () => ({ width: 1600, height: 720 });
els.player.getVideoPlaybackQuality = () => ({ totalVideoFrames: 2000, droppedVideoFrames: 3 });
global.performance = { now: () => Date.now(), getEntriesByType: () => [{ name: 'https://yss.xccde.nyc.mn/p/test', transferSize: 1000000 }] };
global.devicePixelRatio = 2;
els.player.addEventListener = (ev, fn) => { (listeners['player:' + ev] ||= []).push(fn); };

eval(cinemaScript);

(async () => {
  const click = listeners['fsbtn:click'][0];
  assert(click, 'no fs click handler');
  await click(); // 进全屏
  assert.strictEqual(fsReq, 1, 'requestFullscreen not called');
  assert.strictEqual(locked, 'landscape', 'orientation not locked landscape');
  assert(els.fsbtn.textContent.includes('开'), 'label not on');
  // 三档切换：填满→手动→原屏
  listeners['mode-fill:click'][0]();
  assert(wrapClasses.has('fs-fill') && !wrapClasses.has('fs-manual'), 'fill mode class');
  listeners['mode-wide:click'][0]();
  assert(wrapClasses.has('fs-wide') && !wrapClasses.has('fs-fill'), 'wide mode class');
  // 宽屏：实测差值 40 + 大量外扩 8%（1560*0.08=125→封顶120）= 左扩 160，硬贴进摄像头黑边
  assert.strictEqual(els.player.style.left, '-160px', 'wide overscan should push far into camera cutout: ' + els.player.style.left);
  assert.strictEqual(els.player.style.width, '1720px', 'wide overscan width should reach physical edge: ' + els.player.style.width);
  // 详细统计：点浮层「📊 详细」打开，面板应含实测分辨率/缓冲
  const statsClick = listeners['#fsstatsbtn:click'][0];
  assert(statsClick, 'no stats click handler');
  statsClick({ stopPropagation() {} });
  const statsEl = appended.find(e => e.id === 'fsstats');
  assert(statsEl, 'stats panel not appended');
  assert(statsEl.textContent.includes('分辨率 1920×1080'), 'stats resolution: ' + statsEl.textContent);
  assert(statsEl.textContent.includes('缓冲 32.0s'), 'stats buffer: ' + statsEl.textContent);
  assert(statsEl.textContent.includes('连接速度'), 'stats speed missing');
  statsClick({ stopPropagation() {} }); // 关掉，避免定时器拖住进程
  listeners['mode-manual:click'][0]();
  assert(wrapClasses.has('fs-manual') && !wrapClasses.has('fs-fill'), 'manual mode class');
  // 手动拖动移位
  const pd = listeners['player:pointerdown'][0], pm = listeners['player:pointermove'][0];
  pd({ pointerId: 1, clientX: 0, clientY: 0 });
  pm({ pointerId: 1, clientX: 30, clientY: 10 });
  assert(els.player.style.transform.includes('translate3d(30px,10px,0)'), 'manual drag transform: ' + els.player.style.transform);
  // 双手自定义：单指拖动移位，双指横拉只加宽、纵拉只加高，松手记住设置
  listeners['mode-custom:click'][0]();
  assert(wrapClasses.has('fs-custom') && !wrapClasses.has('fs-manual'), 'custom mode class');
  pd({ pointerId: 1, clientX: 100, clientY: 100 });
  pm({ pointerId: 1, clientX: 120, clientY: 90 });
  assert(els.player.style.transform.includes('translate3d(20px,-10px,0) scale(1,1)'), 'custom drag: ' + els.player.style.transform);
  (listeners['player:pointerup'] || []).forEach(fn => fn({ pointerId: 1 }));
  pd({ pointerId: 1, clientX: 100, clientY: 100 });
  pd({ pointerId: 2, clientX: 300, clientY: 300 }); // 横距200 纵距200
  pm({ pointerId: 2, clientX: 400, clientY: 300 }); // 横距300→宽x1.5，纵距不变，中点右移50
  assert(els.player.style.transform.includes('scale(1.5,1)'), 'custom pinch width only: ' + els.player.style.transform);
  pm({ pointerId: 2, clientX: 400, clientY: 500 }); // 纵距400→高x2，中点下移100
  assert(els.player.style.transform.includes('scale(1.5,2)'), 'custom pinch height only: ' + els.player.style.transform);
  (listeners['player:pointerup'] || []).forEach(fn => fn({ pointerId: 2 }));
  const savedCustom = JSON.parse(lsStore['fs-custom'] || 'null');
  assert(savedCustom && savedCustom.sx === 1.5 && savedCustom.sy === 2, 'custom not persisted: ' + lsStore['fs-custom']);
  listeners['mode-original:click'][0]();
  assert(!wrapClasses.has('fs-fill') && !wrapClasses.has('fs-wide') && !wrapClasses.has('fs-manual') && !wrapClasses.has('fs-custom'), 'original mode class');
  assert.strictEqual(els.player.style.transform, '', 'transform reset on original');
  assert.strictEqual(els.player.style.left, '', 'overscan cleared on original');
  // 小锁：点锁→锁定观看（控制条隐藏、画面手势拦截），点锁→解锁恢复
  const lockBtn = appended.find(e => e.id === 'fslock');
  assert(lockBtn, 'lock button not appended');
  const lockClick = listeners['fslock-created:click'][0];
  assert(lockClick, 'no lock click handler');
  lockClick({ stopPropagation() {} });
  assert(wrapClasses.has('fs-locked'), 'locked class missing');
  assert.strictEqual(lockBtn.textContent, '🔒', 'lock icon not locked');
  assert.strictEqual(els.player.controls, false, 'controls should hide when locked');
  let prevented = 0, stopped = 0;
  (wrapListeners['pointerdown:capture'] || []).forEach(fn =>
    fn({ target: els.player, preventDefault: () => prevented++, stopPropagation: () => stopped++ }));
  assert(prevented >= 1 && stopped >= 1, 'locked should intercept screen gestures');
  lockClick({ stopPropagation() {} });
  assert(!wrapClasses.has('fs-locked'), 'unlock should clear class');
  assert.strictEqual(lockBtn.textContent, '🔓', 'lock icon not unlocked');
  assert.strictEqual(els.player.controls, true, 'controls should restore on unlock');
  await click(); // 退全屏
  assert.strictEqual(global.document.fullscreenElement, null, 'not exited');
  (listeners['doc:fullscreenchange'] || []).forEach(fn => fn());
  assert.strictEqual(unlocked, 1, 'orientation not unlocked');
  // 连点防护：同时两次点击只进一次全屏
  const before = fsReq;
  await Promise.all([click(), click()]);
  assert.strictEqual(fsReq, before + 1, 'double tap should enter fullscreen once');
  console.log('FULLSCREEN_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
