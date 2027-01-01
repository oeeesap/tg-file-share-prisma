'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const { createTraffic, parseNetDev, dayKey, weekStartKey, classifyRoute } = require('../src/traffic');

const dev = parseNetDev('Inter-| Receive | Transmit\n face |bytes packets|bytes\n lo: 999 1 0 0 0 0 0 0 888 1 0 0 0 0 0 0\n eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0\n');
assert.deepStrictEqual(dev, { rx: 1000, tx: 2000 });
assert.strictEqual(dayKey(Date.UTC(2026, 11, 17, 16, 30)), '2026-12-18'); // 北京时间已跨日
assert.strictEqual(weekStartKey(Date.UTC(2026, 11, 17, 4, 0)), '2026-12-14'); // 2026-12-17 周四 -> 周一14

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traffic-'));
let cur = { rx: 10000, tx: 20000 };
let t = Date.UTC(2026, 11, 17, 4, 0); // 北京时间 12-17 12:00
const tr = createTraffic({ dataDir: dir, readNetDev: () => cur, nowFn: () => t });
let s = tr.sample(); // 基线，不计数
assert.strictEqual(s.today.total, 0);
cur = { rx: 11000, tx: 22500 }; s = tr.sample();
assert.strictEqual(s.today.rx, 1000); assert.strictEqual(s.today.tx, 2500); assert.strictEqual(s.today.total, 3500);
assert.strictEqual(s.week.total, 3500); assert.strictEqual(s.month.total, 3500);
// 跨日
t = Date.UTC(2026, 11, 18, 4, 0); cur = { rx: 12000, tx: 23000 }; s = tr.sample();
assert.strictEqual(s.today.total, 1500); assert.strictEqual(s.week.total, 5000); assert.strictEqual(s.last7.total, 5000);
// 计数清零（容器重启）
cur = { rx: 300, tx: 400 }; s = tr.sample();
assert.strictEqual(s.today.total, 1500); // 计数变小只重置基线
// 重启恢复持久化
const tr2 = createTraffic({ dataDir: dir, readNetDev: () => cur, nowFn: () => t });
assert.strictEqual(tr2.summary().week.total, 5000);
// 流量来源自动识别：via 标记优先，其次转发域名/Host/Referer，都对不上=当前服务器直达
const lines = {
  custom: [{ id: 'custom-seed-abc', name: 'VPS线路', host: 'cppy.example.workers.dev' },
           { id: 'custom-seed-def', name: '法国VPS', host: 'fr-tunnel.example.com' }],
  builtin: [{ id: 'was', name: '华盛顿', host: '' },
            { id: 'sin', name: '新加坡', host: 'cold-pond.sin.unikraft.app' }],
};
assert.deepStrictEqual(classifyRoute({ via: 'custom-seed-def' }, lines),
  { kind: 'vps', id: 'custom-seed-def', name: '法国VPS' });
assert.strictEqual(classifyRoute({ via: 'sin' }, lines).kind, 'builtin');
assert.strictEqual(classifyRoute({ via: 'was' }, lines).kind, 'local');
assert.strictEqual(classifyRoute({ forwardedHost: 'cppy.example.workers.dev' }, lines).kind, 'vps');
assert.strictEqual(classifyRoute({ viaHost: 'cold-pond.sin.unikraft.app' }, lines).kind, 'builtin');
assert.strictEqual(classifyRoute({ host: 'yss.xccde.nyc.mn', referer: 'https://yss.xccde.nyc.mn/s/x' }, lines).kind, 'local');
assert.strictEqual(classifyRoute({ via: '不存在的线路' }, lines).kind, 'local');
// 分账：识别字节是网卡总量的一部分，其他=总量-已识别
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'traffic2-'));
let cur2 = { rx: 0, tx: 0 }; const t2 = Date.UTC(2026, 11, 17, 4, 0);
const tr3 = createTraffic({ dataDir: dir2, readNetDev: () => cur2, nowFn: () => t2 });
tr3.sample();
tr3.record({ kind: 'vps', id: 'custom-seed-def', name: '法国VPS' }, 100, 900);
tr3.record({ kind: 'local', id: 'was', name: '当前服务器' }, 0, 500);
tr3.record({ kind: 'builtin', id: 'sin', name: '新加坡' }, 0, 200);
cur2 = { rx: 1000, tx: 4000 }; // 网卡总量 5000，已识别 1700，其他 3300
const s3 = tr3.sample();
assert.strictEqual(s3.today.total, 5000);
assert.strictEqual(s3.today.routes.vps.total, 1000);
assert.strictEqual(s3.today.routes.local.total, 500);
assert.strictEqual(s3.today.routes.builtin.total, 200);
assert.strictEqual(s3.today.routes.other.total, 3300);
assert.strictEqual(s3.today.lines[0].name, '法国VPS');
assert.strictEqual(s3.week.routes.vps.total, 1000);
// 重启后分账还在
const tr4 = createTraffic({ dataDir: dir2, readNetDev: () => cur2, nowFn: () => t2 });
assert.strictEqual(tr4.summary().today.routes.vps.total, 1000);
// 首页有来源识别显示、播放/电视/下载带 via 标记
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
for (const k of ['外部VPS线路', '当前服务器直达', 'classifyRoute', '&via='])
  assert(srv.includes(k), 'server missing: ' + k);
assert(fs.readFileSync(__dirname + '/../src/tv.js', 'utf8').includes('&via='), 'tv via missing');
// 备份流量合并：旧主控备份灌新主控累加、重复恢复不重复计、同源取较大
const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'traffic3-'));
const trNew = createTraffic({ dataDir: dir3, readNetDev: () => ({ rx: 0, tx: 0 }), nowFn: () => Date.UTC(2026, 11, 21, 4, 0) });
trNew.sample();
const oldSnap = { since: Date.UTC(2026, 11, 16, 0, 0), days: {
  '2026-12-20': { rx: 1000, tx: 2000, routes: { vps: { rx: 100, tx: 900 } },
    lines: { 'custom-seed-def': { name: '法国VPS', kind: 'vps', rx: 100, tx: 900 } } },
  '2026-12-21': { rx: 500, tx: 600 } } };
let m = trNew.mergeSnapshot(oldSnap, '2026-12-21T00:31:00Z');
assert.strictEqual(m.mode, 'add'); assert.strictEqual(m.addedRx, 1500); assert.strictEqual(m.addedTx, 2600);
assert.strictEqual(trNew.summary().month.total, 4100);
assert.strictEqual(trNew.summary().since, oldSnap.since);
m = trNew.mergeSnapshot(oldSnap, '2026-12-21T00:31:00Z'); // 重复恢复不重复计
assert.strictEqual(m.addedRx + m.addedTx, 0);
assert.strictEqual(trNew.summary().month.total, 4100);
// 更新的同源备份只补增量
const oldSnap2 = JSON.parse(JSON.stringify(oldSnap));
oldSnap2.days['2026-12-21'] = { rx: 800, tx: 600 };
m = trNew.mergeSnapshot(oldSnap2, '2026-12-21T12:31:00Z');
assert.strictEqual(m.addedRx, 300); assert.strictEqual(trNew.summary().month.total, 4400);
// 自己更新的备份（since 相同）按日取较大，不累加
const selfSnap = trNew.snapshot();
selfSnap.days['2026-12-21'].rx += 100;
m = trNew.mergeSnapshot(selfSnap, 'self');
assert.strictEqual(m.mode, 'max'); assert.strictEqual(m.addedRx, 100);
assert.strictEqual(trNew.summary().month.total, 4500);
// 重启后合并记录还在，重复恢复仍不重复计
const trNew2 = createTraffic({ dataDir: dir3, readNetDev: () => ({ rx: 0, tx: 0 }), nowFn: () => Date.UTC(2026, 11, 21, 4, 0) });
assert.strictEqual(trNew2.mergeSnapshot(oldSnap2, 'x').addedRx, 0);
assert.strictEqual(trNew2.summary().month.total, 4500);
// 累计总计永不清零（2027-01-01）：跨月/年都在、恢复旧备份不减小、重启还在
assert.strictEqual(trNew2.summary().cumulative.total, 4500, '累计=全部每日桶');
assert.strictEqual(trNew2.summary().year.total, 4500);
trNew2.mergeSnapshot({ since: 1, days: { '2026-01-01': { rx: 1, tx: 1 } }, cumulative: { rx: 1, tx: 1 } }, 'old');
assert.ok(trNew2.summary().cumulative.total >= 4500, '旧备份不许把累计弄小');
// 外部播放分项记账（2027-01-01）：只记播放字节、累计只增、重启还在
{const dirP=fs.mkdtempSync(path.join(os.tmpdir(),'traffic-play-'));
 let pt=Date.UTC(2027,0,1,4,0); const tp=createTraffic({dataDir:dirP,readNetDev:()=>({rx:0,tx:0}),nowFn:()=>pt});
 tp.sample(); pt+=2000; tp.recordPlay(1000); pt+=2000; tp.recordPlay(500);
 assert.strictEqual(tp.summary().play.today,1500);
 assert.strictEqual(tp.summary().play.cumulative,1500);
 const tp2=createTraffic({dataDir:dirP,readNetDev:()=>({rx:0,tx:0}),nowFn:()=>Date.UTC(2027,0,1,5,0)});
 assert.strictEqual(tp2.summary().play.cumulative,1500,'播放累计重启不丢');}
console.log('TRAFFIC_TEST_PASS');
