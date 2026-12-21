'use strict';
// cf-http 下载线测试：只接 http/https、自动分流 cap2、领取剔除/单主人、
// Worker 边下边切 4MB 回传、断点续传、偏移幂等、完成通知、失败回队列、流量计数。
// mock 源站大文件（10MB+123B）分片重组 sha256 校验。纯本地，不碰生产。
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const createOffline = require('../src/offline');

const CHUNK = 4 * 1024 * 1024;
let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-cf-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  const sentChunks = [], shares = [], notices = [], traffic = [];
  const off = createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: CHUNK,
    fmtSize: n => n + 'B', cleanShareName: n => n,
    saveShare: async (x) => { const row = { shortCode: 'CFCODE01', fileName: x.file.fileName,
      sizeBytes: x.file.sizeBytes, downloadWorker: x.downloadWorker, chunks: x.chunks };
      shares.push(row); return row; },
    sendChunkToTelegram: async (buf, name) => {
      const rec = { fileId: 'F' + sentChunks.length, fileUniqueId: 'U' + sentChunks.length,
        chatId: -1001, messageId: sentChunks.length + 1, buf: Buffer.from(buf), name };
      sentChunks.push(rec); return rec;
    },
    notifyStorageAddress: async () => {},
    tgSend: async (chatId, text) => { notices.push({ chatId, text }); return { ok: true, result: { message_id: 99 } }; },
    downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: opts.cfg || {}, saveCfg: () => {}, getNotifyChatId: () => 111,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: 'was',
    workerIds: opts.workerIds || ['idx', 'idx-tw', 'idx-fr', 'cf-http'],
    recordTraffic: (route, rx, tx) => traffic.push({ route, rx, tx }),
  });
  return { off, sentChunks, shares, notices, traffic };
}
const mag = n => `magnet:?xt=urn:btih:${String(n).padStart(2, '0').repeat(20)}&dn=m${n}.mp4`;

async function testAssign() {
  const { off } = makeOffline();
  const picks = [];
  for (let i = 0; i < 11; i++) {
    const w = await off._test.assignWorker('http', `https://example.com/f${i}.mp4`);
    picks.push(w);
    await off._test.taskStore.create({ id: 'a' + i, link: `https://example.com/f${i}.mp4`,
      kind: 'http', name: 'f' + i + '.mp4', size: 100, hash: '', status: 'queued', assignedWorker: w });
  }
  assert.strictEqual(picks.filter(w => w === 'cf-http').length, 2, 'http 11个 cf 分2: ' + picks.join(','));
  // 磁力/ed2k/ftp/视频永不分 cf
  for (const [kind, link] of [['magnet-bt', mag(1)], ['ed2k', 'ed2k://|file|x|1|' + 'a'.repeat(32) + '|/'],
      ['http', 'ftp://example.com/f.mp4'], ['video', 'https://youtube.com/watch?v=x']])
    for (let i = 0; i < 5; i++)
      assert.notStrictEqual(await off._test.assignWorker(kind, link), 'cf-http', kind + ' 不分 cf');
  // cf 离线不分；手动选 cf 时磁力落自动三线、http 给 cf
  const offLine = makeOffline({ workerIds: ['idx', 'idx-tw', 'idx-fr'] });
  for (let i = 0; i < 5; i++)
    assert.notStrictEqual(await offLine.off._test.assignWorker('http', 'https://e.com/a.mp4'), 'cf-http');
  const manual = makeOffline({ cfg: { downloadWorkerRoute: 'cf-http' } });
  assert.strictEqual(await manual.off._test.assignWorker('http', 'https://e.com/a.mp4'), 'cf-http');
  assert.ok(['idx', 'idx-tw', 'idx-fr'].includes(await manual.off._test.assignWorker('magnet-bt', mag(2))));
  console.log('1 自动分流只 http 给 cf(cap2)/离线不分/手动 cf 磁力落三线 通过');
}

async function testClaimCapDedupe() {
  const { off } = makeOffline();
  const ts = off._test.taskStore;
  for (let i = 0; i < 3; i++)
    await ts.create({ id: 'c' + i, link: `https://example.com/c${i}.mp4`, kind: 'http',
      name: 'c' + i + '.mp4', size: null, hash: '', status: 'queued', assignedWorker: 'cf-http' });
  const r1 = await off.cfClaim(), r2 = await off.cfClaim(), r3 = await off.cfClaim();
  assert.ok(r1.task && r2.task && !r3.task, 'cap2 第三条领不到');
  assert.strictEqual(r1.task.offset, 0);
  // 重复行：同地址更早任务在 idx，cf 后到行领取时剔除
  const { off: off2 } = makeOffline();
  await off2._test.taskStore.create({ id: 'early', link: 'https://example.com/dup.mp4', kind: 'http',
    name: 'dup.mp4', size: null, hash: '', status: 'queued', assignedWorker: 'idx' });
  await new Promise(r => setTimeout(r, 5));
  await off2._test.taskStore.create({ id: 'late', link: 'https://example.com/dup.mp4', kind: 'http',
    name: 'dup.mp4', size: null, hash: '', status: 'queued', assignedWorker: 'cf-http' });
  const rd = await off2.cfClaim();
  assert.strictEqual(rd.task, null, '重复后到行不领');
  assert.strictEqual(await off2._test.taskStore.get('late'), null, '重复行已剔除');
  assert.ok(await off2._test.taskStore.get('early'), '保留行还在');
  console.log('2 领取 cap2 + 重复剔除 通过');
}

async function testWorkerEndToEnd() {
  const size = 10 * 1024 * 1024 + 123;
  const data = crypto.randomBytes(size);
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  let rangeHits = [];
  const src = http.createServer((req, res) => {
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    rangeHits.push(start);
    res.writeHead(m ? 206 : 200, { 'content-length': size - start,
      'content-range': `bytes ${start}-${size - 1}/${size}`,
      'content-disposition': 'attachment; filename="big-movie.mp4"' });
    res.end(data.subarray(start));
  });
  await new Promise(r => src.listen(0, '127.0.0.1', r));
  const { off, sentChunks, shares, notices, traffic } = makeOffline();
  await off._test.taskStore.create({ id: 'big1', link: `http://127.0.0.1:${src.address().port}/big.mp4`,
    kind: 'http', name: 'big.mp4', size: null, hash: '', status: 'queued', assignedWorker: 'cf-http' });
  // mock 主控内部接口：直接转调 offline cf*（HTTP 层鉴权另测）
  const main = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const json = (st, o) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    try {
      if (req.url === '/api/cf-http/claim') return json(200, await off.cfClaim());
      if (req.url === '/api/cf-http/chunk') {
        const r = await off.cfChunk(req.headers['x-task-id'], Number(req.headers['x-offset']), body,
          { totalSize: Number(req.headers['x-total-size']) || null,
            name: decodeURIComponent(req.headers['x-file-name'] || '') });
        return json(r.status, r.body);
      }
      if (req.url === '/api/cf-http/finish') {
        const r = await off.cfFinish(JSON.parse(body).taskId, JSON.parse(body));
        return json(r.status, r.body);
      }
      if (req.url === '/api/cf-http/fail') {
        const r = await off.cfFail(JSON.parse(body).taskId, JSON.parse(body).error);
        return json(r.status, r.body);
      }
      json(404, {});
    } catch (e) { json(500, { error: e.message }); }
  });
  await new Promise(r => main.listen(0, '127.0.0.1', r));
  // Worker 是 ESM：复制为 .mjs 动态导入（与部署文件同一份代码）
  const workerPath = '/tmp/cf-http-worker-test.mjs';
  fs.copyFileSync(__dirname + '/../deploy/cf-http-worker.js', workerPath);
  const worker = await import(workerPath + '?t=' + Date.now());
  const env = { MAIN_BASE: `http://127.0.0.1:${main.address().port}`, CF_HTTP_KEY: 'k', MAX_CHUNKS_PER_RUN: '1', ALLOW_PRIVATE_SOURCE: '1' };
  // 第一轮只回传 1 片（模拟 cron 分段），第二轮放开续传完成
  let r = await worker.runOnce(env);
  assert.strictEqual(r.claimed, 1);
  let t = await off._test.taskStore.get('big1');
  assert.strictEqual(t.uploadedBytes, CHUNK, '第一轮存 1 片');
  assert.strictEqual(t.status, 'downloading');
  // 偏移幂等：重发第一片不重复存；错偏移 409 带期望值
  const dup = await off.cfChunk('big1', 0, sentChunks[0].buf, { totalSize: size });
  assert.strictEqual(dup.body.duplicate, true);
  assert.strictEqual(sentChunks.length, 1, '重发不重复存频道');
  const bad = await off.cfChunk('big1', CHUNK * 2, Buffer.alloc(10), { totalSize: size });
  assert.strictEqual(bad.status, 409); assert.strictEqual(bad.body.expectedOffset, CHUNK);
  // 租约过期后下一轮 claim 续传（模拟 Worker 重启）
  t.leaseUntil = new Date(Date.now() - 1000);
  env.MAX_CHUNKS_PER_RUN = '20';
  r = await worker.runOnce(env);
  assert.strictEqual(r.results[0].done, true, JSON.stringify(r));
  assert.ok(rangeHits.includes(CHUNK), 'Range 从已存偏移续传: ' + rangeHits.join(','));
  t = await off._test.taskStore.get('big1');
  assert.strictEqual(t.status, 'done'); assert.strictEqual(t.shareCode, 'CFCODE01');
  assert.strictEqual(shares[0].downloadWorker, 'cf-http', '徽章线路 cf-http');
  assert.strictEqual(shares[0].fileName, 'big-movie.mp4');
  const rebuilt = Buffer.concat(sentChunks.map(c => c.buf));
  assert.strictEqual(rebuilt.length, size);
  assert.strictEqual(crypto.createHash('sha256').update(rebuilt).digest('hex'), sha, '分片重组校验');
  assert.deepStrictEqual(sentChunks.map(c => c.buf.length), [CHUNK, CHUNK, size - CHUNK * 2]);
  assert.ok(notices.some(n => String(n.chatId) === '111' && n.text.includes('/p/CFCODE01')), '完成通知走现有链路');
  assert.strictEqual(traffic.reduce((a, x) => a + x.rx, 0), size, '流量计数 rx=文件大小');
  assert.ok(traffic.every(x => x.route.id === 'cf-http'));
  src.close(); main.close();
  console.log('3 Worker 边下边切/分段续传/重组校验/通知/流量 通过');
}

async function testFailRequeue() {
  const { off } = makeOffline();
  await off._test.taskStore.create({ id: 'f1', link: 'https://example.com/f1.mp4', kind: 'http',
    name: 'f1.mp4', size: 100, hash: '', status: 'queued', assignedWorker: 'cf-http' });
  const c = await off.cfClaim(); assert.ok(c.task);
  const r = await off.cfFail('f1', '直链返回 403');
  assert.strictEqual(r.status, 200);
  const t = await off._test.taskStore.get('f1');
  assert.strictEqual(t.status, 'queued', '失败回队列不删');
  assert.ok(['idx', 'idx-tw', 'idx-fr'].includes(t.assignedWorker), '换 idx 线: ' + t.assignedWorker);
  console.log('4 失败回队列换 idx 线 通过');
}

(async () => {
  await testAssign();
  await testClaimCapDedupe();
  await testWorkerEndToEnd();
  await testFailRequeue();
  console.log('cf-http-test 全部通过');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
