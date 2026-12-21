'use strict';
// 找源换线：1分钟没源换没找过的自动候选线（idx/idx-tw/idx-fr，sin 已删不参与），各线都试过降队尾。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const createOffline = require('../src/offline');
const hang = http.createServer((req, res) => setTimeout(() => res.end('x'.repeat(100)), 30000));
let port = 0, seq = 0;
function makeOffline(workerId) {
  const dir = '/tmp/tgfs-rotate-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({ DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
    ready: () => ({ ok: true }), workerId, workerIds: ['sin', 'idx', 'idx-tw', 'idx-fr'] });
}
(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r)); port = hang.address().port;
  // 模拟同一任务依次在自动三线找源：共享 streamState 传递 tried
  let streamState = '';
  const seen = [];
  for (const worker of ['idx', 'idx-tw', 'idx-fr']) {
    const off = makeOffline(worker);
    const { taskStore, requeueStalled, sourceProbeOf, queueRankOf } = off._test;
    await taskStore.create({ id: 'probe1', link: `http://127.0.0.1:${port}/probe1.mp4`, kind: 'http',
      name: 'probe1.mp4', size: 100000, hash: crypto.createHash('sha1').update('probe1').digest('hex'),
      status: 'downloading', assignedWorker: worker });
    const t = (await taskStore.list(10)).find(x => x.id === 'probe1');
    t.streamState = streamState; t.workerId = worker;
    await requeueStalled(t, null, null, '找源1分钟没找到源，已换下一个排队任务');
    const row = (await taskStore.list(10)).find(x => x.id === 'probe1');
    const sp = sourceProbeOf(row);
    seen.push({ worker, assigned: row.assignedWorker, phase: sp.phase, tried: sp.tried, rank: queueRankOf(row), error: row.error });
    streamState = row.streamState;
  }
  for (let i = 0; i < 2; i++) {
    assert.strictEqual(seen[i].phase, 'rotate-queued', '第' + (i + 1) + '线没源换线');
    assert.ok(!seen[i].tried.includes(seen[i].assigned), '换到没找过的线');
    assert.ok(!['was', 'vps-us', 'sin'].includes(seen[i].assigned), '不换到退役/已删线');
  }
  assert.ok(seen.some(x => x.assigned === 'idx-fr'), '找源轮换包含 idx-fr');
  assert.strictEqual(seen[2].phase, 'exhausted', '各线都找过停止换线');
  assert.strictEqual(seen[2].rank, 4, '各线没源降队尾');
  assert.ok(/各条线都找过仍没找到源，已分配到排队最后面/.test(seen[2].error));
  console.log('1 找源三线轮换后降队尾通过', JSON.stringify(seen.map(x => x.worker + '->' + x.assigned + ':' + x.phase)));
  const serverSrc = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
  assert.ok(serverSrc.includes('换线找源') && serverSrc.includes('sourceProbePhase'), 'UI显示换线找源');
  console.log('SOURCE_ROTATION_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
