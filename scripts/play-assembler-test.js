'use strict';
// 播放组装线多线（2026-12-28 was+sin+idx 分担）：签名验签、多地址解析
// 兼容旧单 URL、code+q 哈希稳定选线、pilot/on/off、idx 代码认组装线。
// 纯本地，不碰生产、不联网。
const assert = require('assert');
const a = require('../src/play-assembler');

// ---- 签名验签 ----
const secret = 'test-derived-material';
const now = Date.parse('2026-12-28T20:00:00Z');
const exp = now + a.ASM_TTL_MS;
const sig = a.asmSig(secret, 'CODE1', 720, exp);
assert(a.verifyAsmSig(secret, 'CODE1', 720, exp, sig, now), '正确签名应通过');
assert(a.verifyAsmSig(secret, 'CODE1', '720', exp, sig, now), 'q 字符串/数字等价');
assert(!a.verifyAsmSig('other', 'CODE1', 720, exp, sig, now), '错密钥不通过');
assert(!a.verifyAsmSig(secret, 'CODE2', 720, exp, sig, now), '换 code 不通过');
assert(!a.verifyAsmSig(secret, 'CODE1', 480, exp, sig, now), '换 q 不通过');
assert(!a.verifyAsmSig(secret, 'CODE1', 720, exp, sig, exp + 1), '过期不通过');
assert(!a.verifyAsmSig(secret, 'CODE1', 720, exp, '', now), '无签名不通过');
assert(!a.verifyAsmSig('', 'CODE1', 720, exp, sig, now), '无密钥不通过');
assert.strictEqual(a.asmSig('', 'CODE1', 720, exp), '', '无密钥签名为空');
// 原画 q=0/空等价
assert(a.verifyAsmSig(secret, 'CODE1', '', exp, a.asmSig(secret, 'CODE1', 0, exp), now), 'q 空=原画');

// 跳转地址：尾斜杠去掉、带 exp/asig/q 且能验过；原画不带 q
const redir = new URL(a.assemblerRedirectUrl({
  assemblerUrl: 'https://was.example/', code: 'CODE1', q: 720, secret, now }));
assert.strictEqual(redir.origin + redir.pathname, 'https://was.example/p/CODE1');
assert.strictEqual(redir.searchParams.get('q'), '720');
assert(a.verifyAsmSig(secret, 'CODE1', redir.searchParams.get('q'),
  redir.searchParams.get('exp'), redir.searchParams.get('asig'), now), '跳转签名可验');
const redir0 = new URL(a.assemblerRedirectUrl({
  assemblerUrl: 'https://was.example///', code: 'CODE1', q: '', secret, now }));
assert.strictEqual(redir0.origin + redir0.pathname, 'https://was.example/p/CODE1', '多尾斜杠去掉');
assert.strictEqual(redir0.searchParams.get('q'), null, '原画不带 q');

// ---- parseAssemblerUrls：多地址 / 旧单兼容 / 去重去尾斜杠 ----
assert.deepStrictEqual(
  a.parseAssemblerUrls('https://was.example/, https://sin.example,https://idx.example//', '', '', ''),
  ['https://was.example', 'https://sin.example', 'https://idx.example'], '逗号多地址+空格+尾斜杠');
assert.deepStrictEqual(
  a.parseAssemblerUrls('https://a.example,https://a.example/, ,https://b.example,', '', '', ''),
  ['https://a.example', 'https://b.example'], '去重去空项');
assert.deepStrictEqual(a.parseAssemblerUrls('', 'https://old.example/', '', ''),
  ['https://old.example'], '旧单 URL 兼容');
assert.deepStrictEqual(a.parseAssemblerUrls('', '', 'https://c1.example,https://c2.example', ''),
  ['https://c1.example', 'https://c2.example'], 'cfg 多地址');
assert.deepStrictEqual(a.parseAssemblerUrls('', '', ['https://c1.example/', 'https://c2.example'], ''),
  ['https://c1.example', 'https://c2.example'], 'cfg 数组也认');
assert.deepStrictEqual(a.parseAssemblerUrls('', '', '', 'https://cfg-old.example'),
  ['https://cfg-old.example'], 'cfg 旧单 URL');
assert.deepStrictEqual(a.parseAssemblerUrls('', '', '', ''), [], '全空回空数组');
assert.deepStrictEqual(a.parseAssemblerUrls(), [], '无参回空数组');
// 优先级：多地址（env>cfg）> 旧单（env>cfg），不合并（旧线不偷偷加回）
assert.deepStrictEqual(
  a.parseAssemblerUrls('https://m.example', 'https://old.example', 'https://cm.example', 'https://cold.example'),
  ['https://m.example'], 'env 多地址优先');
assert.deepStrictEqual(
  a.parseAssemblerUrls('', 'https://old.example', 'https://cm.example', 'https://cold.example'),
  ['https://cm.example'], 'cfg 多地址优先于旧单 env');
assert.deepStrictEqual(
  a.parseAssemblerUrls('', 'https://old.example', '', 'https://cold.example'),
  ['https://old.example'], '旧单 env 优先于 cfg');

// ---- pickAssembler：哈希稳定 + 多 code 分摊 ----
const lines = ['https://was.example', 'https://sin.example', 'https://idx.example'];
assert.strictEqual(a.pickAssembler([], 'CODE1', 0), '', '无线回空');
assert.strictEqual(a.pickAssembler(null, 'CODE1', 0), '', 'null 回空');
assert.strictEqual(a.pickAssembler([lines[0]], 'CODE1', 720), lines[0], '单线必选它');
for (const code of ['CODE1', 'abc123', 'XYZ-9']) {
  const first = a.pickAssembler(lines, code, 720);
  assert(lines.includes(first), '选出的线在表内');
  for (let i = 0; i < 20; i++)
    assert.strictEqual(a.pickAssembler(lines, code, 720), first, '同 code+q 永远同一条');
  assert.strictEqual(a.pickAssembler(lines, code, '720'), first, 'q 字符串/数字同选');
}
assert.strictEqual(a.pickAssembler(lines, 'CODE1', ''), a.pickAssembler(lines, 'CODE1', 0), 'q 空=0 同选');
const picked = new Set();
for (let i = 0; i < 300; i++) picked.add(a.pickAssembler(lines, 'CODE' + i, 0));
assert.strictEqual(picked.size, 3, '多 code 应分摊到三条线，实际 ' + [...picked].join(','));

// ---- shouldRedirect：pilot/on/off + 旧 assemblerUrl 兼容 ----
const base = { asmParam: '', hasSig: false, assemblerUrls: lines };
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'off', asmParam: '1' }), false, 'off 不跳');
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'pilot', asmParam: '1' }), true, 'pilot+asm=1 跳');
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'pilot', asmParam: '' }), false, 'pilot 无 asm 不跳');
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'pilot', asmParam: '0' }), false, 'pilot asm=0 不跳');
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'on' }), true, 'on 全跳');
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'on', hasSig: true }), false, '带签名不跳防环');
assert.strictEqual(a.shouldRedirect({ ...base, mode: 'pilot', asmParam: '1', hasSig: true }), false, 'pilot 带签名不跳');
assert.strictEqual(a.shouldRedirect({ mode: 'on', asmParam: '', hasSig: false, assemblerUrls: [] }), false, '无线不跳');
assert.strictEqual(a.shouldRedirect({ mode: 'on', asmParam: '', hasSig: false }), false, '没给地址不跳');
assert.strictEqual(a.shouldRedirect({ mode: 'on', asmParam: '', hasSig: false, assemblerUrl: lines[0] }), true, '旧单 assemblerUrl 兼容');
assert.strictEqual(a.shouldRedirect({ mode: 'pilot', asmParam: '1', hasSig: false, assemblerUrl: lines[0] }), true, '旧单 pilot 兼容');
assert.strictEqual(a.shouldRedirect({ mode: '', asmParam: '1', hasSig: false, assemblerUrls: lines }), false, '未知 mode 不跳');

// ---- isAssemblerWorker：ASSEMBLER=1 / idx 代码认，idx-fr/tw 不受影响 ----
assert.strictEqual(a.isAssemblerWorker({ workerMode: true, assemblerEnv: '1', workerId: 'sin' }), true, 'ASSEMBLER=1 是组装线');
assert.strictEqual(a.isAssemblerWorker({ workerMode: true, assemblerEnv: '', workerId: 'idx' }), true, 'idx 代码认组装线');
assert.strictEqual(a.isAssemblerWorker({ workerMode: true, assemblerEnv: undefined, workerId: 'idx' }), true, 'idx 无 env 也认');
assert.strictEqual(a.isAssemblerWorker({ workerMode: true, assemblerEnv: '', workerId: 'idx-fr' }), false, 'idx-fr 不受影响');
assert.strictEqual(a.isAssemblerWorker({ workerMode: true, assemblerEnv: '', workerId: 'idx-tw' }), false, 'idx-tw 不受影响');
assert.strictEqual(a.isAssemblerWorker({ workerMode: true, assemblerEnv: '', workerId: 'sin' }), false, '普通下载线不是组装线');
assert.strictEqual(a.isAssemblerWorker({ workerMode: false, assemblerEnv: '1', workerId: 'panel' }), false, '主控不是组装线');
assert.strictEqual(a.isAssemblerWorker({ workerMode: false, assemblerEnv: '', workerId: 'idx' }), false, '非下载线模式不认 idx');
assert.strictEqual(a.isAssemblerWorker({}), false, '空参 false');
assert.strictEqual(a.isAssemblerWorker(), false, '无参 false');

console.log('play-assembler-test OK');

// ---- 播放跨域头：302/403 必须带（播放器 crossorigin 跨域跟随重定向）----
{
  const headers = {};
  const fakeRes = { setHeader: (k, v) => { headers[k] = v; } };
  assert.strictEqual(a.applyPlayCors(fakeRes), fakeRes, 'applyPlayCors 回 res 本身');
  assert.strictEqual(headers['Access-Control-Allow-Origin'], '*', '302/403 带 ACAO *');
  assert.strictEqual(headers['Timing-Allow-Origin'], '*', '带 Timing-Allow-Origin *');
  assert.strictEqual(headers['Access-Control-Expose-Headers'],
    'Content-Length, Content-Range, Accept-Ranges', '带 Expose-Headers');
  const serverSrc = require('fs').readFileSync(require('path').join(__dirname, '../src/server.js'), 'utf8');
  const pRoute = serverSrc.slice(serverSrc.indexOf("app.all('/p/:code'"));
  assert(pRoute.indexOf('playAsm.applyPlayCors(res)') > -1
    && pRoute.indexOf('playAsm.applyPlayCors(res)') < pRoute.indexOf('res.redirect(302')
    && pRoute.indexOf('playAsm.applyPlayCors(res)') < pRoute.indexOf("res.status(403)"),
    '/p/ 跨域头必须在 302 跳转与组装线 403 之前设置');
}
console.log('play-assembler-test OK');

// ---- 面板组装线显示：四线名称对版/健康/今日播放 ----
{
  const d = a.assemblerDisplay([
    { url: 'https://small-sound-dlhxy1n0.was.unikraft.app', healthy: true },
    { url: 'https://divine-water-lyqwtr9r.sin.unikraft.app', healthy: true },
    { url: 'https://8081-firebase-mg-1.cluster-x.cloudworkstations.dev', healthy: false },
    { url: 'https://tg-file-share-prisma-production.up.railway.app', healthy: true },
  ], { 'uk-test-was': { today: 74, cumulative: 74 }, 'uk-test-sin': { today: 56, cumulative: 56 },
       idx: { today: 3, cumulative: 3 }, 'railway-nl': { today: 0, cumulative: 0 } });
  assert.deepStrictEqual(d.map(x => x.id), ['uk-test-was', 'uk-test-sin', 'idx', 'railway-nl']);
  assert(d[3].name.includes('Railway') && d[3].name.includes('荷兰') && !d.some(x => x.name.includes('@')), '名称对版不带邮箱头');
  assert.strictEqual(d[0].todayPlay, 74); assert.strictEqual(d[2].healthy, false);
  const serverSrc = require('fs').readFileSync(require('path').join(__dirname, '../src/server.js'), 'utf8');
  assert(serverSrc.includes('playAssemblers') && serverSrc.includes('外部播放组装线'), '面板接口+渲染带组装线');
}
console.log('play-assembler-display-test OK');

// ---- asm-health 真查 DB 探活裁定（2027-01-02 荷兰线槽满假活）----
assert.deepStrictEqual(a.assemblerProbeVerdict(200, { ok: true, db: true }), { healthy: true, dbDown: false });
assert.deepStrictEqual(a.assemblerProbeVerdict(503, { ok: false, db: false }), { healthy: false, dbDown: true }, 'DB不通剔除');
assert.deepStrictEqual(a.assemblerProbeVerdict(200, { ok: true }), { healthy: false, dbDown: false }, '旧ping无db字段不算健康');
assert.deepStrictEqual(a.assemblerProbeVerdict(404, null), { healthy: false, dbDown: false });
{
  const fs = require('fs'), path = require('path');
  const srv = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert(srv.includes("'/asm-health'") && srv.includes('SELECT 1'), 'asm-health 真查 DB');
  assert(srv.includes("line.url + '/asm-health'"), '主控探活打 asm-health 不打 ping');
  assert(srv.includes("res.status(503).send('ledger unavailable')"), 'DB失败回503不回404');
  const film = fs.readFileSync(path.join(__dirname, '../movie-site/src/server.js'), 'utf8');
  assert(film.includes('lastErrCode!==4'), '播放器code4立即换线');
}
console.log('asm-health-test OK');
