// 双频道备份本地测试：角色判定（第二频道不抢主）、移除提升、
// 读取位置顺序、镜像成功/限流重试/失败不拖垮、回填判定 + 主服务接线
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { decideChannelRole, removalAction, locationsFor, needsMirror, isPermanentMirrorError, mirrorRecord } = require('../src/dual');

(async () => {
  // 角色判定
  assert.strictEqual(decideChannelRole({ primaryId: '111', primaryKind: 'private', backupId: '' }, '-1001'), 'new-primary');
  assert.strictEqual(decideChannelRole({ primaryId: '', primaryKind: 'none', backupId: '' }, '-1001'), 'new-primary');
  // 关键：主频道已是频道时，新频道只能当备份，绝不抢主
  assert.strictEqual(decideChannelRole({ primaryId: '-1001', primaryKind: 'channel', backupId: '' }, '-1002'), 'new-backup');
  // 双频道已满、地址位空着：第三个频道认地址频道（名字不带地址也认）；地址也齐了才忽略
  assert.strictEqual(decideChannelRole({ primaryId: '-1001', primaryKind: 'channel', backupId: '-1002', addressId: '' }, '-1003'), 'new-address');
  assert.strictEqual(decideChannelRole({ primaryId: '-1001', primaryKind: 'channel', backupId: '-1002', addressId: '-1003' }, '-1004'), 'ignore-third');
  assert.strictEqual(decideChannelRole({ primaryId: '-1001', primaryKind: 'channel', backupId: '-1002' }, '-1001'), 'primary');
  assert.strictEqual(decideChannelRole({ primaryId: '-1001', primaryKind: 'channel', backupId: '-1002' }, '-1002'), 'backup');

  // 移除处理
  assert.strictEqual(removalAction({ primaryId: '-1001', backupId: '-1002' }, '-1001'), 'promote-backup');
  assert.strictEqual(removalAction({ primaryId: '-1001', backupId: '-1002' }, '-1002'), 'clear-backup');
  assert.strictEqual(removalAction({ primaryId: '-1001', backupId: '' }, '-1001'), 'clear-primary');
  assert.strictEqual(removalAction({ primaryId: '-1001', backupId: '-1002' }, '-1009'), 'ignore');

  // 读取位置：主在前、备份在后、去重
  const chunk = { fileId: 'A', chatId: '-1001', messageId: 10, size: 4,
    backup: { fileId: 'B', chatId: '-1002', messageId: 20 } };
  assert.deepStrictEqual(locationsFor(chunk).map(l => l.fileId), ['A', 'B']);
  assert.deepStrictEqual(locationsFor({ fileId: 'A', chatId: '-1001', messageId: 10 }).length, 1);
  assert.deepStrictEqual(locationsFor({ fileId: 'A', chatId: '-1001', messageId: 10,
    backup: { fileId: 'A', chatId: '-1001', messageId: 10 } }).length, 1);

  // 回填判定
  assert.strictEqual(needsMirror({ chatId: '-1001', messageId: 10 }, '-1002'), true);
  assert.strictEqual(needsMirror(chunk, '-1002'), false);
  assert.strictEqual(needsMirror({ chatId: '-1002', messageId: 10 }, '-1002'), false);
  assert.strictEqual(needsMirror({ chatId: '-1001', messageId: 10 }, ''), false);
  // 备份频道换了新频道：旧 backup 位置不算，要重新镜像
  assert.strictEqual(needsMirror(chunk, '-1003'), true);

  // 镜像成功
  const rec1 = { fileId: 'A', chatId: '-1001', messageId: 10, size: 4 };
  const okCopy = async (from, mid, to) => ({ fileId: 'B', fileUniqueId: 'u', chatId: to, messageId: 99 });
  assert.strictEqual(await mirrorRecord(rec1, '-1002', okCopy, { sleep: async () => {} }), true);
  assert.strictEqual(rec1.backup.chatId, '-1002');
  assert.strictEqual(rec1.backup.messageId, 99);
  assert.strictEqual(rec1.backupError, undefined);

  // 限流重试后成功
  const rec2 = { fileId: 'A', chatId: '-1001', messageId: 11, size: 4 };
  let calls = 0;
  const flaky = async (from, mid, to) => {
    calls++;
    if (calls < 3) { const e = new Error('Too Many Requests'); e.retryAfter = 1; throw e; }
    return { fileId: 'B2', chatId: to, messageId: 100 };
  };
  assert.strictEqual(await mirrorRecord(rec2, '-1002', flaky, { sleep: async () => {} }), true);
  assert.strictEqual(calls, 3);

  // 镜像彻底失败：不抛错、主记录保留、留 backupError 供回填
  const rec3 = { fileId: 'A', chatId: '-1001', messageId: 12, size: 4 };
  const dead = async () => { throw new Error('chat not found'); };
  assert.strictEqual(await mirrorRecord(rec3, '-1002', dead, { sleep: async () => {} }), false);
  assert.strictEqual(rec3.fileId, 'A');
  assert.ok(rec3.backupError.includes('chat not found'));
  assert.strictEqual(needsMirror(rec3, '-1002'), true); // 回填还会补它

  // 主服务接线
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert.ok(src.includes("require('./dual')"), 'dual module wired');
  assert.ok(src.includes('return mirrorToBackup(rec)'), 'chunk upload dual-writes');
  assert.ok(src.includes('chunks[0].backup') && src.includes('c.backup'), 'read fallback passes backup');
  assert.ok(src.includes('decideChannelRole(') && src.includes("'new-backup'"), 'second channel becomes backup');
  assert.ok(src.includes('promote-backup'), 'primary loss promotes backup');
  assert.ok(src.includes('async function backfillMirror'), 'backfill exists');
  assert.ok(src.includes("backfillMirror('new-backup')"), 'backfill on connect');
  assert.ok(src.includes('dualChannel: dualChannel()'), 'health exposes dualChannel');
  assert.ok(src.includes('name="backupChatId"'), 'setup has backup field');
  assert.ok(src.includes('backupChatId: BACKUP_CHAT_ID'), 'config backup includes backup channel');
  assert.ok(!src.includes('STORAGE_CHAT_ID = String(mcm.chat.id);\n        STORAGE_CHAT_TITLE'),
    'old hijack logic gone');

  // 源消息没了：标死 7 天不反复撞队头；备份侧被踢不标死
  assert.strictEqual(isPermanentMirrorError('Bad Request: message to copy not found'), true);
  assert.strictEqual(isPermanentMirrorError('Forbidden: bot was kicked from the channel chat'), false);
  const rec4 = { fileId: 'A', chatId: '-1001', messageId: 13 };
  const gone = async () => { throw new Error('message to copy not found；fileId 兜底重发也失败：wrong file identifier'); };
  assert.strictEqual(await mirrorRecord(rec4, '-1002', gone, { sleep: async () => {} }), false);
  assert.ok(rec4.backupDeadAt, 'dead marked');
  assert.strictEqual(needsMirror(rec4, '-1002'), false);
  rec4.backupDeadAt = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  assert.strictEqual(needsMirror(rec4, '-1002'), true); // 7 天后自愈重试
  assert.ok(src.includes("sendDocument', { chat_id: toChatId, document: rec.fileId"), 'fileId fallback wired');
  assert.ok(src.includes("app.post('/api/mirror-backfill'"), 'admin mirror trigger wired');
  assert.ok(src.includes('lastError: mirrorState.lastError'), 'health exposes mirror error');

  console.log('DUAL_CHANNEL_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
