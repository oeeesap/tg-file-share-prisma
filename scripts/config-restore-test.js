// 配置恢复回归：改名线路压过种子旧名、影子槽进账本备份且空不覆盖
process.env.DATA_DIR = '/tmp/tgfs-config-restore-test';
process.env.ADMIN_PASSWORD = 'testpass123';
const fs = require('fs'); fs.rmSync('/tmp/tgfs-config-restore-test', { recursive: true, force: true });
const assert = require('assert');
const { mergeCustomLines, mergeSavedConfigForBackup } = require('../src/server');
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
console.log('CONFIG_RESTORE_PASS');
