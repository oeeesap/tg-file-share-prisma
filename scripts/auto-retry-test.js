'use strict';
// 出错自动重试反复测试（用户 2026-12-20 定）：
// 突然出错 -> 红色XXX，2分钟后优先重试一次（断点续传）；仍错 -> 直接普通排队
// 待下载（不加长冷却、不多轮优先）；普通排队那次仍错 -> 停红色XXX，不无限循环。
// 硬错误不自动重试；三线 cap 不超；同地址不双下。
const fs = require('fs');
const assert = require('assert');
const http = require('http');
const createOffline = require('../src/offline');
// 本地挂起服务器：领到的任务保持下载中，不秒失败干扰断言
const hang = http.createServer((req, res) => { setTimeout(() => res.end('x'.repeat(100)), 30000); });
let port = 0, seq = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function makeOffline(workerId = 'was', delayMs = 60) {
  const dir = '/tmp/tgfs-auto-retry-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId,
    workerIds: ['was', 'sin', 'vps-us'], autoRetryDelayMs: delayMs,
  });
}
async function mk(off, id, status, worker = 'was', ageMs = 60000, hash = '') {
  const { taskStore } = off._test;
  await taskStore.create({ id, link: 'http://127.0.0.1:' + port + '/' + id + '.mp4', kind: 'http',
    name: id + '.mp4', size: 10000000, hash, status, assignedWorker: worker });
  const t = (await taskStore.list(100)).find(x => x.id === id);
  t.createdAt = new Date(Date.now() - ageMs); t.assignedWorker = worker;
  return t;
}
const row = async (off, id) => (await off._test.taskStore.list(100)).find(t => t.id === id);
function cleanup(off) {
  const { activeTasks, running, activeTaskInfo } = off._test;
  for (const id of [...activeTasks]) {
    const h = running.get(id); if (h && h.kill) try { h.kill(); } catch {}
    if (h && h.destroy) try { h.destroy(); } catch {}
    running.delete(id); activeTasks.delete(id); activeTaskInfo.delete(id);
  }
}

async function round(r) {
  const off = makeOffline('was'); // cap=1
  const T = off._test;
  const uid = 'r' + r + '-';
  // 普通排队任务更老；出错任务随后失败
  await mk(off, uid + 'ordinary', 'queued', 'was', 300000);
  const bad = await mk(off, uid + 'bad', 'downloading', 'was', 200000);
  // 已转存分片记录：重试不能清掉（断点续传）
  bad.mode = 'stream'; bad.uploadedBytes = 8 * 1024 * 1024; bad.chunkCount = 2;
  bad.chunksJson = JSON.stringify([{ size: 4194304 }, { size: 4194304 }]);
  T.activeTasks.add(bad.id); T.activeTaskInfo.set(bad.id, { ...bad });

  // 1) 首次出错 -> failed 红色XXX + priority-wait，2分钟（测试注入60ms）后才提
  await T.failTask(bad, '连接被重置', null);
  let cur = await row(off, bad.id);
  assert.strictEqual(cur.status, 'failed', '首次出错应 failed');
  assert.ok(/XXX/.test(cur.error) && /2分钟后优先自动重试/.test(cur.error), '红色XXX+2分钟文案: ' + cur.error);
  let ar = T.autoRetryOf(cur);
  assert.strictEqual(ar.phase, 'priority-wait');
  assert.ok(ar.retryAt > Date.now(), '未到2分钟不应立刻重试');
  assert.strictEqual(await T.promoteDueAutoRetries(true), 0, '未到点不提');
  assert.strictEqual((await row(off, bad.id)).status, 'failed');
  await sleep(90);
  assert.strictEqual(await T.promoteDueAutoRetries(true), 1, '到点应提为优先排队');
  cur = await row(off, bad.id);
  assert.strictEqual(cur.status, 'queued');
  assert.strictEqual(T.autoRetryOf(cur).phase, 'priority-queued');
  assert.strictEqual(cur.uploadedBytes, 8 * 1024 * 1024, '已转存字节保留');
  assert.strictEqual(cur.chunkCount, 2, '已转存分片数保留');
  assert.ok(JSON.parse(cur.chunksJson).length === 2, '分片记录保留不重下');

  // 2) 调度优先于更老的普通排队，cap=1 只领它
  await T.scheduleQueue();
  assert.ok(T.activeTasks.has(bad.id), '优先重试应先于普通排队被领');
  assert.ok(!T.activeTasks.has(uid + 'ordinary'), '普通排队应等');
  assert.strictEqual(T.activeTasks.size, 1, '华盛顿 cap=1 不超');
  assert.strictEqual(T.autoRetryOf(await row(off, bad.id)).phase, 'priority-active');

  // 3) 优先重试仍出错 -> 直接普通排队，无冷却 retryAt=null
  await T.failTask(await row(off, bad.id), '连接又被重置', null);
  cur = await row(off, bad.id);
  ar = T.autoRetryOf(cur);
  assert.strictEqual(cur.status, 'queued', '优先仍错应直接排队最后面');
  assert.strictEqual(ar.phase, 'normal-queued');
  assert.strictEqual(ar.retryAt, null, '不加长冷却');
  assert.ok(/排队最后面/.test(cur.error), '降队尾文案: ' + cur.error);
  // 普通顺序：更老的 ordinary 先领（release 后调度），bad 跟着排
  await sleep(800);
  assert.ok(T.activeTasks.has(uid + 'ordinary'), '普通排队按顺序先领 ordinary');
  assert.ok(!T.activeTasks.has(bad.id), 'bad 跟着排队');
  // ordinary 完成释放 -> bad 被领为 normal-active
  await T.taskStore.update(uid + 'ordinary', { status: 'done' });
  T.releaseTask(uid + 'ordinary');
  await sleep(800);
  assert.ok(T.activeTasks.has(bad.id), '轮到后 bad 普通排队重试被领');
  assert.strictEqual(T.autoRetryOf(await row(off, bad.id)).phase, 'normal-active');

  // 4) 普通排队那次仍出错 -> 停 failed XXX，promoter 不再循环
  await T.failTask(await row(off, bad.id), '还是连不上', null);
  cur = await row(off, bad.id);
  assert.strictEqual(cur.status, 'failed');
  assert.strictEqual(T.autoRetryOf(cur).phase, 'stopped');
  assert.ok(/XXX/.test(cur.error));
  await sleep(90);
  assert.strictEqual(await T.promoteDueAutoRetries(true), 0, '不再无限循环');
  assert.strictEqual((await row(off, bad.id)).status, 'failed');
  cleanup(off);
}

async function hardAndLegacy() {
  const off = makeOffline('sin'); const T = off._test;
  for (const [id, msg] of [['h-drm', '这个视频带 DRM 版权保护'], ['h-404', 'HTTP 404 Not Found'],
    ['h-invalid', '不认识这个地址'], ['h-gone', '文件不存在']]) {
    const t = await mk(off, id, 'downloading', 'sin');
    await T.failTask(t, msg, null);
    const cur = await row(off, id);
    assert.strictEqual(cur.status, 'failed', id);
    assert.strictEqual(T.autoRetryOf(cur).phase, 'hard', id + ' 硬错误不自动重试');
    assert.ok(/XXX/.test(cur.error), id + ' 红色XXX');
  }
  await sleep(90);
  assert.strictEqual(await T.promoteDueAutoRetries(true), 0, '硬错误到点也不提');
  // 部署前旧 failed：先初始化 2 分钟等待，不立刻冲
  await mk(off, 'legacy1', 'failed', 'sin');
  const leg = await row(off, 'legacy1'); leg.error = '网络超时';
  await T.promoteDueAutoRetries(true);
  let cur = await row(off, 'legacy1');
  assert.strictEqual(cur.status, 'failed', '旧失败先等2分钟');
  assert.strictEqual(T.autoRetryOf(cur).phase, 'priority-wait');
  await sleep(90);
  assert.strictEqual(await T.promoteDueAutoRetries(true), 1, '旧失败到点优先入队');
  assert.strictEqual((await row(off, 'legacy1')).status, 'queued');
  cleanup(off);
  console.log('硬错误不循环 + 旧失败2分钟后优先 通过');
}

async function dedupeCap() {
  // 同地址优先重试行与已在下 keeper 重复：剔除重复、不双下、cap 不超
  const off = makeOffline('was'); const T = off._test;
  const H = 'f'.repeat(40);
  const keeper = await mk(off, 'keep1', 'downloading', 'sin', 300000, H);
  const dup = await mk(off, 'dup1', 'queued', 'was', 200000, H);
  await T.setAutoRetry(dup, { failures: 1, phase: 'priority-queued', queuedAt: Date.now() });
  await mk(off, 'next1', 'queued', 'was', 100000);
  await T.scheduleQueue();
  assert.ok(!(await row(off, 'dup1')), '同地址重复优先行应剔除');
  assert.ok(await row(off, 'keep1'), 'keeper 保留一条');
  assert.ok(T.activeTasks.size <= 1, 'cap 不超');
  cleanup(off);
  console.log('同地址不双下 + cap 通过');
}

async function legacySpaceExit1Rescue() {
  // 2026-12-23 核查：存量空间不足(hard)+aria2退出码1(stopped) 必须自动捞回
  // 普通排队尾只试一次；真硬错误不捞；再失败不循环捞。
  const off = makeOffline('sin'); const T = off._test;
  assert.strictEqual(T.isLegacySpaceOrExit1('下载失败：服务器磁盘空间不足。文件 900MB'), true);
  assert.strictEqual(T.isLegacySpaceOrExit1('下载失败：未知错误（退出码 1）｜ERROR x'), true);
  assert.strictEqual(T.isLegacySpaceOrExit1('下载失败：文件已经存在（退出码 13）'), false, '退出码13不算退出码1');
  assert.strictEqual(T.isLegacySpaceOrExit1('HTTP 404 Not Found'), false);
  const space = await mk(off, 'lg-space', 'failed', 'sin');
  await T.setAutoRetry(space, { failures: 1, phase: 'hard', failedAt: Date.now() - 60000,
    lastError: '下载失败：服务器磁盘空间不足。文件 900MB，下不下' });
  const exit1 = await mk(off, 'lg-exit1', 'failed', 'sin');
  await T.setAutoRetry(exit1, { failures: 3, phase: 'stopped', failedAt: Date.now() - 60000,
    lastError: '下载失败：未知错误（退出码 1）' });
  const drm = await mk(off, 'lg-drm', 'failed', 'sin');
  await T.setAutoRetry(drm, { failures: 1, phase: 'hard', failedAt: Date.now() - 60000,
    lastError: '这个视频带 DRM 版权保护' });
  assert.strictEqual(await T.promoteDueAutoRetries(true), 2, '空间+退出码1各捞回一条');
  for (const id of ['lg-space', 'lg-exit1']) {
    const cur = await row(off, id);
    assert.strictEqual(cur.status, 'queued', id + ' 应重新排队');
    assert.strictEqual(T.autoRetryOf(cur).phase, 'normal-queued', id + ' 普通排队尾');
    assert.ok(T.autoRetryOf(cur).legacyRescueAt, id + ' 带捞回标记');
  }
  assert.strictEqual((await row(off, 'lg-drm')).status, 'failed', 'DRM真硬错误不捞');
  // 捞回后被领(normal-active)再失败 -> 停下，标记保留，promoter 不再捞
  const claimed = await row(off, 'lg-exit1');
  await T.setAutoRetry(claimed, { ...T.autoRetryOf(claimed), phase: 'normal-active' });
  await T.taskStore.update('lg-exit1', { status: 'downloading' });
  await T.failTask(await row(off, 'lg-exit1'), '下载失败：未知错误（退出码 1）｜ERROR dead', null);
  let cur = await row(off, 'lg-exit1');
  assert.strictEqual(cur.status, 'failed');
  assert.strictEqual(T.autoRetryOf(cur).phase, 'stopped');
  assert.ok(T.autoRetryOf(cur).legacyRescueAt, '再失败标记不丢');
  assert.strictEqual(await T.promoteDueAutoRetries(true), 0, '只捞一次不循环');
  assert.strictEqual((await row(off, 'lg-exit1')).status, 'failed');
  cleanup(off);
  console.log('存量空间不足/退出码1自动捞回一次 通过');
}

(async () => {
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  port = hang.address().port;
  // 生产默认必须是 2 分钟
  assert.strictEqual(makeOffline('was', null)._test.AUTO_RETRY_DELAY_MS, 120000, '默认2分钟');
  for (let r = 0; r < 20; r++) await round(r);
  console.log('出错->2分钟优先->仍错普通排队->仍错停XXX 20轮通过');
  await hardAndLegacy();
  await legacySpaceExit1Rescue();
  await dedupeCap();
  // UI 文案接线
  const src = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
  for (const k of ['retryPhase', 'priority-wait', '优先自动重试', '排队最后面', 'XXX 出错'])
    assert.ok(src.includes(k), 'UI 应含 ' + k);
  console.log('AUTO_RETRY_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
