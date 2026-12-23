// 任务列表上限测试：排队/失败再多，老的已完成也不能被挤出面板
// （2026-12-23 实测：排队182+下载13+失败46 超过旧 list(200) 窗口，
// 账本 done=198 面板只显示43。修复：非done500+done300 分开取名额合并）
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
  // 先建 60 条已完成（最老），再灌 250 排队 + 50 失败把总数顶到 360
  for (let i = 0; i < 60; i++) {
    await taskStore.create({ id: 'done' + i, link: 'magnet:?xt=urn:btih:done' + i,
      kind: 'magnet-bt', name: 'done' + i + '.mp4', size: 1, hash: 'done' + i, status: 'done' });
    await taskStore.update('done' + i, { shareCode: 'CODE' + i });
  }
  for (let i = 0; i < 250; i++)
    await taskStore.create({ id: 'q' + i, link: 'https://example.com/q' + i + '.mp4',
      kind: 'http', name: 'q' + i + '.mp4', size: 1, hash: '', status: 'queued' });
  for (let i = 0; i < 50; i++)
    await taskStore.create({ id: 'f' + i, link: 'https://example.com/f' + i + '.mp4',
      kind: 'http', name: 'f' + i + '.mp4', size: 1, hash: '', status: 'failed' });
  const tasks = await offline.listTasks();
  const byStatus = {};
  for (const t of tasks) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
  assert.strictEqual(byStatus.done, 60, '已完成应全部60条: ' + JSON.stringify(byStatus));
  assert.strictEqual(byStatus.queued, 250, '排队应全部250条: ' + JSON.stringify(byStatus));
  assert.strictEqual(byStatus.failed, 50, '失败应全部50条: ' + JSON.stringify(byStatus));
  assert.strictEqual(tasks.length, 360, '应返回全部360条: ' + tasks.length);
  assert.strictEqual(new Set(tasks.map(t => t.id)).size, 360, '合并后不应有重复 id');
  assert.ok(tasks.find(t => t.id === 'done0' && t.shareCode === 'CODE0'), '最老的已完成地址还在列表');
  // retryTask 同地址已完成判定走 listDoneRecent，老 done 也要查得到
  const recentDone = await taskStore.listDoneRecent(500);
  assert.strictEqual(recentDone.length, 60, 'listDoneRecent 应含全部60条 done');
  assert.ok(recentDone.find(t => t.id === 'done0'), 'listDoneRecent 含最老 done');
  console.log('LIST_LIMIT_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
