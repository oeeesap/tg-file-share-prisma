// 跨线去重重要指令测试（用户 2026-12-20 示例）：
// 1线和2线同时拿到同地址，2线立马剔除这个地址，紧接着去领另一个下载任务。
// 场景A：两个同地址 queued + 一个不同地址 queued，调度领取时后到重复行被删、不同地址被领。
// 场景B：两线已同时 downloading 同地址，后到线对账停引擎删行，并立刻领下一个不同地址。
const fs = require('fs'); fs.rmSync('/tmp/tgfs-cross-dedupe-test', { recursive: true, force: true });
const assert = require('assert');
const createOffline = require('../src/offline');
const offline = createOffline({
  DATA_DIR: '/tmp/tgfs-cross-dedupe-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }), workerId: 'sin', // 新加坡 cap=2：剔除后紧接着领下一个
});
const { taskStore, scheduleQueue, reconcileActiveTasks, activeTasks, activeTaskInfo,
  running, dedupeDoneDuplicates, findDuplicateKeeper } = offline._test;

const H = 'b'.repeat(40), H2 = 'c'.repeat(40), H3 = 'd'.repeat(40);
const mag = h => `magnet:?xt=urn:btih:${h}&dn=x.mp4`;
async function mk(id, hash, status, assignedWorker, ageMs, kind = 'magnet-bt') {
  await taskStore.create({ id, link: kind === 'http' ? 'https://127.0.0.1:9/' + id + '.mp4' : mag(hash), kind, name: id + '.mp4',
    size: 100, hash, status, assignedWorker });
  const t = (await taskStore.list(100)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs); // 内存对象引用，直接定先后
  t.assignedWorker = assignedWorker;
  return t;
}
const ids = async () => (await taskStore.list(100)).map(t => t.id);

(async () => {
  // 先跑一次全量去重占住节流窗口，确保场景A走的是领取时判定、不是全量扫描
  await dedupeDoneDuplicates(true);

  // 场景A：1线任务 a1（最早）、2线同地址 a2、不同地址 a3，全 queued
  await mk('a1', H, 'queued', 'was', 300000);
  await mk('a2', H, 'queued', 'sin', 200000);
  await mk('a3', H2, 'queued', 'was', 100000, 'http');
  await scheduleQueue();
  let now = await ids();
  assert.ok(now.includes('a1'), '最早同地址应保留: ' + now);
  assert.ok(!now.includes('a2'), '后到同地址 queued 应在领取时立马剔除: ' + now);
  const a3row = (await taskStore.list(100)).find(t => t.id === 'a3');
  assert.ok(a3row && a3row.status !== 'queued',
    '剔除后应紧接着领不同地址 a3（已出队，引擎在测试环境失败也算领过）: ' + JSON.stringify(a3row));
  assert.ok(activeTasks.has('a1'), 'a1 应已被领');
  console.log('场景A通过：重复queued剔除 + 紧接着领下一个');

  // 清理场景A的假引擎，避免干扰场景B
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
    await taskStore.update(id, { status: 'paused' });
  }

  // 场景B：1线 b1 已 downloading（sin），2线同地址 b2 也已 downloading（was，本机），
  // 不同地址 b3 queued 等着。后到线对账应停引擎删 b2，并立刻领 b3。
  await mk('b1', H3, 'downloading', 'sin', 300000);
  const b2 = await mk('b2', H3, 'downloading', 'was', 200000);
  await mk('b3', 'e'.repeat(40), 'queued', 'was', 100000, 'http');
  let killed = false;
  activeTasks.add('b2');
  activeTaskInfo.set('b2', { ...b2 });
  running.set('b2', { kill: () => { killed = true; } });
  const keeper = await findDuplicateKeeper(b2);
  assert.ok(keeper && keeper.id === 'b1', 'keeper 应为更早的 b1');
  await reconcileActiveTasks();
  now = await ids();
  assert.strictEqual(killed, true, '后到线引擎应被停');
  assert.ok(!now.includes('b2'), '后到同地址 downloading 应删行: ' + now);
  assert.ok(now.includes('b1'), '最早线 b1 应保留');
  // releaseTask 500ms 后调度领下一个
  await new Promise(r => setTimeout(r, 1200));
  const b3row = (await taskStore.list(100)).find(t => t.id === 'b3');
  assert.ok(b3row && b3row.status !== 'queued',
    '剔除后应立刻领不同地址 b3（已出队）: ' + JSON.stringify(b3row) + ' active=' + [...activeTasks]);
  console.log('场景B通过：同时downloading后到线停/删/领下一个');

  // keeper 本人不能被误判：b1 查 keeper 应为 null（b2 已删、也没有更早同地址）
  const b1 = (await taskStore.list(100)).find(t => t.id === 'b1');
  assert.strictEqual(await findDuplicateKeeper(b1), null, 'keeper 本人不应被剔除');

  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
  }
  console.log('CROSS_LINE_DEDUPE_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
