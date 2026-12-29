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
// 下载中动态流动 + 脉冲点；排队紫色闪烁；出错红色 XXX
assert.ok(src.includes('@keyframes pflow'), '下载中进度条流动动画');
assert.ok(src.includes('.pfill.downloading,.pfill.uploading{background:linear-gradient(90deg,#0284c7,#38bdf8)'), '下载中蓝条不变');
assert.ok(src.includes('.pfill.queued{') && src.includes('#8b5cf6') && src.includes('qblink'), '排队紫色闪烁动态条');
assert.ok(src.includes('.pfill.failed{width:100%!important') && src.includes('#dc2626'), '出错红色满条');
assert.ok(src.includes('.pfill.failed::after{content:"XXX'), '出错进度条带 XXX');
assert.ok(src.includes("failed:'XXX 出错'") && src.includes("t.status==='failed'?'XXX 出错'"), '出错徽章/标签带 XXX');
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
// 排序模拟：与页面 sortedTasks 同逻辑，正在下载 5 条置顶
assert.ok(src.includes('const taskStatusRank={downloading:0,uploading:0,queued:1,paused:2,failed:3,cancelled:4,done:5}'), '状态排序映射');
assert.ok(src.includes('const active=sortedTasks.filter'), '活动列表使用排序后任务');
const taskStatusRank = { downloading: 0, uploading: 0, queued: 1, paused: 2, failed: 3, cancelled: 4, done: 5 };
const taskLineRank = { was: 0, sin: 1, 'vps-us': 2 };
const seekRank = t => (['downloading', 'uploading'].includes(t.status) && t.displayState === 'seeking') ? 1 : 0;
const sortTasks = rows => [...rows].sort((a, b) =>
  ((taskStatusRank[a.status] ?? 6) - (taskStatusRank[b.status] ?? 6))
  || (seekRank(a) - seekRank(b))
  || ((taskLineRank[a.worker || a.assignedWorker] ?? 0) - (taskLineRank[b.worker || b.assignedWorker] ?? 0))
  || (new Date(a.createdAt || 0) - new Date(b.createdAt || 0))
  || String(a.id).localeCompare(String(b.id)));
const mixed = [
  { id: 'done1', status: 'done', worker: 'was', createdAt: '2026-12-20T00:00:01Z' },
  { id: 'q-vps', status: 'queued', worker: 'vps-us', createdAt: '2026-12-20T00:00:02Z' },
  { id: 'd-vps2', status: 'downloading', worker: 'vps-us', createdAt: '2026-12-20T00:00:07Z' },
  { id: 'failed1', status: 'failed', worker: 'was', createdAt: '2026-12-20T00:00:03Z' },
  { id: 'd-sin2', status: 'downloading', worker: 'sin', createdAt: '2026-12-20T00:00:06Z' },
  { id: 'paused1', status: 'paused', worker: 'sin', createdAt: '2026-12-20T00:00:04Z' },
  { id: 'd-was', status: 'downloading', worker: 'was', createdAt: '2026-12-20T00:00:08Z' },
  { id: 'q-was', status: 'queued', worker: 'was', createdAt: '2026-12-20T00:00:09Z' },
  { id: 'd-vps1', status: 'uploading', worker: 'vps-us', createdAt: '2026-12-20T00:00:05Z' },
  { id: 'd-sin1', status: 'downloading', worker: 'sin', createdAt: '2026-12-20T00:00:05Z' },
  { id: 'cancelled1', status: 'cancelled', worker: 'was', createdAt: '2026-12-20T00:00:10Z' },
];
assert.deepStrictEqual(sortTasks(mixed).map(t => t.id),
  ['d-was', 'd-sin1', 'd-sin2', 'd-vps1', 'd-vps2', 'q-was', 'q-vps', 'paused1', 'failed1', 'cancelled1', 'done1'],
  '下载/转存5条置顶，其后排队/暂停/失败/取消/完成，同状态线路+创建时间稳定');
assert.deepStrictEqual(sortTasks([...mixed].reverse()).map(t => t.id), sortTasks(mixed).map(t => t.id), '输入顺序变化不跳动');
// 真下载在前、灰色找源中接下面（用户2026-12-29定）：组内保持线路+创建时间原顺序
assert.ok(src.includes("const seekRank=t=>(['downloading','uploading'].includes(t.status)&&t.displayState==='seeking')?1:0"), '找源中排序分区');
const seekMixed = [
  { id: 'seek-was', status: 'downloading', displayState: 'seeking', worker: 'was', createdAt: '2026-12-20T00:00:01Z' },
  { id: 'real-vps', status: 'downloading', displayState: 'downloading', worker: 'vps-us', createdAt: '2026-12-20T00:00:02Z' },
  { id: 'q1', status: 'queued', worker: 'was', createdAt: '2026-12-20T00:00:03Z' },
  { id: 'real-was', status: 'uploading', displayState: 'downloading', worker: 'was', createdAt: '2026-12-20T00:00:04Z' },
  { id: 'seek-sin', status: 'downloading', displayState: 'seeking', worker: 'sin', createdAt: '2026-12-20T00:00:05Z' },
];
assert.deepStrictEqual(sortTasks(seekMixed).map(t => t.id),
  ['real-was', 'real-vps', 'seek-was', 'seek-sin', 'q1'], '真下载全部在前，找源中接下面，排队其后');
console.log('TASK_UI_TEST_PASS');

assert.ok(src.includes('pausedAutoQueue') && src.includes('暂停自动入队'), '紫色排队显示暂停自动入队');
assert.ok(src.includes("const badgeWorker=['downloading','uploading'].includes(t.status)?t.worker:(t.assignedWorker||t.worker)"),
  '排队徽章用分配线路，与文案一致');
assert.ok(src.includes('重启优先恢复') && src.includes('restartPhase'), 'UI重启优先恢复');

// 面板全宽贴边（用户2026-12-23定）：手机左右到头小内边距，宽屏限宽居中，无横向滚动
assert.ok(src.includes('.wrap{width:100%;max-width:none;margin:0 auto;padding:12px 9px 44px}'), '面板全宽贴边');
assert.ok(src.includes('@media(min-width:1101px){.wrap{max-width:1080px'), '宽屏限1080居中');
assert.ok(src.includes('@media(max-width:560px){.wrap{padding:10px 8px calc(72px'), '手机8px内边距+底部安全区');
assert.ok(!src.includes('.wrap{max-width:820px'), '旧820限宽已去掉');
assert.ok(src.includes('overflow-x:clip'), '防横向滚动且不造滚动容器');
// 手机下滑到底（2026-12-24）：离屏行跳过渲染、手机关毛玻璃/闪烁、刷新保滚动、到底标记
assert.ok(!src.includes('content-visibility:auto'), 'content-visibility 安卓白屏已撤');
assert.ok(src.includes('background:#050f1d') && !src.includes('overscroll-behavior-y:none'), '深色底防白闪且不锁overscroll');
assert.ok(src.includes('touch-action:pan-y'), '原生纵向滚动');
assert.ok(src.includes('__qlim=window.innerWidth<=560?30:80'), '手机排队限量30');
assert.ok(src.includes('__showAllQueued') && src.includes('显示全部（排队'), '排队限量渲染可展开');
assert.ok(src.includes('*{backdrop-filter:none!important'), '手机关毛玻璃防滚动拖死');
assert.ok(src.includes('.stbadge.queued,.pfill.queued,.pfill.failed'), '手机关排队闪烁动画');
assert.ok(src.includes('— 到底了 —'), '底部标记');
assert.ok(src.includes('const __sy=window.scrollY'), '刷新保滚动位置');
console.log('PANEL_FULLWIDTH_TEST_PASS');
