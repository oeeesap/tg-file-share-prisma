'use strict';
// KB/s 校正测试（2026-12-22）：分片在涨面板却 0、假 22528KB/s 陈旧不退
const fs = require('fs'); fs.rmSync('/tmp/tgfs-speed-cal-test', { recursive: true, force: true });
const assert = require('assert');
const offline = require('../src/offline')({
  DATA_DIR: '/tmp/tgfs-speed-cal-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
  ready: () => ({ ok: true }),
});
const { calibratedSpeedKbs } = offline._test;
const MB = 1048576, t0 = 1700000000000;
const base = { status: 'downloading', size: 2000 * MB, progress: 10, error: '' };

// 1) 分片在涨、引擎报 0：12MB/30s 窗口速率约 409KB/s，不能显示 0
let t = { ...base, id: 'cal1', uploadedBytes: 100 * MB, speedKbs: 0 };
assert.strictEqual(calibratedSpeedKbs(t, t0), 0);
t = { ...t, uploadedBytes: 112 * MB };
const v1 = calibratedSpeedKbs(t, t0 + 30000);
assert.ok(v1 >= 380 && v1 <= 440, '分片窗口速率 ' + v1);

// 2) 假高速陈旧：progress 94% 不推进、报 22528，20 秒后归零
t = { ...base, id: 'cal2', progress: 94, uploadedBytes: 0, speedKbs: 22528 };
calibratedSpeedKbs(t, t0);
assert.strictEqual(calibratedSpeedKbs(t, t0 + 21000), 0, '陈旧假高速归零');

// 3) 慢速电驴：分片间隔长、字节暂不推进，低速报速 48 照常显示
t = { ...base, id: 'cal3', uploadedBytes: 40 * MB, speedKbs: 48 };
calibratedSpeedKbs(t, t0);
assert.strictEqual(calibratedSpeedKbs(t, t0 + 30000), 48, '慢速报速保留');

// 4) 真高速且字节推进：速率跟得上，不被误杀
t = { ...base, id: 'cal4', progress: 10, uploadedBytes: 0, speedKbs: 22528 };
calibratedSpeedKbs(t, t0);
t = { ...t, progress: 40 };
const v4 = calibratedSpeedKbs(t, t0 + 30000); // 600MB/30s ≈ 20480KB/s
assert.ok(v4 > 15000, '真高速保留 ' + v4);

// 5) 非下载状态归零；字节未知（找源）用报速
assert.strictEqual(calibratedSpeedKbs({ ...base, id: 'cal5', status: 'queued', speedKbs: 999 }, t0), 0);
assert.strictEqual(calibratedSpeedKbs({ ...base, id: 'cal6', progress: 0, uploadedBytes: 0, speedKbs: 647 }, t0), 647);

// 5b) 慢速分片：4MB 一片约 80 秒，跳变后 70 秒无新片也不能显示 0
t = { ...base, id: 'cal7', uploadedBytes: 100 * MB, speedKbs: 0 };
calibratedSpeedKbs(t, t0);
t = { ...t, uploadedBytes: 104 * MB };
calibratedSpeedKbs(t, t0 + 80000);
const v7 = calibratedSpeedKbs(t, t0 + 150000);
assert.ok(v7 >= 20 && v7 <= 80, '慢速分片间隔速率保留 ' + v7);
t = { ...t, uploadedBytes: 108 * MB };
const v7b = calibratedSpeedKbs(t, t0 + 160000);
assert.ok(v7b >= 20, '下一片后速度仍显示 ' + v7b);

// 6) 源码接线：总速度与单任务共用校正，面板不再解析陈旧备注速度
const off = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
assert.ok(off.includes('calibratedSpeedKbs({ id: r.id'), 'totalSpeed 用校正');
assert.ok(off.includes('t.speedCalibrated = true'), 'listTasks 用校正');
assert.ok(srv.includes('if (t.speedCalibrated) return 0'), '面板不复活假速度');
console.log('SPEED_CALIBRATION_TEST_PASS');
process.exit(0);
