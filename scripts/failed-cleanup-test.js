'use strict';
// 清理没下到的失败任务口径测试（用户 2026-12-23）：
// A 从没下到 / B 红XXX已停下 / 去重 / 有进度不删 / done不删 / 服务端复核。
const fs = require('fs');
const assert = require('assert');
const createOffline = require('../src/offline');
const dir = '/tmp/tgfs-failed-cleanup-test';
fs.rmSync(dir, { recursive: true, force: true });
const off = createOffline({
  DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }), workerId: 'panel',
  workerIds: ['was'],
});
const T = off._test;
async function mk(id, patch) {
  await T.taskStore.create({ id, link: 'magnet:?xt=urn:btih:' + id, kind: 'magnet-bt',
    name: id + '.mp4', size: 1000, hash: '', status: 'failed', assignedWorker: 'idx' });
  const t = (await T.taskStore.list(100)).find(x => x.id === id);
  Object.assign(t, patch || {});
  return t;
}
(async () => {
  await mk('a1', { error: '找不到源' }); // A
  await mk('b1', { error: '未知错误 XXX 出错：优先重试和排队重试都试过了，已停下，点继续可手动再试',
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped' } }) }); // B
  await mk('b2', { error: 'DRM XXX 出错：这类错误自动重试也没用，已停下等手动处理',
    streamState: JSON.stringify({ autoRetry: { failures: 1, phase: 'hard' } }) }); // B
  await mk('prog', { progress: 40, uploadedBytes: 4194304, chunkCount: 1,
    error: 'x XXX 已停下', streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped' } }) }); // 有断点不删
  await mk('done1', { status: 'done', progress: 100, shareCode: 'abc' }); // done 不删
  await mk('queue1', { status: 'queued' }); // 排队不删
  await mk('share1', { shareCode: 'xyz', error: '已停下' }); // 有分享码不删
  await mk('wait1', { error: '连接重置 XXX 出错：2分钟后优先自动重试',
    streamState: JSON.stringify({ autoRetry: { failures: 1, phase: 'priority-wait' } }) }); // A（没下到）

  const list = await off.listFailedCleanup();
  assert.strictEqual(list.total, 4, '总数应4: ' + JSON.stringify(list));
  assert.strictEqual(list.a, 2, 'A应2');
  assert.strictEqual(list.b, 2, 'B应2');
  assert.strictEqual(new Set(list.items.map(x => x.id)).size, 4, '去重');
  // 中途停了·待救：红XXX但有进度/分片的不进可删名单，进待救区
  assert.ok(!list.items.some(x => x.id === 'prog'), '有进度红XXX不进可删名单');
  assert.strictEqual(list.rescueTotal, 1, '待救应1: ' + JSON.stringify(list.rescue));
  assert.strictEqual(list.rescue[0].id, 'prog');
  assert.strictEqual(list.rescue[0].progress, 40);

  // 前端名单混入不该删的 id：服务端复核只删口径内
  const r = await off.cleanupFailedTasks(['a1', 'b1', 'prog', 'done1', 'queue1', 'share1']);
  assert.strictEqual(r.deleted, 2, '只删a1/b1: ' + JSON.stringify(r));
  const left = (await T.taskStore.list(100)).map(t => t.id);
  for (const id of ['prog', 'done1', 'queue1', 'share1', 'b2', 'wait1'])
    assert.ok(left.includes(id), id + ' 应保留');
  assert.ok(!left.includes('a1') && !left.includes('b1'), 'a1/b1 应已删');
  assert.strictEqual(r.remaining, 2, '还剩 b2/wait1');
  // 剔除后同地址重新扔进来：没下到的删掉后不判重复、能入队
  const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40) + '&dn=readd.mp4';
  await mk('readd-old', { link: magnet, name: 'readd.mp4', hash: 'a'.repeat(40),
    error: '找不到源 XXX 已停下',
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped' } }) });
  const r2 = await off.cleanupFailedTasks(['readd-old']);
  assert.strictEqual(r2.deleted, 1, 'readd-old 应剔除');
  const again = await off.createTask(magnet, null, null);
  assert.ok(!again.duplicate && !again.alreadyDone, '同地址应允许重新下载: ' + JSON.stringify(again));
  assert.ok(['queued', 'downloading'].includes(again.task.status), '重新入队状态: ' + again.task.status);
  // 同地址若已有完成分享仍判重复
  const magnet2 = 'magnet:?xt=urn:btih:' + 'b'.repeat(40) + '&dn=havedone.mp4';
  await mk('havedone', { link: magnet2, name: 'havedone.mp4', hash: 'b'.repeat(40),
    status: 'done', progress: 100, shareCode: 'done123' });
  const dup = await off.createTask(magnet2, null, null);
  assert.ok(dup.duplicate && dup.alreadyDone, '已有完成分享应判重复: ' + JSON.stringify(dup));
  console.log('FAILED_CLEANUP_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
