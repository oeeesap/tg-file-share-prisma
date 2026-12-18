// 第二下载线协调防回退：分配/归属/通知隔离/面板隔离
const fs = require('fs');
const assert = require('assert');
const offlineSrc = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const serverSrc = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
assert(offlineSrc.includes('assigned_worker'), '任务分配列');
assert(offlineSrc.includes('lease_until'), '租约');
assert(offlineSrc.includes("status='queued'"), '原子领取条件');
assert(offlineSrc.includes('WORKER_MODE) return false'), '第二线不发完成通知');
assert(offlineSrc.includes('app_workers'), '心跳表');
assert(serverSrc.includes('WORKER_MODE ? null : bindWebhook'), '第二线不绑 webhook');
assert(serverSrc.includes('山茶手记'), '第二线根路径伪装个人小站');
assert(serverSrc.includes('新加坡（第二线）'), '首页下载机器选择');
assert(serverSrc.includes('/api/download-worker'), '下载机器保存接口');
console.log('DOWNLOAD_WORKER_TEST_PASS');
assert(serverSrc.includes('workerbadge sin') && serverSrc.includes('workerbadge was'), '下载列表机器徽章区分');
assert(serverSrc.includes("worker: (t.workerId || t.assignedWorker"), '任务接口暴露下载机器');
assert(serverSrc.includes('flagcdn.com/w40/sg.png') && serverSrc.includes('flagcdn.com/w40/us.png'), '机器国旗图片');
