'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const { createTraffic, parseNetDev, dayKey, weekStartKey } = require('../src/traffic');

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
assert.deepStrictEqual(s.today, { rx: 1000, tx: 2500, total: 3500 });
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
console.log('TRAFFIC_TEST_PASS');
