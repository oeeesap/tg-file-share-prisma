// 任务列表上限测试：超过30条时旧的已完成不能被新任务挤出面板
const fs = require('fs');
fs.rmSync('/tmp/tgfs-list-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-list-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => (n / 1048576).toFixed(1) + 'MB', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async buf => ({ fileId: 'f', chatId: '-1', messageId: 1, size: buf.length }),
  notifyStorageAddress: async () => {}, tgSend: async () => {},
  downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }),
});
(async () => {
  const { taskStore } = offline._test;
  await taskStore.create({ id: 'old-done', link: 'magnet:?xt=urn:btih:old', kind: 'magnet-bt',
    name: 'old.mp4', size: 1, hash: 'old', status: 'done' });
  await taskStore.update('old-done', { shareCode: 'OLDCODE1' });
  for (let i = 0; i < 35; i++)
    await taskStore.create({ id: 'new' + i, link: 'https://example.com/' + i + '.mp4',
      kind: 'http', name: i + '.mp4', size: 1, hash: '', status: 'failed' });
  const tasks = await offline.listTasks();
  assert.strictEqual(tasks.length, 36, '应返回全部36条: ' + tasks.length);
  assert.ok(tasks.find(t => t.id === 'old-done' && t.shareCode === 'OLDCODE1'), '旧已完成地址还在列表');
  console.log('LIST_LIMIT_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
