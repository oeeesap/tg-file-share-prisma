// 一键全部下载/暂停测试：全部暂停自动入队、继续取消/失败、已完成不动
const fs = require('fs'); fs.rmSync('/tmp/tgfs-bulk-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-bulk-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => (n / 1048576).toFixed(1) + 'MB', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async buf => ({ fileId: 'f' + Math.random(), chatId: '-1', messageId: 1, size: buf.length }),
  notifyStorageAddress: async () => {}, tgSend: async () => {},
  downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }),
});
const { taskStore, activeTasks } = offline._test;
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  // 造任务：2 下载中 + 3 排队 + 1 已暂停 + 1 失败 + 1 已完成（直链小文件，引擎真跑会失败也无妨，只看状态流转）
  const mk = async (id, status) => taskStore.create({ id, link: 'https://example.com/' + id + '.mp4',
    kind: 'http', name: id + '.mp4', size: 1024, hash: '', status });
  await mk('d1', 'downloading'); await mk('d2', 'downloading');
  await mk('q1', 'queued'); await mk('q2', 'queued'); await mk('q3', 'queued');
  await mk('p1', 'paused'); await mk('f1', 'failed'); await mk('done1', 'done');
  activeTasks.add('d1'); activeTasks.add('d2');

  const r1 = await offline.pauseAll();
  assert.strictEqual(r1.paused, 5, '应暂停5个: ' + JSON.stringify(r1));
  assert.ok(r1.queued >= 6, '暂停5+原暂停1自动入队: ' + JSON.stringify(r1));
  await sleep(300);
  let tasks = await taskStore.list(50);
  assert.strictEqual(tasks.filter(t => t.status === 'paused').length, 0,
    '全部暂停自动入队，不长期停paused: ' + tasks.map(t => t.id + ':' + t.status).join(','));
  assert.strictEqual(tasks.find(t => t.id === 'done1').status, 'done', '已完成不动');
  assert.ok(activeTasks.size <= 1, '华盛顿cap=1');

  const r2 = await offline.resumeAll(null, null);
  assert.strictEqual(r2.total, 1, '暂停已自动入队，只剩失败1个待继续: ' + JSON.stringify(r2));
  assert.strictEqual(r2.resumed, 1, '失败应重新排队: ' + JSON.stringify(r2));
  tasks = await taskStore.list(50);
  const running = tasks.filter(t => ['downloading', 'uploading'].includes(t.status)).length;
  const queued = tasks.filter(t => t.status === 'queued').length;
  assert.ok(running <= 5, '找源不占名额最多5个同时找源/下载, got ' + running);
  assert.ok(running + queued >= 6, '暂停自动入队任务在下载/排队: ' + running + '+' + queued);
  assert.strictEqual(tasks.find(t => t.id === 'done1').status, 'done', '已完成仍不动');

  const r3 = await offline.pauseAll();
  assert.ok(r3.paused >= 6 && r3.queued >= 6, '再全部暂停后自动入队: ' + JSON.stringify(r3));
  console.log('BULK_OPS_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
