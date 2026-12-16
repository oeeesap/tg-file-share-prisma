'use strict';
/** Range 逻辑本地测试：跨片/片内/尾部/越界/类型推断。node scripts/range-test.js */
const assert = require('assert');
const { contentTypeFor, mediaKind, parseRange, chunkSizes, planChunks } = require('../src/media');

// 类型推断
assert.strictEqual(contentTypeFor('a.mp4', 'application/octet-stream'), 'video/mp4');
assert.strictEqual(contentTypeFor('a.MKV', null), 'video/x-matroska');
assert.strictEqual(contentTypeFor('a.webm', null), 'video/webm');
assert.strictEqual(contentTypeFor('a.mp3', null), 'audio/mpeg');
assert.strictEqual(contentTypeFor('a.flac', null), 'audio/flac');
assert.strictEqual(contentTypeFor('a.jpg', null), 'image/jpeg');
assert.strictEqual(contentTypeFor('a.bin', 'video/mp4'), 'video/mp4');
assert.strictEqual(mediaKind('a.mp4'), 'video');
assert.strictEqual(mediaKind('a.m4a'), 'audio');
assert.strictEqual(mediaKind('a.png'), 'image');
assert.strictEqual(mediaKind('a.zip'), 'file');

// Range 解析（total=1000）
assert.strictEqual(parseRange(null, 1000), null);
assert.strictEqual(parseRange('items=0-9', 1000), null);
assert.deepStrictEqual(parseRange('bytes=0-1023', 766189889), { start: 0, end: 1023 });
assert.deepStrictEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
assert.deepStrictEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 }); // 尾部
assert.deepStrictEqual(parseRange('bytes=-2000', 1000), { start: 0, end: 999 });
assert.deepStrictEqual(parseRange('bytes=900-5000', 1000), { start: 900, end: 999 }); // end 截断
assert.deepStrictEqual(parseRange('bytes=0-99,200-299', 1000), { start: 0, end: 99 }); // 多段取第一段
assert.strictEqual(parseRange('bytes=1000-', 1000), 'invalid'); // 越界
assert.strictEqual(parseRange('bytes=2000-3000', 1000), 'invalid');
assert.strictEqual(parseRange('bytes=-0', 1000), 'invalid');
assert.strictEqual(parseRange('bytes=abc', 1000), 'invalid');
assert.strictEqual(parseRange('bytes=500-400', 1000), 'invalid');

// 分片定位：3 片 [4,4,2]，总 10
const sizes = [4, 4, 2];
assert.deepStrictEqual(planChunks(sizes, 0, 0), [{ index: 0, offset: 0, length: 1 }]); // 片内
assert.deepStrictEqual(planChunks(sizes, 1, 2), [{ index: 0, offset: 1, length: 2 }]);
assert.deepStrictEqual(planChunks(sizes, 3, 5), [ // 跨片
  { index: 0, offset: 3, length: 1 }, { index: 1, offset: 0, length: 2 }]);
assert.deepStrictEqual(planChunks(sizes, 0, 9), [ // 全文件
  { index: 0, offset: 0, length: 4 }, { index: 1, offset: 0, length: 4 }, { index: 2, offset: 0, length: 2 }]);
assert.deepStrictEqual(planChunks(sizes, 8, 9), [{ index: 2, offset: 0, length: 2 }]); // 尾部片
assert.deepStrictEqual(planChunks(sizes, 9, 9), [{ index: 2, offset: 1, length: 1 }]);

// 模拟拼字节：跨片切片结果应等于原文件对应区间
const file = Buffer.from('0123456789');
const chunkBufs = [file.subarray(0, 4), file.subarray(4, 8), file.subarray(8, 10)];
for (const [s, e] of [[0, 0], [3, 5], [0, 9], [8, 9], [2, 7]]) {
  const got = Buffer.concat(planChunks(sizes, s, e).map(p =>
    chunkBufs[p.index].subarray(p.offset, p.offset + p.length)));
  assert.ok(got.equals(file.subarray(s, e + 1)), `slice ${s}-${e}`);
}

// chunkSizes 缺失推断
assert.deepStrictEqual(chunkSizes([{ size: 4 }, { size: 2 }], 6, 4), [4, 2]);
assert.deepStrictEqual(chunkSizes([{}, {}, {}], 10, 4), [4, 4, 2]);
assert.deepStrictEqual(chunkSizes([{}], 730, 4), [730]);

console.log('RANGE_TEST_PASS');
