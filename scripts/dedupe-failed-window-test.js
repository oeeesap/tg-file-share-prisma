// 剔除失效修复复现（2026-12-21）：
// 1) failed/cancelled 重复行纳入扫描；只有失败行保留已转存最多一条
// 2) createTask 定向查询，老任务掉出 list(200) 窗口重发仍剔除
// 3) btih base32 与 hex 同一磁力
// 4) dedupe_log/dedupe_counter 进备份/影子表清单（切Aiven计数不清零）
const fs = require('fs'); fs.rmSync('/tmp/tgfs-dedupe-fw-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const backup = require('../src/backup');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-dedupe-fw-test', MAX_MB: 2048, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }),
});
const { taskStore, dedupeDoneDuplicates, sameTaskKey, normalizeBtih, btihBase32 } = offline._test;
(async () => {
  // 候选查询列带 o. 前缀防歧义整查失败
  const offlineSrc = fs.readFileSync(require('path').join(__dirname, '..', 'src/offline.js'), 'utf8');
  assert.ok(offlineSrc.includes("taskListCols('o.')"), 'listDuplicateCandidates 必须用带前缀投影');
  // 4) 表清单
  assert.ok(backup.TABLES.includes('dedupe_log') && backup.TABLES.includes('dedupe_counter'), backup.TABLES.join(','));
  // 3) btih 两种写法
  const H = '0123456789abcdef0123456789abcdef01234567';
  const B32 = btihBase32(H);
  assert.strictEqual(B32.length, 32);
  assert.strictEqual(normalizeBtih(B32), H);
  assert.strictEqual(normalizeBtih(B32.toUpperCase()), H);
  assert.ok(sameTaskKey({ link: `magnet:?xt=urn:btih:${B32}&dn=a.mp4&tr=udp://t.example/announce` },
    { link: `magnet:?xt=urn:btih:${H}&dn=a.mp4` }), 'base32磁力应与hex同地址（&tr=不截断也不影响判定）');
  // ed2k 32位hex不被当base32转掉
  assert.ok(sameTaskKey({ kind: 'ed2k', hash: 'a'.repeat(32) }, { kind: 'ed2k', hash: 'a'.repeat(32) }));
  assert.ok(!sameTaskKey({ kind: 'ed2k', hash: 'a'.repeat(32) }, { kind: 'magnet-bt', hash: 'a'.repeat(32) }));

  const mk = async (id, hash, status, uploadedBytes = 0) => {
    await taskStore.create({ id, link: `magnet:?xt=urn:btih:${hash}`, kind: 'magnet-bt', name: id + '.mp4', size: 1000, hash, status });
    if (uploadedBytes) await taskStore.update(id, { uploadedBytes });
  };
  // 1a) 只有失败行：保留已转存最多，余剔除
  const H1 = '1'.repeat(40);
  await mk('f-small', H1, 'failed', 100);
  await mk('f-big', H1, 'cancelled', 900);
  await mk('f-mid', H1, 'failed', 500);
  // 1b) 失败行 + 排队行：保留排队，失败行剔除
  const H2 = '2'.repeat(40);
  await mk('q-keep', H2, 'queued');
  await mk('f-dup', H2, 'failed', 999);
  const removed = await dedupeDoneDuplicates(true);
  assert.strictEqual(removed, 3, 'removed=' + removed);
  let ids = (await taskStore.list(50)).map(t => t.id).sort();
  assert.deepStrictEqual(ids, ['f-big', 'q-keep'], ids.join(','));
  assert.strictEqual((await taskStore.get('f-big')).uploadedBytes, 900, '断点保留在保留行');

  // 2) 老排队任务 + 250 条新任务挤出 list(200) 窗口，重发同地址仍剔除不新建
  const H3 = '3'.repeat(40);
  await mk('old-queued', H3, 'queued');
  for (let i = 0; i < 250; i++)
    await mk('filler' + i, String(i).padStart(40, '0'), 'paused');
  const before = (await taskStore.list(1000)).length;
  const again = await offline.createTask(`magnet:?xt=urn:btih:${btihBase32(H3)}&dn=x.mp4`, null, null);
  assert.strictEqual(again.duplicate, true, '老任务重发（base32写法）应判重复');
  assert.strictEqual(again.task.id, 'old-queued');
  assert.strictEqual((await taskStore.list(1000)).length, before, '不应新建重复行');

  console.log('DEDUPE_FAILED_WINDOW_TEST_PASS'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
