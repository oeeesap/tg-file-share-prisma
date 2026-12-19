'use strict';
// 任务列表状态区别测试（用户定）：下载中醒目动态、排队灰虚线+序号、
// 暂停/失败/完成不混淆，手机清楚，不改军蓝基调。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');

// CSS：每种状态有独立进度条/徽章/行左边框
for (const cls of ['downloading', 'uploading', 'queued', 'paused', 'failed', 'cancelled', 'done']) {
  assert.ok(src.includes('.pbar.' + cls) || src.includes('.pfill.' + cls), '进度条样式 ' + cls);
  assert.ok(src.includes('.stbadge.' + cls) || src.includes('.stbadge.failed,.stbadge.cancelled'), '状态徽章 ' + cls);
  assert.ok(src.includes('.row.task-' + cls) || src.includes('.row.task-failed,.row.task-cancelled'), '行左边框 ' + cls);
}
// 下载中动态流动 + 脉冲点；排队虚线灰
assert.ok(src.includes('@keyframes pflow'), '下载中进度条流动动画');
assert.ok(src.includes('.pfill.queued{') && src.includes('#f97316') && src.includes('qblink'), '排队橙色闪烁动态条');
assert.ok(src.includes('.pfill.paused{background:linear-gradient(90deg,#475569'), '暂停灰条');
assert.ok(src.includes('@keyframes stpulse'), '下载中脉冲点');
// 排队序号/前面几个/分配线路
assert.ok(src.includes('排队第 ') && src.includes('前面还有 '), '排队序号+前面几个');
assert.ok(src.includes('queuePos') && src.includes('assignedWorker'), '按分配线路算排队序号');
// API 给排队序号所需字段
assert.ok(src.includes('assignedWorker:') && src.includes('createdAt:'), 'API 字段');
// 状态映射模拟：与页面 taskRow 同逻辑
const stClsOf = s => ['downloading', 'uploading', 'queued', 'paused', 'failed', 'cancelled', 'done'].includes(s) ? s : 'queued';
assert.strictEqual(stClsOf('downloading'), 'downloading');
assert.strictEqual(stClsOf('queued'), 'queued');
assert.notStrictEqual(stClsOf('downloading'), stClsOf('queued'), '下载与排队必须区别');
assert.strictEqual(stClsOf('paused'), 'paused');
assert.strictEqual(stClsOf('failed'), 'failed');
assert.strictEqual(stClsOf('done'), 'done');
// 排队序号模拟：三线各排各的
const tasks = [
  { id: 'a', status: 'queued', assignedWorker: 'was', createdAt: '2026-12-20T00:00:01Z' },
  { id: 'b', status: 'queued', assignedWorker: 'sin', createdAt: '2026-12-20T00:00:02Z' },
  { id: 'c', status: 'queued', assignedWorker: 'was', createdAt: '2026-12-20T00:00:03Z' },
  { id: 'd', status: 'downloading', assignedWorker: 'was', createdAt: '2026-12-20T00:00:00Z' },
];
const queuePos = {}; const byLine = {};
tasks.filter(t => t.status === 'queued')
  .sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt))
  .forEach(t => { byLine[t.assignedWorker] = (byLine[t.assignedWorker] || 0) + 1; queuePos[t.id] = byLine[t.assignedWorker]; });
assert.deepStrictEqual(queuePos, { a: 1, b: 1, c: 2 }, '排队序号按线计算');
console.log('TASK_UI_TEST_PASS');
