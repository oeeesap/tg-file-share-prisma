'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const bk = require('../src/backup');

(async () => {
  // 加密往返 + 错密码解不开
  const plain = Buffer.from(JSON.stringify({ hello: '账本', n: 123 }));
  const enc = bk.encryptBackup(plain, 'mypassword');
  assert(!enc.includes('账本'), '密文不应含明文');
  assert.deepStrictEqual(JSON.parse(bk.decryptBackup(enc, 'mypassword').toString()), { hello: '账本', n: 123 });
  assert.throws(() => bk.decryptBackup(enc, 'wrong'), /管理密码不对/);
  assert.throws(() => bk.encryptBackup(plain, ''), /管理密码/);
  assert.throws(() => bk.decryptBackup(Buffer.from('nope'), 'x'), /不是账本备份/);

  // 导出/恢复往返（假 prisma）
  const tables = {
    FileShare: [{ id: 'a1', shortCode: 'AbC12345', fileName: '电影.mp4', sizeBytes: 12345678901n,
      telegramFileId: 'fid', chatId: '-1001', messageId: 42, downloads: 3, isPublic: true,
      createdAt: new Date('2026-12-17T00:00:00Z'), chunks: '[{"fileId":"x"}]' }],
    offline_tasks: [{ id: 't1', link: 'magnet:?xt=urn:btih:abc', kind: 'magnet', name: 'x.mp4', size: 999n, status: 'done', progress: 100 }],
    file_variants: [], tv_channels: [{ id: 'c1', name: '湖南卫视', url: 'https://x/y.m3u8', favorite: true, sort: 1 }],
    tv_meta: [{ key: 'seeded', value: '1' }],
  };
  const srcPrisma = { $queryRawUnsafe: async sql => {
    const m = sql.match(/FROM "(\w+)"/); return tables[m[1]] || [];
  } };
  const data = await bk.exportLedger(srcPrisma, { config: { botToken: 'secret-token' } });
  assert.strictEqual(data.counts.FileShare, 1);
  assert.strictEqual(data.tables.FileShare[0].sizeBytes.$bigint, '12345678901');
  const round = JSON.parse(bk.decryptBackup(
    bk.encryptBackup(Buffer.from(JSON.stringify(data)), 'pw1234'), 'pw1234').toString());
  assert.strictEqual(round.config.botToken, 'secret-token');

  // 恢复：按列类型转换、只补缺失（ON CONFLICT DO NOTHING）、多余列忽略
  const colTypes = {
    FileShare: { id: 'text', shortCode: 'text', fileName: 'text', sizeBytes: 'bigint', telegramFileId: 'text',
      chatId: 'text', messageId: 'integer', downloads: 'integer', isPublic: 'boolean',
      createdAt: 'timestamp without time zone', chunks: 'text' },
    offline_tasks: { id: 'text', link: 'text', kind: 'text', name: 'text', size: 'bigint', status: 'text', progress: 'double precision' },
    file_variants: { id: 'text' }, tv_channels: { id: 'text', name: 'text', url: 'text', favorite: 'boolean', sort: 'integer' },
    tv_meta: { key: 'text', value: 'text' },
  };
  const inserted = [];
  const dstPrisma = {
    $queryRawUnsafe: async (sql, schema, table) =>
      Object.entries(colTypes[table] || {}).map(([column_name, data_type]) => ({ column_name, data_type })),
    $executeRawUnsafe: async (sql, ...params) => { inserted.push({ sql, params }); return 1; },
  };
  const result = await bk.importLedger(dstPrisma, round);
  assert.strictEqual(result.FileShare.inserted, 1);
  assert.strictEqual(result.tv_channels.inserted, 1);
  const fsInsert = inserted.find(i => i.sql.includes('"FileShare"'));
  assert(fsInsert.sql.includes('ON CONFLICT DO NOTHING'));
  assert(fsInsert.params.includes(12345678901n), 'bigint 应转回 BigInt');
  assert(fsInsert.params.some(v => v instanceof Date), '日期应转回 Date');
  // 表不存在跳过
  const noTable = { $queryRawUnsafe: async () => [], $executeRawUnsafe: async () => 0 };
  const r2 = await bk.importLedger(noTable, round);
  assert.strictEqual(r2.FileShare.missingTable, true);

  // 调度/保留策略
  assert.strictEqual(bk.backupDue(null, Date.now(), 86400000), true);
  assert.strictEqual(bk.backupDue(new Date(Date.now() - 3600000).toISOString(), Date.now(), 86400000), false);
  assert.strictEqual(bk.backupDue(new Date(Date.now() - 90000000).toISOString(), Date.now(), 86400000), true);
  assert.deepStrictEqual(
    bk.pruneList(['ledger-backup-20261210-0100.tgfsbak', 'ledger-backup-20261217-0100.tgfsbak', 'ledger-backup-20261215-0100.tgfsbak'], 2),
    ['ledger-backup-20261210-0100.tgfsbak']);
  assert(/^ledger-backup-\d{8}-\d{4}\.tgfsbak$/.test(bk.backupFileName()));

  // 接线断言：定时、频道发送、setup 卡、恢复入口、health
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  for (const needle of ['scheduleLedgerBackup()', 'runLedgerBackup', 'sendBackupToChannel',
    '/api/backup-now', '/api/backup-download', '/api/backup-restore', '账本备份（防 Prisma 出事）',
    'ledgerBackup: { lastOkAt'])
    assert(server.includes(needle), 'server.js 缺接线: ' + needle);

  console.log('LEDGER_BACKUP_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
