'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createPairStore } = require('../src/pair-claim');

// --- 配对逻辑 ---
let t = 1000000;
const store = createPairStore({ ttlMs: 600000, now: () => t });
assert.strictEqual(store.claim('ABCD1234'), 'pending', '未批准应 pending');
assert.strictEqual(store.claim('ABCD1234'), 'pending', '重复轮询仍 pending');
assert.strictEqual(store.approve('ABCD1234'), true, '批准应成功');
assert.strictEqual(store.claim('ABCD1234'), 'approved', '批准后应领到');
assert.strictEqual(store.claim('ABCD1234'), 'pending', '一次性：第二次领不到');
// 坏 code 不建条目、不泄露
assert.strictEqual(store.claim('bad!'), 'pending');
assert.strictEqual(store.approve('bad!'), false, '坏 code 批准应失败');
assert.strictEqual(store.approve(''), false);
// 过期：批准后 10 分钟不领作废
store.approve('WXYZ9876');
t += 600001;
assert.strictEqual(store.claim('WXYZ9876'), 'pending', '过期应领不到');
// 限流：同 IP 每分钟 60 次
const s2 = createPairStore({ now: () => t });
for (let i = 0; i < 60; i++) assert.strictEqual(s2.allowIp('1.2.3.4'), true);
assert.strictEqual(s2.allowIp('1.2.3.4'), false, '超限应拒绝');
assert.strictEqual(s2.allowIp('5.6.7.8'), true, '别的 IP 不受影响');

// --- server 接线：claim/approve 路由 + 验签 + 复用 bootstrap cfg ---
const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
assert(server.includes("'/api/pair-claim'") && server.includes("'/api/pair-approve'"), 'server 缺配对路由');
assert(server.includes('createPairStore') && server.includes('bootstrapCfgOut()'), '配对未复用 bootstrap cfg');
const approveBlock = server.slice(server.indexOf("'/api/pair-approve'"));
assert(approveBlock.slice(0, 300).includes('verifyBootstrapToken')
  && approveBlock.slice(0, 300).includes('403'), 'pair-approve 必须验签不过 403');

// --- pair-worker.js 端到端：stub 主控批准后写盘，不打印 cfg ---
const fakeCfg = { databaseUrl: 'postgres://fake', marker: 'PAIR_TEST_CFG' };
let approvedCode = null;
const stub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    let code = '';
    try { code = JSON.parse(raw).code || ''; } catch {}
    if (req.url === '/api/pair-claim' && code && code === approvedCode) {
      approvedCode = null; // 一次性
      return res.end(JSON.stringify(fakeCfg));
    }
    res.end(JSON.stringify({ pending: true }));
  });
});
stub.listen(0, '127.0.0.1', () => {
  const port = stub.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-test-'));
  const child = spawn(process.execPath,
    [path.join(__dirname, '..', 'deploy', 'pair-worker.js')],
    { env: { ...process.env, PAIR_BASE: 'http://127.0.0.1:' + port, DATA_DIR: dataDir, PAIR_INTERVAL_MS: '100', PAIR_TIMEOUT_MS: '15000' } });
  let out = '';
  child.stdout.on('data', d => {
    out += d;
    const m = out.match(/PAIR_CODE=([A-Z0-9]{8})/);
    if (m && !approvedCode) approvedCode = m[1]; // 模拟本地签名批准
  });
  child.on('close', code => {
    stub.close();
    try {
      assert.strictEqual(code, 0, 'pair-worker 应成功退出');
      assert(out.includes('PAIR_OK'), '应打印 PAIR_OK');
      assert(!out.includes('PAIR_TEST_CFG') && !out.includes('postgres://'), '绝不打印 cfg 内容');
      const file = path.join(dataDir, 'tg-file-share-config.json');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), fakeCfg, 'cfg 应写盘');
      assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, 'cfg 文件应 600');
      console.log('pair-worker-test PASS');
    } catch (e) { console.error(e); process.exit(1); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });
});
