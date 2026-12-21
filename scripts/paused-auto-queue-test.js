'use strict';
// 全部暂停自动入队反复测试（用户 2026-12-20 明确，含手动一键暂停）：
// paused 全转 queued、三线负载分配、cap 华盛顿1/新加坡2/VPS2、
// 同地址只留1、done/cancelled/硬错误 failed 不误入队、跨线租约未停不双下。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const createOffline = require('../src/offline');
const hang = http.createServer((req, res) => setTimeout(() => res.end('x'.repeat(100)), 30000));
let port = 0, seq = 0;
function makeOffline(workerId = 'was') {
  const dir = '/tmp/tgfs-paused-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId,
    workerIds: ['sin', 'idx', 'idx-tw', 'idx-fr'],
  });
}
const mag = n => `magnet:?xt=urn:btih:${String(n).padStart(2, '0').repeat(20)}&dn=p${n}.mp4`;
const hashOf = n => String(n).padStart(2, '0').repeat(20);
const dist = rows => rows.reduce((m, t) => (m[t.assignedWorker] = (m[t.assignedWorker] || 0) + 1, m), {});
const sleep = ms => new Promise(r => setTimeout(r, ms));
function cleanup(off) {
  const { activeTasks, running, activeTaskInfo } = off._test;
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    if (h && h.destroy) try { h.destroy(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
  }
}

async function testBatchDistribution20() {
  for (let round = 0; round < 20; round++) {
    const off = makeOffline('was');
    const { taskStore, promotePausedTasks, pausedAutoQueueOf } = off._test;
    for (let i = 1; i <= 12; i++) {
      await taskStore.create({ id: 'p' + i, link: mag(i), kind: 'magnet-bt',
        name: 'p' + i + '.mp4', size: 100, hash: hashOf(i), status: 'paused', assignedWorker: 'was' });
      const t = (await taskStore.list(100)).find(x => x.id === 'p' + i);
      t.createdAt = new Date(Date.now() - (20 - i) * 60000);
      t.uploadedBytes = i * 100; t.chunkCount = i; // 断点标记，入队后不能清
    }
    await taskStore.create({ id: 'done1', link: mag(31), kind: 'magnet-bt', name: 'done.mp4', size: 1, hash: hashOf(31), status: 'done' });
    await taskStore.create({ id: 'cancel1', link: mag(32), kind: 'magnet-bt', name: 'cancel.mp4', size: 1, hash: hashOf(32), status: 'cancelled' });
    await taskStore.create({ id: 'hard1', link: mag(33), kind: 'magnet-bt', name: 'hard.mp4', size: 1, hash: hashOf(33), status: 'failed' });
    const promoted = await promotePausedTasks(true);
    assert.strictEqual(promoted, 12, `第${round}轮12个暂停全入队`);
    const rows = await taskStore.list(100);
    const queued = rows.filter(t => /^p\d+\.mp4$/.test(t.name));
    assert.ok(queued.every(t => t.status === 'queued'), '暂停全转排队');
    assert.ok(queued.every(t => pausedAutoQueueOf(t)), '带暂停自动入队标记');
    assert.ok(queued.every(t => /暂停自动入队/.test(t.error)), '文案显示暂停自动入队');
    assert.ok(queued.every(t => t.uploadedBytes > 0 && t.chunkCount > 0), '断点/已转存保留');
    const d = dist(queued);
    assert.deepStrictEqual(Object.keys(d).sort(), ['idx', 'idx-fr', 'idx-tw', 'sin'], '自动四线都分到，不分 was/vps-us');
    assert.ok(Math.max(...Object.values(d)) - Math.min(...Object.values(d)) <= 1,
      `第${round}轮分布均衡 ${JSON.stringify(d)}`);
    assert.strictEqual(rows.find(t => t.id === 'done1').status, 'done');
    assert.strictEqual(rows.find(t => t.id === 'cancel1').status, 'cancelled');
    assert.strictEqual(rows.find(t => t.id === 'hard1').status, 'failed', '硬错误不误入队');
    assert.strictEqual(await promotePausedTasks(true), 0, '重复扫描不重复入队');
  }
  console.log('1 暂停批量12个自动四线均衡入队20轮通过');
}

async function testDedupeAndLease() {
  const off = makeOffline('was');
  const { taskStore, promotePausedTasks } = off._test;
  const H = 'a'.repeat(40);
  const mk = async (id, status, hash, age, extra = {}) => {
    await taskStore.create({ id, link: 'https://example.com/' + id + '.mp4', kind: 'http',
      name: id + '.mp4', size: 100, hash, status, assignedWorker: 'was' });
    const t = (await taskStore.list(100)).find(x => x.id === id);
    t.createdAt = new Date(Date.now() - age); Object.assign(t, extra);
  };
  await mk('keep', 'paused', H, 300000);
  await mk('dup1', 'paused', H, 200000);
  await mk('dup2', 'paused', H, 100000);
  await mk('leased', 'paused', 'b'.repeat(40), 50000,
    { workerId: 'sin', leaseUntil: new Date(Date.now() + 120000) });
  await mk('other', 'paused', 'c'.repeat(40), 40000);
  await promotePausedTasks(true);
  let rows = await taskStore.list(100);
  assert.deepStrictEqual(rows.filter(t => ['keep', 'dup1', 'dup2'].includes(t.id)).map(t => t.id), ['keep'],
    '同地址暂停只留1条');
  assert.strictEqual(rows.find(t => t.id === 'keep').status, 'queued');
  assert.strictEqual(rows.find(t => t.id === 'leased').status, 'paused',
    '跨线引擎未停租约未过期先等，防双下');
  assert.strictEqual(rows.find(t => t.id === 'other').status, 'queued');
  // 租约过期后接管入队
  rows.find(t => t.id === 'leased').leaseUntil = new Date(Date.now() - 1000);
  await promotePausedTasks(true);
  rows = await taskStore.list(100);
  assert.strictEqual(rows.find(t => t.id === 'leased').status, 'queued', '租约过期自动入队');
  console.log('2 同地址只留1+跨线租约防双下通过');
}

async function testPauseAllAndCaps() {
  // 手动一键暂停后自动入队；三线各领满 cap 共5
  const alloc = { was: 4, sin: 4, 'vps-us': 4 };
  let downloading = 0;
  for (const [worker, n] of Object.entries(alloc)) {
    const off = makeOffline(worker);
    const { taskStore } = off._test;
    for (let i = 0; i < n; i++) {
      await taskStore.create({ id: worker + i, link: `http://127.0.0.1:${port}/${worker}${i}.mp4`,
        kind: 'http', name: worker + i + '.mp4', size: 100,
        hash: require('crypto').createHash('sha1').update(worker + i).digest('hex'),
        status: 'paused', assignedWorker: worker });
      const t = (await taskStore.list(100)).find(x => x.id === worker + i);
      t.createdAt = new Date(Date.now() - (n - i) * 60000); t.assignedWorker = worker;
    }
    await off._test.promotePausedTasks(true);
    // 分配可能被均衡改线；把本线模拟任务固定回本线只验 cap 领取
    for (const t of await taskStore.list(100)) t.assignedWorker = worker;
    await off._test.scheduleQueue();
    assert.strictEqual(off._test.activeTasks.size, off._test.MAX_CONCURRENT,
      worker + ' 领满cap=' + off._test.MAX_CONCURRENT);
    downloading += off._test.activeTasks.size;
    cleanup(off);
  }
  assert.strictEqual(downloading, 5, '三线同时5条');

  const off = makeOffline('was');
  const { taskStore } = off._test;
  for (let i = 0; i < 3; i++) {
    await taskStore.create({ id: 'm' + i, link: `http://127.0.0.1:${port}/m${i}.mp4`, kind: 'http',
      name: 'm' + i + '.mp4', size: 100, hash: require('crypto').createHash('sha1').update('m' + i).digest('hex'),
      status: 'queued', assignedWorker: 'was' });
  }
  const r = await off.pauseAll();
  assert.strictEqual(r.paused, 3);
  assert.ok(r.queued >= 3, '一键暂停后自动入队 ' + JSON.stringify(r));
  await sleep(300);
  const rows = await taskStore.list(100);
  assert.strictEqual(rows.filter(t => t.status === 'paused').length, 0, '不长期停paused');
  cleanup(off);
  console.log('3 一键暂停自动入队+三线cap共5通过');
}

(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  port = hang.address().port;
  await testBatchDistribution20();
  await testDedupeAndLease();
  await testPauseAllAndCaps();
  console.log('PAUSED_AUTO_QUEUE_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
