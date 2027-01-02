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
// 全季打包磁力匹配坏片单集
const share = { shortCode: 'OAWiy2X9', fileName: '蜜谍.Honey.S01E01.1080p.CHS&ENG.mp4', sizeBytes: 1755488707 };
assert.strictEqual(r.matchBadShare('蜜谍.6v电影 地址发布页 www.6v123.com', [share]).shortCode, 'OAWiy2X9');
assert.strictEqual(r.matchBadShare('蜜谍.Honey.S01E02.1080p.mp4', [share]), null);
assert.strictEqual(r.pickRepairFile([{name:'E02.mp4',length:9},{name:'蜜谍.Honey.S01E01.1080p.CHS&ENG.mp4',length:1755488707}], {size:1755488707,fileName:share.fileName}).length, 1755488707);
assert.strictEqual(r.pickRepairFile([{name:'E02.mp4',length:9}], {size:1755488707,fileName:share.fileName}), null);
console.log('SEASON_PACK_REPAIR_MATCH_PASS');
