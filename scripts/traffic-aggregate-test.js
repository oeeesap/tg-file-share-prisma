'use strict';
/** 全线路流量汇总回归（2026-12-23）：面板只算当前服务器被用户指出偏小。
 *  断言：各线相加、本机不双计、过期上报不冒充今日、cf-http 并入不双计、
 *  离线线标注、旧金山封顶口径（本机 today）不变。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { aggregateTraffic, dayKey } = require('../src/traffic');

const now = Date.parse('2026-12-23T22:00:00+08:00');
const GB = 1e9;
const local = {
  since: now - 86400e3, caps: {}, lineStatus: [],
  today: { rx: 1 * GB, tx: 1 * GB, total: 2 * GB,
    lines: [{ id: 'cf-http', rx: 0.5 * GB, tx: 0.5 * GB, total: 1 * GB }] },
  week: { rx: 2 * GB, tx: 2 * GB, total: 4 * GB,
    lines: [{ id: 'cf-http', rx: 0.5 * GB, tx: 0.5 * GB, total: 1 * GB }] },
  month: { rx: 3 * GB, tx: 3 * GB, total: 6 * GB,
    lines: [{ id: 'cf-http', rx: 1 * GB, tx: 1 * GB, total: 2 * GB }] },
};
const rep = (d, w, m, at = now - 60e3) => ({ at, day: dayKey(now),
  today: { rx: d, tx: d }, week: { rx: w, tx: w }, month: { rx: m, tx: m } });
const rows = [
  { worker_id: 'panel', mode: 'primary', heartbeat_at: new Date(now - 30e3),
    traffic: rep(9 * GB, 9 * GB, 9 * GB) }, // 本机行不得双计
  { worker_id: 'idx', mode: 'download-worker', heartbeat_at: new Date(now - 60e3),
    traffic: rep(10 * GB, 20 * GB, 30 * GB) },
  { worker_id: 'idx-tw', mode: 'download-worker', heartbeat_at: new Date(now - 3600e3),
    traffic: rep(5 * GB, 5 * GB, 5 * GB, now - 3600e3) }, // 今日离线仍计今日
  { worker_id: 'uk-test', mode: 'download-worker-traffic-capped',
    heartbeat_at: new Date(now - 60e3), traffic: rep(2.5 * GB, 4 * GB, 4 * GB) },
  { worker_id: 'vps-us', mode: 'download-worker',
    heartbeat_at: new Date(now - 2 * 86400e3),
    traffic: rep(7 * GB, 7 * GB, 7 * GB, now - 2 * 86400e3) }, // 过期：今日/本周不计，本月计
  { worker_id: 'sin', mode: 'download-worker',
    heartbeat_at: new Date(now - 40 * 86400e3), traffic: rep(1, 1, 1, now - 40 * 86400e3) }, // 本月无心跳不列
  { worker_id: 'cf-http', mode: 'cf-http', heartbeat_at: new Date(now - 60e3), traffic: null },
];
const agg = aggregateTraffic(local, rows, { localId: 'panel', now });
const byId = Object.fromEntries(agg.lines.map(l => [l.id, l]));
assert.strictEqual(byId.panel.today.total, 2 * GB, '本机用 local 不双计');
assert.strictEqual(byId.idx.name, 'idx线');
assert.strictEqual(byId['idx-tw'].online, false, '离线标注');
assert.strictEqual(byId['idx-tw'].today.total, 10 * GB, '今日离线线今日流量仍计');
assert.strictEqual(byId['uk-test'].capped, true);
assert.strictEqual(byId['uk-test'].today.total, 5 * GB, '旧金山本机口径不变');
assert.strictEqual(byId['vps-us'].today.total, 0, '过期上报不冒充今日');
assert.strictEqual(byId['vps-us'].month.total, 14 * GB, '本月内上报计本月');
assert.ok(!byId.sin, '本月无心跳旧线不列');
assert.strictEqual(byId['cf-http'].today.total, 1 * GB, 'cf-http 并入');
// 今日 = panel2 + idx20 + tw10 + uk5 + cf1 = 38GB
assert.strictEqual(agg.today.total, 38 * GB, '今日汇总 ' + agg.today.total / GB);
assert.strictEqual(agg.today.rx, 19 * GB);
assert.strictEqual(agg.lines[0].id, 'idx', '按今日流量降序');

// 源码接线：心跳带流量、面板读汇总
const off = fs.readFileSync(path.join(__dirname, '..', 'src/offline.js'), 'utf8');
const srv = fs.readFileSync(path.join(__dirname, '..', 'src/server.js'), 'utf8');
assert(off.includes('traffic_json') && off.includes('getTrafficReport'), '心跳未带流量');
assert(off.includes('workerTrafficRows'), '缺汇总读口');
assert(srv.includes('aggregateTraffic') && srv.includes('trafficAll'), '面板未汇总');
assert(srv.includes('全线路汇总') && srv.includes('今日各线路流量'), '面板文案未改');
assert(!srv.includes('今日流量来源（自动识别）'), '旧来源识别卡应撤');
// 今日各线路流量折叠（2026-12-23 用户要求）：汇总常显、分线默认折叠、状态记 localStorage
assert(srv.includes('trafficLinesHead') && srv.includes('trafficLinesBody'), '分线折叠结构缺失');
assert(srv.includes("localStorage.getItem('fold-traffic-lines')"), '折叠状态未读 localStorage');
assert(srv.includes("localStorage.setItem('fold-traffic-lines'"), '折叠状态未存 localStorage');
assert(srv.includes("closest('#trafficLinesHead')"), '折叠点击未用事件委托（重渲染会丢）');
// rep.day 非今日不计今日
const agg2=aggregateTraffic(local,[{worker_id:'idx',mode:'download-worker',heartbeat_at:new Date(now-60e3),traffic:{at:now-60e3,day:'2026-12-22',today:{rx:99*GB,tx:99*GB},week:{rx:1,tx:1},month:{rx:1,tx:1}}}],{localId:'panel',now});
assert.strictEqual(agg2.lines.find(l=>l.id==='idx').today.total,0,'错日不计今日');
// 年度总流量（2027-01-01 用户要求）：老线没上报year用本月兜底；本月没心跳的旧线不列行但年度不丢
{const ynow=Date.parse('2027-06-15T12:00:00+08:00');
 const ylocal={since:ynow,caps:{},lineStatus:[],today:{rx:GB,tx:0,lines:[]},week:{rx:GB,tx:0,lines:[]},month:{rx:2*GB,tx:0,lines:[]},year:{rx:10*GB,tx:0,lines:[]},cumulative:{rx:10*GB,tx:0,lines:[]}};
 const yagg=aggregateTraffic(ylocal,[
  {worker_id:'idx',mode:'download-worker',heartbeat_at:new Date(ynow-60e3),traffic:{at:ynow-60e3,day:'2027-06-15',today:{rx:GB,tx:0},week:{rx:GB,tx:0},month:{rx:3*GB,tx:0}}},
  {worker_id:'sin',mode:'download-worker',heartbeat_at:new Date(Date.parse('2027-03-01T12:00:00+08:00')),traffic:{at:Date.parse('2027-03-01T12:00:00+08:00'),day:'2027-03-01',today:{rx:0,tx:0},week:{rx:0,tx:0},month:{rx:5*GB,tx:0},year:{rx:7*GB,tx:0}}},
 ],{localId:'panel',now:ynow});
 assert.strictEqual(yagg.year.total,20*GB,'年度=本机10+老线本月兜底3+旧线7');
 assert.ok(!yagg.lines.find(l=>l.id==='sin'),'旧线不列行');
 assert.strictEqual(yagg.cumulative.total,20*GB,'累计=本机10+老线兜底3+旧线7，永不清零');}
// 外部播放汇总：各线播放分项相加，旧线只计累计
{const pnow=Date.parse('2027-06-15T12:00:00+08:00');
 const plocal={since:pnow,caps:{},lineStatus:[],today:{rx:0,tx:0,lines:[]},week:{rx:0,tx:0,lines:[]},month:{rx:0,tx:0,lines:[]},year:{rx:0,tx:0,lines:[]},cumulative:{rx:0,tx:0,lines:[]},play:{today:1*GB,week:2*GB,month:3*GB,year:4*GB,cumulative:5*GB}};
 const pagg=aggregateTraffic(plocal,[
  {worker_id:'idx',mode:'download-worker',heartbeat_at:new Date(pnow-60e3),traffic:{at:pnow-60e3,day:'2027-06-15',today:{rx:0,tx:0},week:{rx:0,tx:0},month:{rx:0,tx:0},play:{today:10*GB,week:10*GB,month:10*GB,year:10*GB,cumulative:20*GB}}},
 ],{localId:'panel',now:pnow});
 assert.strictEqual(pagg.play.today,11*GB,'播放今日汇总');
 assert.strictEqual(pagg.play.cumulative,25*GB,'播放累计汇总');}
console.log('TRAFFIC_AGGREGATE_TEST_PASS');
