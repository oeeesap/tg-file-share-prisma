#!/usr/bin/env node
/* 测试线面板版：限量常量、aria2 解析、单槽状态机（内存账本） */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { createTestLine, parseAria2Line, parseSpeedKBs, LIMIT_BYTES, LIMIT_MS } = require('../src/test-line');

assert.strictEqual(LIMIT_BYTES, 50 * 1024 * 1024);
assert.strictEqual(LIMIT_MS, 5 * 60 * 1000);
const p = parseAria2Line('[#abc 10MiB/129MiB(7%) CN:12 DL:2.3MiB UL:10KiB]');
assert.strictEqual(p.downloaded, 10 * 1048576);
assert.strictEqual(p.total, 129 * 1048576);
assert.strictEqual(p.peers, 12);
assert.strictEqual(p.speedKBs, Math.round(2.3 * 1048576 / 1024));

(async () => {
  assert.strictEqual(parseSpeedKBs('1.23MiB/s'), Math.round(1.23 * 1048576 / 1024));
  assert.strictEqual(parseSpeedKBs('512KiB/s'), 512);
  const parseLink = link => {
    if (link.startsWith('magnet:?')) return { kind: 'magnet-bt', url: link, name: 'm', size: null, hash: 'x' };
    if (link.startsWith('ed2k://')) return { kind: 'ed2k', url: link, name: 'e', size: 123, hash: 'a'.repeat(32) };
    if (link.includes('youtube.com/watch')) return { kind: 'video', url: link, name: '🔴 YouTube 视频（解析中）', size: null, hash: 'video:x' };
    throw new Error('不认识');
  };
  const tl = createTestLine({ DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tl-')),
    workerId: 'panel', parseLink, getPrisma: () => null });
  assert.strictEqual((await tl.read()).status, 'idle'); assert.strictEqual((await tl.read()).route, 'sfo');
  const st = await tl.start('magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10');
  assert.strictEqual(st.status, 'queued');
  assert.strictEqual(st.limitMB, 50); assert.strictEqual(st.route, 'sfo'); assert.strictEqual(st.limitMin, 5);
  assert.strictEqual(st.executor, 'uk-test');
  await assert.rejects(() => tl.start('magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10'), /正忙/);
  const paused = await tl.act('pause');
  assert.strictEqual(paused.status, 'paused');
  const resumed = await tl.act('resume');
  assert.strictEqual(resumed.status, 'queued');
  assert.strictEqual((await tl.act('delete')).status, 'idle');
  assert.strictEqual((await tl.read()).status, 'idle'); assert.strictEqual((await tl.read()).route, 'sfo');
  const e = await tl.start('ed2k://|file|a.mkv|123|' + 'a'.repeat(32) + '|/');
  assert.strictEqual(e.kind, 'ed2k');
  await tl.clear();
  assert.strictEqual((await tl.read()).status, 'idle'); assert.strictEqual((await tl.read()).route, 'sfo');
  // 三路线切换：选哪条哪条领，切换保留地址计数清零
  const r1 = await tl.start('magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10', 'sin');
  assert.strictEqual(r1.route, 'sin'); assert.strictEqual(r1.executor, 'uk-test-sin');
  const r2 = await tl.act('route', 'was');
  assert.strictEqual(r2.route, 'was'); assert.strictEqual(r2.executor, 'uk-test-was');
  assert.strictEqual(r2.link, r1.link); assert.strictEqual(r2.downloaded, 0); assert.strictEqual(r2.status, 'queued');
  await tl.clear();
  assert.strictEqual((await tl.read()).route, 'was'); // 选择保留
  await tl.act('route', 'sfo');
  // 视频解析也进测试线（用户 2026-12-22），health 暴露脱敏状态不带地址/标题
  const v = await tl.start('https://www.youtube.com/watch?v=aqz-KE-bpKQ');
  assert.strictEqual(v.kind, 'video');
  assert.strictEqual(v.parse.ok, false);
  assert.strictEqual(v.parse.site, 'YouTube');
  const h = await tl.healthAsync();
  assert.strictEqual(h.limitMB, 50); assert.deepStrictEqual(h.routes, ['sfo','sin','was']);
  assert.strictEqual(h.state.status, 'queued');
  assert.strictEqual(h.state.kind, 'video');
  assert.strictEqual(h.state.parse.site, 'YouTube');
  assert.ok(!JSON.stringify(h).includes('youtube.com/watch'), 'health 不能暴露地址');
  assert.ok(!('link' in h.state) && !('name' in h.state));
  await tl.clear();
  assert.strictEqual((await tl.healthAsync()).state, null);
  // 面板卡与接口存在
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  for (const s of ['测试线', 'testStart', 'testPause', 'testResume', 'testPromote', 'testDelete', 'testRoute', '新加坡', '华盛顿', '旧金山',
    '/api/test-line/start', '/api/test-line/promote', '限量50MB/5分钟', '测解析', 'healthAsync'])
    assert.ok(server.includes(s), 'server 缺 ' + s);
  console.log('test-line-panel-test PASS');
})().catch(e => { console.error(e); process.exit(1); });
