'use strict';
// 线路慢 + 延迟对不上国家 回归测试（静态断言 + 延迟竞态逻辑模拟，不联网）
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const server = read('src/server.js');
const cinema = read('src/cinema.js');
const tv = read('src/tv.js');
let fail = 0;
const ok = (cond, name) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail++; };

// 延迟对应：切换立即清旧值、序号作废旧测速、不再等6秒/缓冲跳过
ok(cinema.includes('__pingLineChanged'), 'ping line changed hook exists');
ok(cinema.includes("测速中…"), 'switch shows new line measuring immediately');
ok(cinema.includes('pingSeq++'), 'old measure invalidated by seq');
ok(cinema.includes('still()'), 'stale result discarded before render');
ok(!cinema.includes('setTimeout(measure,6000)'), 'no 6s delay leaving old latency');
ok(!cinema.includes('el.readyState<3)return'), 'ping not skipped while buffering');
ok(server.includes('__pingLineChanged(id)'), 'share apply notifies ping badge');
ok(tv.includes('__pingLineChanged(id)'), 'tv apply notifies ping badge');
ok(tv.includes('window.__lineId=id'), 'tv sets __lineId for ping');

// 竞态模拟：旧线路测速晚到不能覆盖新线路
(() => {
  let seq = 0, shown = '';
  const measure = (id, delay, ms) => new Promise(res => {
    const my = ++seq;
    setTimeout(() => { if (my === seq) shown = id + ' ' + ms; res(); }, delay);
  });
  const changed = id => { seq++; shown = id + ' 测速中…'; };
  (async () => {
    const oldP = measure('cloudflare', 30, 300); // 旧测速慢
    changed('idx');                              // 切到 IDX 立即清旧值
    ok(shown === 'idx 测速中…', 'race: switch clears old latency at once');
    await measure('idx', 5, 446);                // 新测速先回
    await oldP;                                  // 旧测速晚到
    ok(shown === 'idx 446', 'race: stale cloudflare result does not overwrite idx');
    finish();
  })();
})();

// 速度：首帧优先预取、206头先行、getFile预热、gzip页面、预热不抢带宽、死线路标注
ok(server.includes('res.flushHeaders()'), 'range headers flushed before chunk fetch');
ok(server.includes('const PREFETCH = 2'), 'prefetch reduced to 2');
ok(server.includes('startPrefetch(pi)'), 'prefetch starts after first bytes');
ok(!server.includes('for (let i = pi + 1; i <= Math.min(pi + PREFETCH, plan.length - 1); i++) launch(i);\n      if (pending.has(pi))'),
  'prefetch not launched before first chunk');
ok(server.includes('warmChunkPaths'), 'getFile path warm on share open');
ok(server.includes("Content-Encoding', 'gzip'"), 'html gzip for slow lines');
ok(server.includes('warm(b.dataset.host,false)'), 'warmAll preconnect only, no ping storm');
ok(server.includes('refreshLineHealth'), 'line health probe cached');
ok(server.includes('⚠️连不上') && tv.includes('⚠️连不上'), 'dead line labelled share+tv');

function finish() {
  if (fail) { console.error(fail + ' failed'); process.exit(1); }
  console.log('LINE_LATENCY_SPEED_TEST_PASS');
}
