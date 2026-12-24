// 影视站主机绝对不播放（用户 2026-12-24 定死）：播放线路只剩外部线
const fs = require('fs'), assert = require('assert');
const server = fs.readFileSync('src/server.js', 'utf8');
const tv = fs.readFileSync('src/tv.js', 'utf8');
const movie = fs.readFileSync('movie-site/src/server.js', 'utf8');
assert.ok(server.includes('const playLines = () => customLines();'), '主控播放线路只剩外部自定义线');
assert.ok(!server.includes("name: '本机线路'"), '共享接口不再给本机线路');
assert.ok(!server.includes("window.__lineId='was'"), '分享页不再默认本机');
assert.ok(!tv.includes("lineId='was'"), '电视台不再默认本机');
assert.ok(movie.includes('主机绝对不播放'), '影视站注明主机不播放');
assert.ok(!movie.includes("name: '华盛顿源站', base: SOURCE_BASE"), '影视站无源站回退线');
assert.ok(!movie.includes('本站服务端直拉源兜底'), '电视中继无主机直拉兜底');
console.log('NO_LOCAL_PLAY_LINE_TEST_PASS');
// 点主机播放红色提示兜底（用户 2026-12-24 16:22）
const tvPage = fs.readFileSync('movie-site/src/tv-page.js', 'utf8');
for (const [n, s] of [['主控', server], ['主控电视', tv], ['影视站', movie], ['影视电视', tvPage]])
  assert.ok(s.includes('禁止主机播放，只接外部线路'), n + ' 有红色禁止主机播放提示');
assert.ok(server.includes('data-host-ban') && tv.includes('data-host-ban'), '主控/电视有主机播放红色按钮');
assert.ok(!server.includes("window.__lineId||'was'"), '画质切换无本机回退');
console.log('HOST_PLAY_BAN_TEST_PASS');
