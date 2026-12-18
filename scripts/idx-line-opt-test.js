'use strict';
/** IDX 线路延迟低却卡优化回归测试（2026-12-18）。
 * 实测：IDX /ping 约 446ms、8MB Range 约 1.74MB/s 与 yss 接近，
 * 瓶颈不在带宽，在每段 Range 续发首字节多绕网关 + 整片大包写 +
 * 电视分片被网关缓冲。优化：Range 段 8→16MB、预取片 256KB 小块写、
 * /p 与 /tv/proxy 分片 X-Accel-Buffering:no、分片短缓存、HLS 首片预取。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseRange, MAX_RANGE_BYTES } = require('../src/media');

assert.strictEqual(MAX_RANGE_BYTES, 16 * 1024 * 1024, 'Range 段应为 16MB 减少续发次数');
const total = 1271032438;
assert.deepStrictEqual(parseRange('bytes=0-', total), { start: 0, end: MAX_RANGE_BYTES - 1 });
// 尾部 moov 直达不变（Edge/Firefox 兼容不回退）
assert.deepStrictEqual(parseRange(`bytes=${total - 65536}-`, total),
  { start: total - 65536, end: total - 1 });
assert.deepStrictEqual(parseRange('bytes=0-65535', total), { start: 0, end: 65535 });

const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
assert.ok(server.includes("res.setHeader('X-Accel-Buffering', 'no')"), '/p 应禁网关缓冲');
assert.ok(server.includes('off += 256 * 1024'), '预取片应 256KB 小块流式写');
assert.ok(server.includes('const PREFETCH = 2'), '预取窗口 2 片保首帧');

const tv = fs.readFileSync(path.join(__dirname, '../src/tv.js'), 'utf8');
assert.ok(tv.includes('startFragPrefetch:true'), 'HLS 应预取首片');
assert.ok(tv.includes('maxBufferSize:60*1000*1000'), 'HLS 缓冲容量应放宽');
assert.ok(tv.includes("res.setHeader('X-Accel-Buffering', 'no')"), '电视分片应禁网关缓冲');
assert.ok(tv.includes("max-age=120, immutable"), '电视分片应可短缓存');
assert.ok(tv.includes("res.setHeader('Cache-Control', 'no-cache')"), '清单仍 no-cache');
console.log('IDX_LINE_OPT_TEST_PASS');
