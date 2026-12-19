// 无限制放行测试：5GB+ 电驴/磁力不被上限拦、走边下边转存判定、排队不怕；
// 大文件分片落库节流（512 片后每 16 片落一次，finish 强制落）
const fs = require('fs'); fs.rmSync('/tmp/tgfs-unlimited-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-unlimited-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => (n / 1073741824).toFixed(2) + 'GB', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async buf => ({ fileId: 'f' + Math.random(), chatId: '-1', messageId: 1, size: buf.length }),
  notifyStorageAddress: async () => {}, tgSend: async () => {},
  downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }),
});
const { taskStore, ChunkUploader, shouldStream, overMax, MAX_LABEL, activeTasks } = offline._test;
(async () => {
  assert.strictEqual(MAX_LABEL, '无上限');
  assert.ok(!overMax(5.29 * 1024 ** 3) && !overMax(100 * 1024 ** 3), '无上限不拦大文件');
  assert.ok(shouldStream(5.29 * 1024 ** 3), '大文件走边下边转存');
  // 超5GB不独占空名额：华盛顿cap1已满时大文件排队
  await taskStore.create({ id: 'fake1', link: 'https://example.com/fake.mp4', kind: 'http', name: 'fake.mp4', size: 100, hash: '', status: 'downloading' });
  activeTasks.add('fake1'); // 幽灵清理会清掉账本里不存在的占位，假任务也要落账本
  const ed2k = 'ed2k://|file|big.mp4|5684293553|0123456789abcdef0123456789abcdef|/';
  const r1 = await offline.createTask(ed2k, null, null);
  assert.strictEqual(r1.task.status, 'queued', '5.29GB 电驴应排队而非被上限拦: ' + r1.task.status);
  const small = await offline.createTask('https://example.com/small.mp4', null, null);
  assert.strictEqual(small.task.status, 'queued', 'cap满时小文件排队');
  // 大文件下载中 cap已满，其余排队；新加坡/VPS cap2可同时领第二个
  activeTasks.delete('fake1'); activeTasks.add(r1.task.id);
  await taskStore.update(r1.task.id, { status: 'downloading' });
  const small2 = await offline.createTask('https://example.com/small2.mp4', null, null);
  assert.strictEqual(small2.task.status, 'queued', 'cap满时其余排队');
  const note = (await taskStore.list(50)).find(t => t.id === small2.task.id).error || '';
  assert.ok(!note.includes('独占'), '排队备注不再独占空名额: ' + note);
  const magnet = 'magnet:?xt=urn:btih:' + 'b'.repeat(40) + '&dn=big2.mp4&xl=10737418240';
  const r2 = await offline.createTask(magnet, null, null);
  assert.strictEqual(r2.task.status, 'queued', '10GB 磁力应排队');
  // 落库节流：600 片时连续 persist 只落约 1/16，force 必落
  await taskStore.create({ id: 'up1', link: 'x', kind: 'http', name: 'up.mp4', size: null, hash: '', status: 'downloading' });
  const task = (await taskStore.list(50)).find(t => t.id === 'up1');
  const resumeChunks = Array.from({ length: 600 }, () => ({ fileId: 'f', size: 4 * 1024 * 1024 }));
  const up = new ChunkUploader(task, 'up.mp4', null, { chunks: resumeChunks, uploaded: 600 * 4 * 1024 * 1024 });
  let updates = 0; const orig = taskStore.update;
  taskStore.update = async (...a) => { updates++; return orig(...a); };
  for (let i = 0; i < 16; i++) { up.chunks.push({ fileId: 'f', size: 4 * 1024 * 1024 }); up.uploaded += 4 * 1024 * 1024; await up.persist('x'); }
  assert.ok(updates <= 2, '节流后落库次数应很少, got ' + updates);
  await up.persist('x', true);
  assert.ok(updates >= 2, 'force 必须落库');
  taskStore.update = orig;
  console.log('UNLIMITED_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
