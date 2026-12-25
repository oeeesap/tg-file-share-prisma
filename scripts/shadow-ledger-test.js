'use strict';
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const sh = require('../src/shadow-ledger');
(async () => {
  const prod = 'postgres://u:p@prod.example:5432/db?sslmode=require';
  const shadow = 'postgres://avnadmin:secret@tg-ledger.example.aivencloud.com:15515/defaultdb?sslmode=require';
  assert.throws(() => sh.assertShadowUrl(prod, prod), /同一个/);
  assert.strictEqual(sh.assertShadowUrl(shadow, prod), shadow);
  assert(sh.withPoolLimit(shadow).includes('connection_limit=2'));
  assert(sh.withPoolLimit(shadow, 9).includes('connection_limit=2'));
  const enc = sh.encryptUrl(shadow, 'adminpw');
  assert(!enc.includes('secret') && !enc.includes('aivencloud'));
  assert.strictEqual(sh.decryptUrl(enc, 'adminpw'), shadow);
  const tables = { FileShare: [{ id: '1', shortCode: 'abc', chunks: JSON.stringify([{ messageId: 9, size: 4 }]) }],
    offline_tasks: [{ id: 't1', status: 'done', share_code: 'abc', chunks_json: '[]' }],
    file_variants: [], tv_channels: [{ id: 'tv1' }], tv_meta: [{ key: 'k', value: 'v' }] };
  const sum = sh.summarizeTables(tables);
  assert.strictEqual(sum.counts.FileShare, 1); assert.strictEqual(sum.shareChunks.chunks, 1);
  // mock shadow db: 记录 SQL，验证 upsert+prune 只动影子表
  const sqls = [];
  const cols = { FileShare: ['id','shortCode','chunks'], offline_tasks: ['id','status','share_code','chunks_json'],
    file_variants: ['id'], tv_channels: ['id'], tv_meta: ['key','value'] };
  const db = {
    $executeRawUnsafe: async sql => { sqls.push(sql); return sql.startsWith('DELETE') ? 1 : 1; },
    $queryRawUnsafe: async (sql, schema, table) => (cols[table] || []).map(c => ({ column_name: c, data_type: 'text' })),
  };
  let prog=null; const r = await sh.syncSnapshot(db, { tables }, pr=>{prog=pr;});
  assert(prog && prog.totalRows===4 && prog.doneRows===4, '批量同步进度');
  assert.strictEqual(r.FileShare.upserted, 1); assert.strictEqual(r.tv_meta.upserted, 1);
  assert(sqls.some(s => s.includes('ON CONFLICT') && s.includes('DO UPDATE')));
  assert(sqls.some(s => s.startsWith('DELETE FROM')));
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  for (const n of ['createShadowLedger', 'shadowLedger: shadowLedger.health()', '/api/shadow-ledger',
    'Aiven 多影子轮换', 'shadowLedger.init()', 'startImport', "action === 'status'", 'dbProvider', '不能填生产格', 'ALLOW_AIVEN_PRODUCTION'])
    assert(server.includes(n), 'server 缺接线 ' + n);
  const vps = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'vps-postgres-hot-standby.sh'), 'utf8');
  assert(vps.includes("listen_addresses = 'localhost'") && vps.includes('read -r -s'));
  
  // 多影子轮换：跳过生产槽、轮流选
  const fake=[{id:'slot1',configured:true,sameAsProduction:true},{id:'slot2',configured:true},{id:'slot3',configured:true}];
  assert.strictEqual(sh.pickNextSlot(fake,null).id,'slot2');
  assert.strictEqual(sh.pickNextSlot(fake,'slot2').id,'slot3');
  assert.strictEqual(sh.pickNextSlot(fake,'slot3').id,'slot2');
  assert.strictEqual(sh.extractAivenUri({service:{service_uri:'postgres://x'}}),'postgres://x');
  const uri=await sh.fetchAivenUri({project:'xch666000-111d',service:'pg-724b54b',token:'t'},
    async (url,opt)=>{assert(url.includes('/project/xch666000-111d/service/pg-724b54b'));assert(opt.headers.Authorization.startsWith('aivenv1 '));
      return {ok:true,json:async()=>({service:{service_uri:'postgres://avnadmin:p@h.aivencloud.com:1/defaultdb?sslmode=require'}})};});
  assert(uri.includes('aivencloud'));
  for(const n of ['shadowSlotsHtml','aiven-fetch','rotateOnce','data-shact']) assert(server.includes(n),'缺 '+n);
  // 一键整合：整套备份→逐槽同步同一份→报最新完整版；六槽齐
  assert.deepStrictEqual(sh.SLOT_DEFS.map(x=>x.id),['slot1','slot2','slot3','slot4','slot5','slot6']);
  for(const n of ['consolidateLedgers','一键整合全部账本',"action === 'integrate'",'newestComplete','ledgerIntegrate'])
    assert(server.includes(n),'缺一键整合 '+n);
  // 整合被重启打断自愈（2026-12-25 影子5卡40分钟）：状态落cfg、开机自动续跑、未校验槽自动整合
  for(const n of ['integrateInterrupted','persistIntegrate','开机自动续跑一键整合','verifyOk === null'])
    assert(server.includes(n),'缺整合自愈 '+n);
  const shadowSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'shadow-ledger.js'), 'utf8');
  assert(shadowSrc.includes('SHADOW_IMPORT_TIMEOUT_MS') && shadowSrc.includes('影子同步超时断开'), '缺同步超时看门狗');
  console.log('SHADOW_LEDGER_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
