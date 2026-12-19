'use strict';
// 找源1分钟轮换反复测试（用户 2026-12-20 定）：
// 找源/拿元数据/无peer无字节满60秒没找到，立即换下一个排队任务；
// 已找到源有字节进展不误杀；三线 cap5；同地址不双下。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const createOffline = require('../src/offline');
const hang = http.createServer((req, res) => { setTimeout(() => res.end('x'.repeat(100)), 30000); });
let port = 0, seq = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function makeOffline(workerId = 'was') {
  const dir = '/tmp/tgfs-source-probe-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId,
    workerIds: ['was', 'sin', 'vps-us'],
  });
}
async function mk(off, id, status, worker = 'was', ageMs = 60000, hash = '') {
  const { taskStore } = off._test;
  await taskStore.create({ id, link: 'http://127.0.0.1:' + port + '/' + id + '.mp4', kind: 'http',
    name: id + '.mp4', size: 10000000, hash, status, assignedWorker: worker });
  const t = (await taskStore.list(100)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs); t.assignedWorker = worker;
  return t;
}
function cleanup(off) {
  const { activeTasks, running, activeTaskInfo } = off._test;
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    if (h && h.destroy) try { h.destroy(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
  }
}

(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  port = hang.address().port;
  const off0 = makeOffline();
  assert.strictEqual(off0._test.SOURCE_PROBE_MS, 60000, '找源上限60秒');

  // 20轮：59秒不换，60秒立即 rotate；有字节进展不误杀
  for (let r = 0; r < 20; r++) {
    const off = makeOffline();
    await off._test.taskStore.create({ id: 'p' + r, link: 'magnet:?xt=urn:btih:' + 'a'.repeat(40),
      kind: 'magnet-bt', name: 'p.mp4', size: 100, hash: 'a'.repeat(40), status: 'downloading' });
    let now = 1000000 + r * 1000000; const realNow = Date.now; Date.now = () => now;
    try {
      let forced = 0;
      const tr = off._test.makeStallTracker({ id: 'p' + r, kind: 'magnet-bt', name: 'p.mp4' },
        () => forced++, { probe: true });
      assert.strictEqual(tr.tick(0, false), null);
      now += 45000; assert.strictEqual(tr.tick(0, false), null, '45秒找源不强重启');
      assert.strictEqual(forced, 0);
      now += 14999; assert.strictEqual(tr.tick(0, false), null, '59.999秒不换');
      now += 1; assert.strictEqual(tr.tick(0, false), 'rotate', '满60秒立即换');
      // 已找到源有字节：不 rotate，转普通停滞规则
      const tr2 = off._test.makeStallTracker({ id: 'p' + r, kind: 'magnet-bt', name: 'p.mp4' },
        () => {}, { probe: true });
      assert.strictEqual(tr2.tick(0, false), null);
      now += 30000; assert.strictEqual(tr2.tick(1024, true), null, '有字节进展不误杀');
      assert.strictEqual(tr2.probing, false);
      now += 60000; assert.notStrictEqual(tr2.tick(1024, true), 'rotate', '找到源后不再按找源轮换');
      // 续传已有字节但无新字节：仍算没找到源
      const tr3 = off._test.makeStallTracker({ id: 'p' + r, kind: 'magnet-bt', name: 'p.mp4' },
        () => {}, { probe: true });
      assert.strictEqual(tr3.tick(5000000, false), null);
      now += 60000; assert.strictEqual(tr3.tick(5000000, false), 'rotate', '无新字节满60秒换');
    } finally { Date.now = realNow; }
  }
  console.log('找源60秒轮换/有进展不误杀 20轮通过');

  // 集成：找源任务轮换回排队，本线紧接着领下一个，cap=1，冷却不马上重领同一条
  for (let r = 0; r < 5; r++) {
    const off = makeOffline('was'); const T = off._test;
    const probe = await mk(off, 'probe' + r, 'downloading', 'was', 300000);
    probe.uploadedBytes = 4194304; probe.chunkCount = 1;
    await mk(off, 'next' + r, 'queued', 'was', 200000);
    T.activeTasks.add(probe.id); T.activeTaskInfo.set(probe.id, { ...probe });
    await T.requeueStalled(probe, null, null, '找源1分钟没找到源，已换下一个排队任务');
    await sleep(900);
    const rows = await T.taskStore.list(100);
    const prow = rows.find(t => t.id === probe.id);
    assert.strictEqual(prow.status, 'queued', '找源任务回排队');
    assert.ok(/找源1分钟没找到源，已分配到排队最后面/.test(prow.error), 'UI换任务原因: ' + prow.error);
    assert.strictEqual(prow.uploadedBytes, 4194304, '已转存保留');
    assert.ok(T.activeTasks.has('next' + r), '本线紧接着领下一个');
    assert.ok(!T.activeTasks.has(probe.id), '冷却不马上重领同一条');
    assert.strictEqual(T.activeTasks.size, 1, 'cap不超');
    cleanup(off);
  }
  console.log('轮换后紧接着领下一个+冷却+断点保留 5轮通过');

  // 三线 cap 合计5 + 同地址不双下（与 auto-retry/cross-line 套件互补断言）
  let total = 0;
  for (const [worker, cap] of Object.entries({ was: 1, sin: 2, 'vps-us': 2 })) {
    const off = makeOffline(worker);
    for (let i = 0; i < 4; i++) await mk(off, worker + 'q' + i, 'queued', worker, (4 - i) * 60000);
    await off._test.scheduleQueue();
    assert.strictEqual(off._test.activeTasks.size, cap, worker + ' cap');
    total += off._test.activeTasks.size;
    cleanup(off);
  }
  assert.strictEqual(total, 5, '三线同时5个');
  const src = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
  for (const k of ['SOURCE_PROBE_MS', '找源中', '/60秒', '满1分钟没找到就换下一个', '__ROTATE_PROBE__'])
    assert.ok(src.includes(k), '机制缺失 ' + k);
  console.log('SOURCE_PROBE_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
