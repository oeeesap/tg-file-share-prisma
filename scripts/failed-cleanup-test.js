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
  const old = new Date(Date.now() - 72 * 3600 * 1000);
  const freshT = new Date(Date.now() - 12 * 3600 * 1000); // 昨晚刚放进来
  await mk('a1', { error: '找不到源', createdAt: old }); // 没停死 -> 可救 R
  await mk('b1', { error: '未知错误（退出码 1） XXX 出错：优先重试和排队重试都试过了，已停下，点继续可手动再试',
    createdAt: old,
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped', legacyRescueAt: 1 } }) }); // 退出码1 -> 可救 R
  await mk('space1', { error: '文件 1735.8MB 比较大，之前因服务器空间不足失败。现在支持边下边转存，点重试即可顺序下载、满 4MB 转存电报',
    createdAt: old,
    streamState: JSON.stringify({ autoRetry: { failures: 1, phase: 'hard', legacyRescueAt: 1 } }) }); // 空间不足 -> 可救 R
  await mk('fresh1', { error: '找不到源 XXX 出错：优先重试和排队重试都试过了，已停下，点继续可手动再试',
    createdAt: freshT,
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped' } }) }); // 2026-12-31新口径:没源3次->可剔除D(不受48h挡)
  await mk('dead1', { error: '找不到源 XXX 出错：优先重试和排队重试都试过了，已停下，点继续可手动再试',
    createdAt: old,
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped' } }) }); // 老死源 -> 可剔除 D
  await mk('b2', { error: 'DRM XXX 出错：这类错误自动重试也没用，已停下等手动处理',
    createdAt: old,
    streamState: JSON.stringify({ autoRetry: { failures: 1, phase: 'hard' } }) }); // D
  await mk('prog', { progress: 40, uploadedBytes: 4194304, chunkCount: 1,
    error: 'x XXX 已停下', streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped' } }) }); // 有断点不删
  await mk('done1', { status: 'done', progress: 100, shareCode: 'abc' }); // done 不删
  await mk('queue1', { status: 'queued' }); // 排队不删
  await mk('share1', { shareCode: 'xyz', error: '已停下' }); // 有分享码不删
  await mk('wait1', { error: '连接重置 XXX 出错：2分钟后优先自动重试',
    streamState: JSON.stringify({ autoRetry: { failures: 1, phase: 'priority-wait' } }) }); // A（没下到）

  const list = await off.listFailedCleanup();
  assert.strictEqual(list.total, 3, '可剔除应3(dead1/b2/fresh1): ' + JSON.stringify(list));
  assert.deepStrictEqual(list.items.map(x => x.id).sort(), ['b2', 'dead1', 'fresh1'], '可删只剩死源+没源3次');
  assert.ok(list.requeue.some(x => x.id === 'space1'), '空间不足进可救不进可删');
  assert.ok(list.requeue.some(x => x.id === 'b1'), '退出码1进可救');
  assert.ok(!list.requeue.some(x => x.id === 'fresh1'), '没源3次不进可救');
  assert.ok(list.requeue.every(x => x.createdAt), '名单带创建时间');
  assert.strictEqual(new Set([...list.items, ...list.requeue].map(x => x.id)).size,
    list.total + list.requeueTotal, '三区去重');
  // 中途停了·待救：红XXX但有进度/分片的不进可删名单，进待救区
  assert.ok(!list.items.some(x => x.id === 'prog'), '有进度红XXX不进可删名单');
  assert.strictEqual(list.rescueTotal, 1, '待救应1: ' + JSON.stringify(list.rescue));
  assert.strictEqual(list.rescue[0].id, 'prog');
  assert.strictEqual(list.rescue[0].progress, 40);

  // 前端名单混入不该删的 id：服务端复核只删 D 区，48h内/可救拦截
  const r = await off.cleanupFailedTasks(['a1', 'b1', 'space1', 'fresh1', 'dead1', 'prog', 'done1', 'queue1', 'share1']);
  assert.strictEqual(r.deleted, 2, '只删dead1/fresh1: ' + JSON.stringify(r));
  const left = (await T.taskStore.list(100)).map(t => t.id);
  for (const id of ['a1', 'b1', 'space1', 'prog', 'done1', 'queue1', 'share1', 'b2', 'wait1'])
    assert.ok(left.includes(id), id + ' 应保留');
  assert.ok(!left.includes('dead1') && !left.includes('fresh1'), 'dead1/fresh1 应已删');
  assert.strictEqual(r.remaining, 1, '还剩 b2');
  // 可救重新排队：状态 queued、停止/legacyRescueAt 标记清除
  const rq = await off.requeueFailedTasks(['space1', 'fresh1', 'dead1', 'prog']);
  assert.strictEqual(rq.queued, 1, '只排space1: ' + JSON.stringify(rq));
  const after = await T.taskStore.list(100);
  for (const id of ['space1']) {
    const t = after.find(x => x.id === id);
    assert.strictEqual(t.status, 'queued', id + ' 应queued');
    const ar = T.autoRetryOf(t);
    assert.strictEqual(ar.phase, 'normal-queued', id + ' 标记应清');
    assert.ok(!ar.legacyRescueAt, id + ' legacyRescueAt 应清');
  }
  // 剔除后同地址重新扔进来：没下到的删掉后不判重复、能入队
  const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40) + '&dn=readd.mp4';
  await mk('readd-old', { link: magnet, name: 'readd.mp4', hash: 'a'.repeat(40),
    error: '找不到源 XXX 已停下', createdAt: old,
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
  // 待救回到队伍：断点保留、标记清除、done/下载中不动、HTML误下有提示标记
  await mk('rescue2', { progress: 0, uploadedBytes: 8388608, chunkCount: 2,
    chunksJson: JSON.stringify([{ size: 4194304 }, { size: 4194304 }]),
    error: 'spawn ENOMEM XXX 出错：优先重试和排队重试都试过了，已停下，点继续可手动再试',
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped', legacyRescueAt: 1 } }) });
  await mk('html1', { progress: 99, uploadedBytes: 0, chunkCount: 1,
    error: '这是 HTML 分享页，页面里没找到文件直链 XXX 出错：已停下等手动处理',
    streamState: JSON.stringify({ autoRetry: { failures: 1, phase: 'hard' } }) });
  await mk('dl1', { status: 'downloading', progress: 10, uploadedBytes: 4194304, chunkCount: 1 });
  const list2 = await off.listFailedCleanup();
  assert.ok(list2.rescue.some(x => x.id === 'rescue2'), 'ENOMEM待救应在名单');
  assert.strictEqual(list2.rescue.find(x => x.id === 'html1').sharePageBad, true, 'HTML误下应标sharePageBad');
  assert.strictEqual(list2.rescue.find(x => x.id === 'rescue2').sharePageBad, false, 'ENOMEM不标HTML');
  const rr = await off.requeueRescueTasks(['prog', 'rescue2', 'done1', 'dl1', 'b2']);
  assert.strictEqual(rr.queued, 2, '只回prog/rescue2: ' + JSON.stringify(rr));
  const after2 = await T.taskStore.list(100);
  for (const id of ['prog', 'rescue2']) {
    const t = after2.find(x => x.id === id);
    assert.strictEqual(t.status, 'queued', id + ' 应queued');
    const ar = T.autoRetryOf(t);
    assert.strictEqual(ar.phase, 'normal-queued', id + ' 标记应清');
    assert.ok(!ar.legacyRescueAt, id + ' legacyRescueAt 应清');
  }
  const r2t = after2.find(x => x.id === 'rescue2');
  assert.strictEqual(r2t.uploadedBytes, 8388608, '已转存字节保留');
  assert.strictEqual(r2t.chunkCount, 2, '分片数保留');
  assert.strictEqual(JSON.parse(r2t.chunksJson).length, 2, 'chunksJson保留');
  assert.strictEqual(after2.find(x => x.id === 'prog').progress, 40, '进度保留');
  assert.strictEqual(after2.find(x => x.id === 'done1').status, 'done', 'done不动');
  assert.strictEqual(after2.find(x => x.id === 'dl1').status, 'downloading', '下载中不动');
  assert.strictEqual(after2.find(x => x.id === 'html1').status, 'failed', '没点的HTML待救不动');
  console.log('FAILED_CLEANUP_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
