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
// 电视台同步禁本机（用户 2026-12-24 16:27）：三处电视绝不主机中继/直拉
assert.ok(!movie.includes('tvRelay') && !movie.includes('relayRewrite'), '影视站无电视中继函数');
assert.ok(movie.includes("p === '/api/tv/relay') return send(req, res, 403"), '主站/备用站中继接口一律403');
assert.ok(!tvPage.includes('relaySrc') && !tvPage.includes('/api/tv/relay'), '影视电视页不走本站中继');
assert.ok(tvPage.includes('无外部线绝不落回主机代理'), '影视电视无外部线不落回主机');
assert.ok(tv.includes('无外部线绝不落回主机 /tv/proxy'), '主控电视无外部线不落回主机');
console.log('TV_HOST_BAN_TEST_PASS');
// 主影视站线路合并（2026-12-25）：cfg 旧 8 条不能盖住 shared 新增 2 条
process.env.SOURCE_BASE = process.env.SOURCE_BASE || 'https://source.example.com';
const { mergePlayLines, normalizeLines } = require('../movie-site/src/server.js');
const mk = (n, i) => ({ name: n, base: 'https://line' + i + '.example.com' });
const cfg8 = Array.from({ length: 8 }, (_, i) => mk('旧线' + (i + 1), i + 1));
const shared10 = [...cfg8.map((l, i) => mk('主控名' + (i + 1), i + 1)), mk('Abasthan线', 9), mk('nexaclouds线', 10)];
const merged = mergePlayLines(normalizeLines(shared10), normalizeLines(cfg8));
assert.strictEqual(merged.length, 10, 'cfg8+shared10 合并出 10 条');
assert.strictEqual(merged[0].name, '主控名1', 'shared 名字优先');
assert.ok(merged.some(l => l.name === 'Abasthan线') && merged.some(l => l.name === 'nexaclouds线'), '新增两条出现');
// shared 改名后名字更新（同 base 新名）
const renamed = mergePlayLines(normalizeLines([mk('nexaclouds线', 10)]), normalizeLines([mk('Abasthan线2', 10)]));
assert.strictEqual(renamed.length, 1); assert.strictEqual(renamed[0].name, 'nexaclouds线', '改名跟上');
// cfg 独有保留在后面
const extra = mergePlayLines(normalizeLines([mk('A线', 1)]), normalizeLines([mk('B线', 2)]));
assert.deepStrictEqual(extra.map(l => l.name), ['A线', 'B线'], 'cfg 独有保留');
console.log('PLAY_LINES_MERGE_TEST_PASS');
