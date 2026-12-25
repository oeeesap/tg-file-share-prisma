'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
process.env.DATA_DIR = fs.mkdtempSync(path.join(require('os').tmpdir(), 'db-pool-test-'));
const srv = require('../src/server');
const sh = require('../src/shadow-ledger');

const aiven = 'postgres://u:p@host.example.aivencloud.com:15515/defaultdb?sslmode=require';
assert(srv.normalizeDatabaseUrl(aiven).includes('connection_limit=3'), 'Aiven 主控限池 3(2026-12-26 面板提速)');
assert(srv.normalizeDatabaseUrl(aiven + '&connection_limit=9').includes('connection_limit=3'), '显式大池压回 3');
assert(srv.normalizeDatabaseUrl(aiven + '&connection_limit=1').includes('connection_limit=1'), '显式 1 保留');
assert.strictEqual(srv.DB_POOL_LIMIT, 3);
assert(srv.normalizeDatabaseUrl(aiven, 1).includes('connection_limit=1'), 'setup 测试连接只占 1 槽');
assert(sh.withPoolLimit(aiven, 9).includes('connection_limit=2'), '影子池上限 2');

const merged = srv.mergeSavedConfigForBackup(
  { botToken: 'new', storageChatId: '', backupChatId: '', customLines: [] },
  { storageChatId: 'saved-storage', backupChatId: 'saved-backup', customLines: [{ host: 'x.example' }] });
assert.strictEqual(merged.storageChatId, 'saved-storage', '空频道不得覆盖账本频道');
assert.strictEqual(merged.backupChatId, 'saved-backup', '空备份频道不得覆盖账本频道');
assert.strictEqual(merged.customLines.length, 1);

const movie = fs.readFileSync(path.join(root, 'movie-site/src/server.js'), 'utf8');
assert(movie.includes('max: 2, connectionTimeoutMillis'), '影视站池上限 2');
const server = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
assert(server.includes('configSyncState') && server.includes('syncConfigWithDb().catch'), '频道恢复失败自动重试');
assert(server.includes('(WORKER_MODE ? 1 : 3)'), '下载/测试线默认只占 1 个连接槽');
assert(server.includes('normalizeDatabaseUrl(b.databaseUrl, 1)'), 'setup 测试连接限 1 槽');
assert(server.includes('remaining connection slots'), '连接满时等待重试而不是直接失败');
console.log('DB_POOL_LIMIT_TEST_PASS');
