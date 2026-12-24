'use strict';
const { extractDownloadLinksDetailed } = require('./links');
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

/** 地址频道（只收完成地址、不存分片）靠频道名识别：名字里带「地址/链接」
 *  的新频道接为地址频道。必须靠名字区分——不然它会被当成备份频道，
 *  或在双频道已满时被当第三个频道忽略。主/备份频道改名带地址也不受影响，
 *  因为下面先按 id 认已有角色。 */
function isAddressTitle(title) {
  return /地址|链接/.test(String(title || ''));
}

/** 机器人被加为某频道管理员时，这个频道该当什么角色。
 *  关键：主频道已是频道时，新频道只能当备份，绝不能像旧逻辑那样
 *  直接抢占主存档（那样加第二频道反而把主频道顶掉）。
 *  地址频道例外：名字带「地址/链接」且地址位空着时接为地址频道，
 *  不占备份位、不抢主/备份；地址位已有别的频道时不顶替。 */
function decideChannelRole({ primaryId, primaryKind, backupId, addressId }, chatId, title) {
  const id = String(chatId);
  if (primaryId && String(primaryId) === id) return 'primary'; // 主频道重新加回
  if (backupId && String(backupId) === id) return 'backup'; // 备份频道重新加回
  if (addressId && String(addressId) === id) return 'address'; // 地址频道重新加回
  if (isAddressTitle(title)) return addressId ? 'ignore-third' : 'new-address';
  if (!primaryId || primaryKind !== 'channel') return 'new-primary';
  if (!backupId) return 'new-backup';
  // 双频道已满、地址位空着：用户这时再加的频道就是地址频道
  // （2026-12-18 实测：频道名叫「xlooop-影视2号-备份库」不带地址，
  // 按名字识别接不上）。名字不带地址也认，不用用户改名。
  if (!addressId) return 'new-address';
  return 'ignore-third'; // 主/备份/地址都齐了，第四个不抢位
}

/** 机器人被移出某频道时怎么办。主频道没了就把备份提升为主，
 *  新分片先单写，等用户再加一个第二频道后回填镜像补齐。
 *  地址频道没了只清地址位，绝不提升它存分片。 */
function removalAction({ primaryId, backupId, addressId }, chatId) {
  const id = String(chatId);
  if (primaryId && String(primaryId) === id) return backupId ? 'promote-backup' : 'clear-primary';
  if (backupId && String(backupId) === id) return 'clear-backup';
  if (addressId && String(addressId) === id) return 'clear-address';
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
  // 源消息已确认没了的片（copy+fileId 兜底都失败）7 天内不反复撞，
  // 免得同一批死片每轮占满回填名额、后面的活片永远补不上（2026-12-24
  // 实测 total24 全失败持续多日）。7 天后自动再试，频道/权限恢复能自愈。
  const deadAt = Date.parse(chunk.backupDeadAt || '');
  if (deadAt && Date.now() - deadAt < 7 * 24 * 3600 * 1000) return false;
  return true;
}

/** 源侧永久错误：原消息没了/不可复制。备份频道侧错误（被踢/没权限）
 *  不算永久——权限恢复后要立刻能补，不能把新片一起标死。 */
function isPermanentMirrorError(msg) {
  return /message to copy not found|message not found|message can'?t be copied|message to forward not found|wrong file identifier|file is too big/i
    .test(String(msg || ''));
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
      const copy = await copyFn(rec.chatId, rec.messageId, backupId, rec);
      if (!copy?.messageId) throw new Error('电报没返回镜像消息');
      rec.backup = { fileId: copy.fileId || null, fileUniqueId: copy.fileUniqueId || null,
        chatId: String(copy.chatId ?? backupId), messageId: copy.messageId };
      delete rec.backupError;
      delete rec.backupDeadAt;
      return true;
    } catch (e) {
      lastErr = e;
      if (a < retries - 1) {
        const wait = Math.min(20000, Math.max(1000, (Number(e?.retryAfter) || 0) * 1000, 1500 * (a + 1)));
        await sleep(wait);
      }
    }
  }
  rec.backupError = String(lastErr?.message || lastErr || '镜像失败').slice(0, 200);
  if (isPermanentMirrorError(rec.backupError)) rec.backupDeadAt = new Date().toISOString();
  return false;
}

/** 地址频道里发的消息是不是「排队下载」指令：含下载地址就算，全部提取。
 *  机器人自己发到地址频道的完成消息（✅/📥 开头、含播放地址）绝不能
 *  被当成新任务，不然完成一条就自己再排一条，循环刷屏。
 *  自己分享页/播放/下载直链只跳过该条（skippedOwn），混在多地址里
 *  不影响其他地址入队（只拦自家域名，不误伤外站直链）。 */
function queueLinksFromText(text, ownHosts = []) {
  const t = String(text || '').trim();
  if (!t || t.includes('播放地址') || t.includes('离线下载完成'))
    return { links: [], skippedOwn: [] };
  return extractDownloadLinksDetailed(t, { ownHosts });
}
function queueLinkFromText(text, ownHosts = []) {
  return queueLinksFromText(text, ownHosts).links[0] || null;
}

/** 地址频道自动认领（2026-12-18 实测坑）：用户在地址功能部署前就把机器人
 *  加进了地址频道，my_chat_member 事件被旧版当第三个频道忽略，接通永远
 *  不触发，之后在频道发地址也没反应。补救：地址位空着时，收到未知频道
 *  （非主/非备份）的 channel_post——能收到说明机器人已是该频道管理员——
 *  只要频道名带「地址/链接」，或帖子本身是下载地址/种子，就自动认领为
 *  地址频道并处理这条帖子，不用用户移出再重新加。 */
function shouldAdoptAddressChannel({ primaryId, backupId, addressId }, chatId, title, hasQueueLink) {
  const id = String(chatId);
  if (addressId) return false;
  if (primaryId && String(primaryId) === id) return false;
  if (backupId && String(backupId) === id) return false;
  return isAddressTitle(title) || !!hasQueueLink;
}

/**
 * 镜像回填落库前合并（补分片单 owner）：回填是长任务，期间另一线可能已补好
 * 同一片并落库。写回时以库里最新记录为底，只补上本线新镜像的 backup，
 * 已补好的识别并保留，绝不拿旧快照整段覆盖把别人补好的冲掉。
 * 按 chatId+messageId 对齐同一片（位置变了才按下标兜底）。
 */
function mergeMirrorChunks(localChunks, freshChunks) {
  if (!Array.isArray(freshChunks) || !freshChunks.length) return localChunks;
  const local = Array.isArray(localChunks) ? localChunks : [];
  return freshChunks.map((fresh, i) => {
    if (fresh?.backup?.messageId) return fresh; // 已补好：识别保留，不重复补
    const mine = local.find(c => c && String(c.chatId) === String(fresh?.chatId)
      && Number(c.messageId) === Number(fresh?.messageId)) || local[i];
    if (mine?.backup?.messageId) {
      const merged = { ...fresh, backup: mine.backup };
      delete merged.backupError;
      return merged;
    }
    return fresh;
  });
}

module.exports = { decideChannelRole, removalAction, locationsFor, needsMirror, isPermanentMirrorError, mirrorRecord, mergeMirrorChunks, isAddressTitle, queueLinkFromText, queueLinksFromText, shouldAdoptAddressChannel };
