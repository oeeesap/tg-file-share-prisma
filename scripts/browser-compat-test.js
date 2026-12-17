'use strict';
/** Chrome 能播、Edge 0:00、Firefox file is corrupt 回归测试。
 * 根因：①原画 H.264+5.1 AAC 被误判已兼容，兼容档不生成；
 * ②开放区间 Range 按全长回 1GB+，moov 在尾部时顺序流断开即 corrupt。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseRange, MAX_RANGE_BYTES } = require('../src/media');
const createTranscode = require('../src/transcode');

const total = 1271032438;
// 开放区间封顶 8MB，总长仍由 Content-Range 告知浏览器
assert.deepStrictEqual(parseRange('bytes=0-', total), { start: 0, end: MAX_RANGE_BYTES - 1 });
assert.deepStrictEqual(parseRange('bytes=818473-', total),
  { start: 818473, end: 818473 + MAX_RANGE_BYTES - 1 });
// 有界小区间不改（Chrome 原路径不变）
assert.deepStrictEqual(parseRange('bytes=0-65535', total), { start: 0, end: 65535 });
// 尾部区间能直达 moov
assert.deepStrictEqual(parseRange(`bytes=${total - 65536}-`, total),
  { start: total - 65536, end: total - 1 });
assert.strictEqual(parseRange('bytes=-65536', total).end, total - 1);

// 5.1 AAC 不兼容；双声道 AAC 兼容
const p51 = createTranscode.parseProbe(
  'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from x:\nDuration: 00:42:00.00, start: 0\n' +
  'Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 25 fps\n' +
  'Stream #0:1: Audio: aac (LC), 48000 Hz, 5.1, fltp, 384 kb/s');
assert.strictEqual(p51.achannels, 6, JSON.stringify(p51));
assert.strictEqual(p51.compatible, false, JSON.stringify(p51));
assert.ok(p51.incompatReasons.some(r => r.includes('声道')), JSON.stringify(p51));
const pStereo = createTranscode.parseProbe(
  'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from x:\nDuration: 00:42:00.00, start: 0\n' +
  'Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 25 fps\n' +
  'Stream #0:1: Audio: aac (LC), 48000 Hz, stereo, fltp, 160 kb/s');
assert.strictEqual(pStereo.achannels, 2);
assert.strictEqual(pStereo.compatible, true, JSON.stringify(pStereo));

// 接线断言：旧 skipped 重探、兼容档优先、播放器卡住自动切
const tc = fs.readFileSync(path.join(__dirname, '../src/transcode.js'), 'utf8');
assert.ok(tc.includes('compat-v2'), '旧 skipped 应重新探测');
assert.ok(tc.includes('findIndex(j => j.quality === 1080)'), '兼容档应优先转码');
const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
assert.ok(server.includes('__origStuck'), '原画卡住应标记并自动切兼容档');
assert.ok(server.includes('MAX_RANGE_BYTES'), '无 Range GET 应封顶分段');
console.log('BROWSER_COMPAT_TEST_PASS');
