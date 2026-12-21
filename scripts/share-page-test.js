'use strict';
// HTML 分享页统一解析测试（2026-12-22 实测：分享页被 cf/idx/华盛顿线
// 抢走都把 2.7kB HTML 当文件下坏）：分配前解析改写直链再分线、
// 已排队旧任务领取时兜底改写并清 HTML 分片、没直链明确失败不入队、
// 真直链不探源、批量预热并发。纯本地 mock，不碰生产。
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const createOffline = require('../src/offline');
const sharePage = require('../src/share-page');

let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-share-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  const off = createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n,
    saveShare: async (x) => ({ shortCode: 'SHARE001', fileName: x.file.fileName,
      sizeBytes: x.file.sizeBytes, chunks: x.chunks }),
    sendChunkToTelegram: async (buf, name) => ({ fileId: 'F', fileUniqueId: 'U',
      chatId: -1001, messageId: 1, buf: Buffer.from(buf), name }),
    notifyStorageAddress: async () => {},
    tgSend: async () => ({ ok: true, result: { message_id: 99 } }),
    downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => 111,
    getPrisma: () => null, ready: () => ({ ok: true }),
    workerId: opts.workerId || 'was',
    workerIds: ['idx', 'idx-tw', 'idx-fr', 'cf-http'],
    sharePageAllowPrivate: true, // 本地 mock 源站
    sharePageFetch: opts.sharePageFetch,
  });
  return off;
}

const real = crypto.randomBytes(2 * 1024 * 1024);
function startSrc() {
  const hits = { page: 0, file: 0, direct: 0, noLink: 0 };
  const page = '<!doctype html><html><body><div>@tieuholy_96x=0c7ea8.mp4 2.0 MB</div>'
    + '<video src="/files/real.mp4"></video>'
    + '<a href="/files/real.mp4" download>下载文件</a><a href="/about.html">关于</a>'
    + 'x'.repeat(2600) + '</body></html>';
  const noLink = '<!doctype html><html><body>请登录后查看' + 'y'.repeat(2600) + '</body></html>';
  const src = http.createServer((req, res) => {
    if (req.url.startsWith('/f/')) {
      hits.page++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(page) });
      return res.end(page);
    }
    if (req.url.startsWith('/locked/')) {
      hits.noLink++;
      res.writeHead(200, { 'content-type': 'text/html',
        'content-length': Buffer.byteLength(noLink) });
      return res.end(noLink);
    }
    if (req.url === '/files/real.mp4' || req.url === '/direct.mp4') {
      if (req.url === '/direct.mp4') hits.direct++; else hits.file++;
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), real.length - 1) : real.length - 1;
      res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4',
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${real.length}` });
      return res.end(real.subarray(start, end + 1));
    }
    if (req.url === '/dl') { // 无扩展名下载端点：真文件，不当分享页
      res.writeHead(200, { 'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="endpoint.bin"',
        'content-length': real.length });
      return res.end(real);
    }
    res.writeHead(404); res.end();
  });
  return new Promise(r => src.listen(0, '127.0.0.1', () => r({ src, hits,
    base: `http://127.0.0.1:${src.address().port}` })));
}

async function main() {
  const { src, hits, base } = await startSrc();

  // 0 纯函数：候选判定
  assert.strictEqual(sharePage.isSharePageCandidate(base + '/f/q6sjq3ej6'), true);
  assert.strictEqual(sharePage.isSharePageCandidate(base + '/x.mp4'), false);
  assert.strictEqual(sharePage.isSharePageCandidate('magnet:?xt=urn:btih:abc'), false);
  assert.strictEqual(sharePage.extractFileLink(
    '<a href="/a/b.mkv" download>d</a>', base + '/f/x', ''), base + '/a/b.mkv');

  // 1 分配前解析：createTask 改写直链+真文件名再分线，带 sharePage 标记
  {
    const off = makeOffline();
    // 占满本机名额让任务停在 queued，免得引擎真去下载
    for (let i = 0; i < 3; i++)
      off._test.activeTasks.add('busy' + i);
    const { task } = await off.createTask(base + '/f/q6sjq3ej6', null, null);
    assert.strictEqual(task.link, base + '/files/real.mp4', '改写为直链: ' + task.link);
    assert.strictEqual(task.name, 'real.mp4', '真文件名: ' + task.name);
    assert.ok(['idx', 'idx-tw', 'idx-fr', 'cf-http'].includes(task.assignedWorker),
      '已分线: ' + task.assignedWorker);
    const row = await off._test.taskStore.get(task.id);
    assert.strictEqual(JSON.parse(row.streamState).sharePage.from, base + '/f/q6sjq3ej6');
    // 同分享页重投：解析到同一直链，剔除不新建
    const again = await off.createTask(base + '/f/q6sjq3ej6', null, null);
    assert.strictEqual(again.duplicate, true, '重投剔除');
    assert.strictEqual(again.task.id, task.id);
    console.log('1 分配前解析改写直链+分线+重投剔除 通过');
  }

  // 2 没直链：明确失败不入队
  {
    const off = makeOffline();
    await assert.rejects(off.createTask(base + '/locked/abc', null, null),
      /HTML 分享页.*没找到文件直链/);
    assert.strictEqual((await off._test.taskStore.list(10)).length, 0, '不入队');
    console.log('2 分享页没直链明确失败不入队 通过');
  }

  // 3 真直链不探源；无扩展名下载端点探后认文件名不改写
  {
    let probes = 0;
    const off = makeOffline({ sharePageFetch: (...a) => { probes++; return fetch(...a); } });
    for (let i = 0; i < 3; i++) off._test.activeTasks.add('busy' + i);
    const { task } = await off.createTask(base + '/direct.mp4', null, null);
    assert.strictEqual(probes, 0, '.mp4 直链不探源');
    assert.strictEqual(task.link, base + '/direct.mp4');
    const r2 = await off.createTask(base + '/dl', null, null);
    assert.strictEqual(r2.task.link, base + '/dl', '下载端点不改写');
    assert.strictEqual(r2.task.name, 'endpoint.bin', '认 content-disposition 文件名');
    console.log('3 真直链不探源/下载端点不误判 通过');
  }

  // 4 已排队旧任务（idx 线领取前）：改写直链 + HTML 分片计数清零
  {
    const off = makeOffline({ workerId: 'idx' });
    await off._test.taskStore.create({ id: 'old1', link: base + '/f/oldcode',
      kind: 'http', name: 'oldcode', size: 9, hash: '', status: 'queued',
      assignedWorker: 'idx' });
    await off._test.taskStore.update('old1', { mode: 'stream', uploadedBytes: 2738,
      chunkCount: 1, chunksJson: JSON.stringify([{ size: 2738 }]) });
    const t = await off._test.taskStore.get('old1');
    const r = await off._test.resolveTaskSharePage(t);
    assert.strictEqual(r.resolved, true);
    const row = await off._test.taskStore.get('old1');
    assert.strictEqual(row.link, base + '/files/real.mp4');
    assert.strictEqual(row.name, 'real.mp4');
    assert.strictEqual(row.size, null, '旧大小 9 字节作废');
    assert.strictEqual(row.uploadedBytes, 0, 'HTML 分片计数清零');
    assert.strictEqual(row.chunkCount, 0);
    assert.strictEqual(row.chunksJson, '[]');
    console.log('4 旧排队任务领取改写+清 HTML 分片 通过');
  }

  // 5 cf 领取兜底：旧分享页任务发给 cf 的是直链；没直链的标硬失败不发
  {
    const off = makeOffline();
    await off._test.taskStore.create({ id: 'cfold', link: base + '/f/cfcode',
      kind: 'http', name: 'cfcode', size: null, hash: '', status: 'queued',
      assignedWorker: 'cf-http' });
    const c = await off.cfClaim();
    assert.ok(c.task, 'cf 领到');
    assert.strictEqual(c.task.link, base + '/files/real.mp4', 'cf 拿到直链不是分享页');
    assert.strictEqual(c.task.name, 'real.mp4');

    const off2 = makeOffline();
    await off2._test.taskStore.create({ id: 'cflocked', link: base + '/locked/xyz',
      kind: 'http', name: 'xyz', size: null, hash: '', status: 'queued',
      assignedWorker: 'cf-http' });
    const c2 = await off2.cfClaim();
    assert.strictEqual(c2.task, null, '没直链不发给 cf');
    const row2 = await off2._test.taskStore.get('cflocked');
    assert.strictEqual(row2.status, 'failed');
    assert.match(row2.error, /HTML 分享页.*没找到文件直链/);
    assert.strictEqual(off2._test.isHardFailure(row2.error), true, '硬失败不自动重试');
    console.log('5 cf 领取兜底改写/没直链硬失败 通过');
  }

  // 6 批量：多个分享页预热并发探，全部改写入队
  {
    const off = makeOffline();
    for (let i = 0; i < 3; i++) off._test.activeTasks.add('busy' + i);
    const text = [1, 2, 3].map(i => `${base}/f/code${i}`).join('\n');
    const r = await off.createTasks(text, null, null, {});
    // 三个分享页解析到同一直链：第一条入队，后两条同地址剔除
    assert.strictEqual(r.summary.errors, 0, JSON.stringify(r.summary));
    assert.strictEqual(r.results[0].task.link, base + '/files/real.mp4');
    assert.strictEqual(r.summary.duplicate, 2, '同直链剔除: ' + JSON.stringify(r.summary));
    console.log('6 批量分享页解析+同直链剔除 通过');
  }

  src.close();
  console.log('share-page-test 全部通过');
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
