'use strict';
// 补分片单 owner 反复测试（用户 2026-12-20 重要指令）：
// 一条线补了，不能同样2条线去补同一分片；已补好的识别跳过不重复补；
// 失败后才可另一线顺序接管，不并行。覆盖锁/镜像合并/缺口补片/海报单飞。
const fs = require('fs');
const crypto = require('crypto');
const assert = require('assert');
const { createShardLock, singleFlight } = require('../src/shard-lock');
const { mergeMirrorChunks, needsMirror } = require('../src/dual');
const createOffline = require('../src/offline');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let seq = 0;
function makeOffline(workerId, sendChunk) {
  const dir = '/tmp/tgfs-shard-lock-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 100,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: sendChunk, notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId,
  });
}

async function testLockBasics() {
  const a = createShardLock({ getPrisma: () => null, ownerId: 'was' });
  const b = createShardLock({ getPrisma: () => null, ownerId: 'sin' });
  // 并发抢同一片：只一个 owner
  const [ra, rb] = await Promise.all([a.claim('mirror:x:1', 5000), b.claim('mirror:x:1', 5000)]);
  assert.strictEqual([ra, rb].filter(Boolean).length, 1, '并发抢锁只一个成功');
  const winner = ra ? a : b, loser = ra ? b : a;
  assert.strictEqual(await loser.claim('mirror:x:1', 5000), false, '另一线不得同时补');
  assert.strictEqual(await winner.claim('mirror:x:1', 5000), false, '同 owner 第二执行也不得并行补');
  assert.strictEqual(await winner.renew('mirror:x:1', 5000), true, 'owner 可续租');
  assert.strictEqual(await loser.renew('mirror:x:1', 5000), false, '非 owner 不能续租');
  await winner.release('mirror:x:1');
  assert.strictEqual(await loser.claim('mirror:x:1', 5000), true, '释放后另一线顺序接管');
  await loser.release('mirror:x:1');
  // 过期接管：owner 崩了不释放，TTL 后另一线可补
  assert.strictEqual(await a.claim('mirror:x:2', 60), true);
  assert.strictEqual(await b.claim('mirror:x:2', 5000), false);
  await sleep(90);
  assert.strictEqual(await b.claim('mirror:x:2', 5000), true, '过期后接管');
  await b.release('mirror:x:2');
  console.log('1 锁并发/续租/释放/过期接管通过');
}

async function testWithLockOnceAndTakeover() {
  for (let round = 0; round < 20; round++) {
    const a = createShardLock({ getPrisma: () => null, ownerId: 'was' });
    const b = createShardLock({ getPrisma: () => null, ownerId: 'sin' });
    const doneShards = new Set();
    let executions = 0;
    const repair = async who => {
      // 已补好的识别跳过
      if (doneShards.has('shard-7')) return 'already';
      const r = await who.withLock('repair:file:7', 5000, async () => {
        if (doneShards.has('shard-7')) return 'already-in-lock';
        executions++;
        await sleep(10);
        doneShards.add('shard-7');
        return 'repaired';
      });
      return r.skipped ? 'skipped' : r.result;
    };
    const results = await Promise.all([repair(a), repair(b), repair(a), repair(b)]);
    assert.strictEqual(executions, 1, `第${round}轮并发补同一片只执行一次: ${results}`);
    // 补完后再来：识别已补跳过，不重复执行
    assert.strictEqual(await repair(b), 'already');
    assert.strictEqual(executions, 1);
  }
  // 失败接管：第一线补失败释放锁，第二线顺序补，已补的不重补
  const a = createShardLock({ getPrisma: () => null, ownerId: 'was' });
  const b = createShardLock({ getPrisma: () => null, ownerId: 'sin' });
  const doneShards = new Set(['shard-1']); // shard-1 已补好
  let attempts = 0;
  const tryRepair = who => who.withLock('repair:file:2', 5000, async () => {
    attempts++;
    if (attempts === 1) throw new Error('电报限流');
    for (const s of ['shard-1', 'shard-2']) if (!doneShards.has(s)) doneShards.add(s);
    return [...doneShards];
  });
  await assert.rejects(tryRepair(a), /电报限流/);
  const r2 = await tryRepair(b);
  assert.strictEqual(r2.skipped, false, '失败后另一线可接管');
  assert.deepStrictEqual(r2.result.sort(), ['shard-1', 'shard-2']);
  console.log('2 withLock并发只补一次20轮+失败顺序接管通过');
}

function testMergeMirror() {
  const local = [
    { chatId: '-100', messageId: 1, backup: { chatId: '-200', messageId: 11 } }, // 本线刚补
    { chatId: '-100', messageId: 2 }, // 本线没补
    { chatId: '-100', messageId: 3, backup: { chatId: '-200', messageId: 13 } },
  ];
  const fresh = [
    { chatId: '-100', messageId: 1 },
    { chatId: '-100', messageId: 2, backup: { chatId: '-200', messageId: 22 } }, // 另一线已补
    { chatId: '-100', messageId: 3, backup: { chatId: '-200', messageId: 33 } }, // 两边都补，保留库里
  ];
  const merged = mergeMirrorChunks(local, fresh);
  assert.strictEqual(merged[0].backup.messageId, 11, '本线新补的写入');
  assert.strictEqual(merged[1].backup.messageId, 22, '另一线已补的识别保留不冲掉');
  assert.strictEqual(merged[2].backup.messageId, 33, '已落库的优先');
  assert.ok(merged.every(c => !needsMirror(c, '-200')), '合并后全部已镜像');
  console.log('3 镜像合并已补识别通过');
}

async function testSingleFlight() {
  const map = new Map();
  let calls = 0;
  const fn = async () => { calls++; await sleep(20); return 'rec'; };
  const [r1, r2, r3] = await Promise.all([
    singleFlight(map, 'poster1', fn), singleFlight(map, 'poster1', fn), singleFlight(map, 'poster1', fn)]);
  assert.strictEqual(calls, 1, '同一海报并发只上传一次');
  assert.deepStrictEqual([r1, r2, r3], ['rec', 'rec', 'rec']);
  // 失败后可重试接管
  let failCalls = 0;
  const flaky = async () => { failCalls++; if (failCalls === 1) throw new Error('限流'); return 'ok'; };
  await assert.rejects(singleFlight(map, 'poster2', flaky), /限流/);
  assert.strictEqual(await singleFlight(map, 'poster2', flaky), 'ok', '失败后顺序重试');
  console.log('4 海报单飞通过');
}

// 缺口补片：文件 250B，CHUNK=100，片 [0,100)[100,200)[200,250)，记录丢中间片
function gapSetup(off, taskId) {
  const seg = i => Buffer.alloc(i === 2 ? 50 : 100, i + 1);
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const chunks = [0, 2].map(i => ({ fileId: 'f' + i, chatId: '-100', messageId: i + 1,
    size: seg(i).length, sha256: sha(seg(i)) }));
  return { seg, chunks };
}

async function testRepairGapConcurrent() {
  for (let round = 0; round < 5; round++) {
    let uploads = 0;
    const sendChunk = async () => { uploads++; await sleep(30);
      return { fileId: 'new' + uploads, chatId: '-100', messageId: 100 + uploads }; };
    const off = makeOffline('was', sendChunk);
    const { ChunkUploader, repairGap, taskStore } = off._test;
    const taskId = 'gap-task-' + round;
    await taskStore.create({ id: taskId, link: 'https://example.com/x.mp4', kind: 'http',
      name: 'x.mp4', size: 250, hash: '', status: 'downloading', assignedWorker: 'was' });
    const { seg, chunks } = gapSetup(off, taskId);
    const mkUploader = () => {
      const up = new ChunkUploader({ id: taskId }, 'x.mp4', 250,
        { chunks: JSON.parse(JSON.stringify(chunks)), uploaded: 250 });
      up.gapUnknown = true;
      return up;
    };
    const upA = mkUploader(), upB = mkUploader();
    // 两线同时补同一缺口：只上传一次，另一线等待后识别已补跳过
    await Promise.all([
      repairGap(upA, async i => seg(i), { lockPollMs: 20, lockWaitMs: 5000 }),
      repairGap(upB, async i => seg(i), { lockPollMs: 20, lockWaitMs: 5000 }),
    ]);
    assert.strictEqual(uploads, 1, `第${round}轮同一缺口只补一次，实际上传${uploads}`);
    assert.strictEqual(upA.chunks.length, 3);
    assert.strictEqual(upB.chunks.length, 3, '等待线采用已补记录');
    // 再补一次：已完整，识别跳过不上传
    await repairGap(upB, async i => seg(i), { lockPollMs: 20 });
    assert.strictEqual(uploads, 1, '已补好不重复补');
  }
  console.log('5 缺口补片并发只补一次5轮通过');
}

async function testRepairGapFailureTakeover() {
  let uploads = 0;
  const sendChunk = async () => { uploads++; return { fileId: 'n' + uploads, chatId: '-100', messageId: 200 + uploads }; };
  const off = makeOffline('sin', sendChunk);
  const { ChunkUploader, repairGap, taskStore } = off._test;
  await taskStore.create({ id: 'gap-fail', link: 'https://example.com/y.mp4', kind: 'http',
    name: 'y.mp4', size: 250, hash: '', status: 'downloading', assignedWorker: 'sin' });
  const { seg, chunks } = gapSetup(off, 'gap-fail');
  const up1 = new ChunkUploader({ id: 'gap-fail' }, 'y.mp4', 250,
    { chunks: JSON.parse(JSON.stringify(chunks)), uploaded: 250 });
  up1.gapUnknown = true;
  // 第一线找源失败：锁释放，不上传
  await assert.rejects(repairGap(up1, async () => { throw new Error('找源失败'); },
    { lockPollMs: 20 }), /找源失败/);
  assert.strictEqual(uploads, 0);
  // 第二线顺序接管补成功，只上传缺的那一片
  const up2 = new ChunkUploader({ id: 'gap-fail' }, 'y.mp4', 250,
    { chunks: JSON.parse(JSON.stringify(chunks)), uploaded: 250 });
  up2.gapUnknown = true;
  await repairGap(up2, async i => seg(i), { lockPollMs: 20 });
  assert.strictEqual(uploads, 1, '接管只补缺片');
  assert.strictEqual(up2.chunks.length, 3);
  console.log('6 缺口补片失败顺序接管通过');
}

(async () => {
  await testLockBasics();
  await testWithLockOnceAndTakeover();
  testMergeMirror();
  await testSingleFlight();
  await testRepairGapConcurrent();
  await testRepairGapFailureTakeover();
  console.log('SHARD_LOCK_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

// 影子账本 owner_id 列切生产自愈：claim 前必须先补 owner 列（2026-12-22）
async function testOwnerColumnSelfHeal() {
  const sqls = [];
  const fakePrisma = {
    $executeRawUnsafe: async sql => { sqls.push(sql); return 0; },
    $queryRawUnsafe: async (sql, key, owner) => { sqls.push(sql); return [{ owner }]; },
  };
  const lock = createShardLock({ getPrisma: () => fakePrisma, ownerId: 'idx' });
  assert.strictEqual(await lock.claim('paused-auto-queue', 120000), true);
  const joined = sqls.join('\n');
  assert.ok(/ADD COLUMN IF NOT EXISTS owner/.test(joined), '补 owner 列');
  assert.ok(/owner_id DROP NOT NULL/.test(joined), 'owner_id 去 NOT NULL');
  assert.ok(joined.indexOf('ADD COLUMN') < joined.indexOf('INSERT INTO shard_locks'),
    '先补列再抢锁');
  console.log('owner 列自愈通过');
}
testOwnerColumnSelfHeal().catch(e => { console.error(e); process.exit(1); });
