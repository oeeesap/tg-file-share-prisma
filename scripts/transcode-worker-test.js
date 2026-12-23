'use strict';
/** 转码 2026-12-23 已从 idx 挪走先停：TRANSCODE_WORKER 单独不启用，idx 永不做执行端。子进程隔离 env。 */
const assert = require('assert');
const { execFileSync } = require('child_process');
function health(env, workerId) {
  const out = execFileSync(process.execPath, ['-e', `
    const tc = require('./src/transcode')({ DATA_DIR: '/tmp', CHUNK_BYTES: 4194304,
      sendChunkToTelegram: async () => ({}), getPrisma: () => null, listShares: async () => [],
      mediaKind: () => 'video', inputUrlFor: () => '', isDownloadBusy: () => 0,
      workerId: ${JSON.stringify(workerId)} });
    console.log(JSON.stringify(tc.health()));`],
    { env: { ...process.env, TRANSCODE_ENABLED: '', TRANSCODE_WORKER: '', ...env }, encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop());
}
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx').paused, true, 'idx 已挪走转码，不再领');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx').enabledHere, false);
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx').executor, null, 'health 如实显示暂无执行端');
assert.strictEqual(health({ TRANSCODE_ENABLED: '1' }, 'idx').paused, true, 'idx 永不做转码执行端');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'was').paused, true, '华盛顿应保持暂停');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'sin').paused, true, '新加坡不转码');
assert.strictEqual(health({}, 'was').paused, true, '默认暂停');
assert.strictEqual(health({ TRANSCODE_ENABLED: '1' }, 'was').paused, false, '显式启用仍可用');
// IDX 启动脚本所有线都不启用转码，且不动 8080 保活约定
const sh = require('fs').readFileSync('deploy/idx-download-worker.sh', 'utf8');
assert.ok(!sh.includes('export TRANSCODE_WORKER=idx'), 'idx 不再启用转码');
assert.ok(sh.includes('unset TRANSCODE_WORKER TRANSCODE_ENABLED'), 'IDX 线不启用转码');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx-tw').paused, true, '台湾线不转码');
assert.ok(!sh.includes('TRANSCODE_ENABLED=1'));
console.log('TRANSCODE_WORKER_TEST_PASS');
