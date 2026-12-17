'use strict';
/**
 * 双频道备份（防封一个）：
 * - 分片先发主频道，再用 copyMessage 在电报服务端镜像一份到第二频道
 *   （不经服务器下载/上传，不占源站流量），分片记录里存 backup 位置。
 * - 读取时主位置取不到（频道被封/删、消息没了、换 bot 后 file_id 失效）
 *   自动切备份位置；两边都可再用原消息 copyMessage 恢复新 file_id。
 * - 机器人被封：新机器人加进任一频道当管理员，靠 chatId+messageId 恢复。
 * - 一个频道出事：另一个频道分片齐全，继续播/下；补上新第二频道后
 *   后台回填镜像（backfill），把缺备份的分片重新镜像齐。
 */

/** 机器人被加为某频道管理员时，这个频道该当什么角色。
 *  关键：主频道已是频道时，新频道只能当备份，绝不能像旧逻辑那样
 *  直接抢占主存档（那样加第二频道反而把主频道顶掉）。 */
function decideChannelRole({ primaryId, primaryKind, backupId }, chatId) {
  const id = String(chatId);
  if (primaryId && String(primaryId) === id) return 'primary'; // 主频道重新加回
  if (backupId && String(backupId) === id) return 'backup'; // 备份频道重新加回
  if (!primaryId || primaryKind !== 'channel') return 'new-primary';
  if (!backupId) return 'new-backup';
  return 'ignore-third'; // 已有双频道，第三个不抢位
}

/** 机器人被移出某频道时怎么办。主频道没了就把备份提升为主，
 *  新分片先单写，等用户再加一个第二频道后回填镜像补齐。 */
function removalAction({ primaryId, backupId }, chatId) {
  const id = String(chatId);
  if (primaryId && String(primaryId) === id) return backupId ? 'promote-backup' : 'clear-primary';
  if (backupId && String(backupId) === id) return 'clear-backup';
  return 'ignore';
}

/** 一片的全部存放位置（主在前、备份在后，去重）。 */
function locationsFor(chunk) {
  const locs = [];
  const push = l => {
    if (!l || (!l.fileId && !l.messageId)) return;
    const key = `${l.chatId || ''}:${l.messageId || ''}:${l.fileId || ''}`;
    if (!locs.some(x => x._key === key))
      locs.push({ fileId: l.fileId || null, chatId: l.chatId ?? null, messageId: l.messageId ?? null, _key: key });
  };
  push(chunk);
  push(chunk?.backup);
  return locs.map(({ _key, ...l }) => l);
}

/** 这片还缺不缺备份镜像（回填扫描用）。已在备份频道里的片不用镜像。 */
function needsMirror(chunk, backupId) {
  if (!backupId || !chunk?.messageId || !chunk?.chatId) return false;
  if (String(chunk.chatId) === String(backupId)) return false;
  if (chunk.backup?.messageId && String(chunk.backup.chatId) === String(backupId)) return false;
  return true;
}

/**
 * 把一片镜像到备份频道。copyFn(fromChatId, messageId, toChatId)
 * 成功返回 {fileId,fileUniqueId,chatId,messageId}，失败抛错
 * （电报限流时 err.retryAfter 秒）。镜像失败不抛给上层：
 * 主分片已经存好，不能因为备份频道抖动把整个下载判失败；
 * 缺的备份由后台回填补齐，记录里留 backupError 说明原因。
 */
async function mirrorRecord(rec, backupId, copyFn, opts = {}) {
  if (!needsMirror(rec, backupId)) return !!rec?.backup;
  const retries = opts.retries ?? 3;
  const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  let lastErr = null;
  for (let a = 0; a < retries; a++) {
    try {
      const copy = await copyFn(rec.chatId, rec.messageId, backupId);
      if (!copy?.messageId) throw new Error('电报没返回镜像消息');
      rec.backup = { fileId: copy.fileId || null, fileUniqueId: copy.fileUniqueId || null,
        chatId: String(copy.chatId ?? backupId), messageId: copy.messageId };
      delete rec.backupError;
      return true;
    } catch (e) {
      lastErr = e;
      if (a < retries - 1) {
        const wait = Math.min(20000, Math.max(1000, (Number(e?.retryAfter) || 0) * 1000, 1500 * (a + 1)));
        await sleep(wait);
      }
    }
  }
  rec.backupError = String(lastErr?.message || lastErr || '镜像失败').slice(0, 160);
  return false;
}

module.exports = { decideChannelRole, removalAction, locationsFor, needsMirror, mirrorRecord };
