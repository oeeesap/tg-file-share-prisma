'use strict';
/** 播放错误分流回归（2026-12-31 误判修复，静态断言不联网）：
 * code 3 才编码分流；code 4 先同线重试→换线，全部线路失败才提示编码；
 * 分享页 10 秒定时器只提示加载慢；手动锁定不被自动切走；主机禁播不变。 */
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const share = read('src/server.js');
const movie = read('movie-site/src/server.js');
let fail = 0;
const ok = (cond, name) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail++; };

// 影视站：判定收窄到 code 3，code 4 落线路逻辑
ok(movie.includes('var decodeErr=me&&me.code===3;'), 'movie decodeErr only code3');
ok(!movie.includes('me.code===3||me.code===4'), 'movie code4 not decode');
ok(movie.includes("if(lineErrorCount===1){setLatBadgeStatus('线路抖动，同线重试…')"), 'movie code4 same-line retry first');
ok(movie.includes('promptCodecAfterAllLines'), 'movie codec prompt only after all lines');
ok(movie.includes("if(lastErrCode!==4||quality!=='')return false;"), 'movie codec-after-lines guard');
// 锁定线：手动锁定只原线重连+一键切，不自动切走
ok(movie.includes('if(manualLine){ // 手动绝对锁定'), 'movie manual lock branch kept');
ok(movie.includes('if(manualLine)return false; // 手动绝对锁定'), 'movie switchLine respects lock');
// 正常 MP4 基线：无声检测只对 INCOMPATIBLE，不跳兼容版
ok(movie.includes('if(audioCheckDone||quality!==\'\'||!INCOMPATIBLE)return;'), 'movie normal mp4 no silent-check');
// 主机禁播不变
ok(movie.includes('⛔ 禁止主机播放，只接外部线路'), 'movie host ban kept');

// 分享页：code 3 编码分流，code 4 重试→换线→耗尽才编码收尾
ok(share.includes('if(err.code===3){ // 真解码错'), 'share code3 codec branch');
ok(!share.includes('err.code!==3&&err.code!==4'), 'share code4 not decode');
ok(share.includes("qn.textContent='线路抖动，同线重试…'"), 'share code4 same-line retry first');
ok(share.includes('window.__lineFailover'), 'share code4 auto line failover');
ok(share.includes("else if(!curQ)codecFallback(); // 全部线路都 code 4"), 'share codec only after all lines');
ok(share.includes("if(r==='manual')"), 'share manual lock not auto-switched');
ok(share.includes('manualLine=true;apply(b.dataset.line,true)'), 'share manual click marks lock');
// 10 秒定时器只提示加载慢，不下编码结论
const timer = share.slice(share.indexOf('10 秒还没拿到时长'));
ok(timer.includes('加载较慢，正在缓冲…可以换一条线路试试'), 'share 10s slow hint only');
ok(!timer.slice(0, 600).includes('无法解码'), 'share 10s no codec conclusion');
ok(!timer.slice(0, 600).includes('__origStuck=true'), 'share 10s no origStuck');
// 主机禁播不变：自动换线永不选主机线
ok(share.includes('⛔ 禁止主机播放，只接外部线路'), 'share host ban kept');
ok(share.includes("b.dataset.line!=='was'&&b.dataset.line!=='local'"), 'share failover skips host lines');

if (fail) { console.error(fail + ' failed'); process.exit(1); }
console.log('PLAY_ERROR_CLASSIFY_TEST_PASS');
