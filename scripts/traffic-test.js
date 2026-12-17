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
assert.strictEqual(s.today.total, 2200);
// 重启恢复持久化
const tr2 = createTraffic({ dataDir: dir, readNetDev: () => cur, nowFn: () => t });
assert.strictEqual(tr2.summary().week.total, 5700);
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
for (const k of ['今日流量来源（自动识别）', '外部VPS线路', '当前服务器直达', 'classifyRoute', '&via='])
  assert(srv.includes(k), 'server missing: ' + k);
assert(fs.readFileSync(__dirname + '/../src/tv.js', 'utf8').includes('&via='), 'tv via missing');
console.log('TRAFFIC_TEST_PASS');
