'use strict';
/** 旧金山正常下载线 uk-test（2026-12-22 用户拍板由 sfo 测试实例转正）：
 * cap1、P2P 优先旧金山→影视VPS→IDX，http/视频不分旧金山；
 * 存量 P2P 排队先搬旧金山 cap1，超额溢出；面板徽章/下拉/路由齐。 */
const assert = require('assert');
const fs = require('fs');
const createOffline = require('../src/offline');
const offSrc = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
let seq = 0;
function makeOffline(opts = {}) {
  const dir = '/tmp/tgfs-uksfo-test-' + (seq++);
  fs.rmSync(dir, { recursive: true, force: true });
  return createOffline({
    DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: opts.cfg || {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }), workerId: opts.workerId || 'was',
    workerIds: opts.workerIds, ukSfoCapped: opts.ukSfoCapped,
    getTrafficTodayTotal: opts.getTrafficTodayTotal,
  });
}
(async () => {
  const uk = makeOffline({ workerId: 'uk-test', workerIds: ['uk-test'] });
  assert.strictEqual(uk._test.MAX_CONCURRENT, 1, '旧金山 cap1');
  assert.strictEqual(uk.health().workerCaps['uk-test'], 1);
  assert.strictEqual(uk.health().ukSfoCap, 1);
  assert.strictEqual(uk._test.WORKER_NAMES['uk-test'], '旧金山线');

  const on = makeOffline({ workerIds: ['idx', 'idx-tw', 'idx-fr', 'cf-http', 'vps-film', 'uk-test'] });
  const picks = [];
  for (let i = 0; i < 6; i++) picks.push(await on._test.assignWorker('magnet-bt'));
  assert.strictEqual(picks[0], 'uk-test', 'P2P 先旧金山 cap1: ' + picks);
  assert.deepStrictEqual(picks.slice(1, 4), ['vps-film', 'vps-film', 'vps-film'], '满后影视VPS: ' + picks);
  assert.ok(picks.slice(4).every(w => ['idx', 'idx-tw', 'idx-fr'].includes(w)), '超额溢 IDX: ' + picks);
  for (let i = 0; i < 6; i++) {
    const w = await on._test.assignWorker('http', 'https://example.com/f' + i + '.mp4');
    assert.ok(['idx', 'idx-tw', 'idx-fr', 'cf-http'].includes(w), 'http 不走旧金山: ' + w);
  }

  const manual = makeOffline({ cfg: { downloadWorkerRoute: 'uk-test' },
    workerIds: ['idx', 'idx-tw', 'idx-fr', 'cf-http', 'vps-film', 'uk-test'] });
  assert.strictEqual(await manual._test.assignWorker('ed2k'), 'uk-test', '手动旧金山接 ed2k');
  assert.ok(['idx', 'idx-tw', 'idx-fr', 'cf-http'].includes(
    await manual._test.assignWorker('http', 'https://example.com/a.mp4')), '手动旧金山时 http 落自动');

  const rb = makeOffline({ workerId: 'panel', workerIds: ['idx', 'idx-tw', 'idx-fr', 'vps-film', 'uk-test'] });
  const mk = async (id, kind, w, at) => rb._test.taskStore.create({ id, link: 'x' + id, kind,
    name: id, size: 100, hash: '', status: 'queued', assignedWorker: w,
    createdAt: new Date(Date.now() + at * 1000).toISOString() });
  await mk('q1', 'magnet-bt', 'idx', 1); await mk('q2', 'ed2k', 'idx-tw', 2);
  await mk('q3', 'http', 'idx', 3); await mk('q4', 'magnet-bt', 'uk-test', 4);
  await rb._test.rebalanceQueuedAssignments(await rb._test.taskStore.list(50), true);
  const byId = Object.fromEntries((await rb._test.taskStore.list(50)).map(t => [t.id, t.assignedWorker]));
  assert.strictEqual([byId.q1, byId.q2, byId.q4].filter(w => w === 'uk-test').length, 1,
    '存量 P2P 旧金山只留 cap1: ' + JSON.stringify(byId));
  assert.notStrictEqual(byId.q3, 'uk-test', 'http 不搬旧金山');

  assert.ok(srv.includes('旧金山线') && srv.includes('value="uk-test"'), '面板徽章+下拉');
  assert.ok(srv.includes("'uk-test'"), '路由校验认 uk-test');
  assert.ok(offSrc.includes("'cf-http','vps-film','uk-test'"), '掉线接管含 uk-test');
  assert.ok(offSrc.includes('WORKER_ID === UK_SFO && !p2pEligible'), '旧金山只领 P2P');

  // 日流量 5GB 硬封顶（2026-12-22 用户定，防大流量连累同账号主控实例）
  const cappedSelf = makeOffline({ workerId: 'uk-test', getTrafficTodayTotal: () => 5e9 });
  assert.strictEqual(cappedSelf._test.UK_SFO_DAILY_CAP_BYTES, 5e9, '旧金山日上限5GB');
  assert.strictEqual(cappedSelf._test.ukSfoTrafficState().capped, true, '到5GB封顶');
  assert.strictEqual(cappedSelf.health().ukSfoTrafficCapped, true, 'health 暴露封顶');
  const underSelf = makeOffline({ workerId: 'uk-test', getTrafficTodayTotal: () => 3.9e9 });
  assert.strictEqual(underSelf._test.ukSfoTrafficState().capped, false, '未到4GB停领线不封');
  // 硬上限两道闸（2026-12-24 用户强调绝不能超5GB）：4GB停领、4.5GB暂停在下
  assert.strictEqual(cappedSelf._test.UK_SFO_CLAIM_BYTES, 4e9, '停领线4GB');
  assert.strictEqual(cappedSelf._test.UK_SFO_STOP_BYTES, 4.5e9, '暂停线4.5GB留500MB余量');
  const claimSelf = makeOffline({ workerId: 'uk-test', getTrafficTodayTotal: () => 4.1e9 });
  assert.strictEqual(claimSelf._test.ukSfoTrafficState().capped, true, '到4GB停领');
  assert.strictEqual(claimSelf._test.ukSfoTrafficState().stop, false, '4.1GB还没到暂停线');
  const stopSelf = makeOffline({ workerId: 'uk-test', getTrafficTodayTotal: () => 4.6e9 });
  assert.strictEqual(stopSelf._test.ukSfoTrafficState().stop, true, '到4.5GB暂停在下');
  assert.ok(offSrc.includes('ukSfoCapWatchdog') && offSrc.includes('5000'), '5秒看门狗接线');
  const cappedPanel = makeOffline({ ukSfoCapped: true,
    workerIds: ['idx', 'idx-tw', 'idx-fr', 'cf-http', 'vps-film', 'uk-test'] });
  const pickCapped = await cappedPanel._test.assignWorker('magnet-bt');
  assert.notStrictEqual(pickCapped, 'uk-test', '封顶后自动分流不分旧金山: ' + pickCapped);
  assert.ok(offSrc.includes('traffic-capped'), '心跳模式标封顶');
  assert.ok(srv.includes("'uk-test': 5e9") && srv.includes('getTrafficTodayTotal'), '主控/旧金山流量上限接线');
  console.log('uk-sfo-line-test PASS');
})().catch(e => { console.error(e); process.exit(1); });
