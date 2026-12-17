'use strict';
/**
 * 多机器人入口：第二机器人（如 @xlooop_bot）只做“发地址下载”入口，
 * 主机器人继续负责分片存档/双频道镜像/播放取片，两者不抢活。
 *
 * 为什么第二机器人不能直接当主机器人用：
 * - file_id 是按机器人隔离的：发给 xlooop 的文件，主机器人拿不到；
 *   分片也只能由存它的那个机器人取。所以第二机器人只收地址/种子，
 *   下载成果仍由主机器人存进主/备份频道，完成地址回第二机器人私聊。
 * - 每个机器人同一时间只能有一个 webhook（或 getUpdates 轮询，二选一）。
 *   把 xlooop 的 webhook 绑到本服务 /webhook2，会顶掉它原来绑的服务；
 *   如果 xlooop 还在别的程序上工作，那边就收不到消息了。接入前要确认
 *   xlooop 没有在别处用，或接受它以后只做极速影音中心入口。
 */

// 完成/失败通知路由：离线任务的 chatId 用 bot2:<id> 标记来源，
// tgSend 看到前缀就改用第二机器人的 token 发回它的私聊。
const BOT2_PREFIX = 'bot2:';
const bot2ChatId = id => BOT2_PREFIX + String(id);
const isBot2ChatId = id => typeof id === 'string' && id.startsWith(BOT2_PREFIX);
const stripBot2ChatId = id => isBot2ChatId(id) ? id.slice(BOT2_PREFIX.length) : id;

const DOWNLOAD_LINK_RE = /^(ed2k:\/\/|magnet:\?|thunder:\/\/|qqdl:\/\/|flashget:\/\/|https?:\/\/|ftp:\/\/)/i;
const isDownloadLink = text => DOWNLOAD_LINK_RE.test(String(text || '').trim());

/** 第二机器人收到一条私聊消息时该怎么处理（纯判定，方便测试） */
function decideBot2Action(msg) {
  if (!msg || !msg.chat) return 'ignore';
  if (msg.chat.type !== 'private') return 'ignore'; // 频道/群不接：存档角色只归主机器人管
  const text = String(msg.text || '').trim();
  if (/^\/(start|help)\b/.test(text)) return 'start';
  if (/^\/offline\b/.test(text)) return 'offline';
  if (isDownloadLink(text)) return 'link';
  const f = msg.document;
  if (f && /\.torrent$/i.test(f.file_name || '')) return 'torrent';
  if (msg.document || msg.video || msg.audio || msg.voice || msg.animation || msg.photo) return 'file-guide';
  return 'ignore';
}

/** 接入前冲突检查：第二机器人 token 不能和主机器人是同一个 */
function bot2Conflict(mainToken, mainUsername, token2, username2) {
  if (!token2) return null;
  if (mainToken && token2 === mainToken) return '这就是主机器人自己的 token，不用重复填';
  if (mainUsername && username2 && username2.toLowerCase() === String(mainUsername).toLowerCase())
    return '这个 token 还是主机器人 @' + mainUsername + ' 的，要填另一个机器人的';
  return null;
}

module.exports = { BOT2_PREFIX, bot2ChatId, isBot2ChatId, stripBot2ChatId, isDownloadLink, decideBot2Action, bot2Conflict };
