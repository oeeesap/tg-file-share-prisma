'use strict';
/** vela-hk 香港下载线（2026-12-26 LightVela，用户批准正式线）：cap3、
 * 自动分流含 vela-hk、手动可选、香港旗图片徽章、掉线换线接管。 */
const assert = require('assert');
const fs = require('fs');
const createOffline = require('../src/offline');
const offSrc = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const traffic = fs.readFileSync(__dirname + '/../src/traffic.js', 'utf8');
const sh = fs.readFileSync(__dirname + '/../deploy/vela-download-worker.sh', 'utf8');

let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-velahk-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: opts.cfg || {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: opts.workerId || 'was',
    workerIds: opts.workerIds || ['idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-us'],
  });
}
const dist = picks => picks.reduce((m, w) => (m[w] = (m[w] || 0) + 1, m), {});

(async () => {
  const hk = makeOffline({ workerId: 'vela-hk' });
  assert.strictEqual(hk._test.MAX_CONCURRENT, 3, 'vela-hk cap3');
  assert.deepStrictEqual(hk.health().autoWorkers, ['idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-us']);
  assert.strictEqual(hk.health().totalCap, 20, '自动线 cap 共20（旧金山1+影视3+IDX9+香港3+美国2+cf2）');
  assert.strictEqual(hk.health().workerCaps['vela-hk'], 3);
  assert.strictEqual(hk.health().velaWorker, 'vela-hk');
  assert.strictEqual(hk.health().velaCap, 3);
  assert.strictEqual(hk.health().velaLastSeenAgoS, null, '无心跳 velaLastSeenAgoS 为 null');
  await hk._test.assignWorker('http', 'https://example.com/hb');
  assert.ok(Number.isFinite(hk.health().velaLastSeenAgoS) && hk.health().velaLastSeenAgoS >= 0,
    '有心跳后 velaLastSeenAgoS 为秒数: ' + hk.health().velaLastSeenAgoS);

  // 自动分流：15 个分到各线含 vela-hk，绝不分 sin/was
  for (const kind of ['magnet-bt', 'ed2k', 'http']) {
    const off = makeOffline({ workerIds: ['was', 'sin', 'idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-us'] });
    const picks = [];
    for (let i = 0; i < 15; i++) {
      const w = await off._test.assignWorker(kind, 'https://example.com/' + i);
      picks.push(w);
      await off._test.taskStore.create({ id: kind + i, link: 'https://example.com/' + kind + i,
        kind, name: kind + i, size: 100, hash: '', status: 'queued', assignedWorker: w });
    }
    const d = dist(picks);
    assert.ok(d['vela-hk'] >= 2, kind + ' 自动分流应分到 vela-hk: ' + JSON.stringify(d));
    assert.ok(!d.was && !d.sin, kind + ' 自动分流不分 sin/was: ' + JSON.stringify(d));
  }

  // 全离线也排候选线
  const pickNone = await makeOffline({ workerIds: [] })._test.assignWorker('magnet-bt');
  assert.ok(['idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-us'].includes(pickNone), '全离线排候选线: ' + pickNone);

  // 手动选 vela-hk 绝对尊重
  const m = makeOffline({ cfg: { downloadWorkerRoute: 'vela-hk' } });
  assert.strictEqual(await m._test.assignWorker('magnet-bt'), 'vela-hk', '手动选线 vela-hk');

  // 接线断言
  assert.ok(offSrc.includes("'vela-hk': 3"), 'vela-hk cap3 接线');
  assert.ok(offSrc.includes("'vela-hk': '香港线'"), 'WORKER_NAMES 香港线');
  assert.ok(offSrc.includes("AUTO_WORKERS = ['idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-us']"), '自动候选含 vela-hk');
  assert.ok(offSrc.includes("IN ('sin','idx','idx-tw','idx-fr','vela-hk','vps-us','cf-http','vps-film','uk-test')"), 'vela-hk 掉线换线接管');
  assert.ok(srv.includes('value="vela-hk"') && srv.includes('香港线'), 'selector 香港线');
  assert.ok(srv.includes('flagcdn.com/w40/hk.png') && srv.includes('workerbadge velahk'), '香港旗图片徽章');
  assert.ok(traffic.includes("'vela-hk'"), '流量统计含 vela-hk');
  assert.ok(sh.includes('WORKER_ID=vela-hk') && sh.includes('/root/vela-data'), '部署脚本 vela-hk + /root 数据目录');
  assert.ok(sh.includes('unset TRANSCODE_WORKER'), '部署脚本不转码');
  assert.ok(offSrc.includes('velaLastSeenAgoS') && offSrc.includes('workerFresh(VELA_HK)'), 'health 香港线心跳接线');
  console.log('VELA_HK_LINE_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
