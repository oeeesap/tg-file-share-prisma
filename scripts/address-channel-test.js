// 地址频道本地测试：名字带「地址/链接」接为地址频道，不抢主/备份、
// 不占备份位；移除只清地址位；完成通知同步接线（离线/网页上传/直发）
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { decideChannelRole, removalAction, isAddressTitle, queueLinkFromText, shouldAdoptAddressChannel } = require('../src/dual');

const dual = { primaryId: '-1001', primaryKind: 'channel', backupId: '-1002', addressId: '' };
// 双频道已满，第三个名字带地址 -> 地址频道（不被忽略、不抢位）
assert.strictEqual(decideChannelRole(dual, '-1003', '℡xlkkcccc机器人-地址'), 'new-address');
assert.strictEqual(decideChannelRole(dual, '-1003', '完成链接'), 'new-address');
// 双频道已满、地址位空着，名字不带地址也认地址频道（实测频道名「xlooop-影视2号-备份库」）
assert.strictEqual(decideChannelRole(dual, '-1003', 'xlooop-影视2号-备份库'), 'new-address');
assert.strictEqual(decideChannelRole(dual, '-1003', '随便频道'), 'new-address');
// 主/备份/地址都齐了，第四个仍忽略不抢位
assert.strictEqual(decideChannelRole({ ...dual, addressId: '-1003' }, '-1004', '随便频道'), 'ignore-third');
// 备份位还空着时，地址频道也不占备份位（之后真备份还能接）
assert.strictEqual(decideChannelRole({ ...dual, backupId: '' }, '-1003', '机器人-地址'), 'new-address');
assert.strictEqual(decideChannelRole({ ...dual, backupId: '' }, '-1003', '备份频道'), 'new-backup');
// 主频道还没建时，地址频道也不当主存档
assert.strictEqual(decideChannelRole(
  { primaryId: '111', primaryKind: 'private', backupId: '', addressId: '' }, '-1003', '地址'), 'new-address');
// 地址位已有别的频道：新的带地址频道不顶替
assert.strictEqual(decideChannelRole({ ...dual, addressId: '-1003' }, '-1004', '新地址'), 'ignore-third');
// 已有角色按 id 认，改名带地址也不变角色
assert.strictEqual(decideChannelRole({ ...dual, addressId: '-1003' }, '-1001', '主地址'), 'primary');
assert.strictEqual(decideChannelRole({ ...dual, addressId: '-1003' }, '-1002', '备份地址'), 'backup');
assert.strictEqual(decideChannelRole({ ...dual, addressId: '-1003' }, '-1003', '改名了'), 'address');
assert.strictEqual(isAddressTitle('℡xlkkcccc机器人-地址'), true);
assert.strictEqual(isAddressTitle('xlkk-机器人-影视℡'), false);
assert.strictEqual(isAddressTitle(''), false);

// 移除：地址频道只清地址位，绝不提升存分片；主/备份逻辑不变
assert.strictEqual(removalAction({ ...dual, addressId: '-1003' }, '-1003'), 'clear-address');
assert.strictEqual(removalAction({ ...dual, addressId: '-1003' }, '-1001'), 'promote-backup');
assert.strictEqual(removalAction({ ...dual, addressId: '-1003' }, '-1002'), 'clear-backup');
assert.strictEqual(removalAction({ primaryId: '-1001', backupId: '', addressId: '-1003' }, '-1001'), 'clear-primary');

// 地址频道发地址排队：下载地址算指令，机器人自己的完成消息绝不算（防循环）
assert.strictEqual(queueLinkFromText('magnet:?xt=urn:btih:ABC'), 'magnet:?xt=urn:btih:ABC');
assert.strictEqual(queueLinkFromText('ed2k://|file|a.mp4|1|HASH|/'), 'ed2k://|file|a.mp4|1|HASH|/');
assert.strictEqual(queueLinkFromText('https://example.com/a.mp4'), 'https://example.com/a.mp4');
assert.strictEqual(queueLinkFromText('thunder://QUFB'), 'thunder://QUFB');
assert.strictEqual(queueLinkFromText('https://example.com/p/a.mp4', ['yss.xccde.nyc.mn']),
  'https://example.com/p/a.mp4'); // 外站 /p/ 直链不误伤
assert.strictEqual(queueLinkFromText(
  '✅ 离线下载完成：a.mp4\n▶️ 播放地址：https://yss.xccde.nyc.mn/p/CODE\n⬇️ 下载地址：https://yss.xccde.nyc.mn/d/CODE',
  ['yss.xccde.nyc.mn']), null);
assert.strictEqual(queueLinkFromText('🔗 地址频道已接通：以后下载/上传完成'), null);
assert.strictEqual(queueLinkFromText('https://yss.xccde.nyc.mn/p/CODE', ['yss.xccde.nyc.mn']), null);
assert.strictEqual(queueLinkFromText('随便聊聊'), null);
assert.strictEqual(queueLinkFromText(''), null);

// 接线
const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
const off = fs.readFileSync(path.join(__dirname, '../src/offline.js'), 'utf8');
assert.ok(src.includes('async function notifyAddressChannel'), 'address notify exists');
assert.ok(src.includes("role === 'new-address'"), 'webhook connects address channel');
assert.ok(src.includes("action === 'clear-address'"), 'removal clears address only');
assert.ok(src.includes('addressId: ADDRESS_CHAT_ID'), 'role decision passes addressId');
assert.ok(src.includes('mcm.chat.title)'), 'role decision passes title');
assert.ok(src.includes('name="addressChatId"'), 'setup manual fallback');
assert.ok(src.includes('addressChat: addressChannel()'), 'health exposes addressChat');
assert.ok(src.includes('addressChatId: ADDRESS_CHAT_ID'), 'config backup includes address channel');
assert.ok(src.includes('await notifyAddressChannel(text, target)'), 'web upload syncs address');
assert.ok(src.includes('await notifyAddressChannel(doneText, chatId)'), 'direct file syncs address');
assert.ok(src.includes('String(ADDRESS_CHAT_ID)]'), 'address channel posts ignored');
assert.ok(off.includes('notifyAddress(text, target)'), 'offline done syncs address');
assert.ok(off.includes('notifyId(chatId) || addressChatId()'), 'address-only notify fallback');
assert.ok(src.includes('queueLinkFromText(msg.text'), 'address channel link queues download');
assert.ok(src.includes('offline.createTask(link, req, null)'), 'channel task notifies owner+address');
assert.ok(src.includes('offline.createTorrentTask(buf, chanFile.fileName, req, null)'), 'channel torrent queues');
// 地址频道绝不能进分片路径（分片/镜像函数体内不出现地址频道）
const chunkFns = src.slice(src.indexOf('async function copyChunkTo'), src.indexOf('// ---------- 离线下载'));
assert.ok(chunkFns.includes('sendChunkToTelegram') && !chunkFns.includes('ADDRESS_CHAT_ID'),
  'chunks never go to address channel');

// 自动认领：功能上线前加好的频道，接通事件被吞，靠 channel_post 认领
assert.strictEqual(shouldAdoptAddressChannel(dual, '-1003', '℡xlkkcccc机器人-地址', false), true);
assert.strictEqual(shouldAdoptAddressChannel(dual, '-1003', '随便名字', true), true); // 发下载地址也认
assert.strictEqual(shouldAdoptAddressChannel(dual, '-1003', '随便名字', false), false);
assert.strictEqual(shouldAdoptAddressChannel(dual, '-1001', '地址', true), false); // 主频道不认
assert.strictEqual(shouldAdoptAddressChannel(dual, '-1002', '地址', true), false); // 备份不认
assert.strictEqual(shouldAdoptAddressChannel({ ...dual, addressId: '-1003' }, '-1004', '地址', true), false); // 已有地址位不顶替
assert.ok(src.includes('shouldAdoptAddressChannel('), 'webhook auto-adopts address channel');
assert.ok(src.includes('edited_channel_post'), 'edited channel post also handled');
assert.ok(src.includes('没给「发消息/发布」权限'), 'no-post-permission notifies owner');

console.log('ADDRESS_CHANNEL_TEST_PASS');
