'use strict';
/**
 * 边下边转存本地测试（假电报/假 Prisma）：
 * 1. HTTP 直链流式：中途断线，按已转存偏移 Range 续传，分片拼回哈希一致
 * 2. 重启续传：预置已转存 1 片状态，只下剩余部分，不重复上传
 * 3. 磁力流式：本地种子顺序下载+淘汰存储，分片拼回哈希一致，存储有上限
 * 4. 取消：已转存分片记录保留，任务 cancelled 可重试
 */
process.env.STREAM_THRESHOLD_MB = '1'; // 测试文件几 MB 就走流式
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tgfs-stream-'));
const CHUNK = 4 * 1024 * 1024;
const sentChunks = []; // {name, buf}
const shares = [];
let chunkSeq = 0;
const deps = {
  DATA_DIR, MAX_MB: 2048, CHUNK_BYTES: CHUNK,
  fmtSize: n => (Number(n) / 1048576).toFixed(1) + 'MB',
  cleanShareName: n => String(n).replace(/\.part\d*$/i, ''),
  saveShare: async ({ file, chunks }) => {
    const row = { shortCode: 'code' + (++chunkSeq), fileName: file.fileName,
      sizeBytes: file.sizeBytes, chunks };
    shares.push(row); return row;
  },
  sendChunkToTelegram: async (buf, name) => {
    sentChunks.push({ name, buf: Buffer.from(buf) });
    return { fileId: 'fid' + sentChunks.length, fileUniqueId: 'u' + sentChunks.length,
      chatId: '111', messageId: sentChunks.length, size: buf.length };
  },
  notifyStorageAddress: async () => {},
  tgSend: async () => {},
  downloadUrl: c => 'https://example.test/d/' + c,
  shareUrl: c => 'https://example.test/s/' + c,
  playUrl: c => 'https://example.test/p/' + c,
  cfg: {}, saveCfg: () => {},
  getPrisma: () => null,
  ready: () => ({ ok: true }),
};
const offline = require('../src/offline')(deps);

// 迅雷 thunder:// AA+ed2k(中文名+h=参数)+ZZ 解析（只测解析，不下载内容）
{
  const inner = 'ed2k://|file|中文剧集名.mp4|329068041|0123456789abcdef0123456789abcdef|h=ABCDEFGH234567|/';
  const thunder = 'thunder://' + Buffer.from('AA' + inner + 'ZZ').toString('base64');
  const p = offline.parseLink(thunder);
  assert.strictEqual(p.kind, 'ed2k');
  assert.strictEqual(p.name, '中文剧集名.mp4');
  assert.strictEqual(p.size, 329068041);
  assert.strictEqual(p.hash, '0123456789abcdef0123456789abcdef');
  assert.strictEqual(p.url, inner);
  // URL 编码的中文文件名也能解
  const enc = 'ed2k://|file|' + encodeURIComponent('中文 名.mp4') + '|12345|0123456789abcdef0123456789abcdef|/';
  assert.strictEqual(offline.parseLink(enc).name, '中文 名.mp4');
  console.log('thunder/ed2k parse ok');
}
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const waitTask = async (id, statuses, timeout = 60000) => {
  const t0 = Date.now();
  for (;;) {
    const t = (await offline.listTasks()).find(x => x.id === id);
    if (t && statuses.includes(t.status)) return t;
    if (Date.now() - t0 > timeout) throw new Error('等任务超时: ' + JSON.stringify(t));
    await new Promise(r => setTimeout(r, 200));
  }
};

async function testHttpResume() {
  const data = crypto.randomBytes(10 * 1024 * 1024 + 12345);
  let requests = 0; const ranges = [];
  const srv = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': data.length }); return res.end();
    }
    requests++;
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    ranges.push(start);
    if (requests === 1) {
      // 第一次下到 5MB 就断线（已转存 4MB，未满一片的 1MB 应丢弃重下）
      res.writeHead(200, { 'content-length': data.length });
      res.write(data.subarray(0, 5 * 1024 * 1024), () => res.socket.destroy());
      return;
    }
    res.writeHead(206, { 'content-length': data.length - start,
      'content-range': `bytes ${start}-${data.length - 1}/${data.length}` });
    res.end(data.subarray(start));
  });
  await new Promise(r => srv.listen(0, r));
  const url = `http://127.0.0.1:${srv.address().port}/big-file.bin`;
  sentChunks.length = 0; shares.length = 0;
  const { task } = await offline.createTask(url, null, null);
  const done = await waitTask(task.id, ['done', 'failed']);
  srv.close();
  assert.strictEqual(done.status, 'done', done.error);
  assert.strictEqual(done.mode, 'stream');
  assert.deepStrictEqual(ranges, [0, CHUNK], '断线应按已转存偏移续传: ' + ranges);
  assert.strictEqual(sentChunks.length, 3);
  assert.strictEqual(sha(Buffer.concat(sentChunks.map(c => c.buf))), sha(data));
  assert.strictEqual(shares.length, 1);
  assert.strictEqual(Number(shares[0].sizeBytes), data.length);
  console.log('http stream resume ok, ranges=', ranges.join(','));
  return data;
}

async function testRestartResume(data) {
  // 模拟重启：新任务预置已转存 1 片（chunks_json/uploaded_bytes），只应下剩余
  const ranges = [];
  const srv = http.createServer((req, res) => {
    if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': data.length }); return res.end(); }
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    ranges.push(start);
    res.writeHead(206, { 'content-length': data.length - start });
    res.end(data.subarray(start));
  });
  await new Promise(r => srv.listen(0, r));
  sentChunks.length = 0; shares.length = 0;
  const firstChunk = { fileId: 'old1', fileUniqueId: 'u0', chatId: '111', messageId: 1,
    size: CHUNK, sha256: sha(data.subarray(0, CHUNK)) };
  sentChunks.push({ name: 'big-file.bin', buf: Buffer.from(data.subarray(0, CHUNK)) });
  const task = { id: crypto.randomUUID(), link: `http://127.0.0.1:${srv.address().port}/big-file.bin`,
    kind: 'http', name: 'big-file.bin', size: data.length, hash: '', status: 'downloading', mode: 'stream' };
  await offline._test.taskStore.create(task);
  await offline._test.taskStore.update(task.id, { mode: 'stream', uploadedBytes: CHUNK,
    chunkCount: 1, chunksJson: JSON.stringify([firstChunk]) });
  const t = (await offline.listTasks()).find(x => x.id === task.id);
  offline._test.startStream(t, null, null);
  const done = await waitTask(task.id, ['done', 'failed']);
  srv.close();
  assert.strictEqual(done.status, 'done', done.error);
  assert.deepStrictEqual(ranges, [CHUNK], '重启续传只下剩余: ' + ranges);
  assert.strictEqual(sentChunks.length, 3, '已转存片不重复上传');
  assert.strictEqual(sha(Buffer.concat(sentChunks.map(c => c.buf))), sha(data));
  console.log('restart resume ok');
}

async function testMagnetStream() {
  const WebTorrent = require('webtorrent');
  const data = crypto.randomBytes(12 * 1024 * 1024 + 777);
  const file = path.join(DATA_DIR, 'seed.bin');
  fs.writeFileSync(file, data);
  const seed = new WebTorrent({ dht: false, tracker: false, lsd: false });
  const torrent = await new Promise((res, rej) =>
    seed.seed(file, { announce: [] }, res).on('error', rej));
  const magnet = torrent.magnetURI + '&x.pe=127.0.0.1:' + seed.torrentPort;
  sentChunks.length = 0; shares.length = 0;
  const { task } = await offline.createTask(magnet, null, null);
  const done = await waitTask(task.id, ['done', 'failed'], 90000);
  await new Promise(r => seed.destroy(r));
  assert.strictEqual(done.status, 'done', done.error);
  assert.strictEqual(done.mode, 'stream');
  assert.strictEqual(done.name, 'seed.bin');
  assert.strictEqual(sha(Buffer.concat(sentChunks.map(c => c.buf))), sha(data));
  const store = offline._test.EvictStore.last;
  console.log('magnet stream ok, chunks=', sentChunks.length,
    'maxStoreMB=', (store.maxBytes / 1048576).toFixed(1));
  assert.ok(store.maxBytes < 80 * 1024 * 1024, '内存存储应有上限');
}

async function testCancelKeepsChunks() {
  const data = crypto.randomBytes(20 * 1024 * 1024);
  const srv = http.createServer((req, res) => {
    if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': data.length }); return res.end(); }
    res.writeHead(200, { 'content-length': data.length });
    let pos = 0;
    const timer = setInterval(() => {
      if (pos >= data.length) { clearInterval(timer); return res.end(); }
      res.write(data.subarray(pos, pos + 1024 * 1024)); pos += 1024 * 1024;
    }, 300);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise(r => srv.listen(0, r));
  sentChunks.length = 0;
  const { task } = await offline.createTask(
    `http://127.0.0.1:${srv.address().port}/slow.bin`, null, null);
  // 等至少转存 1 片再取消
  for (let i = 0; i < 50 && sentChunks.length < 1; i++)
    await new Promise(r => setTimeout(r, 200));
  assert.ok(sentChunks.length >= 1, '取消前应已转存至少一片');
  await offline.cancelTask(task.id);
  await new Promise(r => setTimeout(r, 500));
  srv.close();
  const t = (await offline.listTasks()).find(x => x.id === task.id);
  assert.ok(t, '取消后任务记录应保留（可重试续传）');
  assert.strictEqual(t.status, 'cancelled');
  assert.ok(t.uploadedBytes >= CHUNK && t.chunkCount >= 1, '已转存记录保留');
  console.log('cancel keeps chunks ok:', t.error);
}

async function testMultiFileTorrent() {
  const WebTorrent = require('webtorrent');
  const dir = path.join(DATA_DIR, 'multi');
  fs.mkdirSync(dir, { recursive: true });
  const a = crypto.randomBytes(5 * 1024 * 1024 + 11);
  const b = crypto.randomBytes(6 * 1024 * 1024 + 22);
  fs.writeFileSync(path.join(dir, 'a.bin'), a);
  fs.writeFileSync(path.join(dir, 'b.bin'), b);
  const seed = new WebTorrent({ dht: false, tracker: false, lsd: false });
  const torrent = await new Promise((res, rej) =>
    seed.seed(dir, { announce: [] }, res).on('error', rej));
  const magnet = torrent.magnetURI + '&x.pe=127.0.0.1:' + seed.torrentPort;
  sentChunks.length = 0; shares.length = 0;
  const { task } = await offline.createTask(magnet, null, null);
  const done = await waitTask(task.id, ['done', 'failed'], 90000);
  await new Promise(r => seed.destroy(r));
  assert.strictEqual(done.status, 'done', done.error);
  assert.strictEqual(shares.length, 2, '多文件应逐个生成分享');
  const byName = Object.fromEntries(shares.map(s => [s.fileName, s]));
  assert.ok(byName['a.bin'] && byName['b.bin'], '两个文件都在: ' + Object.keys(byName));
  const chunkBufs = sentChunks.map(c => c.buf);
  // a: 2 片，b: 2 片，按顺序拼回
  assert.strictEqual(sha(Buffer.concat(chunkBufs.slice(0, 2))), sha(a));
  assert.strictEqual(sha(Buffer.concat(chunkBufs.slice(2, 4))), sha(b));
  console.log('multi-file torrent ok');
}

(async () => {
  const data = await testHttpResume();
  await testRestartResume(data);
  await testMagnetStream();
  await testMultiFileTorrent();
  await testCancelKeepsChunks();
  console.log('stream-test all ok');
  process.exit(0);
})().catch(e => { console.error('stream-test FAILED:', e); process.exit(1); });
