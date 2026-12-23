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
  const data = await bk.exportLedger(srcPrisma, { config: { botToken: 'secret-token' }, traffic: { since: 123, days: { '2026-12-20': { rx: 1, tx: 2 } } } });
  assert.strictEqual(data.counts.FileShare, 1);
  assert.ok(bk.TABLES.includes('app_config'), '备份含 app_config（test_line/config 整套）');
  assert.strictEqual(data.tables.FileShare[0].sizeBytes.$bigint, '12345678901');
  const round = JSON.parse(bk.decryptBackup(
    bk.encryptBackup(Buffer.from(JSON.stringify(data)), 'pw1234'), 'pw1234').toString());
  assert.strictEqual(round.config.botToken, 'secret-token');
  assert.strictEqual(round.traffic.days['2026-12-20'].rx, 1, '备份应带流量快照');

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

  // 批量插入：多行一条 SQL（跨区 pooler 逐行往返会超时丢响应）
  const many = { kind: 'ledger-backup', tables: { FileShare: [], offline_tasks: [], file_variants: [],
    tv_channels: Array.from({ length: 120 }, (_, i) => ({ id: 'c' + i, name: '台' + i, url: 'https://x/' + i, favorite: false, sort: i })),
    tv_meta: [] } };
  const batchCalls = [];
  const batchPrisma = {
    $queryRawUnsafe: async (sql, schema, table) =>
      Object.entries(colTypes[table] || {}).map(([column_name, data_type]) => ({ column_name, data_type })),
    $executeRawUnsafe: async (sql, ...params) => { batchCalls.push({ sql, n: params.length }); return params.length / 5; },
  };
  const r3 = await bk.importLedger(batchPrisma, many);
  assert.strictEqual(r3.tv_channels.inserted, 120);
  assert(batchCalls.length <= 3, '120 行应批量插入，实际调用 ' + batchCalls.length);
  assert(batchCalls[0].sql.includes('),('), '应为多行 VALUES');

  // 整批失败退回逐行：坏行单独计数报原因，其余照常补回
  const flaky = {
    $queryRawUnsafe: batchPrisma.$queryRawUnsafe,
    $executeRawUnsafe: async (sql, ...params) => {
      if (params.includes('bad')) throw new Error('invalid input syntax for test');
      return 1;
    },
  };
  const mixed = { kind: 'ledger-backup', tables: { FileShare: [], offline_tasks: [], file_variants: [],
    tv_channels: [{ id: 'ok1', name: '好台', url: 'https://x/1', favorite: false, sort: 1 },
      { id: 'bad', name: '坏台', url: 'https://x/2', favorite: false, sort: 2 },
      { id: 'ok2', name: '好台2', url: 'https://x/3', favorite: false, sort: 3 }], tv_meta: [] } };
  const r4 = await bk.importLedger(flaky, mixed);
  assert.strictEqual(r4.tv_channels.inserted, 2);
  assert.strictEqual(r4.tv_channels.failed, 1);
  assert(r4.tv_channels.errors[0].includes('bad'), '失败原因应带行 id');

  // 调度/保留策略
  assert.strictEqual(bk.backupDue(null, Date.now(), 86400000), true);
  assert.strictEqual(bk.backupDue(new Date(Date.now() - 3600000).toISOString(), Date.now(), 86400000), false);
  assert.strictEqual(bk.backupDue(new Date(Date.now() - 90000000).toISOString(), Date.now(), 86400000), true);
  assert.deepStrictEqual(
    bk.pruneList(['ledger-backup-20261210-0100.tgfsbak', 'ledger-backup-20261217-0100.tgfsbak', 'ledger-backup-20261215-0100.tgfsbak'], 2),
    ['ledger-backup-20261210-0100.tgfsbak']);
  assert(/^ledger-backup-\d{8}-\d{4}\.tgfsbak$/.test(bk.backupFileName()));


  // 限流重试：429 retry_after 后成功 / 多次429放弃 / 只重试失败目标
  assert.strictEqual(bk.parseRetryAfter({ parameters: { retry_after: 9 } }), 9);
  assert.strictEqual(bk.parseRetryAfter(null, 'Too Many Requests: retry after 3'), 3);
  const waits = []; const fakeSleep = async ms => waits.push(ms);
  let n = 0;
  const sr1 = await bk.sendWithRetry(async () => (++n < 3
    ? { ok: false, error: 'Too Many Requests: retry after 9', retryAfterSec: 9 }
    : { ok: true, messageId: 42 }), { sleep: fakeSleep });
  assert(sr1.ok && sr1.attempts === 3 && sr1.messageId === 42);
  assert.deepStrictEqual(waits, [10000, 10000]);
  const sr2 = await bk.sendWithRetry(async () => ({ ok: false, error: 'Too Many Requests: retry after 9', retryAfterSec: 9 }),
    { sleep: fakeSleep, maxAttempts: 3 });
  assert(!sr2.ok && sr2.attempts === 3 && /retry after 9/.test(sr2.error));
  // 双频道一成一败：成功目标只发1次，失败目标重试到成功
  const calls = { primary: 0, backup: 0 };
  for (const key of ['primary', 'backup'])
    await bk.sendWithRetry(async () => { calls[key]++;
      return key === 'backup' && calls[key] < 2
        ? { ok: false, error: 'retry after 1', retryAfterSec: 1 } : { ok: true }; }, { sleep: fakeSleep });
  assert.deepStrictEqual(calls, { primary: 1, backup: 2 });

  // 接线断言：定时、频道发送、setup 卡、恢复入口、health
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  for (const needle of ['scheduleLedgerBackup()', 'runLedgerBackup', 'sendBackupToChannel',
    '/api/backup-now', '/api/backup-download', '/api/backup-restore', '/api/backup-restore-local',
    '从服务器本地备份恢复', 'bklocal', 'mergeSnapshot', 'traffic.snapshot()', 'pgbouncer', '账本备份（防 Prisma 出事）',
    'ledgerBackup: { lastOkAt', 'sendWithRetry', 'resendPendingBackup', 'ledgerBackupPending'])
    assert(server.includes(needle), 'server.js 缺接线: ' + needle);

  console.log('LEDGER_BACKUP_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
