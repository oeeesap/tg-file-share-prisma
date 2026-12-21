'use strict';
/** Aiven 影子转生产安全入口（2026-12-21 Supabase egress 超额）防回归。
 * 校验通过+计数一致才切、旧串加密保留可回滚、切后影子同库停同步。 */
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const sh = require('../src/shadow-ledger');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

(async () => {
  const prod = 'postgres://u:p@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true';
  const aiven = 'postgres://avnadmin:secret@tg-ledger.example.aivencloud.com:15515/defaultdb?sslmode=require';

  // 同库判定：忽略 query 差异（connection_limit 等），主机不同不算同库
  assert(sh.sameDatabaseUrl(aiven, aiven + '&connection_limit=3'));
  assert(!sh.sameDatabaseUrl(aiven, prod));
  assert(!sh.sameDatabaseUrl('', aiven));

  // 计数比对：一致为空，不一致逐表报数，缺计数也算不一致
  const counts = { FileShare: 253, offline_tasks: 243, file_variants: 682, tv_channels: 111, tv_meta: 12, dedupe_log: 40, dedupe_counter: 1 };
  assert.deepStrictEqual(sh.countsDiff(counts, { ...counts }), []);
  const diff = sh.countsDiff(counts, { ...counts, FileShare: 254, tv_meta: 13 });
  assert.deepStrictEqual(diff.map(d => d.table), ['FileShare', 'tv_meta']);
  assert.strictEqual(diff[0].shadow, 253); assert.strictEqual(diff[0].production, 254);
  assert(sh.countsDiff(null, counts).length === 7);

  // 旧生产串加密保留：密文不含明文，可解回
  const encPrev = sh.encryptUrl(prod, 'adminpw');
  assert(!encPrev.includes('supabase') && !encPrev.includes('pooler'));
  assert.strictEqual(sh.decryptUrl(encPrev, 'adminpw'), prod);

  // 切后同库：init 直接进 production 状态，不连影子、不开同步/回放
  const cfg = { shadowDatabaseUrlEnc: sh.encryptUrl(aiven, 'adminpw'),
    shadowCounts: counts, shadowVerify: { ok: true } };
  const ledger = sh.createShadowLedger({
    getProductionPrisma: () => null, getProductionUrl: () => aiven + '&connection_limit=3',
    getAdminPassword: () => 'adminpw', cfg, saveCfg: () => {}, backupDir: '/tmp', passive: false,
  });
  const h = await ledger.init();
  assert.strictEqual(h.state, 'production');
  assert.strictEqual(h.sameAsProduction, true);
  assert.strictEqual(ledger.startImport().state, 'production', '同库导入应跳过');
  assert.strictEqual((await ledger.replayCheck()).state, 'production', '同库回放应跳过');
  assert.strictEqual((await ledger.importSnapshot()).state, 'production', '同库同步应跳过');
  assert.strictEqual(ledger.promotionUrl(), aiven);

  // server 接线：按钮/二次确认/密码/计数拒绝/持久化标志/回滚/health 标识
  const srv = read('src/server.js');
  for (const n of ['切Aiven为生产账本', '切回Supabase（回滚）', 'cfg.allowAivenProduction === true',
    'cfg.prevDatabaseUrlEnc = encryptLedgerUrl', 'delete cfg.allowAivenProduction',
    'countsDiff(sh.counts, await productionCounts())', '影子计数与生产不一致，已拒绝切换',
    "action === 'promote' || action === 'rollback'", 'passwordOk(req.body?.adminPassword)',
    'ledgerPromote: { available: true', 'scheduleSetupRestart()',
    '各下载线和影视站还要逐个换同一条 Aiven 连接串，否则分叉'])
    assert(srv.includes(n), 'server 缺接线 ' + n);
  assert((srv.match(/confirm\(/g) || []).length >= 2, '切换应二次 confirm');
  const shadowSrc = read('src/shadow-ledger.js');
  for (const n of ['sameAsProduction', "state.state = 'production'", 'promotionUrl'])
    assert(shadowSrc.includes(n), 'shadow 缺接线 ' + n);
  assert(!srv.includes('？\\n'), 'setup内联脚本confirm不能含单反斜杠n，模板渲染后会断脚本');
  console.log('AIVEN_PROMOTE_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
