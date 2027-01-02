'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { TV_ESTIMATE_RATES, qualityTier, applyHeartbeat, summarize, createTvEstimateStore } = require('../src/tv-estimate');

// 画质分档：高度优先，名称兜底
assert.strictEqual(qualityTier({ height: 1080 }), '1080');
assert.strictEqual(qualityTier({ height: 720 }), '720');
assert.strictEqual(qualityTier({ height: 480 }), 'other');
assert.strictEqual(qualityTier({ quality: 'CCTV 高清' }), '1080');
assert.strictEqual(qualityTier({ quality: '某台 720p' }), '720');
assert.strictEqual(qualityTier({}), 'other');

// 北京时间 2027-01-02 12:00（周六）
const t0 = Date.UTC(2027, 0, 2, 4, 0, 0);
let st = null;
// 1080 档 30 秒 = 30*5Mbps/8
let r = applyHeartbeat(st, { sessionId: 'sess-aaa1', seq: 1, deltaSec: 30, height: 1080 }, t0);
assert.strictEqual(r.accepted, true);
assert.strictEqual(r.bytes, Math.round(30 * TV_ESTIMATE_RATES['1080'] / 8));
st = r.state;
let s = summarize(st, t0);
assert.strictEqual(s.today, r.bytes);
assert.strictEqual(s.week, r.bytes);
assert.strictEqual(s.month, r.bytes);
assert.strictEqual(s.year, r.bytes);
assert.strictEqual(s.cumulative, r.bytes);
assert.strictEqual(s.estimate, true);

// 重放同序号丢弃，不重复计
r = applyHeartbeat(st, { sessionId: 'sess-aaa1', seq: 1, deltaSec: 30, height: 1080 }, t0 + 30000);
assert.strictEqual(r.accepted, false);
assert.strictEqual(r.reason, 'duplicate');
assert.strictEqual(summarize(r.state, t0).today, s.today);

// 增量上限 45 秒 + 墙钟上限：30 秒后报 999 秒只记 35 秒（30+5宽限）
r = applyHeartbeat(st, { sessionId: 'sess-aaa1', seq: 2, deltaSec: 999, height: 720 }, t0 + 30000);
assert.strictEqual(r.accepted, true);
assert.strictEqual(r.deltaSec, 35);
assert.strictEqual(r.bytes, Math.round(35 * TV_ESTIMATE_RATES['720'] / 8));
st = r.state;

// 连发刷量：同一秒再报，墙钟上限只给 5 秒宽限
const before = summarize(st, t0).today;
r = applyHeartbeat(st, { sessionId: 'sess-aaa1', seq: 3, deltaSec: 45, height: 1080 }, t0 + 30000);
assert.strictEqual(r.deltaSec, 5);
st = r.state;
assert.ok(summarize(st, t0).today > before);

// 坏输入丢弃
for (const bad of [{ sessionId: 'x', seq: 1, deltaSec: 30 },
  { sessionId: 'sess-bbb1', seq: 0, deltaSec: 30 },
  { sessionId: 'sess-bbb1', seq: 1, deltaSec: 0 },
  { sessionId: 'sess-bbb1', seq: 1, deltaSec: NaN }]) {
  assert.strictEqual(applyHeartbeat(st, bad, t0).accepted, false);
}

// 跨日：今日换新，累计只增；跨年本年换新累计不掉
const tNextDay = t0 + 24 * 3600e3;
s = summarize(st, tNextDay);
assert.strictEqual(s.today, 0);
assert.ok(s.cumulative > 0 && s.month === s.cumulative);
const tNextYear = Date.UTC(2028, 0, 2, 4, 0, 0);
s = summarize(st, tNextYear);
assert.strictEqual(s.year, 0);
assert.ok(s.cumulative > 0);

// 存储层：账本读-改-写持久化，重启（新 store）恢复不丢、序号防重放跨重启有效
(async () => {
  const rows = new Map();
  const fakePrisma = {
    $executeRawUnsafe: async (sql, key, value) => { if (value !== undefined) rows.set(key, value); return 1; },
    $queryRawUnsafe: async (sql, key) => rows.has(key) ? [{ value: rows.get(key) }] : [],
  };
  const store1 = createTvEstimateStore({ getPrisma: () => fakePrisma });
  const a = await store1.record({ sessionId: 'sess-ccc1', seq: 1, deltaSec: 30, height: 1080 }, t0);
  assert.strictEqual(a.accepted, true);
  assert.ok(rows.has('traffic-tv-estimate'));
  const store2 = createTvEstimateStore({ getPrisma: () => fakePrisma }); // 模拟主控重启
  const sum = await store2.summary(t0);
  assert.strictEqual(sum.today, a.tvEstimate.today);
  const dup = await store2.record({ sessionId: 'sess-ccc1', seq: 1, deltaSec: 30, height: 1080 }, t0 + 30000);
  assert.strictEqual(dup.accepted, false);
  const b = await store2.record({ sessionId: 'sess-ccc1', seq: 2, deltaSec: 30, height: 1080 }, t0 + 30000);
  assert.strictEqual(b.accepted, true);
  assert.ok(b.tvEstimate.today > sum.today);

  // 接线检查：主控接口/面板行/两边播放器心跳/影视站转发都在
  const root = path.join(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  assert.ok(server.includes("app.post('/api/tv/estimate', requireAuthApi"));
  assert.ok(server.includes("app.post('/api/tv/estimate-shared'"));
  assert.ok(server.includes('电视估算流量'));
  assert.ok(server.includes('attachTvEstimate'));
  const tv = fs.readFileSync(path.join(root, 'src/tv.js'), 'utf8');
  assert.ok(tv.includes("fetch('/api/tv/estimate'"));
  const tvPage = fs.readFileSync(path.join(root, 'movie-site/src/tv-page.js'), 'utf8');
  assert.ok(tvPage.includes("fetch('/api/tv/estimate'"));
  const film = fs.readFileSync(path.join(root, 'movie-site/src/server.js'), 'utf8');
  assert.ok(film.includes("'/api/tv/estimate-shared'"));
  console.log('tv-estimate-test PASS');
})().catch(e => { console.error(e); process.exit(1); });
