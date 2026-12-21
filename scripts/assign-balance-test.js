'use strict';
// 批量分配均衡反复测试（用户 2026-12-20 重要分配规则）：
// 同时扔10个地址不能只有一条线排队，自动三线（idx/idx-tw/idx-fr）分配排队；
// sin/was 已删、vps-us 停用，自动分流不再分给它们（2026-12-21）。
// 考虑现有负载/离线线/电驴偏好；手动选线仍尊重；已堆一条线的排队再平衡；
// 重复剔除后补领下一个。纯内存账本，不碰生产。
const fs = require('fs');
const assert = require('assert');
const createOffline = require('../src/offline');

let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-assign-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: opts.cfg || {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: 'was',
    workerIds: opts.workerIds || ['sin', 'idx', 'idx-tw', 'idx-fr'],
  });
}
const mag = n => `magnet:?xt=urn:btih:${String(n).padStart(2, '0').repeat(20)}&dn=m${n}.mp4`;
const ed = n => `ed2k://|file|E${n}.mp4|${1000 + n}|${String(n).padStart(2, '0').repeat(16)}|/`;
async function fillSlots(off) {
  const { taskStore, activeTasks } = off._test;
  for (let i = 0; i < 5; i++) {
    await taskStore.create({ id: 'fake' + i, link: 'https://example.com/fake' + i + '.mp4',
      kind: 'http', name: 'fake' + i + '.mp4', size: 100, hash: '', status: 'downloading',
      assignedWorker: 'was' });
    activeTasks.add('fake' + i);
  }
}
const dist = tasks => tasks.reduce((m, t) => (m[t.assignedWorker] = (m[t.assignedWorker] || 0) + 1, m), {});

async function testBatch10() {
  for (let round = 0; round < 10; round++) {
    const off = makeOffline();
    await fillSlots(off); // 名额占满只排队，看分配分布
    // fake 5 个算 was 现有负载，先清掉影响：用新实例无 fake 时 createTasks 会真领
    const text = Array.from({ length: 10 }, (_, i) => mag(i + 1)).join('\n');
    const r = await off.createTasks(text, null, null, {});
    assert.strictEqual(r.summary.started + r.summary.queued, 10);
    const tasks = (await off._test.taskStore.list(100)).filter(t => /^m\d+\.mp4$/.test(t.name));
    assert.strictEqual(tasks.length, 10);
    const d = dist(tasks);
    assert.ok(d.idx && d['idx-tw'] && d['idx-fr'],
      `第${round}轮自动三线都要分到: ${JSON.stringify(d)}`);
    assert.ok(!d.was && !d['vps-us'] && !d.sin, `第${round}轮不分 sin/was/vps-us: ${JSON.stringify(d)}`);
  }
  console.log('1 批量10个自动三线分配（考虑现有负载）10轮通过');
}

async function testAssignPure10() {
  // 无现有负载：连续 assign 10 次（每建一个后续看得到前一个）应 4/3/3
  for (const [kind, expect] of [['magnet-bt', { idx: 4, 'idx-tw': 3, 'idx-fr': 3 }],
                                ['ed2k', { idx: 4, 'idx-tw': 3, 'idx-fr': 3 }]]) {
    const off = makeOffline();
    const picks = [];
    for (let i = 0; i < 10; i++) {
      const w = await off._test.assignWorker(kind);
      picks.push(w);
      // 模拟任务落库（queued），后续分配看得到
      await off._test.taskStore.create({ id: kind + i, link: mag(i + 1), kind,
        name: 't' + i + '.mp4', size: 100, hash: '', status: 'queued', assignedWorker: w });
    }
    assert.deepStrictEqual(dist(picks.map(w => ({ assignedWorker: w }))), expect,
      `${kind} 10个三线均衡: ${picks.join(',')}`);
  }
  console.log('2 无负载10个三线均衡通过');
}

async function testOfflineAndManual() {
  // 只有 idx/idx-fr 在线：只分这两条，was/vps-us 不自动分配
  const off = makeOffline({ workerIds: ['was', 'vps-us', 'idx', 'idx-fr'] });
  const picks = [];
  for (let i = 0; i < 10; i++) {
    const w = await off._test.assignWorker('magnet-bt');
    picks.push(w);
    await off._test.taskStore.create({ id: 'o' + i, link: mag(i + 1), kind: 'magnet-bt',
      name: 'o' + i + '.mp4', size: 100, hash: '', status: 'queued', assignedWorker: w });
  }
  assert.ok(!picks.includes('sin') && !picks.includes('was') && !picks.includes('vps-us'), '离线/退役线不分配');
  assert.deepStrictEqual(dist(picks.map(w => ({ assignedWorker: w }))), { idx: 5, 'idx-fr': 5 });
  // 手动选线尊重：选 was 全给 was；sin 已删，旧配置选 sin 落自动三线
  const mSin = makeOffline({ cfg: { downloadWorkerRoute: 'sin' } });
  assert.ok(['idx', 'idx-tw', 'idx-fr'].includes(await mSin._test.assignWorker('magnet-bt')), '手动 sin 落自动');
  for (const route of ['was', 'vps-us', 'idx-fr']) {
    const m = makeOffline({ cfg: { downloadWorkerRoute: route } });
    for (let i = 0; i < 3; i++)
      assert.strictEqual(await m._test.assignWorker('magnet-bt'), route, '手动选线尊重 ' + route);
  }
  console.log('3 离线线不分配+手动选线尊重通过');
}

async function testRebalancePiled() {
  const off = makeOffline();
  const { taskStore, rebalanceQueuedAssignments } = off._test;
  // 9 个 queued 全堆 was（旧分配遗留）
  for (let i = 0; i < 9; i++) {
    await taskStore.create({ id: 'p' + i, link: mag(i + 1), kind: 'magnet-bt',
      name: 'p' + i + '.mp4', size: 100, hash: '', status: 'queued', assignedWorker: 'was' });
    const t = (await taskStore.list(100)).find(x => x.id === 'p' + i);
    t.createdAt = new Date(Date.now() - (9 - i) * 60000);
  }
  const moved = await rebalanceQueuedAssignments(await taskStore.list(100), true);
  assert.strictEqual(moved, 9, '退役线 was 排队全搬到自动候选线');
  const d = dist(await taskStore.list(100));
  assert.ok(!d.was && !d['vps-us'] && !d.sin && d.idx && d['idx-tw'] && d['idx-fr'],
    '再平衡后三线均衡: ' + JSON.stringify(d));
  // 已均衡再跑不搬
  assert.strictEqual(await rebalanceQueuedAssignments(await taskStore.list(100), true), 0);
  console.log('4 已堆退役线排队再平衡到自动三线通过');
}

async function testDedupeThenClaimNext() {
  // 三线同时领 + 重复剔除后补领：同地址3条分三线 + 不同地址，调度后只剩1条同地址
  const off = makeOffline();
  const { taskStore, scheduleQueue, activeTasks, running, activeTaskInfo } = off._test;
  await off._test.dedupeDoneDuplicates(true);
  const H = 'b'.repeat(40);
  const mk = async (id, hash, worker, age) => {
    await taskStore.create({ id, link: 'https://127.0.0.1:9/' + id + '.mp4', kind: 'http',
      name: id + '.mp4', size: 100, hash, status: 'queued', assignedWorker: worker });
    const t = (await taskStore.list(100)).find(x => x.id === id);
    t.createdAt = new Date(Date.now() - age); t.assignedWorker = worker;
  };
  await mk('d1', H, 'was', 300000);
  await mk('d2', H, 'sin', 200000);
  await mk('d3', H, 'vps-us', 100000);
  await mk('next', 'c'.repeat(40), 'sin', 50000);
  await Promise.all([scheduleQueue(), scheduleQueue(), scheduleQueue()]);
  const ids = (await taskStore.list(100)).map(t => t.id);
  assert.deepStrictEqual(ids.filter(id => ['d1', 'd2', 'd3'].includes(id)), ['d1'],
    '同地址只保留1条（cap满也立马剔除排队重复）: ' + ids);
  // 华盛顿 cap=1，d1 占名额时 next 排队；d1 完成释放后立刻补领 next
  assert.strictEqual(activeTasks.size, 1, '华盛顿同时只下1个');
  await taskStore.update('d1', { status: 'done' });
  off._test.releaseTask('d1');
  await new Promise(r => setTimeout(r, 1200));
  const next = (await taskStore.list(100)).find(t => t.id === 'next');
  assert.ok(next && next.status !== 'queued', '重复剔除+完成释放后补领不同地址');
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
  }
  console.log('5 三线同时领+重复剔除补领通过');
}

(async () => {
  await testBatch10();
  await testAssignPure10();
  await testOfflineAndManual();
  await testRebalancePiled();
  await testDedupeThenClaimNext();
  console.log('ASSIGN_BALANCE_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
