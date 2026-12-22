'use strict';
/** 🎬 影视 VPS 磁力线 vps-film（2026-12-22 用户拍板）：
 * IDX 挡 UDP 磁力 peers=0，磁力/ed2k/torrent 优先 vps-film cap3，
 * 离线回 IDX 三线；http 仍三线+cf；徽章/下拉/流量桶/部署脚本齐。 */
const assert = require('assert');
const fs = require('fs');
const createOffline = require('../src/offline');
const offSrc = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const sh = fs.readFileSync(__dirname + '/../deploy/vps-film-worker.sh', 'utf8');

let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-vpsfilm-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: opts.cfg || {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: opts.workerId || 'was',
    workerIds: opts.workerIds,
  });
}

(async () => {
  // cap3 / health
  const vf = makeOffline({ workerId: 'vps-film', workerIds: ['vps-film'] });
  assert.strictEqual(vf._test.MAX_CONCURRENT, 3, 'vps-film cap3');
  assert.strictEqual(vf.health().workerCaps['vps-film'], 3);
  assert.strictEqual(vf.health().vpsFilmCap, 3);
  assert.strictEqual(vf._test.WORKER_NAMES['vps-film'], '影视VPS线');

  // vps-film 在线：磁力/ed2k/torrent 全优先它（排队也排它）
  const on = makeOffline({ workerIds: ['idx', 'idx-tw', 'idx-fr', 'cf-http', 'vps-film'] });
  // vps 只优先接满 cap3，超额溢出 IDX 三线（62 条堵 vps、IDX 全闲的修复）
  const firstPicks = [];
  for (let i = 0; i < 12; i++) firstPicks.push(await on._test.assignWorker('magnet-bt'));
  assert.deepStrictEqual(firstPicks.slice(0, 3), ['vps-film', 'vps-film', 'vps-film'], '前3优先 vps');
  assert.ok(firstPicks.slice(3).every(w => ['idx', 'idx-tw', 'idx-fr'].includes(w)), '超额溢 IDX: ' + firstPicks);
  // http 不分 vps-film（三线+cf）
  for (let i = 0; i < 8; i++) {
    const w = await on._test.assignWorker('http', 'https://example.com/f' + i + '.mp4');
    assert.ok(['idx', 'idx-tw', 'idx-fr', 'cf-http'].includes(w), 'http 不走 vps-film: ' + w);
  }

  // vps-film 离线：磁力回 IDX 三线均衡
  const off = makeOffline({ workerIds: ['idx', 'idx-tw', 'idx-fr'] });
  const picks = [];
  for (let i = 0; i < 9; i++) {
    const w = await off._test.assignWorker('magnet-bt');
    picks.push(w);
    await off._test.taskStore.create({ id: 'm' + i, link: 'magnet:?xt=urn:btih:' + i,
      kind: 'magnet-bt', name: 'm' + i, size: 100, hash: '', status: 'queued', assignedWorker: w });
  }
  assert.ok(picks.every(w => ['idx', 'idx-tw', 'idx-fr'].includes(w)), '离线回 IDX: ' + picks);
  assert.ok(new Set(picks).size === 3, '三线均衡: ' + picks);

  // 手动选 vps-film：磁力尊重，http 落自动（不塞 http 给磁力线）
  const manual = makeOffline({ cfg: { downloadWorkerRoute: 'vps-film' },
    workerIds: ['idx', 'idx-tw', 'idx-fr', 'cf-http', 'vps-film'] });
  assert.strictEqual(await manual._test.assignWorker('magnet-bt'), 'vps-film');
  assert.ok(['idx', 'idx-tw', 'idx-fr', 'cf-http'].includes(
    await manual._test.assignWorker('http', 'https://example.com/a.mp4')), '手动 vps-film 时 http 落自动');

  // 再平衡：存量磁力排队搬 vps-film，http 不搬，vps 上的磁力不搬走
  const rb = makeOffline({ workerIds: ['idx', 'idx-tw', 'idx-fr', 'vps-film'] });
  const { taskStore, rebalanceQueuedAssignments } = rb._test;
  const mk = async (id, kind, w) => taskStore.create({ id, link: 'x' + id, kind,
    name: id, size: 100, hash: '', status: 'queued', assignedWorker: w });
  await mk('q1', 'magnet-bt', 'idx'); await mk('q2', 'ed2k', 'idx-tw');
  await mk('q3', 'http', 'idx'); await mk('q4', 'magnet-bt', 'vps-film');
  const tasks = await taskStore.list(50);
  await rebalanceQueuedAssignments(tasks, true);
  const byId = Object.fromEntries((await taskStore.list(50)).map(t => [t.id, t.assignedWorker]));
  assert.strictEqual(byId.q1, 'vps-film', '存量磁力搬 vps-film');
  assert.strictEqual(byId.q2, 'vps-film', '存量 ed2k 搬 vps-film');
  assert.notStrictEqual(byId.q3, 'vps-film', 'http 不搬 vps-film');
  assert.strictEqual(byId.q4, 'vps-film', 'vps 磁力不搬走');

  // 再平衡溢出：vps 排队 8 条只留 3，超额 5 搬 IDX；panel 可协调
  const rb2 = makeOffline({ workerId: 'panel', workerIds: ['idx', 'idx-tw', 'idx-fr', 'vps-film'] });
  for (let i = 0; i < 8; i++)
    await rb2._test.taskStore.create({ id: 'v' + i, link: 'magnet:?xt=urn:btih:v' + i,
      kind: 'magnet-bt', name: 'v' + i, size: 100, hash: '', status: 'queued',
      assignedWorker: 'vps-film', createdAt: new Date(Date.now() + i * 1000).toISOString() });
  await rb2._test.rebalanceQueuedAssignments(await rb2._test.taskStore.list(50), true);
  const after = await rb2._test.taskStore.list(50);
  assert.strictEqual(after.filter(t => t.assignedWorker === 'vps-film').length, 3, 'vps 只留 cap3');
  assert.strictEqual(after.filter(t => ['idx', 'idx-tw', 'idx-fr'].includes(t.assignedWorker)).length, 5, '超额5溢 IDX');

  // 接线断言：徽章/下拉/路由/掉线接管/流量桶/部署脚本
  assert.ok(srv.includes('🎬 影视VPS线') && srv.includes('value="vps-film"'), '面板徽章+下拉');
  assert.ok(srv.includes("'vps-film'"), '路由校验认 vps-film');
  assert.ok(offSrc.includes("'vps-film'") && offSrc.includes('影视VPS线'), 'offline 认 vps-film');
  assert.ok(offSrc.includes("'cf-http','vps-film'"), '掉线接管含 vps-film');
  assert.ok(offSrc.includes('id: WORKER_ID, name: WORKER_NAMES[WORKER_ID]'), '流量桶 vps-film/uk-test');
  assert.ok(sh.includes('WORKER_ID=vps-film') && sh.includes('8083')
    && sh.includes('ALLOW_AIVEN_PRODUCTION=1') && sh.includes('systemctl'), '部署脚本 8083/systemd/Aiven');
  console.log('vps-film-line-test PASS');
})().catch(e => { console.error(e); process.exit(1); });
