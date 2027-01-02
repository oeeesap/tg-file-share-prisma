'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { parseBootstrapCfg, missingFields, envFromCfg, bootstrapPull } = require('../src/bootstrap-pull');

assert.deepStrictEqual(parseBootstrapCfg({ BOOTSTRAP_CFG: 'https://x.example/api/bootstrap-cfg|tok.en' }),
  { url: 'https://x.example/api/bootstrap-cfg', token: 'tok.en' });
assert.deepStrictEqual(parseBootstrapCfg({ BOOTSTRAP_URL: 'https://x.example/a', BOOTSTRAP_TOKEN: 't' }),
  { url: 'https://x.example/a', token: 't' });
assert.strictEqual(parseBootstrapCfg({}), null);

const full = { databaseUrl: 'postgresql://u:p@h/db', botToken: 'bt-secret-1', storageChatId: '-100', playAsmSecret: 'ps-secret-2', webhookSecret: 'ws' };
assert.deepStrictEqual(missingFields(full), []);
assert.deepStrictEqual(missingFields({}), ['databaseUrl', 'botToken', 'storageChatId', 'playAsmSecret']);
const env = envFromCfg(full);
assert.strictEqual(env.DATABASE_URL, full.databaseUrl);
assert.strictEqual(env.PLAY_ASM_SECRET, 'ps-secret-2');
assert.ok(!('BASE_URL' in env), '不设 BASE_URL 防抢 webhook');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-'));
  const logs = [];
  let seenHeader = '';
  const okFetch = async (url, opts) => {
    seenHeader = opts.headers['x-bootstrap-token'];
    return { ok: true, json: async () => full };
  };
  let r = await bootstrapPull({ env: { BOOTSTRAP_CFG: 'https://x.example/api/bootstrap-cfg|tok.en' }, dataDir: dir, fetchImpl: okFetch, log: m => logs.push(m), noSleep: true });
  assert.strictEqual(r.source, 'pull'); assert.strictEqual(seenHeader, 'tok.en');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'tg-file-share-config.json'), 'utf8')).botToken, 'bt-secret-1');
  assert.ok(fs.readFileSync(path.join(dir, 'bootstrap.env'), 'utf8').includes('export DATABASE_URL='));
  assert.strictEqual(fs.statSync(path.join(dir, 'tg-file-share-config.json')).mode & 0o777, 0o600);
  // 拉不到用缓存
  r = await bootstrapPull({ env: { BOOTSTRAP_CFG: 'https://x.example/api/bootstrap-cfg|tok.en' }, dataDir: dir, fetchImpl: async () => { throw new Error('down'); }, log: m => logs.push(m), noSleep: true, tries: 2 });
  assert.strictEqual(r.source, 'cache');
  // 无缓存不阻塞
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'boot2-'));
  r = await bootstrapPull({ env: {}, dataDir: dir2, log: m => logs.push(m), noSleep: true });
  assert.strictEqual(r.source, 'none');
  // http 不拉（防明文泄 token）
  let called = false;
  r = await bootstrapPull({ env: { BOOTSTRAP_CFG: 'http://x.example/a|tok' }, dataDir: dir2, fetchImpl: async () => { called = true; }, log: m => logs.push(m), noSleep: true });
  assert.strictEqual(called, false);
  // 日志绝不含密钥值
  for (const secret of [full.databaseUrl, 'bt', 'ps-secret-2', 'tok.en'])
    assert.ok(!logs.join('\n').includes(secret), '日志泄密: ' + secret);
  // 接线
  const root = path.join(__dirname, '..');
  assert.ok(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').includes('railway-start.sh'));
  assert.ok(!fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').includes('prisma db push'));
  const start = fs.readFileSync(path.join(root, 'deploy/railway-start.sh'), 'utf8');
  for (const n of ['bootstrap-pull.js', 'ASSEMBLER', 'railway-nl', 'bootstrap.env']) assert.ok(start.includes(n), 'start 缺 ' + n);
  assert.ok(fs.readFileSync(path.join(root, 'src/offline.js'), 'utf8').includes("'railway-nl': 0"), 'railway-nl 须 cap0');
  console.log('bootstrap-pull-test PASS');
})().catch(e => { console.error(e); process.exit(1); });
