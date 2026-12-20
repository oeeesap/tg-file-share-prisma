'use strict';
/** 转码搬 IDX：只有 TRANSCODE_WORKER=本线 才启用，华盛顿保持暂停。子进程隔离 env。 */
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
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx').paused, false, 'idx 线应启用转码');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx').enabledHere, true);
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'was').paused, true, '华盛顿应保持暂停');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'sin').paused, true, '新加坡不转码');
assert.strictEqual(health({}, 'was').paused, true, '默认暂停');
assert.strictEqual(health({ TRANSCODE_ENABLED: '1' }, 'was').paused, false, '显式启用仍可用');
// IDX 启动脚本必须带 TRANSCODE_WORKER=idx，且不动 8080 保活约定
const sh = require('fs').readFileSync('deploy/idx-download-worker.sh', 'utf8');
assert.ok(sh.includes('export TRANSCODE_WORKER=idx'));
assert.ok(sh.includes('else unset TRANSCODE_WORKER'), 'idx-tw 不启用转码');
assert.strictEqual(health({ TRANSCODE_WORKER: 'idx' }, 'idx-tw').paused, true, '台湾线不转码');
assert.ok(!sh.includes('TRANSCODE_ENABLED=1'));
console.log('TRANSCODE_WORKER_TEST_PASS');
