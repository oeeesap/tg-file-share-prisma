'use strict';
// 服务器重启优先恢复测试：重启前 downloading/uploading 排队最前、原线路、
// 优先于普通排队/暂停自动入队，断点不丢，cap 不超。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const createOffline = require('../src/offline');
const hang = http.createServer((req, res) => setTimeout(() => res.end('x'.repeat(100)), 30000));
let port = 0, seq = 0;
function makeOffline(workerId) {
  const dir = '/tmp/tgfs-restart-test-' + (seq++);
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
const sleep = ms => new Promise(r => setTimeout(r, ms));
function cleanup(off) {
  const { activeTasks, running, activeTaskInfo } = off._test;
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    if (h && h.destroy) try { h.destroy(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
  }
}
async function mk(off, id, status, worker, ageMs, extra = {}) {
  const { taskStore } = off._test;
  await taskStore.create({ id, link: `http://127.0.0.1:${port}/${id}.mp4`, kind: 'http',
    name: id + '.mp4', size: 100000, hash: crypto.createHash('sha1').update(id).digest('hex'),
    status, assignedWorker: worker });
  const t = (await taskStore.list(100)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs); t.assignedWorker = worker;
  Object.assign(t, extra);
  return t;
}

async function testRestartFirst() {
  for (let round = 0; round < 10; round++) {
    const off = makeOffline('sin'); // cap2
    const { taskStore, recoverRestartTasks, promotePausedTasks, scheduleQueue,
      restartPriorityOf, activeTasks } = off._test;
    await mk(off, 'normal-old', 'queued', 'sin', 600000);
    await mk(off, 'paused-old', 'paused', 'sin', 500000);
    await mk(off, 'restart-dl', 'downloading', 'sin', 100000,
      { workerId: 'sin', progress: 42, uploadedBytes: 123456, chunkCount: 3 });
    await mk(off, 'restart-up', 'uploading', 'sin', 90000,
      { workerId: 'sin', progress: 77, uploadedBytes: 654321, chunkCount: 7 });
    await mk(off, 'other-line', 'downloading', 'vps-us', 80000, { workerId: 'vps-us' });
    const recovered = await recoverRestartTasks();
    assert.strictEqual(recovered, 2, '只恢复本线重启前下载/转存2条');
    let rows = await taskStore.list(100);
    for (const id of ['restart-dl', 'restart-up']) {
      const t = rows.find(x => x.id === id);
      assert.strictEqual(t.status, 'queued');
      assert.strictEqual(t.assignedWorker, 'sin', '尽量原线路');
      assert.strictEqual(restartPriorityOf(t).phase, 'restart-queued');
      assert.ok(/重启优先恢复/.test(t.error));
    }
    assert.strictEqual(rows.find(t => t.id === 'restart-dl').progress, 42, '进度不丢');
    assert.strictEqual(rows.find(t => t.id === 'restart-up').uploadedBytes, 654321, '已转存不丢');
    assert.strictEqual(rows.find(t => t.id === 'other-line').status, 'downloading', '别线任务不动');
    await promotePausedTasks(true); // 暂停入队后也不能抢重启优先名额
    // 暂停任务可能被分配到 sin；固定回 sin 验同线排序
    for (const t of await taskStore.list(100))
      if (t.id === 'paused-old') t.assignedWorker = 'sin';
    await scheduleQueue();
    assert.deepStrictEqual([...activeTasks].sort(), ['restart-dl', 'restart-up'],
      `第${round}轮重启优先于普通排队/暂停入队先领满cap2`);
    rows = await taskStore.list(100);
    assert.strictEqual(restartPriorityOf(rows.find(t => t.id === 'restart-dl')).phase, 'restart-active');
    assert.strictEqual(rows.find(t => t.id === 'normal-old').status, 'queued');
    cleanup(off);
    await sleep(20);
  }
  console.log('1 重启优先恢复原线路+断点不丢10轮通过');
}

async function testCapsTotal5() {
  const expect = { was: 1, sin: 2, 'vps-us': 2 };
  let total = 0;
  for (const [worker, cap] of Object.entries(expect)) {
    const off = makeOffline(worker);
    for (let i = 0; i < cap; i++)
      await mk(off, worker + '-r' + i, 'downloading', worker, 100000 - i * 1000, { workerId: worker });
    await mk(off, worker + '-normal', 'queued', worker, 600000);
    await off._test.recoverRestartTasks();
    await off._test.scheduleQueue();
    assert.strictEqual(off._test.activeTasks.size, cap, worker + '重启恢复领满cap');
    total += off._test.activeTasks.size;
    cleanup(off);
  }
  assert.strictEqual(total, 5, '三线重启恢复同时5条');
  console.log('2 重启恢复cap1/2/2共5通过');
}

(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  port = hang.address().port;
  await testRestartFirst();
  await testCapsTotal5();
  const serverSrc = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
  assert.ok(serverSrc.includes('重启优先恢复') && serverSrc.includes('restartPhase'), 'UI显示重启优先恢复');
  console.log('RESTART_PRIORITY_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
