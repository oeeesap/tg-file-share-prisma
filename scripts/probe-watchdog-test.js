'use strict';
// 找源看门狗回归（2026-12-20 小谢尔顿 ed2k 几分钟链接根因）：
// 电驴 poll 曾 list(50) 按创建时间倒序，老任务被挤出前50永远看不到、
// 60秒计时从未触发。现按 active id 查 + 全协议看门狗60秒无字节换线。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const createOffline = require('../src/offline');
const hang = http.createServer((req, res) => setTimeout(() => res.end('x'.repeat(100)), 30000));
let port = 0, seq = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function makeOffline(workerId = 'vps-us') {
  const dir = '/tmp/tgfs-probe-watchdog-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({ DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
    ready: () => ({ ok: true }), workerId, workerIds: ['idx', 'idx-tw', 'vps-us'] });
}
(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r)); port = hang.address().port;
  const src = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
  assert.ok(!/const tasks = \(await taskStore\.list\(50\)\)\.filter\(t => t\.kind === 'ed2k'/.test(src),
    '电驴poll不能再list(50)截断');
  assert.ok(src.includes('probeWatchdogTick') && src.includes('按本机 active id 逐个查'), '看门狗+按id查');

  for (let round = 0; round < 10; round++) {
    const off = makeOffline('vps-us'); const T = off._test;
    // 老 ed2k 任务（小谢尔顿同款：666MB、progress0、queued快照）
    await T.taskStore.create({ id: 'young' + round, link: 'ed2k://|file|Young.Sheldon.mp4|699113229|0123456789abcdef0123456789abcdef|/',
      kind: 'ed2k', name: 'Young.Sheldon.mp4', size: 699113229, hash: '0123456789abcdef0123456789abcdef',
      status: 'downloading', assignedWorker: 'vps-us' });
    const young = await T.taskStore.getLight('young' + round);
    young.createdAt = new Date(Date.now() - 1777 * 60000); young.workerId = 'vps-us';
    // 80 个更新的任务把它挤出 list(50)
    for (let i = 0; i < 80; i++)
      await T.taskStore.create({ id: 'new' + round + '-' + i, link: 'http://127.0.0.1:' + port + '/n' + i + '.mp4',
        kind: 'http', name: 'n' + i + '.mp4', size: 1000, hash: '', status: 'queued', assignedWorker: 'was' });
    assert.ok(!(await T.taskStore.list(50)).find(t => t.id === young.id), '老任务确实不在list50（复现根因）');
    assert.ok(await T.taskStore.getLight(young.id), '按id能查到老任务');
    // 下一个排队任务（本线）
    await T.taskStore.create({ id: 'next' + round, link: 'http://127.0.0.1:' + port + '/next.mp4',
      kind: 'http', name: 'next.mp4', size: 10000000, hash: '', status: 'queued', assignedWorker: 'vps-us', streamState: JSON.stringify({ sourceProbeLine: { phase: 'verified-waiting' } }) }); // 测源通过白色地址才可领
    const nxt = await T.taskStore.getLight('next' + round);
    nxt.createdAt = new Date(Date.now() - 3600000);
    T.activeTasks.add(young.id);
    T.activeTaskInfo.set(young.id, { ...young, status: 'queued', claimedAt: Date.now() - 61000 });
    T.registerProbeWatch({ ...young, status: 'downloading' });
    const w = T.probeWatch.get(young.id);
    w.startedAt = Date.now() - 61000; w.lastAdvanceAt = Date.now() - 61000;
    const rotated = await T.probeWatchdogTick();
    assert.strictEqual(rotated, 1, '60秒无字节看门狗换线');
    await sleep(900);
    const row = await T.taskStore.getLight(young.id);
    assert.strictEqual(row.status, 'queued', '换线后回排队');
    assert.notStrictEqual(row.assignedWorker, 'vps-us', '换到没找过的线: ' + row.assignedWorker);
    assert.ok(/换线找源/.test(row.error), 'UI换线找源: ' + row.error);
    assert.ok(T.activeTasks.has('next' + round), '原线紧接着领下一个补满名额');
    for (const id of [...T.activeTasks]) { const h = T.running.get(id); if (h && h.kill) try { h.kill(); } catch {} }
  }
  console.log('老ed2k任务100+任务中60秒换线+补领下一个 10轮通过');

  // 全协议：magnet/http/video 链接中60秒无字节都换；有字节进展不误杀
  for (const kind of ['magnet-bt', 'http', 'video', 'torrent']) {
    const off = makeOffline('sin'); const T = off._test;
    await T.taskStore.create({ id: 'k1', link: kind === 'magnet-bt' ? 'magnet:?xt=urn:btih:' + 'b'.repeat(40) : 'http://127.0.0.1:' + port + '/k.mp4',
      kind, name: 'k.mp4', size: 1000000, hash: kind === 'magnet-bt' ? 'b'.repeat(40) : '', status: 'downloading', assignedWorker: 'sin' });
    const t = await T.taskStore.getLight('k1'); t.workerId = 'sin';
    T.activeTasks.add('k1'); T.activeTaskInfo.set('k1', { ...t, claimedAt: Date.now() - 61000 });
    T.registerProbeWatch(t);
    const w = T.probeWatch.get('k1'); w.startedAt -= 61000; w.lastAdvanceAt -= 61000;
    assert.strictEqual(await T.probeWatchdogTick(), 1, kind + ' 60秒换线');
    assert.strictEqual((await T.taskStore.getLight('k1')).status, 'queued', kind + ' 回排队');
  }
  console.log('magnet/http/video/torrent 全协议60秒换线通过');
  {
    const off = makeOffline('sin'); const T = off._test;
    await T.taskStore.create({ id: 'dl1', link: 'http://127.0.0.1:' + port + '/dl.mp4', kind: 'http',
      name: 'dl.mp4', size: 10000000, hash: '', status: 'downloading', assignedWorker: 'sin' });
    const t = await T.taskStore.getLight('dl1'); t.workerId = 'sin'; t.progress = 10; t.speedKbs = 500;
    T.activeTasks.add('dl1'); T.activeTaskInfo.set('dl1', { ...t, claimedAt: Date.now() - 61000 });
    T.registerProbeWatch({ ...t, progress: 0, speedKbs: 0 });
    const w = T.probeWatch.get('dl1'); w.startedAt -= 61000; w.lastAdvanceAt -= 61000; w.lastBytes = 0;
    assert.strictEqual(await T.probeWatchdogTick(), 0, '有字节/速度进展不误杀');
    assert.strictEqual((await T.taskStore.getLight('dl1')).status, 'downloading');
  }
  console.log('已开始下载不误杀通过');
  console.log('PROBE_WATCHDOG_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
