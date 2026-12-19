'use strict';
// 相同地址剔除反复/压力测试（用户 2026-12-20 重要指令：一定要反复测试）
// 覆盖：同地址 2/3/5 条只保留1条、批内相同、与排队/下载/已完成相同、
// 两线同时领取竞态（并发调度）、已同时下载后到线停删领下一个、
// 不同集数/不同hash不误删、相同hash不同tracker/dn仍判同地址、
// 同毫秒创建时间 keeper 判定一致（id 决胜）、随机组压力多轮。
// 纯内存账本，不碰生产、不制造垃圾任务。
const fs = require('fs');
const assert = require('assert');
const createOffline = require('../src/offline');

let seq = 0;
function makeOffline(workerId = 'was') {
  const dir = '/tmp/tgfs-dedupe-stress-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId,
  });
}
const H = c => c.repeat(40);
const mag = (h, dn = 'x.mp4', tr = '') =>
  `magnet:?xt=urn:btih:${h}&dn=${dn}` + (tr ? `&tr=${encodeURIComponent(tr)}` : '');

async function mk(off, id, hash, status, assignedWorker, ageMs, opts = {}) {
  const { taskStore } = off._test;
  await taskStore.create({
    id, link: opts.link || mag(hash, id + '.mp4'), kind: opts.kind || 'magnet-bt',
    name: opts.name || id + '.mp4', size: 100, hash: opts.hash !== undefined ? opts.hash : hash,
    status, assignedWorker,
  });
  const t = (await taskStore.list(500)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs);
  t.assignedWorker = assignedWorker;
  if (opts.workerId) t.workerId = opts.workerId;
  return t;
}
const ids = async off => (await off._test.taskStore.list(500)).map(t => t.id);
const rows = async off => off._test.taskStore.list(500);

// 占满 5 个名额，createTasks 只排队不启动引擎
async function fillSlots(off) {
  const { taskStore, activeTasks } = off._test;
  for (let i = 0; i < 5; i++) {
    await taskStore.create({ id: 'fake' + i, link: 'https://example.com/fake' + i + '.mp4',
      kind: 'http', name: 'fake' + i + '.mp4', size: 100, hash: '', status: 'downloading' });
    activeTasks.add('fake' + i);
  }
}

// ---------- 1. taskKey 等价判定 ----------
async function testKeys() {
  const off = makeOffline();
  const { taskKey, sameTaskKey } = off._test;
  const h = 'abcdef0123456789abcdef0123456789abcdef01';
  // 同 hash 不同 tracker/dn/xl、大小写
  assert.strictEqual(taskKey({ link: mag(h, 'A.mp4', 'udp://t1.example:6969') }),
    taskKey({ link: mag(h.toUpperCase(), 'B.mp4', 'udp://t2.example:1337') }), '同hash不同tracker/dn应同key');
  assert.ok(sameTaskKey({ link: mag(h) + '&xl=123' }, { hash: h }), 'link hash 与 hash 字段应同key');
  // ed2k 同 hash 不同文件名/大小；magnet urn:ed2k 与 ed2k 同 hash
  const eh = '0123456789abcdef0123456789abcdef';
  assert.strictEqual(taskKey({ link: `ed2k://|file|A.mp4|100|${eh}|/` }),
    taskKey({ link: `ed2k://|file|B.mp4|200|${eh.toUpperCase()}|h=ABCDEFGH234567|/` }), 'ed2k同hash应同key');
  assert.strictEqual(taskKey({ link: `magnet:?xt=urn:ed2k:${eh}&dn=A.mp4` }),
    taskKey({ link: `ed2k://|file|A.mp4|100|${eh}|/` }), 'magnet ed2k 与 ed2k 同hash应同key');
  // http 默认端口/fragment/host 大小写等价；不同 query 不同
  assert.strictEqual(taskKey({ link: 'https://EXAMPLE.com:443/a.mp4#frag' }),
    taskKey({ link: 'https://example.com/a.mp4' }), 'http规范化应同key');
  assert.notStrictEqual(taskKey({ link: 'https://example.com/a.mp4?x=1' }),
    taskKey({ link: 'https://example.com/a.mp4?x=2' }), '不同query不应同key');
  // 不同 hash / 不同集不误判
  assert.notStrictEqual(taskKey({ link: mag(H('a'), 'S01E01.mp4') }),
    taskKey({ link: mag(H('b'), 'S01E02.mp4') }), '不同集不同hash不应同key');
  console.log('1 taskKey等价判定通过');
}

// ---------- 2. 批内相同 2/3/5 条只保留1条 + 不同tracker ----------
async function testBatchCounts() {
  for (const n of [2, 3, 5]) {
    const off = makeOffline();
    await fillSlots(off);
    const text = Array.from({ length: n }, (_, i) =>
      mag(H('a'), 'E0' + i + '.mp4', 'udp://tracker' + i + '.example:6969')).join('\n');
    const r = await off.createTasks(text, null, null, {});
    assert.strictEqual(r.summary.duplicate, n - 1, `批内${n}条重复应剔除${n - 1}: ` + JSON.stringify(r.summary));
    assert.strictEqual(r.summary.started + r.summary.queued, 1, `批内${n}条只保留1条`);
    const kept = (await rows(off)).filter(t => t.hash === H('a'));
    assert.strictEqual(kept.length, 1, `账本同hash只剩1行(${n}条)`);
  }
  console.log('2 批内相同2/3/5条只保留1条通过');
}

// ---------- 3. 与排队/下载/已完成相同 ----------
async function testAgainstExisting() {
  for (const status of ['queued', 'downloading', 'done']) {
    const off = makeOffline();
    await fillSlots(off);
    await mk(off, 'old1', H('b'), status, 'sin', 60000);
    if (status === 'done') await off._test.taskStore.update('old1', { shareCode: 'CODEB' });
    // 新扔同 hash、不同 tracker/dn
    const r = await off.createTasks(mag(H('b'), 'new-name.mp4', 'udp://other.example:6969'), null, null, {});
    if (status === 'done') assert.strictEqual(r.summary.alreadyDone, 1, '与已完成相同应alreadyDone');
    else assert.strictEqual(r.summary.duplicate, 1, `与${status}相同应duplicate`);
    const kept = (await rows(off)).filter(t => t.hash === H('b'));
    assert.strictEqual(kept.length, 1, `与${status}相同账本只剩1行`);
    assert.strictEqual(kept[0].id, 'old1', '保留原有那条');
  }
  console.log('3 与排队/下载/已完成相同剔除通过');
}

// ---------- 4. 不同集数/不同hash不误删 ----------
async function testDistinctEpisodes() {
  const off = makeOffline();
  await fillSlots(off);
  const eps = [1, 2, 3, 4, 5].map(i =>
    mag(String(i).repeat(40), `Show.S01E0${i}.1080p.mp4`, 'udp://t.example:6969'));
  const r = await off.createTasks(eps.join('\n'), null, null, {});
  assert.strictEqual(r.summary.duplicate, 0, '不同集不应剔除');
  assert.strictEqual(r.summary.started + r.summary.queued, 5, '5集全入队');
  // 同名不同 hash 也保留
  const r2 = await off.createTasks(mag(H('f'), 'Show.S01E01.1080p.mp4'), null, null, {});
  assert.strictEqual(r2.summary.duplicate, 0, '同名不同hash不误删');
  console.log('4 不同集数/不同hash不误删通过');
}

// ---------- 5. 全量扫描：2/3/5 条混合状态只保留1条，done优先 ----------
async function testScanGroups() {
  for (const n of [2, 3, 5]) {
    const off = makeOffline();
    const statuses = ['downloading', 'queued', 'paused', 'queued', 'downloading'];
    for (let i = 0; i < n; i++)
      await mk(off, 'g' + i, H('c'), statuses[i], i % 2 ? 'sin' : 'vps-us', (n - i) * 60000);
    await mk(off, 'other', H('d'), 'queued', 'sin', 10000); // 不同地址不受影响
    const removed = await off._test.dedupeDoneDuplicates(true);
    assert.strictEqual(removed, n - 1, `扫描${n}条应剔除${n - 1}`);
    const now = await ids(off);
    assert.ok(now.includes('g0'), '保留最早一条 g0: ' + now);
    assert.ok(now.includes('other'), '不同地址保留');
    assert.strictEqual(now.filter(id => id.startsWith('g')).length, 1, '同地址只剩1条');
  }
  // done 优先：done 不是最早也保留 done，排队/下载重复全剔
  const off = makeOffline();
  await mk(off, 'q1', H('e'), 'queued', 'sin', 300000);
  await mk(off, 'd1', H('e'), 'downloading', 'vps-us', 200000);
  await mk(off, 'done1', H('e'), 'done', 'sin', 100000);
  await off._test.dedupeDoneDuplicates(true);
  assert.deepStrictEqual(await ids(off), ['done1'], 'done优先保留、其余剔除');
  console.log('5 全量扫描2/3/5条只保留1条+done优先通过');
}

// ---------- 6. 同毫秒创建时间：keeper 判定一致（id 决胜，不会两边互删） ----------
async function testSameTimestamp() {
  const off = makeOffline();
  const now = Date.now();
  // 故意后插入小 id，插入顺序与 id 顺序相反
  const z = await mk(off, 'zzz', H('a'), 'queued', 'sin', 0);
  const a = await mk(off, 'aaa', H('a'), 'queued', 'vps-us', 0);
  z.createdAt = new Date(now); a.createdAt = new Date(now);
  const keeperOfZ = await off._test.findDuplicateKeeper(z);
  assert.ok(keeperOfZ && keeperOfZ.id === 'aaa', '同毫秒 keeper 应为小 id aaa');
  assert.strictEqual(await off._test.findDuplicateKeeper(a), null, 'aaa 本人是 keeper');
  await off._test.dedupeDoneDuplicates(true);
  assert.deepStrictEqual(await ids(off), ['aaa'], '扫描与领取判定 keeper 一致，只留 aaa');
  console.log('6 同毫秒keeper一致通过');
}

// ---------- 7. 两线同时领取竞态：并发调度只领1条同地址 + 紧接着领不同地址 ----------
async function testConcurrentClaim() {
  for (let round = 0; round < 10; round++) {
    const off = makeOffline('sin'); // 新加坡 cap=2：剔除后紧接着领下一个
    const { scheduleQueue, activeTasks, running, activeTaskInfo } = off._test;
    await off._test.dedupeDoneDuplicates(true); // 占节流，走领取判定
    // 3 条同地址 queued 分属三线 + 1 条不同地址
    await mk(off, 'r1', H('b'), 'queued', 'was', 300000, { kind: 'http', link: 'https://127.0.0.1:9/r1.mp4' });
    await mk(off, 'r2', H('b'), 'queued', 'sin', 200000, { kind: 'http', link: 'https://127.0.0.1:9/r2.mp4' });
    await mk(off, 'r3', H('b'), 'queued', 'vps-us', 100000, { kind: 'http', link: 'https://127.0.0.1:9/r3.mp4' });
    await mk(off, 'next1', H('c'), 'queued', 'was', 50000, { kind: 'http', link: 'https://127.0.0.1:9/next1.mp4' });
    // 三路并发调度模拟三线同瞬间抢领
    await Promise.all([scheduleQueue(), scheduleQueue(), scheduleQueue()]);
    const now = await ids(off);
    const sameLeft = now.filter(id => ['r1', 'r2', 'r3'].includes(id));
    assert.deepStrictEqual(sameLeft, ['r1'], `第${round}轮同地址只保留最早r1: ` + now);
    const nextRow = (await rows(off)).find(t => t.id === 'next1');
    assert.ok(nextRow && nextRow.status !== 'queued', '剔除后紧接着领不同地址 next1');
    for (const id of [...activeTasks]) {
      const hnd = running.get(id); if (hnd && hnd.kill) try { hnd.kill(); } catch {}
      running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
    }
  }
  console.log('7 并发领取竞态10轮通过');
}

// ---------- 8. 已同时下载：后到线停删领下一个；keeper 本机不误杀 ----------
async function testBothDownloading() {
  const off = makeOffline('was');
  const { reconcileActiveTasks, activeTasks, activeTaskInfo, running } = off._test;
  await mk(off, 'w1', H('d'), 'downloading', 'sin', 300000);
  const late = await mk(off, 'w2', H('d'), 'downloading', 'was', 200000);
  await mk(off, 'w3', H('e'), 'queued', 'was', 100000, { kind: 'http', link: 'https://127.0.0.1:9/w3.mp4' });
  let killed = false;
  activeTasks.add('w2'); activeTaskInfo.set('w2', { ...late });
  running.set('w2', { kill: () => { killed = true; } });
  await reconcileActiveTasks();
  assert.strictEqual(killed, true, '后到线引擎应停');
  assert.ok(!(await ids(off)).includes('w2'), '后到重复行删掉');
  assert.ok((await ids(off)).includes('w1'), '最早线保留');
  await new Promise(r => setTimeout(r, 1200)); // releaseTask 500ms 调度
  const w3 = (await rows(off)).find(t => t.id === 'w3');
  assert.ok(w3 && w3.status !== 'queued', '紧接着领下一个不同地址 w3');
  for (const id of [...activeTasks]) {
    const hnd = running.get(id); if (hnd && hnd.kill) try { hnd.kill(); } catch {}
  }
  console.log('8 已同时下载后到线停删领下一个通过');
}

// ---------- 9. 随机压力：多组随机重复/状态/顺序，扫描后每组恰剩1条 ----------
function rng(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; }
async function testRandomStress(rounds = 30) {
  const statuses = ['queued', 'downloading', 'paused', 'uploading'];
  for (let round = 0; round < rounds; round++) {
    const rand = rng(12345 + round * 977);
    const off = makeOffline();
    const groups = 2 + Math.floor(rand() * 4); // 2-5 组
    const expectKeep = new Map();
    for (let g = 0; g < groups; g++) {
      const hash = String(g + 1).repeat(40);
      const n = 1 + Math.floor(rand() * 5); // 每组 1-5 条
      const hasDone = rand() < 0.3;
      let earliest = null, earliestAge = -1, doneId = null;
      for (let i = 0; i < n; i++) {
        const id = `s${round}g${g}i${i}`;
        const age = Math.floor(rand() * 600000) + i; // i 防同毫秒
        const status = hasDone && i === n - 1 ? 'done' : statuses[Math.floor(rand() * statuses.length)];
        await mk(off, id, hash, status, ['was', 'sin', 'vps-us'][Math.floor(rand() * 3)], age);
        if (status === 'done') doneId = id;
        if (age > earliestAge) { earliestAge = age; earliest = id; }
      }
      expectKeep.set(hash, doneId || earliest);
    }
    await off._test.dedupeDoneDuplicates(true);
    const left = await rows(off);
    for (const [hash, keepId] of expectKeep) {
      const same = left.filter(t => t.hash === hash);
      assert.strictEqual(same.length, 1, `第${round}轮 hash ${hash[0]} 应只剩1条，剩 ${same.map(t => t.id)}`);
      assert.strictEqual(same[0].id, keepId, `第${round}轮应保留 ${keepId}，实际 ${same[0].id}`);
    }
    assert.strictEqual(left.length, groups, `第${round}轮总行数应=${groups}`);
  }
  console.log(`9 随机压力${rounds}轮通过`);
}

(async () => {
  await testKeys();
  await testBatchCounts();
  await testAgainstExisting();
  await testDistinctEpisodes();
  await testScanGroups();
  await testSameTimestamp();
  await testConcurrentClaim();
  await testBothDownloading();
  await testRandomStress(30);
  console.log('DEDUPE_STRESS_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
