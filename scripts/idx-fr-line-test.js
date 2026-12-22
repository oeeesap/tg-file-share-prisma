'use strict';
/** idx-fr 下载线（2026-12-21）：cap3、自动分流含 idx-fr 且不再分 was/vps-us、
 * 手动可选、法国旗图片徽章（只是标记，出口未实测）、找源轮换/再平衡含它。 */
const assert = require('assert');
const fs = require('fs');
const createOffline = require('../src/offline');
const offSrc = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const sh = fs.readFileSync(__dirname + '/../deploy/idx-download-worker.sh', 'utf8');

let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-idxfr-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: opts.cfg || {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: opts.workerId || 'was',
    workerIds: opts.workerIds || ['idx', 'idx-tw', 'idx-fr'],
  });
}
const dist = picks => picks.reduce((m, w) => (m[w] = (m[w] || 0) + 1, m), {});

(async () => {
  // cap / health
  const fr = makeOffline({ workerId: 'idx-fr' });
  assert.strictEqual(fr._test.MAX_CONCURRENT, 3, 'idx-fr cap3');
  assert.deepStrictEqual(fr.health().autoWorkers, ['idx', 'idx-tw', 'idx-fr']);
  assert.strictEqual(fr.health().totalCap, 9, '自动三线 cap 共9');
  assert.strictEqual(fr.health().workerCaps['idx-fr'], 3);

  // 自动分流：12 个分到三线含 idx-fr，绝不分 sin/was/vps-us（注入里混入也过滤）
  for (const kind of ['magnet-bt', 'ed2k']) {
    const off = makeOffline({ workerIds: ['was', 'vps-us', 'sin', 'idx', 'idx-tw', 'idx-fr'] });
    const picks = [];
    for (let i = 0; i < 12; i++) {
      const w = await off._test.assignWorker(kind);
      picks.push(w);
      await off._test.taskStore.create({ id: kind + i, link: 'https://example.com/' + kind + i,
        kind, name: kind + i, size: 100, hash: '', status: 'queued', assignedWorker: w });
    }
    const d = dist(picks);
    assert.ok(d['idx-fr'] >= 2, kind + ' 自动分流应分到 idx-fr: ' + JSON.stringify(d));
    assert.ok(!d.was && !d['vps-us'] && !d.sin, kind + ' 自动分流不分 sin/was/vps-us: ' + JSON.stringify(d));
    assert.ok(d.idx && d['idx-tw'], kind + ' 三线都分到: ' + JSON.stringify(d));
  }

  // 全离线也不回 was/vps-us
  const offNone = makeOffline({ workerIds: [] });
  const pickNone = await offNone._test.assignWorker('magnet-bt');
  assert.ok(['idx', 'idx-tw', 'idx-fr'].includes(pickNone), '全离线排候选线: ' + pickNone);

  // 手动选 idx-fr / 历史线仍尊重
  for (const route of ['idx-fr', 'was', 'vps-us']) {
    const m = makeOffline({ cfg: { downloadWorkerRoute: route } });
    assert.strictEqual(await m._test.assignWorker('magnet-bt'), route, '手动选线 ' + route);
  }

  // 旧配置手动选 sin（实例已删）：不再分配新任务，落自动三线
  const mSin = makeOffline({ cfg: { downloadWorkerRoute: 'sin' } });
  assert.ok(['idx', 'idx-tw', 'idx-fr'].includes(await mSin._test.assignWorker('magnet-bt')), '手动 sin 落自动三线');

  // 再平衡：堆在 was/vps-us 的排队搬到自动候选线（含 idx-fr）
  const off = makeOffline();
  const { taskStore, rebalanceQueuedAssignments } = off._test;
  for (let i = 0; i < 8; i++) {
    await taskStore.create({ id: 'r' + i, link: 'https://example.com/r' + i, kind: 'http',
      name: 'r' + i, size: 100, hash: '', status: 'queued', assignedWorker: i % 2 ? 'vps-us' : 'was' });
    const t = (await taskStore.list(100)).find(x => x.id === 'r' + i);
    t.createdAt = new Date(Date.now() - (8 - i) * 60000);
  }
  const moved = await rebalanceQueuedAssignments(await taskStore.list(100), true);
  assert.strictEqual(moved, 8, '退役线排队全搬走');
  const d2 = dist((await taskStore.list(100)).map(t => t.assignedWorker));
  assert.ok(!d2.was && !d2['vps-us'] && d2['idx-fr'] >= 1, '再平衡后含 idx-fr: ' + JSON.stringify(d2));

  // 接线断言
  assert.ok(offSrc.includes("'idx-fr': 3"), 'idx-fr cap3 接线');
  assert.ok(offSrc.includes("AUTO_WORKERS = ['idx', 'idx-tw', 'idx-fr']"), '自动候选三线含 idx-fr、不含已删 sin');
  assert.ok(srv.includes('workerbadge sin') && srv.includes('新加坡线下'), 'sin 历史徽章保留');
  assert.ok(!srv.includes('value="sin"'), '手动下拉不再选 sin');
  assert.ok(offSrc.includes("IN ('sin','idx','idx-tw','idx-fr','vps-us','cf-http','vps-film')"), 'idx-fr 掉线换线接管');
  assert.ok(srv.includes('value="idx-fr"') && srv.includes('idx路线-fr'), 'selector idx路线-fr');
  assert.ok(srv.includes('flagcdn.com/w40/fr.png') && srv.includes('workerbadge idxfr'), '法国旗图片徽章');
  assert.ok(srv.includes("'idx-fr'"), '任务接口/路由认 idx-fr');
  assert.ok(sh.includes('WORKER_ID=idx-fr'), '部署脚本 idx-fr 用法');
  console.log('IDX_FR_LINE_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
