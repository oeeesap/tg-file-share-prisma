'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
const r = require('../src/chunk-repair');
// 种子坏片：秘蜜 chunk33
assert.deepStrictEqual(r.effectiveBad({}, 'OAWiy2X9'), [33]);
// 登记/清除
let reg = r.markBad({}, 'ABC', 5);
reg = r.markBad(reg, 'ABC', 5);
assert.deepStrictEqual(r.effectiveBad(reg, 'ABC'), [5]);
reg = r.clearBad(reg, 'ABC', [5]);
assert.deepStrictEqual(r.effectiveBad(reg, 'ABC'), []);
// 种子修好后不清不回
reg = r.clearBad({}, 'OAWiy2X9', [33]);
assert.deepStrictEqual(r.effectiveBad(reg, 'OAWiy2X9'), []);
// 接线检查
const off = fs.readFileSync(path.join(__dirname, '../src/offline.js'), 'utf8');
assert.ok(off.includes('补片模式：已入库但有坏片登记'), '重扔不被去重挡');
assert.ok(off.includes('applyRepairChunks'), '回填账本');
assert.ok(off.includes("mode: 'repair'"), '补片任务标记');
assert.ok(off.includes('源服务器不支持 Range，补不了片'), 'http只下坏段');
assert.ok(off.includes('torrent.select(fromP, toP, true)'), '磁力只选坏段piece');
const srv = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
assert.ok(srv.includes('坏片登记（补片模式）'), '播放失败登记坏片');
console.log('CHUNK_REPAIR_TEST_PASS');
