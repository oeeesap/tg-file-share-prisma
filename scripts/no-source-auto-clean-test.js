'use strict';
// 没源自动清口径测试（2026-12-31）：没找到片源+从没下载过（零进度/零分片/
// 零分享）+累计3次+已停死+30分钟宽限；dry-run 只记不删、health 留痕；
// 真删逐条复核、单轮上限。手动 classify 口径不变（宽限内仍进 D 区）。
const fs = require('fs');
const assert = require('assert');
const createOffline = require('../src/offline');
const dir = '/tmp/tgfs-no-source-auto-clean-test';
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
const NOW = Date.now();
const ar = (failures, phase, failedAgoMin, lastError) => JSON.stringify({
  autoRetry: { failures, phase, failedAt: NOW - failedAgoMin * 60000,
    retryAt: null, lastError: lastError || '找不到源' } });
async function mk(id, patch) {
  await T.taskStore.create({ id, link: 'magnet:?xt=urn:btih:' + id, kind: 'magnet-bt',
    name: id + '.mp4', size: 1000, hash: '', status: 'failed', assignedWorker: 'idx' });
  const t = (await T.taskStore.list(100)).find(x => x.id === id);
  Object.assign(t, patch || {});
  return t;
}
(async () => {
  assert.strictEqual(T.NO_SOURCE_GRACE_MS, 30 * 60 * 1000, '宽限30分钟');
  assert.strictEqual(T.NO_SOURCE_AUTO_CLEAN_MODE, 'dry-run', '默认 dry-run');
  await mk('eligible', { error: '找不到源 XXX 已停下', streamState: ar(3, 'stopped', 31) });
  await mk('grace', { error: '找不到源 XXX 已停下', streamState: ar(3, 'stopped', 29) }); // 宽限内
  await mk('edge', { error: '没找到片源 XXX 已停下', streamState: ar(4, 'stopped', 30) }); // 刚满30分
  await mk('only2', { error: '找不到源', streamState: ar(2, 'stopped', 90) }); // 没满3次
  await mk('waiting', { error: '找不到源', streamState: ar(3, 'priority-wait', 90) }); // 还会自动重试
  await mk('prog', { progress: 5, error: '找不到源', streamState: ar(3, 'stopped', 90) }); // 下过
  await mk('chunk', { chunkCount: 1, uploadedBytes: 4194304, error: '找不到源', streamState: ar(3, 'stopped', 90) });
  await mk('share', { shareCode: 'abc', error: '找不到源', streamState: ar(3, 'stopped', 90) });
  await mk('other-err', { error: '连接重置 XXX 已停下', streamState: ar(3, 'stopped', 90, '连接重置') });
  await mk('last-err-only', { error: 'XXX 已停下', streamState: ar(3, 'stopped', 45, '各条线都找过，没找到源') });
  await mk('done1', { status: 'done', progress: 100, shareCode: 'x', error: '找不到源', streamState: ar(3, 'stopped', 90) });
  // 无 failedAt、updatedAt 老 -> 退 updatedAt 起算；两者皆无 -> 不删
  await mk('by-updated', { error: '找不到源 XXX 已停下', updatedAt: new Date(NOW - 40 * 60000),
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped', lastError: '找不到源' } }) });
  await mk('no-ts', { error: '找不到源 XXX 已停下', updatedAt: null,
    streamState: JSON.stringify({ autoRetry: { failures: 3, phase: 'stopped', lastError: '找不到源' } }) });

  const byId = {};
  for (const t of await T.taskStore.list(100)) byId[t.id] = t;
  assert.strictEqual(T.isNoSourceAutoClean(byId.eligible, NOW), true, '过宽限应可自动清');
  assert.strictEqual(T.isNoSourceAutoClean(byId.edge, NOW), true, '刚满30分可清');
  assert.strictEqual(T.isNoSourceAutoClean(byId.grace, NOW), false, '宽限内不清');
  assert.strictEqual(T.classifyFailedCleanup(byId.grace, NOW), 'D', '手动口径宽限内仍D区');
  for (const id of ['only2', 'waiting', 'prog', 'chunk', 'share', 'other-err', 'done1', 'no-ts'])
    assert.strictEqual(T.isNoSourceAutoClean(byId[id], NOW), false, id + ' 不应自动清');
  assert.strictEqual(T.isNoSourceAutoClean(byId['last-err-only'], NOW), true, 'lastError命中也算');
  assert.strictEqual(T.isNoSourceAutoClean(byId['by-updated'], NOW), true, '退updatedAt起算');

  // dry-run：只记不删 + health 留痕
  const dry = await off.autoCleanupNoSource({ dryRun: true, now: NOW });
  assert.strictEqual(dry.matched, 7, '没源死源7(eligible/grace/edge/waiting/last-err-only/by-updated/no-ts): ' + JSON.stringify(dry));
  assert.strictEqual(dry.eligible, 4, '过宽限4');
  assert.strictEqual(dry.waitingGrace, 3, '宽限内/待重试/无时间戳3');
  assert.strictEqual(dry.deleted, 0, 'dry-run不删');
  assert.strictEqual((await T.taskStore.list(100)).length, 13, 'dry-run一条没删');
  assert.strictEqual(off.health().lastNoSourceAutoClean.dryRun, true, 'health留痕dryRun');
  assert.strictEqual(off.health().lastNoSourceAutoClean.matched, dry.matched, 'health留痕matched');

  // 真删：只删过宽限的，宽限内/待重试/下过的全留
  const real = await off.autoCleanupNoSource({ dryRun: false, now: NOW });
  assert.strictEqual(real.deleted, 4, '只删eligible/edge/last-err-only/by-updated: ' + JSON.stringify(real));
  const left = (await T.taskStore.list(100)).map(t => t.id);
  for (const id of ['grace', 'only2', 'waiting', 'prog', 'chunk', 'share', 'other-err', 'done1', 'no-ts'])
    assert.ok(left.includes(id), id + ' 应保留');
  for (const id of ['eligible', 'edge', 'last-err-only', 'by-updated'])
    assert.ok(!left.includes(id), id + ' 应已删');
  assert.strictEqual(off.health().lastNoSourceAutoClean.deleted, 4, 'health留痕deleted');

  // 单轮上限：limit=1 只删1条，capped 标记
  await mk('cap1', { error: '找不到源', streamState: ar(3, 'stopped', 60) });
  await mk('cap2', { error: '找不到源', streamState: ar(3, 'stopped', 60) });
  const capped = await off.autoCleanupNoSource({ dryRun: false, now: NOW, limit: 1 });
  assert.strictEqual(capped.deleted, 1, '单轮上限1');
  assert.strictEqual(capped.capped, true, 'capped标记');
  console.log('NO_SOURCE_AUTO_CLEAN_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
