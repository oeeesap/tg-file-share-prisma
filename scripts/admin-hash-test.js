'use strict';
// 管理密码哈希化回归（2026-12-23）：迁移清明文、登录校验、备份新旧格式、第二层不受影响
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const panelLock = require('../src/panel-lock');
const bk = require('../src/backup');
const { encryptUrl, decryptUrl } = require('../src/shadow-ledger');

// 迁移：旧明文 -> 哈希，明文清除，校验对/错
const cfg = { adminPassword: 'oldpass123' };
const m = panelLock.migrateAdminPassword(cfg, '');
assert(m.migrated && m.oldPlain === 'oldpass123');
assert(!('adminPassword' in cfg), '明文必须清除');
assert(panelLock.isAdminHash(cfg.adminPasswordHash));
assert(panelLock.verifyAdminPassword('oldpass123', m.hash), '原密码仍能登录');
assert(!panelLock.verifyAdminPassword('wrong', m.hash));
// 已是哈希：幂等；残留明文也清
const cfg2 = { adminPasswordHash: m.hash, adminPassword: 'oldpass123' };
const m2 = panelLock.migrateAdminPassword(cfg2, '');
assert.strictEqual(m2.hash, m.hash); assert(!('adminPassword' in cfg2));
// 环境变量明文来源
const cfg3 = {};
assert(panelLock.migrateAdminPassword(cfg3, 'envpass').migrated);
assert(panelLock.verifyAdminPassword('envpass', cfg3.adminPasswordHash));

// 旧备份 v1：管理密码可解，错密码/哈希解不开
const plain = Buffer.from(JSON.stringify({ hello: '账本' }));
const v1 = bk.encryptBackup(plain, 'oldpass123');
assert.deepStrictEqual(JSON.parse(bk.decryptBackup(v1, 'oldpass123').toString()), { hello: '账本' });
assert.throws(() => bk.decryptBackup(v1, 'wrong'), /管理密码不对/);
assert.throws(() => bk.decryptBackup(v1, m.hash), /旧格式备份/);

// 新备份 v2：哈希加密，管理密码和哈希都能解，错密码解不开
const v2 = bk.encryptBackupWithHash(plain, m.hash);
assert(JSON.parse(v2.subarray(0, v2.indexOf(0x0a)).toString()).v === 2);
assert.deepStrictEqual(JSON.parse(bk.decryptBackup(v2, 'oldpass123').toString()), { hello: '账本' });
assert.deepStrictEqual(JSON.parse(bk.decryptBackup(v2, m.hash).toString()), { hello: '账本' });
assert.throws(() => bk.decryptBackup(v2, 'wrong'), /管理密码不对/);
assert.throws(() => bk.encryptBackupWithHash(plain, ''), /管理密码/);

// 换钥：旧明文加密的连接串 -> 哈希材料重加密后可解
const encOld = encryptUrl('postgres://u:p@h/db', 'oldpass123');
const encNew = encryptUrl(decryptUrl(encOld, 'oldpass123'), m.hash);
assert.strictEqual(decryptUrl(encNew, m.hash), 'postgres://u:p@h/db');
assert.throws(() => decryptUrl(encNew, 'oldpass123'));

// 第二层不受影响：面板密码不能与管理密码相同（传哈希也判得出）
assert(panelLock.panelPasswordProblem('oldpass123', m.hash).includes('不能和管理密码相同'));
assert.strictEqual(panelLock.panelPasswordProblem('panel999', m.hash), '');
const panelHash = panelLock.hashPanelPassword('panel999');
assert(panelLock.verifyPanelPassword('panel999', panelHash));
const tok = panelLock.unlockToken(panelHash, m.hash, Date.now() + 60000);
assert(panelLock.isUnlocked('tgfs_unlock=' + encodeURIComponent(tok), panelHash, m.hash));

// 源码断言：明文不再写 cfg/app_config/备份配置
const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
assert(!/cfg\.adminPassword\s*=/.test(server), 'cfg 不得写明文');
assert(!/adminPassword:\s*ADMIN/.test(server), '配置备份不得带明文');
assert(server.includes('adminPasswordHash: ADMIN_PASSWORD_HASH'));
assert(server.includes('encryptBackupWithHash'));
assert(!server.includes('getAdminPassword'));

console.log('ADMIN_HASH_TEST_PASS');
