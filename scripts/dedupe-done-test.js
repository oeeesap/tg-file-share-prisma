// 下载完成监测去重本地测试：已完成同地址的排队/下载中/暂停任务自动取消剔除；
// 再次提交已完成地址不排队；直链规范化、迅雷包装解包后同 hash 也识别；不同地址不受影响
const fs = require('fs'); fs.rmSync('/tmp/tgfs-dedupe-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-dedupe-test', MAX_MB: 2048, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }),
});
const { taskStore, dedupeDoneDuplicates, sameTaskKey } = offline._test;
const H = '0123456789abcdef0123456789abcdef01234567';
const magnet = `magnet:?xt=urn:btih:${H}&dn=a.mp4`;
const thunder = 'thunder://' + Buffer.from('AA' + magnet + 'ZZ').toString('base64');
(async () => {
  // 同一地址判定：迅雷包装 = 原磁力；直链大小写/默认端口规范化；不同地址不误判
  assert.ok(sameTaskKey({ link: thunder }, { link: magnet }));
  assert.ok(sameTaskKey({ link: 'HTTPS://Example.COM:443/a.mp4?x=1' }, { link: 'https://example.com/a.mp4?x=1' }));
  assert.ok(!sameTaskKey({ link: magnet }, { link: 'magnet:?xt=urn:btih:' + 'f'.repeat(40) }));
  assert.ok(!sameTaskKey({ link: 'https://example.com/a.mp4?x=1' }, { link: 'https://example.com/a.mp4?x=2' }));

  const mk = (id, link, hash, status, shareCode = '') =>
    taskStore.create({ id, link, kind: 'magnet-bt', name: id + '.mp4', size: 100, hash, status })
      .then(() => shareCode && taskStore.update(id, { shareCode }));
  await mk('done1', magnet, H, 'done', 'CODE1');
  await mk('q1', magnet, H, 'queued');
  await mk('d1', thunder, '', 'downloading'); // 包装地址同 hash
  await mk('p1', magnet, H, 'paused');
  await mk('other', 'magnet:?xt=urn:btih:' + 'e'.repeat(40), 'e'.repeat(40), 'paused'); // 不同地址保留（paused 避免测试里真启动下载）
  await mk('failed1', magnet, H, 'failed'); // 已失败不在下载状态，保留记录
  const removed = await dedupeDoneDuplicates();
  assert.strictEqual(removed, 3, 'removed=' + removed);
  let ids = (await taskStore.list(50)).map(t => t.id).sort();
  assert.deepStrictEqual(ids, ['done1', 'failed1', 'other'], ids.join(','));

  // 再次提交已完成地址：不新建、不排队，回已完成任务
  const again = await offline.createTask(magnet, null, null);
  assert.strictEqual(again.alreadyDone, true);
  assert.strictEqual(again.task.id, 'done1');
  assert.strictEqual(again.task.shareCode, 'CODE1');
  ids = (await taskStore.list(50)).map(t => t.id).sort();
  assert.deepStrictEqual(ids, ['done1', 'failed1', 'other'], ids.join(','));

  // 完成瞬间监测：任务刚变 done，同地址排队任务自动被剔除（update 钩子）
  const H2 = 'a'.repeat(40);
  await mk('run2', `magnet:?xt=urn:btih:${H2}`, H2, 'downloading');
  await mk('q2', `magnet:?xt=urn:btih:${H2}`, H2, 'queued');
  await taskStore.update('run2', { status: 'done', progress: 100, shareCode: 'CODE2' });
  await new Promise(r => setTimeout(r, 800));
  ids = (await taskStore.list(50)).map(t => t.id);
  assert.ok(ids.includes('run2') && !ids.includes('q2'), ids.join(','));

  // 重试重复任务：同地址已完成则自动剔除并如实报错
  await mk('retry1', magnet, H, 'cancelled');
  const rr = await offline.retryTask('retry1', null, null);
  assert.strictEqual(rr.ok, false); assert.strictEqual(rr.alreadyDone, true);
  assert.ok(!(await taskStore.list(50)).some(t => t.id === 'retry1'));
  console.log('DEDUPE_DONE_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
