'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { bot2ChatId, isBot2ChatId, stripBot2ChatId, isDownloadLink, decideBot2Action, bot2Conflict } = require('../src/multibot');

// 通知路由标记
assert.strictEqual(bot2ChatId(123), 'bot2:123');
assert.ok(isBot2ChatId('bot2:123'));
assert.ok(!isBot2ChatId('123'));
assert.ok(!isBot2ChatId(123));
assert.strictEqual(stripBot2ChatId('bot2:123'), '123');
assert.strictEqual(stripBot2ChatId('-100123'), '-100123');

// 地址识别（与主机器人一致的协议）
for (const u of ['magnet:?xt=urn:btih:ABC', 'ed2k://|file|x|1|h|/', 'thunder://AA', 'qqdl://x', 'flashget://x', 'https://a.b/c.mp4', 'http://a.b/c', 'ftp://a.b/c'])
  assert.ok(isDownloadLink(u), u);
assert.ok(!isDownloadLink('你好'));
assert.ok(!isDownloadLink('/start'));

// 动作判定：只接私聊，频道/群不碰存档角色
const priv = extra => ({ chat: { id: 1, type: 'private' }, ...extra });
assert.strictEqual(decideBot2Action(priv({ text: '/start' })), 'start');
assert.strictEqual(decideBot2Action(priv({ text: '/offline' })), 'offline');
assert.strictEqual(decideBot2Action(priv({ text: 'magnet:?xt=urn:btih:ABC' })), 'link');
assert.strictEqual(decideBot2Action(priv({ document: { file_name: 'a.torrent' } })), 'torrent');
assert.strictEqual(decideBot2Action(priv({ document: { file_name: 'a.mp4' } })), 'file-guide');
assert.strictEqual(decideBot2Action(priv({ text: '你好' })), 'ignore');
assert.strictEqual(decideBot2Action({ chat: { id: -1001, type: 'channel' }, text: 'magnet:?xt=urn:btih:ABC' }), 'ignore');
assert.strictEqual(decideBot2Action(null), 'ignore');

// 冲突：不能把主机器人 token 再填一遍
assert.ok(bot2Conflict('111:aaa', 'xlkkcccc789_bot', '111:aaa', 'xlkkcccc789_bot'));
assert.ok(bot2Conflict('111:aaa', 'xlkkcccc789_bot', '222:bbb', 'XLKKCCCC789_BOT'));
assert.strictEqual(bot2Conflict('111:aaa', 'xlkkcccc789_bot', '222:bbb', 'xlooop_bot'), null);
assert.strictEqual(bot2Conflict('111:aaa', 'xlkkcccc789_bot', '', ''), null);

// 接线断言：server.js 真的挂了 /webhook2、setup 字段、通知路由、health
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
for (const needle of ["app.post('/webhook2'", 'name="botToken2"', 'bindWebhook2', 'bot2ChatId(chatId)',
  'isBot2ChatId(chatId)', 'bot2Username', "allowed_updates: ['message']", 'deleteWebhook'])
  assert.ok(src.includes(needle), 'server.js 缺接线: ' + needle);
// 第二机器人不能碰存档角色：webhook2 段落里不许出现存档/备份/地址频道赋值
const seg = src.slice(src.indexOf("app.post('/webhook2'"), src.indexOf("app.post('/webhook',"));
assert.ok(!/STORAGE_CHAT_ID\s*=|BACKUP_CHAT_ID\s*=|ADDRESS_CHAT_ID\s*=/.test(seg), 'webhook2 不许改存档角色');


// 通知目标落库断言：排队重启不丢 bot2 来源（2026-12-18 xlooop 后面没收到地址）
const off = fs.readFileSync(path.join(__dirname, '..', 'src', 'offline.js'), 'utf8');
for (const needle of ['persistedNotify', 'rememberNotify', 'notifyChatId',
  'const source = chatId || persistedNotify(task)',
  'requiredNotifyTargets(source)',
  'const nChat = ctx.chatId || persistedNotify(next)',
  'await rememberNotify(task, chatId)',
  'await rememberNotify(existing, chatId)'])
  assert.ok(off.includes(needle), 'offline.js 缺通知落库接线: ' + needle);

console.log('MULTIBOT_TEST_PASS');
