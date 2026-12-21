'use strict';
// 台湾 IDX 下载线 idx-tw（2026-12-20）：cap3、总cap11、selector/徽章台湾国旗+idx路线-tw标签、
// 脚本参数化 WORKER_ID/PORT8081、转码只 idx(1919) 不在 idx-tw 启用。
const assert = require('assert');
const fs = require('fs');
const off = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const srv = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const sh = fs.readFileSync(__dirname + '/../deploy/idx-download-worker.sh', 'utf8');
assert.ok(off.includes("'idx-tw': 3"), 'idx-tw cap3');
assert.ok(off.includes("AUTO_WORKERS.map(id => workerFresh(id))"), 'idx-tw 心跳参与分流');
assert.ok(off.includes("'idx-tw'") && off.includes('AUTO_WORKERS'), '台湾线在自动候选');
assert.ok(off.includes("IN ('sin','idx','idx-tw','idx-fr','vps-us')"), '台湾线掉线换线接管');
assert.ok(off.includes('idx路线-tw'), '队列文案 idx路线-tw');
assert.ok(srv.includes('value="idx-tw"') && srv.includes('idx路线-tw'), 'selector idx路线-tw');
assert.ok(srv.includes('flagcdn.com/w40/tw.png') && srv.includes('idx路线-tw'), '台湾国旗图片徽章 idx路线-tw');
assert.ok(srv.includes("'idx-tw'"), '任务接口/路由认 idx-tw');
assert.ok(sh.includes('WORKER_ID="${WORKER_ID:-idx}"'), '脚本 WORKER_ID 参数化');
assert.ok(sh.includes('PORT:-8081'), '默认端口8081');
assert.ok(sh.includes('if [ "$WORKER_ID" = "idx" ]; then export TRANSCODE_WORKER=idx; else unset TRANSCODE_WORKER; fi'), '转码只 idx 启用，idx-tw 不启用');
console.log('IDX_TW_LINE_TEST_PASS');
