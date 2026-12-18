'use strict';
// 切外部线路慢优化 + KMPlayer 关联回归测试（静态断言，不联网）
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const server = read('src/server.js');
const cinema = read('src/cinema.js');
const tv = read('src/tv.js');
let fail = 0;
const ok = (cond, name) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail++; };

// KMPlayer 关联
ok(server.includes('KMPlayer 打开'), 'share page has KMPlayer button');
ok(server.includes('package=com.kmplayer'), 'KMPlayer android intent package');
ok(server.includes('id="extKm"') && server.includes('id="extVlc"'), 'ext player buttons have ids');
ok(server.includes('window.__syncExtPlayers'), 'ext players sync with line/quality');
ok(server.includes('window.__curPlayUrl'), 'copy play url follows current line');

// 切线路快：预热 / 同线路不重载 / 立即反馈 / #t= / 不等元数据
ok(server.includes('__warmLines') && server.includes("rel='preconnect'"), 'share line preconnect warm');
ok(server.includes('warm=1'), 'share line ping warm');
ok(server.includes('同线路不重载'), 'same line no reload');
ok(server.includes('正在切换到'), 'instant switching feedback');
ok(server.includes("'#t='+t.toFixed(3)"), 'seek fragment on switch');
ok(server.includes('不等元数据，浏览器边拉边播'), 'play without waiting metadata');
ok(server.includes('__initialLine'), 'saved line is initial source, no double load');
ok(!server.includes("apply(saved,true)"), 'saved line not reloaded on open');
ok(server.includes('同档位不重载'), 'same quality no reload');

// 测速对应当前线路（旧版等6秒+缓冲跳过会残留上一条延迟，已改立即清旧值+序号作废）
ok(cinema.includes('__pingLineChanged'), 'ping badge follows line switch immediately');
ok(!cinema.includes('setTimeout(measure,6000)'), 'no stale latency delay');

// 电视台切线路
ok(tv.includes("warm=1") && tv.includes('preconnect'), 'tv line warm');
ok(tv.includes('同线路不重播') || tv.includes('id===lineId'), 'tv same line no replay');
ok(tv.includes('正在切换到'), 'tv instant switching feedback');

if (fail) { console.error(fail + ' failed'); process.exit(1); }
console.log('LINE_SWITCH_KMPLAYER_TEST_PASS');
