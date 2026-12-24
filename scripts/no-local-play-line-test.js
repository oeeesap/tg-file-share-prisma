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
