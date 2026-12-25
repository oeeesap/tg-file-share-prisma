// 配置恢复回归：改名线路压过种子旧名、影子槽进账本备份且空不覆盖
process.env.DATA_DIR = '/tmp/tgfs-config-restore-test';
process.env.ADMIN_PASSWORD = 'testpass123';
const fs = require('fs'); fs.rmSync('/tmp/tgfs-config-restore-test', { recursive: true, force: true });
const assert = require('assert');
const { mergeCustomLines, mergeSavedConfigForBackup, mergeShadowSlots } = require('../src/server');
// 种子先占 host 旧名，账本 saved 是改名后 nexaclouds线 -> saved 胜
let merged = mergeCustomLines(
  [{ id: 'seed1', name: 'Abasthan线2', host: 'tuba-quick-hamster.abasthan.app' },
   { id: 'seed2', name: 'VPS线路', host: 'vps.example.com' }],
  [{ id: 'custom-x', name: 'nexaclouds线', host: 'tuba-quick-hamster.abasthan.app' }],
  ['tuba-quick-hamster.abasthan.app']);
assert.strictEqual(merged.find(l => l.host.includes('tuba')).name, 'nexaclouds线');
assert.strictEqual(merged.length, 2);
// 已删种子且 saved 没有 -> 不复活
merged = mergeCustomLines([{ id: 's', name: '旧线', host: 'old.example.com' }], [], ['old.example.com']);
assert.strictEqual(merged.length, 0);
// 影子：当前空保留账本，已配置不被空覆盖逻辑（mergeSaved 只补空）
let out = mergeSavedConfigForBackup({ customLines: [], shadowSlots: [] },
  { customLines: [{ name: 'nexaclouds线', host: 'h.example.com' }],
    shadowSlots: [{ id: 'slot1', enc: 'enc1' }], shadowRotateLast: 'slot5' });
assert.strictEqual(out.shadowSlots.length, 1);
assert.strictEqual(out.shadowRotateLast, 'slot5');
out = mergeSavedConfigForBackup({ shadowSlots: [{ id: 'slot1', enc: 'new' }] },
  { shadowSlots: [{ id: 'slot1', enc: 'old' }] });
assert.strictEqual(out.shadowSlots[0].enc, 'new');
// 源码断言：备份写影子、恢复灌回槽位、影子 persist 同步账本
const server = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const shadow = fs.readFileSync(__dirname + '/../src/shadow-ledger.js', 'utf8');
assert.ok(server.includes('shadowSlots: cfg.shadowSlots'));
assert.ok(server.includes('shadowLedger.reloadFromCfg()'));
assert.ok(server.includes('onPersist: scheduleConfigBackup'));
assert.ok(shadow.includes('reloadFromCfg') && shadow.includes('onPersist && onPersist()'));
// 旧主控只有旧slot1，账本有5槽 -> 并集保留5槽不被覆盖
const five=[1,2,3,4,5].map(i=>({id:'slot'+i,enc:'e'+i,accountHint:'a'+i,lastSyncAt:'2026-12-25T12:00:00Z'}));
assert.strictEqual(mergeShadowSlots([{id:'slot1',enc:'old',lastSyncAt:'2026-12-21T00:00:00Z'}],five).length,5);
assert.strictEqual(mergeSavedConfigForBackup({shadowSlots:[{id:'slot1',enc:'old'}]},{shadowSlots:five}).shadowSlots.length,5);
console.log('CONFIG_RESTORE_PASS');
// 2026-12-25 影子5槽丢失回归：读旧配置失败不覆盖、保存同步落账本、旧slot1不压新槽
assert.ok(!server.includes(`SELECT value FROM app_config WHERE key='config'").catch(() => [])`));
assert.ok(server.includes('configPersisted'));
assert.ok(server.includes('backupConfigInFlight'));
const merged2=mergeShadowSlots([{id:'slot1',label:'影子1（旧）',enc:'oldenc',lastSyncAt:'2026-12-25T13:00:00Z'}],
  [{id:'slot1',label:'影子1',enc:'newenc',accountHint:'66666cnn@gmail.com',lastSyncAt:'2026-12-25T12:00:00Z'}]);
assert.strictEqual(merged2[0].enc,'newenc');
console.log('SHADOW_PERSIST_PASS');
