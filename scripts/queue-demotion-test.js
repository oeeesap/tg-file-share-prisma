'use strict';
// 反复出错/找不到源降队尾：不挡正常排队，队尾按降级时间，全队尾时仍补满名额。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const createOffline = require('../src/offline');
const hang = http.createServer((req, res) => setTimeout(() => res.end('x'.repeat(100)), 30000));
let port = 0, seq = 0;
function makeOffline(workerId) {
  const dir = '/tmp/tgfs-demote-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({ DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
    ready: () => ({ ok: true }), workerId, workerIds: ['was', 'sin', 'vps-us'] });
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
async function mk(off, id, worker, ageMs, extra = {}) {
  const { taskStore } = off._test;
  await taskStore.create({ id, link: `http://127.0.0.1:${port}/${id}.mp4`, kind: 'http',
    name: id + '.mp4', size: 100000, hash: crypto.createHash('sha1').update(id).digest('hex'),
    status: 'queued', assignedWorker: worker });
  const t = (await taskStore.list(100)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs); t.assignedWorker = worker;
  Object.assign(t, extra); return t;
}
(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r)); port = hang.address().port;
  for (let round = 0; round < 10; round++) {
    const off = makeOffline('sin'); // cap2
    const { taskStore, scheduleQueue, requeueStalled, failTask, setAutoRetry, setSourceProbe,
      queueRankOf, queueDemotionOf, activeTasks } = off._test;
    await mk(off, 'bad-source-old', 'sin', 900000);
    await mk(off, 'normal-1', 'sin', 800000);
    await mk(off, 'normal-2', 'sin', 700000);
    await mk(off, 'bad-error-old', 'sin', 950000);
    const badSource = (await taskStore.list(100)).find(t => t.id === 'bad-source-old');
    await setSourceProbe(badSource, { phase: 'rotate-active', tried: ['was', 'vps-us'], queuedAt: Date.now() });
    await requeueStalled(badSource, null, null, '找源1分钟没找到源，已换下一个排队任务');
    badSource.assignedWorker = 'sin'; // 固定同线验顺序
    const badError = (await taskStore.list(100)).find(t => t.id === 'bad-error-old');
    await setAutoRetry(badError, { failures: 1, phase: 'priority-active', queuedAt: Date.now() - 1000 });
    await failTask(badError, '连接反复中断', null);
    badError.assignedWorker = 'sin';
    const rows = await taskStore.list(100);
    assert.strictEqual(queueRankOf(rows.find(t => t.id === 'bad-source-old')), 4);
    assert.strictEqual(queueRankOf(rows.find(t => t.id === 'bad-error-old')), 4);
    assert.ok(queueDemotionOf(rows.find(t => t.id === 'bad-source-old')).reason.includes('三条线都找过'));
    assert.ok(/排队最后面/.test(rows.find(t => t.id === 'bad-error-old').error));
    await scheduleQueue();
    assert.deepStrictEqual([...activeTasks].sort(), ['normal-1', 'normal-2'],
      `第${round}轮正常任务先下，坏源/反复出错在队尾不挡`);
    cleanup(off); await sleep(20);
  }
  console.log('1 找源/优先重试仍错降队尾10轮通过');

  // 只剩队尾任务时仍补满 cap，不空名额；队尾之间按降级时间
  const off = makeOffline('vps-us');
  const { taskStore, scheduleQueue, setQueueDemotion, activeTasks } = off._test;
  await mk(off, 'tail-1', 'vps-us', 900000);
  await mk(off, 'tail-2', 'vps-us', 800000);
  await mk(off, 'tail-3', 'vps-us', 700000);
  for (const id of ['tail-1', 'tail-2', 'tail-3']) {
    const t = (await taskStore.list(100)).find(x => x.id === id);
    await setQueueDemotion(t, '找不到源', 3 * 60 * 1000); await sleep(5);
  }
  await scheduleQueue();
  assert.deepStrictEqual([...activeTasks].sort(), ['tail-1', 'tail-2'], '全队尾仍补满2个名额');
  cleanup(off);
  const serverSrc = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
  assert.ok(serverSrc.includes('排队最后面') && serverSrc.includes('queueDemoted'), 'UI显示排队最后/原因');
  console.log('2 全队尾补满名额+UI通过');
  console.log('QUEUE_DEMOTION_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
