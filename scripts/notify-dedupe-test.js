'use strict';
/**
 * 完成通知去重测试（内存任务存储 + 假 tgSend 计数）：
 * 1. 同一任务完成通知只发一条：重复调用、并发调用、多次“重启补发”都不重复
 * 2. 真丢失（done 未标记）补发一次，之后不再发
 * 3. 抢占后崩溃：新鲜抢占不补发（可能正在发），过期抢占补发一次
 * 4. 发送失败释放抢占，重试成功只发一条
 * 5. streamState 被旧快照覆盖时，通知标记不被冲掉（saveStreamState 合并）
 * 6. 更早的未标记完成任务只标记不刷屏；已标记 sent 的永不补发
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tgfs-notify-'));
const sent = [];
let sendOk = true;
let bot2Target = null;
let failChatId = null;
const deps = {
  DATA_DIR, MAX_MB: 2048, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => (Number(n) / 1048576).toFixed(1) + 'MB',
  cleanShareName: n => String(n),
  saveShare: async () => { throw new Error('unused'); },
  sendChunkToTelegram: async () => { throw new Error('unused'); },
  notifyStorageAddress: async () => { throw new Error('离线路径不应再发📥地址消息'); },
  tgSend: async (chatId, text) => {
    if (!sendOk || chatId === failChatId) return { ok: false, error: '模拟失败' };
    sent.push({ chatId, text });
    return { ok: true };
  },
  downloadUrl: c => 'https://example.test/d/' + c,
  shareUrl: c => 'https://example.test/s/' + c,
  playUrl: c => 'https://example.test/p/' + c,
  cfg: {}, saveCfg: () => {},
  getPrisma: () => null,
  getNotifyChatId: () => 'owner-chat',
  getBot2NotifyChatId: () => bot2Target,
  ready: () => ({ ok: true }),
};
const offline = require('../src/offline')(deps);
const { taskStore, notifyDoneOnce, resendLostDoneNotifications, saveStreamState } = offline._test;

let seq = 0;
async function makeDoneTask(streamState) {
  const task = { id: 'task-' + (++seq), link: 'magnet:?xt=urn:btih:x', kind: 'magnet-bt',
    name: '影片' + seq + '.mp4', size: 100 * 1048576, hash: '', status: 'downloading' };
  await taskStore.create(task);
  await taskStore.update(task.id, { status: 'done', progress: 100, shareCode: 'code' + seq });
  if (streamState != null) await taskStore.update(task.id, { streamState: JSON.stringify(streamState) });
  const stored = await taskStore.get(task.id);
  stored.updatedAt = new Date(); stored.createdAt = new Date();
  return stored;
}
const stateOf = async id => JSON.parse((await taskStore.get(id)).streamState || '{}');

(async () => {
  // 1. 正常完成只发一条：重复 + 并发 + 多次补发都不重复
  const t1 = await makeDoneTask({ doneCodes: ['code1'] });
  assert.strictEqual(await notifyDoneOnce(t1, '✅ 完成1', null), true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(await notifyDoneOnce(t1, '✅ 完成1', null), false);
  await Promise.all([notifyDoneOnce(t1, '✅ 完成1', null), notifyDoneOnce(t1, '✅ 完成1', null)]);
  await resendLostDoneNotifications();
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 1, '重复调用/补发不应再发');
  assert.strictEqual((await stateOf(t1.id)).notifyState, 'sent');
  assert.deepStrictEqual((await stateOf(t1.id)).doneCodes, ['code1'], '合并标记不能冲掉 doneCodes');
  console.log('1. 只发一条 ok');

  // 2. 真丢失补发一次
  const t2 = await makeDoneTask({});
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 2, '未标记的最近完成任务应补发一次');
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 2, '补发后不应再发');
  console.log('2. 真丢失补发一次 ok');

  // 3a. 新鲜抢占（可能正在发送/刚崩溃）不补发
  const t3 = await makeDoneTask({ notifyState: 'claiming', notifyClaimAt: Date.now() });
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 2, '新鲜抢占不应补发');
  // 3b. 抢占过期（抢占后崩溃、消息真丢了）补发一次
  await taskStore.update(t3.id, { streamState: JSON.stringify(
    { notifyState: 'claiming', notifyClaimAt: Date.now() - 10 * 60 * 1000 }) });
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 3, '过期抢占应补发一次');
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 3);
  console.log('3. 抢占过期补发 ok');

  // 4. 发送失败释放抢占，重试只发一条
  const t4 = await makeDoneTask({});
  sendOk = false;
  assert.strictEqual(await notifyDoneOnce(t4, '✅ 完成4', null), false);
  assert.strictEqual(sent.length, 3);
  assert.strictEqual((await stateOf(t4.id)).notifyState, undefined, '发送失败应释放抢占');
  sendOk = true;
  assert.strictEqual(await notifyDoneOnce(t4, '✅ 完成4', null), true);
  assert.strictEqual(sent.length, 4);
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 4);
  console.log('4. 发送失败重试 ok');

  // 5. 旧快照 saveStreamState 不能冲掉通知标记
  const stale = { ...(await taskStore.get(t4.id)), streamState: JSON.stringify({ doneCodes: ['code4'] }) };
  await saveStreamState(stale, { doneCodes: ['code4'], fileIndex: 1 });
  const st5 = await stateOf(t4.id);
  assert.strictEqual(st5.notifyState, 'sent', '旧快照覆盖不能冲掉 sent 标记');
  assert.strictEqual(st5.fileIndex, 1);
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 4, '标记被覆盖场景下补发仍不应重复');
  console.log('5. 标记不被覆盖 ok');

  // 6. 多个未标记完成任务：全部逐条补发（旧版只补最新一条、其余误标记 sent，
  // 2026-12-19 下午多条完成地址被吞，防丢改版后一条都不能少）
  const tOld = await makeDoneTask({});
  const tNew = await makeDoneTask({});
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 6, '多个未标记应全部补发');
  assert.ok(sent.some(s => s.text.includes(tOld.name)), '较早的也要补发');
  assert.ok(sent.some(s => s.text.includes(tNew.name)), '最新的也要补发');
  assert.strictEqual((await stateOf(tOld.id)).notifyState, 'sent');
  assert.strictEqual((await stateOf(tNew.id)).notifyState, 'sent');
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length, 6, '补发后不重复');
  console.log('6. 多条积压全部补发 ok');

  // 7. 通知目标落库：排队期间重启 chatId 丢了（传 null），仍发回来源 bot2 私聊，不回落主机器人
  const t7 = await makeDoneTask({ notifyChatId: 'bot2:999' });
  assert.strictEqual(await notifyDoneOnce(t7, '✅ 完成7', null), true);
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(sent.length, 8, 'xlooop 主发 + 主机器人副本');
  assert.deepStrictEqual(sent.slice(6, 8).map(x => x.chatId), ['owner-chat', 'bot2:999'], '主+xlooop 双私聊');
  assert.strictEqual((await stateOf(t7.id)).notifyChatId, 'bot2:999', '标记合并不能冲掉通知目标');
  console.log('7. bot2 通知目标落库 ok');

  // 8. 双发备份：主机器人发的任务完成，主+xlooop 都收；xlooop 发的也双收
  bot2Target = 'bot2:999';
  const t8 = await makeDoneTask({});
  assert.strictEqual(await notifyDoneOnce(t8, '✅ 完成8', 'owner-chat'), true);
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual(sent.slice(8).map(x => x.chatId), ['owner-chat', 'bot2:999']);
  const t9 = await makeDoneTask({ notifyChatId: 'bot2:999' });
  assert.strictEqual(await notifyDoneOnce(t9, '✅ 完成9', null), true);
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual(sent.slice(10).map(x => x.chatId), ['owner-chat', 'bot2:999']);
  console.log('8. 主+xlooop 双发 ok');

  // 9. 第二私聊失败：不得标 sent；重试只补 bot2，主私聊不重复
  const before9 = sent.length;
  const t10 = await makeDoneTask({});
  failChatId = 'bot2:999';
  assert.strictEqual(await notifyDoneOnce(t10, '✅ 完成10', 'owner-chat'), false);
  let st10 = await stateOf(t10.id);
  assert.notStrictEqual(st10.notifyState, 'sent', 'bot2 失败不得标 sent');
  assert.strictEqual(st10.notifyTargets.main.ok, true);
  assert.strictEqual(st10.notifyTargets.bot2.ok, false);
  failChatId = null;
  assert.strictEqual(await notifyDoneOnce(t10, '✅ 完成10', 'owner-chat'), true);
  assert.deepStrictEqual(sent.slice(before9).map(x => x.chatId), ['owner-chat', 'bot2:999'],
    '重试只补失败的 bot2，主私聊不重复');
  st10 = await stateOf(t10.id);
  assert.strictEqual(st10.notifyState, 'sent');
  assert.strictEqual(st10.notifyTargets.bot2.ok, true);
  console.log('9. bot2 失败不标 sent、只补失败目标 ok');

  // 10. 来源落到频道（负数 id）：频道不能冒充私聊确认，必须双私聊都发
  const before10 = sent.length;
  const t11 = await makeDoneTask({ notifyChatId: '-100123456' });
  assert.strictEqual(await notifyDoneOnce(t11, '✅ 完成11', null), true);
  assert.deepStrictEqual(sent.slice(before10).map(x => x.chatId), ['owner-chat', 'bot2:999'],
    '频道来源也要双私聊');
  console.log('10. 频道来源双私聊 ok');

  // 11. 2026-12-20 圈出的 5 条：旧 sent 也一次性双私聊补发，之后不重复
  const names = ['The.Institute.S02E04.1080p.mp4', '16.Episode.16.1080p.mkv',
    'Lanterns.1x02.1080p.mkv', 'Lanterns.1x01.1080p.mkv', '19 2160p.HD.mkv'];
  const exactTasks = [];
  for (const name of names) {
    const t = await makeDoneTask({ notifyState: 'sent', notifiedDone: true });
    await taskStore.update(t.id, { name });
    exactTasks.push(t);
  }
  const before11 = sent.length;
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length - before11, 10, '5 条各双私聊补发');
  for (const t of exactTasks) {
    const st = await stateOf(t.id);
    assert.ok(st.notifyResend20261220At, '补发标记落库');
    assert.strictEqual(st.notifyTargets.main.ok, true);
    assert.strictEqual(st.notifyTargets.bot2.ok, true);
  }
  await resendLostDoneNotifications();
  assert.strictEqual(sent.length - before11, 10, '补发后不重复');
  console.log('11. 2026-12-20 五条一次性补发 ok');

  console.log('notify-dedupe-test 全部通过，共发送', sent.length, '条');
})().catch(e => { console.error(e); process.exit(1); });
