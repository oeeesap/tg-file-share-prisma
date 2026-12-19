'use strict';
// 下载速度 KB/s 显示测试（用户 2026-12-20 定主显示 KB/s）
const fs = require('fs'); fs.rmSync('/tmp/tgfs-speed-test', { recursive: true, force: true });
const assert = require('assert');
const offline = require('../src/offline')({
  DATA_DIR: '/tmp/tgfs-speed-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
  ready: () => ({ ok: true }),
});
const { parseSpeedKBs, taskStore } = offline._test;
assert.strictEqual(Math.round(parseSpeedKBs('500KB/s')), 500);
assert.strictEqual(Math.round(parseSpeedKBs('1.2MiB/s')), 1229);
assert.strictEqual(Math.round(parseSpeedKBs('2MB/s')), 2048);
assert.strictEqual(Math.round(parseSpeedKBs('0B')), 0);
assert.strictEqual(parseSpeedKBs(''), 0);
assert.strictEqual(parseSpeedKBs(null), 0);
(async () => {
  await taskStore.create({ id: 'sp1', link: 'http://127.0.0.1/x.mp4', kind: 'http', name: 'x.mp4', status: 'downloading' });
  await taskStore.update('sp1', { speedKbs: 1536 });
  const t = (await taskStore.list(10)).find(x => x.id === 'sp1');
  assert.strictEqual(t.speedKbs, 1536, 'speedKbs 落库/读回');
  const off = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
  const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
  for (const k of ['speed_kbs', 'speedKbs', 'parseSpeedKBs']) assert.ok(off.includes(k), 'offline ' + k);
  for (const k of ['speedKBs', 'KB/s', 'speedkb', 'speed_kbs']) assert.ok(srv.includes(k), 'server ' + k);
  // 排队紫色/出错红XXX/置顶不回退
  for (const k of ['pfill.queued', 'pfill.failed', 'XXX', 'taskStatusRank'])
    assert.ok(srv.includes(k), 'UI 不回退 ' + k);
  console.log('SPEED_UI_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
