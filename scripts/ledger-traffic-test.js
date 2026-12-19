'use strict';
/** Supabase egress 防回归（2026-12-20 已超额）：高频路径不许全量拉账本。 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const off = read('src/offline.js');
const srv = read('src/server.js');
const movie = read('movie-site/src/server.js');

// 列表投影：stream_state 只取小键，有 hash 不回长 link，不拉 chunks_json
assert(off.includes('TASK_LIST_COLS') && off.includes('TASK_STATE_KEYS'));
assert(!/SELECT \* FROM offline_tasks WHERE id=\$1/.test(off.replace("SELECT * FROM offline_tasks WHERE id=$1 LIMIT 1', id);\n        if (!rows", '')) || off.includes('async get(id)'));
assert(off.includes('listByStatuses') && off.includes('listDuplicateCandidates'));
assert(off.includes('getProbe') && off.includes('scheduleFingerprint'));
assert(off.includes("scheduleQueue({ force: false })"));
// 调度一轮复用快照，不再多次 list(200)
const sched = off.slice(off.indexOf('async function scheduleQueue'), off.indexOf('// 入队：'));
assert(!sched.includes('taskStore.list(200)'), 'scheduleQueue 不许再 list(200)');
assert(sched.includes('listByStatuses') && sched.includes('snapshot'));
// health 聚合 + 分享缓存 + 镜像降频
assert(srv.includes('offline.taskCounts()') && srv.includes('byCodeCache'));
assert(srv.includes('6 * 3600 * 1000'));
// 影视列表 5 分钟缓存
assert(movie.includes('Date.now() - cache.at < 300000'));
console.log('LEDGER_TRAFFIC_TEST_PASS');
