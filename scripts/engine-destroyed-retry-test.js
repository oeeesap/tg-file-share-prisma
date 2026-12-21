'use strict';
// 2026-12-22 tw/fr 磁力全 XXX "client already destroyed" 回归：
// WebTorrent client.destroy() 第二次调用同步抛错，旧代码 finally 再 destroy
// 把掩盖性错误当下载失败并二次 failTask 烧光重试。修复：幂等销毁；
// destroyed/电报429 永不判停直接回队列；存量已停的自动捞回；
// 本地文件转存走 429 重试（下完 100% 不因限流判失败）。
const fs = require('fs');
const assert = require('assert');
const createOffline = require('../src/offline');
let seq = 0;
function makeOffline(sendChunk) {
  const dir = '/tmp/tgfs-engine-destroyed-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n,
    saveShare: async () => ({ shortCode: 'abc' }),
    sendChunkToTelegram: sendChunk || (async () => ({ fileId: 'f', fileUniqueId: 'u', chatId: '1', messageId: 1 })),
    notifyStorageAddress: async () => {}, tgSend: async () => {},
    downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: 'idx-tw',
    workerIds: ['idx', 'idx-tw', 'idx-fr'], autoRetryDelayMs: 60,
  });
}
async function mk(off, id, status = 'downloading') {
  const { taskStore } = off._test;
  await taskStore.create({ id, link: 'magnet:?xt=urn:btih:' + id.padEnd(40, 'a').slice(0, 40),
    kind: 'magnet-bt', name: id + '.mp4', size: 1000000000, status, assignedWorker: 'idx-tw' });
  return (await taskStore.list(100)).find(x => x.id === id);
}
const row = async (off, id) => (await off._test.taskStore.list(100)).find(t => t.id === id);

(async () => {
  // 1) 真 WebTorrent client 重复销毁：原生第二次抛错，destroyBtClient 幂等不抛
  const WebTorrent = require('webtorrent');
  const off0 = makeOffline();
  const client = new WebTorrent({ dht: false, tracker: false, lsd: false, webSeeds: false });
  off0._test.destroyBtClient(client);
  assert.strictEqual(client.destroyed, true);
  assert.throws(() => client.destroy(() => {}), /client already destroyed/, '原生二次 destroy 确实抛错（根因）');
  off0._test.destroyBtClient(client); // 不抛
  off0._test.destroyBtClient(null);
  assert.ok(off0._test.isEngineDestroyedError('client already destroyed'));
  assert.ok(off0._test.isTelegramRateLimit('发到电报失败：Too Many Requests: retry after 26'));

  // 2) destroyed 反复出错永不判停：每次直接回队列，失败计数清零，分片保留
  const off = makeOffline();
  const T = off._test;
  const t = await mk(off, 'bt1');
  t.mode = 'stream'; t.uploadedBytes = 8 * 1024 * 1024; t.chunkCount = 2;
  t.chunksJson = JSON.stringify([{ size: 4194304 }, { size: 4194304 }]);
  await T.taskStore.update(t.id, { mode: 'stream', uploadedBytes: t.uploadedBytes,
    chunkCount: 2, chunksJson: t.chunksJson });
  for (let i = 0; i < 5; i++) {
    const cur = await row(off, t.id);
    cur.status = 'downloading';
    await T.taskStore.update(t.id, { status: 'downloading' });
    await T.failTask(cur, 'client already destroyed', null);
    const after = await row(off, t.id);
    assert.strictEqual(after.status, 'queued', 'destroyed 第' + (i + 1) + '次应回队列: ' + after.error);
    assert.strictEqual(T.autoRetryOf(after).phase, 'priority-queued');
    assert.strictEqual(T.autoRetryOf(after).failures, 0, '不烧重试次数');
    assert.strictEqual(after.uploadedBytes, 8 * 1024 * 1024, '已转存分片保留断点续传');
    assert.ok(!/已停下/.test(after.error), '不许停在已停下: ' + after.error);
  }

  // 3) 电报 429（已下100%转存失败）不判停：回队列等 retry after
  const t2 = await mk(off, 'bt2');
  await T.setAutoRetry(t2, { failures: 2, phase: 'normal-active', failedAt: Date.now() });
  await T.failTask(await row(off, t2.id),
    '发到电报失败：Too Many Requests: retry after 26', null);
  const after2 = await row(off, t2.id);
  assert.strictEqual(after2.status, 'queued', '429 应回队列: ' + after2.error);
  assert.ok(!/已停下/.test(after2.error));

  // 4) 存量已停（stopped）destroyed/429 任务自动捞回；真硬错误不动
  const t3 = await mk(off, 'bt3', 'failed');
  await T.setAutoRetry(t3, { failures: 3, phase: 'stopped', failedAt: Date.now() - 60000,
    lastError: 'client already destroyed' });
  await T.taskStore.update(t3.id, { error: 'client already destroyed XXX 出错：已停下，点继续可手动再试' });
  const t4 = await mk(off, 'bt4', 'failed');
  await T.setAutoRetry(t4, { failures: 3, phase: 'stopped', failedAt: Date.now() - 120000,
    lastError: '发到电报失败：Too Many Requests: retry after 26' });
  const t5 = await mk(off, 'bt5', 'failed');
  await T.setAutoRetry(t5, { failures: 1, phase: 'hard', failedAt: Date.now() - 60000,
    lastError: 'HTTP 404 Not Found' });
  const promoted = await T.promoteDueAutoRetries(true);
  assert.strictEqual(promoted, 2, '应捞回 destroyed+429 两条，实际 ' + promoted);
  assert.strictEqual((await row(off, t3.id)).status, 'queued');
  assert.strictEqual((await row(off, t4.id)).status, 'queued');
  assert.strictEqual((await row(off, t5.id)).status, 'failed', '真硬错误不捞');

  // 5) 本地文件转存遇 429 自动重试成功（不等真 26 秒：retry after 0）
  let calls = 0;
  const off2 = makeOffline(async () => {
    calls++;
    if (calls < 3) throw new Error('发到电报失败：Too Many Requests: retry after 0');
    return { fileId: 'f', fileUniqueId: 'u', chatId: '1', messageId: calls };
  });
  const fp = '/tmp/tgfs-engine-destroyed-file.bin';
  fs.writeFileSync(fp, Buffer.alloc(1024, 7));
  const upRow = await off2._test.uploadLocalFile(fp, 'x.mp4', null);
  assert.strictEqual(calls, 3, '429 重试到成功');
  assert.ok(upRow && upRow.shortCode, '转存完成拿到分享码');

  console.log('engine-destroyed-retry-test OK');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
