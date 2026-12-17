// 卷吃紧清理残留测试：失败/暂停/取消删残留保地址，下载中/排队/已完成不动
const fs = require('fs'); const path = require('path');
fs.rmSync('/tmp/tgfs-cleanup-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-cleanup-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => (n / 1048576).toFixed(1) + 'MB', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async buf => ({ fileId: 'f', chatId: '-1', messageId: 1, size: buf.length }),
  notifyStorageAddress: async () => {}, tgSend: async () => {},
  downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }),
});
const { taskStore, cleanupStale } = offline._test;
(async () => {
  const incoming = '/tmp/tgfs-cleanup-test/offline/incoming';
  const mk = async (id, status) => {
    await taskStore.create({ id, link: 'magnet:?xt=urn:btih:' + id, kind: 'magnet-bt',
      name: id + '.mp4', size: 10000000, hash: id, status, progress: 42 });
    fs.mkdirSync(path.join(incoming, id), { recursive: true });
    fs.writeFileSync(path.join(incoming, id, 'part.bin'), Buffer.alloc(200000, 1));
  };
  for (const [id, st] of [['f1','failed'],['p1','paused'],['c1','cancelled'],
    ['d1','downloading'],['q1','queued'],['done1','done']]) await mk(id, st);
  fs.mkdirSync(path.join(incoming, 'unknown1'), { recursive: true });
  fs.writeFileSync(path.join(incoming, 'unknown1', 'x.bin'), Buffer.alloc(1000, 1));

  await cleanupStale(true); // 模拟卷吃紧
  for (const id of ['f1','p1','c1','done1','unknown1'])
    assert.ok(!fs.existsSync(path.join(incoming, id)), id + ' 残留应清掉');
  for (const id of ['d1','q1'])
    assert.ok(fs.existsSync(path.join(incoming, id, 'part.bin')), id + ' 在下/排队不动');
  const tasks = await taskStore.list(50);
  for (const id of ['f1','p1','c1']) {
    const t = tasks.find(x => x.id === id);
    assert.ok(t && t.link.includes(id), id + ' 地址保留');
    assert.strictEqual(t.progress, 0, id + ' 进度归零');
    assert.ok(/残留文件已清理/.test(t.error || ''), id + ' 有说明');
  }
  assert.strictEqual(tasks.find(t => t.id === 'done1').status, 'done', '已完成不动');
  const h = offline.health();
  assert.ok(h.lastCleanup && h.lastCleanup.cleaned >= 3, 'health 有清理记录: ' + JSON.stringify(h.lastCleanup));
  console.log('CLEANUP_RESIDUAL_TEST_PASS', JSON.stringify(h.lastCleanup));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
