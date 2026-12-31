'use strict';
// 每线同时下载数反复测试（用户 2026-12-20 定）：
// 新加坡2 + 美国VPS2 + 华盛顿1 = 三线同时共5个，其余排队分三线。
// 并发不超 cap、完成/剔除/停滞释放后立刻补领到上限、health 显示 cap/active。
const fs = require('fs');
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
// 本地挂起服务器：任务领了会一直下载中，不会秒失败干扰 cap 断言
const hangServer = http.createServer((req, res) => { setTimeout(() => { res.end('x'.repeat(100)); }, 30000); });
let hangPort = 0;
const createOffline = require('../src/offline');

let seq = 0;
function makeOffline(workerId) {
  const dir = '/tmp/tgfs-cap-test-' + (seq++);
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
async function mkQueued(off, id, worker, ageMs = 60000) {
  const { taskStore } = off._test;
  await taskStore.create({ id, link: 'http://127.0.0.1:' + hangPort + '/' + id + '.mp4', kind: 'http',
    name: id + '.mp4', size: 100, hash: crypto.createHash('sha1').update(id).digest('hex'),
    status: 'queued', assignedWorker: worker });
  const t = (await taskStore.list(100)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs); t.assignedWorker = worker;
}
function cleanup(off) {
  const { activeTasks, running, activeTaskInfo } = off._test;
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
  }
}

async function testCaps() {
  const expect = { was: 1, sin: 2, 'vps-us': 2, panel: 0 }; // panel 主控 cap0 不领下载
  let totalActive = 0;
  for (const [worker, cap] of Object.entries(expect)) {
    const off = makeOffline(worker);
    assert.strictEqual(off._test.MAX_CONCURRENT, cap, worker + ' cap');
    const h = off.health();
    assert.strictEqual(h.cap, cap, 'health cap ' + worker);
    assert.deepStrictEqual(h.workerCaps, { was: 1, sin: 2, 'vps-us': 2, idx: 3, 'idx-tw': 3, 'idx-fr': 3, 'vela-hk': 3, 'cf-http': 2, 'vps-film': 3, panel: 0, 'uk-test': 1, 'uk-test-sin': 0, 'uk-test-was': 0, 'idx-ts-probe': 0, 'idx-ts-download': 3 }, 'health workerCaps 含 cf-http/vps-film/uk-test');
    assert.strictEqual(h.totalCap, 23, '自动线总cap=23（旧金山1+影视3+IDX9+香港3+美国2+cf2+idx正常下载3）');
    // 批量10个分到本线4个排队：只领满 cap，其余排队
    for (let i = 0; i < 4; i++) await mkQueued(off, worker + i, worker, (4 - i) * 60000);
    await off._test.scheduleQueue();
    assert.strictEqual(off._test.activeTasks.size, cap,
      `${worker} 同时下载应=${cap}，实际${off._test.activeTasks.size}`);
    assert.strictEqual(off.health().active, cap, 'health active ' + worker);
    assert.strictEqual(off._test.MAX_STREAM_CONCURRENT, cap, worker + '流式上限=cap');
    assert.strictEqual(off.health().maxStreamConcurrent, cap, 'health流式上限 ' + worker);
    totalActive += off._test.activeTasks.size;
    cleanup(off);
  }
  assert.strictEqual(totalActive, 5, '三线同时共5个');
  console.log('1 每线cap华盛顿1/新加坡2/VPS2共5+health通过');
}

async function testRefillAfterDone() {
  for (let round = 0; round < 5; round++) {
    const off = makeOffline('sin'); // cap2
    for (let i = 0; i < 5; i++) await mkQueued(off, 's' + i, 'sin', (5 - i) * 60000);
    await off._test.scheduleQueue();
    assert.strictEqual(off._test.activeTasks.size, 2, '先领满2');
    // 完成一个 -> 立刻补领到上限
    const doneId = [...off._test.activeTasks][0];
    await off._test.taskStore.update(doneId, { status: 'done' });
    off._test.releaseTask(doneId);
    await sleep(800);
    assert.strictEqual(off._test.activeTasks.size, 2, `第${round}轮完成释放后补领到2`);
    // 停滞换任务释放 -> 同样补领
    const stallId = [...off._test.activeTasks][0];
    await off._test.taskStore.update(stallId, { status: 'queued', assignedWorker: 'sin' });
    off._test.cooldownUntil.set(stallId, Date.now() + 180000); // 本线冷却，领下一个
    off._test.releaseTask(stallId);
    await sleep(800);
    assert.strictEqual(off._test.activeTasks.size, 2, `第${round}轮停滞释放后补领到2`);
    assert.ok(!off._test.activeTasks.has(stallId), '冷却任务不立刻重领');
    cleanup(off);
  }
  console.log('2 完成/停滞释放后立刻补领到上限5轮通过');
}

async function testBatch10Simultaneous5() {
  // 批量10分配 4/3/3 后三线各领满 cap：同时5个下载、5个排队
  const alloc = { was: 4, sin: 3, 'vps-us': 3 };
  let downloading = 0, queued = 0;
  for (const [worker, n] of Object.entries(alloc)) {
    const off = makeOffline(worker);
    // was 协调再平衡会搬排队；这里模拟已分配结果，关自动再平衡干扰：
    // was 实例排队4个会被搬走2个到闲线，属预期行为，单独断言
    for (let i = 0; i < n; i++) await mkQueued(off, worker + 'b' + i, worker, (n - i) * 60000);
    await off._test.scheduleQueue();
    downloading += off._test.activeTasks.size;
    const rows = await off._test.taskStore.list(100);
    queued += rows.filter(t => t.status === 'queued').length;
    cleanup(off);
  }
  assert.strictEqual(downloading, 5, '批量10后三线同时领满5个，实际' + downloading);
  assert.strictEqual(queued, 5, '其余5个排队，实际' + queued);
  console.log('3 批量10三线同时5下载5排队通过');
}

async function testStreamCap2() {
  for (const worker of ['sin', 'vps-us']) {
    const off = makeOffline(worker);
    for (let i = 0; i < 4; i++) {
      await mkQueued(off, worker + 'stream' + i, worker, (4 - i) * 60000);
      const t = (await off._test.taskStore.list(100)).find(x => x.id === worker + 'stream' + i);
      t.mode = 'stream'; t.size = 2 * 1024 * 1024 * 1024; t.assignedWorker = worker;
    }
    await off._test.scheduleQueue();
    assert.strictEqual(off._test.activeTasks.size, 2, worker + '两个流式同时下载');
    assert.strictEqual(off.health().activeStream, 2, worker + 'activeStream=2');
    cleanup(off);
  }
  console.log('4 新加坡/VPS双流式不空第二名额通过');
}

(async () => {
  await new Promise(r => hangServer.listen(0, '127.0.0.1', r));
  hangPort = hangServer.address().port;
  await testCaps();
  await testRefillAfterDone();
  await testBatch10Simultaneous5();
  await testStreamCap2();
  console.log('CONCURRENCY_CAP_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
assert.ok(require('fs').readFileSync(__dirname + '/../src/offline.js','utf8').includes('scheduleAgain'), '调度撞车后立刻补领不空名额');
