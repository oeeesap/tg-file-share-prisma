// 横屏全屏本地测试：按钮/样式/脚本齐全且脚本语法正确，模拟点击进/退全屏锁横屏
const assert = require('assert');
const { cinemaBarHtml, cinemaScript } = require('../src/cinema');

assert(cinemaBarHtml.includes('id="fsbtn"'), 'missing fsbtn');
assert(cinemaBarHtml.includes('横屏全屏'), 'missing label');
assert(cinemaBarHtml.includes('.vwrap:fullscreen'), 'missing fullscreen css');
assert(cinemaBarHtml.includes('object-fit:contain'), 'missing contain');
assert(cinemaBarHtml.includes('data-fsmode="original"') && cinemaBarHtml.includes('data-fsmode="fill"')
  && cinemaBarHtml.includes('data-fsmode="manual"'), 'missing three modes');
assert(cinemaBarHtml.includes('原屏') && cinemaBarHtml.includes('填满') && cinemaBarHtml.includes('手动'), 'missing mode labels');
assert(cinemaBarHtml.includes('object-fit:cover'), 'missing fill cover');
// 填满按 3200×1440（20:9）比例舞台
assert(cinemaBarHtml.includes('aspect-ratio:3200/1440'), 'missing 3200x1440 aspect');
assert(cinemaBarHtml.includes('calc(100vh*3200/1440)') && cinemaBarHtml.includes('calc(100vw*1440/3200)'), 'missing 20:9 stage sizing');
// 横屏区小字+图标排版
assert(cinemaBarHtml.includes('🖼️ 原屏') && cinemaBarHtml.includes('🔲 填满') && cinemaBarHtml.includes('✋ 手动'), 'missing mode icons');
assert(cinemaBarHtml.includes('#fsmodebar .fsmode,#fsmodeToggle{padding:4px 9px;min-height:28px;font-size:11.5px'), 'mode buttons not compact');
// 折叠式：默认收起、点开展开、选完收起
assert(cinemaBarHtml.includes('id="fsmodeToggle"') && cinemaBarHtml.includes('id="fsmodeOpts"'), 'missing fold toggle');
assert(cinemaBarHtml.includes('#fsmodeOpts{display:none') && cinemaBarHtml.includes('#fsmodebar.open #fsmodeOpts{display:inline-flex}'), 'fold css missing');
assert(cinemaBarHtml.includes('#fsoverlay button{') && cinemaBarHtml.includes('font-size:11.5px'), 'overlay not compact');
assert(cinemaScript.includes("modeBar.classList.remove('open')"), 'select should collapse fold');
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
const modeBtns = ['original', 'fill', 'manual'].map(m => {
  const b = mkEl('mode-' + m); b.dataset = { fsmode: m }; return b;
});
const overlayBtns = ['original', 'fill', 'manual'].map(m => {
  const b = mkEl('ov-' + m); b.dataset = { fsmode: m }; return b;
});
const wrapClasses = new Set();
const wrap = {
  requestFullscreen: async () => { fsReq++; global.document.fullscreenElement = wrap; },
  classList: { toggle: (c, on) => on ? wrapClasses.add(c) : wrapClasses.delete(c),
    contains: c => wrapClasses.has(c), add() {}, remove() {} },
  appendChild() {}, addEventListener() {},
};
global.document = {
  getElementById: id => els[id] || null,
  addEventListener(ev, fn) { (listeners['doc:' + ev] ||= []).push(fn); },
  body: mkEl('body'), fullscreenElement: null,
  exitFullscreen: async () => { global.document.fullscreenElement = null; },
  querySelector: () => null,
  querySelectorAll: sel => sel === '[data-fsmode]' ? [...modeBtns, ...overlayBtns] : [],
  createElement: () => {
    const o = mkEl('fsoverlay');
    o.querySelectorAll = () => overlayBtns;
    o.querySelector = sel => mkEl(sel);
    return o;
  },
};
global.window = global;
global.location = { pathname: '/s/test', href: 'https://yss.xccde.nyc.mn/s/test', origin: 'https://yss.xccde.nyc.mn' };
global.localStorage = { getItem: () => null, setItem() {} };
global.navigator = { userAgent: 'Android' };
global.screen = { orientation: { lock: async o => { locked = o; }, unlock: () => { unlocked++; } } };
global.fetch = async () => ({});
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
  listeners['mode-manual:click'][0]();
  assert(wrapClasses.has('fs-manual') && !wrapClasses.has('fs-fill'), 'manual mode class');
  // 手动拖动移位
  const pd = listeners['player:pointerdown'][0], pm = listeners['player:pointermove'][0];
  pd({ pointerId: 1, clientX: 0, clientY: 0 });
  pm({ pointerId: 1, clientX: 30, clientY: 10 });
  assert(els.player.style.transform.includes('translate(30px,10px)'), 'manual drag transform: ' + els.player.style.transform);
  listeners['mode-original:click'][0]();
  assert(!wrapClasses.has('fs-fill') && !wrapClasses.has('fs-manual'), 'original mode class');
  assert.strictEqual(els.player.style.transform, '', 'transform reset on original');
  await click(); // 退全屏
  assert.strictEqual(global.document.fullscreenElement, null, 'not exited');
  (listeners['doc:fullscreenchange'] || []).forEach(fn => fn());
  assert.strictEqual(unlocked, 1, 'orientation not unlocked');
  console.log('FULLSCREEN_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
