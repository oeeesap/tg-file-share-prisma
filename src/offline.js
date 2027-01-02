'use strict';
/**
 * 离线下载：兼容各种地址
 * - ed2k://|file|... 电驴 -> njMule headless 下载
 * - magnet:?xt=urn:ed2k:... -> njMule；magnet:?xt=urn:btih:... 磁力 -> aria2
 * - http:// https:// ftp:// 直链 -> aria2（没有 aria2 时 fetch 兜底）
 * - 全球视频网站播放页 -> yt-dlp 解析下载（只公开无 DRM/无需登录，见 src/video-site.js）
 * - thunder:// 迅雷、qqdl:// QQ旋风、flashget:// 快车 -> 解码后按上面分流（可嵌套）
 * 下载完成后自动分片转存电报、存 Prisma、机器人回下载地址。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const videoSite = require('./video-site');
const { extractDownloadLinks, extractDownloadLinksDetailed } = require('./links');
const { createShardLock } = require('./shard-lock');
const sharePage = require('./share-page');
const sourceProbeLine = require('./source-probe-line');
const chunkRepair = require('./chunk-repair');

const MIME_BY_EXT = {
  mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo', mov: 'video/quicktime',
  mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  txt: 'text/plain', apk: 'application/vnd.android.package-archive',
};
const mimeOf = name => MIME_BY_EXT[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
const b64decode = s => {
  s = String(s).trim().replace(/\s/g, '');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
};

// btih 两种写法同一磁力：40位hex 与 32位base32(RFC4648) 归一成 hex，
// 否则同地址换种写法就绕过剔除（2026-12-21 用户报剔除失效之一）。
const B32='abcdefghijklmnopqrstuvwxyz234567';
function normalizeBtih(h){
  const v=String(h||'').trim().toLowerCase();
  if(/^[0-9a-f]{40}$/.test(v)) return v;
  if(/^[a-z2-7]{32}$/.test(v)){
    let bits=0,val=0; const bytes=[];
    for(const c of v){ val=(val<<5)|B32.indexOf(c); bits+=5;
      if(bits>=8){ bits-=8; bytes.push((val>>bits)&0xff); } }
    if(bytes.length===20) return Buffer.from(bytes).toString('hex');
  }
  return v;
}
function btihBase32(hex){
  const v=normalizeBtih(hex); if(!/^[0-9a-f]{40}$/.test(v)) return null;
  const buf=Buffer.from(v,'hex'); let bits=0,val=0,out='';
  for(const b of buf){ val=(val<<8)|b; bits+=8;
    while(bits>=5){ bits-=5; out+=B32[(val>>bits)&31]; } }
  if(bits>0) out+=B32[(val<<(5-bits))&31];
  return out;
}
const hashVariants=h=>{ const n=normalizeBtih(h); const b=btihBase32(n);
  return [...new Set([String(h||'').toLowerCase(),n,b].filter(Boolean))]; };

/** 解析各种地址，返回 {kind:'ed2k'|'magnet-bt'|'http', url, name, size, hash} 或抛错 */
function parseLink(raw, depth = 0) {
  let link = String(raw || '').trim();
  // 一条文本可能夹多个地址/分享文案：单地址解析只取第一个且不吞后面的；
  // 全部入队走 createTasks 逐个提取。ed2k 以 |/ 结尾、magnet 带 & 参数都由
  // extractDownloadLinks 正确切分（旧逻辑整串当一个 ed2k，后面的地址全丢）。
  if (depth === 0) {
    const found = extractDownloadLinks(link);
    if (found.length) link = found[0];
  }
  if (!link) throw new Error('地址是空的');
  if (depth > 3) throw new Error('地址嵌套太深，解不开');
  const lower = link.toLowerCase();
  // 迅雷 thunder://base64(AA + 真地址 + ZZ)
  if (lower.startsWith('thunder://')) {
    let inner = b64decode(link.slice(10));
    inner = inner.replace(/^AA/, '').replace(/ZZ$/, '');
    if (!inner) throw new Error('迅雷地址解码失败，检查是否复制完整');
    return parseLink(inner, depth + 1);
  }
  // QQ旋风 qqdl://base64(真地址)
  if (lower.startsWith('qqdl://')) return parseLink(b64decode(link.slice(7)), depth + 1);
  // 快车 flashget://base64([FLASHGET]真地址[FLASHGET])，后面可能跟 & 参数
  if (lower.startsWith('flashget://')) {
    let inner = b64decode(link.slice(11).split('&')[0]);
    inner = inner.replace(/\[FLASHGET\]/gi, '');
    return parseLink(inner, depth + 1);
  }
  // 电驴 ed2k://|file|文件名|大小|hash|...|/
  if (lower.startsWith('ed2k://')) {
    const parts = link.split('|');
    if ((parts[1] || '').toLowerCase() !== 'file' || parts.length < 5)
      throw new Error('只支持 ed2k 文件地址（ed2k://|file|文件名|大小|hash|/），服务器地址不能下载');
    const name = safeDecode(parts[2] || 'file');
    const size = Number(parts[3]);
    const hash = String(parts[4] || '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('ed2k 地址里的 hash 不对，检查是否复制完整');
    return { kind: 'ed2k', url: link, name, size: Number.isFinite(size) && size > 0 ? size : null, hash };
  }
  // 磁力 magnet:?xt=urn:btih:... / urn:ed2k:...
  if (lower.startsWith('magnet:?')) {
    const q = new URLSearchParams(link.slice(8));
    const xts = q.getAll('xt').join(' ').toLowerCase();
    const name = safeDecode(q.get('dn') || 'magnet-download');
    const size = Number(q.get('xl')) || null;
    const ed2kHash = (xts.match(/urn:ed2k:([0-9a-f]{32})/) || [])[1];
    if (ed2kHash && !xts.includes('urn:btih:'))
      return { kind: 'ed2k', url: link, name, size, hash: ed2kHash };
    if (xts.includes('urn:btih:'))
      return { kind: 'magnet-bt', url: link, name, size, hash: normalizeBtih((xts.match(/urn:btih:([a-z0-9]+)/) || [])[1] || '') || null };
    throw new Error('磁力地址里没有 btih/ed2k hash，检查是否复制完整');
  }
  // http/https：视频网站播放页走 yt-dlp 解析（只公开无 DRM），直链文件走原下载
  if (/^https?:\/\//i.test(link)) {
    let u;
    try { u = new URL(link); } catch { throw new Error('地址格式不对'); }
    const cls = videoSite.classifyVideoUrl(link);
    if (cls.isVideoPage) {
      const src = videoSite.sourceOf(link);
      return { kind: 'video', url: link, name: src.icon + ' ' + src.label + ' 视频（解析中）',
        size: null, hash: videoSite.videoHash(link) };
    }
    const name = safeDecode(path.basename(u.pathname)) || u.hostname;
    // 防御：magnet 的 &tr= tracker 碎片（…/announce、…/announce&tr=…）永不入队
    if (/^announce(\.php)?$/i.test(name.split('&')[0])
      && (/[?&]tr=|&tr=/.test(link) || /tracker/i.test(u.hostname) || /^\/announce(\.php)?$/i.test(u.pathname)))
      throw new Error('这是磁力地址里的 tracker 参数，不是下载地址，已忽略');
    return { kind: 'http', url: link, name, size: null, hash: null };
  }
  if (/^ftp:\/\//i.test(link)) {
    let name = 'download';
    try {
      const u = new URL(link);
      name = safeDecode(path.basename(u.pathname)) || u.hostname;
    } catch { throw new Error('直链地址格式不对'); }
    return { kind: 'http', url: link, name, size: null, hash: null };
  }
  throw new Error('不认识这个地址。支持：ed2k 电驴、magnet 磁力、http/https/ftp 直链、全球视频网站播放页（只公开无DRM）、thunder 迅雷、qqdl、flashget 快车');
}

/** 解析 .torrent 种子文件（bencode），拿名字和总大小 */
function parseTorrent(buf) {
  let i = 0;
  const dec = () => {
    const c = String.fromCharCode(buf[i]);
    if (c === 'i') { const e = buf.indexOf(0x65, i); const n = Number(buf.toString('ascii', i + 1, e)); i = e + 1; return n; }
    if (c === 'l' || c === 'd') {
      const isDict = c === 'd'; i++;
      const out = isDict ? {} : [];
      while (String.fromCharCode(buf[i]) !== 'e') {
        if (isDict) { const k = dec().toString('utf8'); out[k] = dec(); } else out.push(dec());
      }
      i++; return out;
    }
    const colon = buf.indexOf(0x3a, i);
    const len = Number(buf.toString('ascii', i, colon));
    if (!Number.isFinite(len) || colon < 0) throw new Error('种子文件格式不对');
    const start = colon + 1; i = start + len;
    return buf.subarray(start, start + len);
  };
  const root = dec();
  const info = root && root.info;
  if (!info) throw new Error('种子文件里没有 info，不是有效的 .torrent');
  const name = (info['name.utf-8'] || info.name || Buffer.from('torrent-download')).toString('utf8');
  let size = Number(info.length) || 0;
  if (Array.isArray(info.files)) size = info.files.reduce((a, f) => a + (Number(f.length) || 0), 0);
  return { name, size: size || null };
}

/** 边下边转存的内存分片存储（WebTorrent 自定义 chunk store）：
 *  piece 只留在内存里，读过（已转存电报）的立刻淘汰，下载跑太远就限速，
 *  磁盘/内存占用有上限，1.58GB 这类大于卷的文件也能下。本地实测（64MB 合成种子、
 *  慢速消费模拟电报转存）：存储峰值压在限速阈值附近，哈希校验通过。 */
class EvictStore {
  static byTask = new Map(); // 双流式各自的分片存储，禁止共用 last 串任务淘汰
  constructor(pieceLength, opts = {}) {
    this.pieceLength = pieceLength;
    this.taskId = opts.taskId || null;
    this.map = new Map();
    this.bytes = 0;
    this.maxBytes = 0;
    this.onBytes = null; // (bytes) => {} 上层据此限速/放开
    if (this.taskId) EvictStore.byTask.set(this.taskId, this);
    EvictStore.last = this;
  }
  put(index, buf, cb) {
    const b = Buffer.from(buf);
    const old = this.map.get(index);
    if (old) this.bytes -= old.length;
    this.map.set(index, b);
    this.bytes += b.length;
    if (this.bytes > this.maxBytes) this.maxBytes = this.bytes;
    if (this.onBytes) { try { this.onBytes(this.bytes); } catch {} }
    if (cb) cb(null);
  }
  get(index, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = null; }
    const b = this.map.get(index);
    if (!b) return cb(new Error('piece already evicted'));
    const off = (opts && opts.offset) || 0;
    const len = (opts && opts.length) || (b.length - off);
    cb(null, b.subarray(off, off + len));
  }
  evictBefore(n) {
    for (const [i, b] of this.map) if (i < n) { this.bytes -= b.length; this.map.delete(i); }
  }
  // 淘汰窗口外的片（返回被淘汰的 index，上层要清 bitfield 让它以后重下）
  evictOutside(from, to) {
    const evicted = [];
    for (const [i, b] of this.map) if (i < from || i > to) {
      this.bytes -= b.length; this.map.delete(i); evicted.push(i);
    }
    return evicted;
  }
  close(cb) { if (cb) cb(null); }
  destroy(cb) {
    this.map.clear(); this.bytes = 0;
    if (this.taskId && EvictStore.byTask.get(this.taskId) === this) EvictStore.byTask.delete(this.taskId);
    if (cb) cb(null);
  }
}

module.exports = function createOffline(deps) {
  const { DATA_DIR, MAX_MB, CHUNK_BYTES, fmtSize, cleanShareName, saveShare,
    sendChunkToTelegram, notifyStorageAddress, tgSend, downloadUrl, shareUrl, playUrl, cfg, saveCfg, getNotifyChatId } = deps;
  // 下载线路：http/https 直链经所选线路反代取源（server 注入签名地址）；磁力/种子/电驴 P2P 直连本机，线路不生效
  // 下载线路代理的签名密钥只在华盛顿，worker 线经它取直链会被拒（VPS 实测 aria2 瞬间失败）；
  // 第二/三线直连源站取直链，本身就是独立出口，不需要再绕下载线路。
  const fetchUrl = url => (!WORKER_MODE && deps.downloadFetchUrl ? deps.downloadFetchUrl(url) : url);
  const dlLineName = () => (deps.getDownloadLineName ? deps.getDownloadLineName() : '本机');
  const notifyId = chatId => chatId || (getNotifyChatId ? getNotifyChatId() : null); // 重启恢复的任务没带 chatId，完成消息发用户私聊而非存档频道
  // 地址频道（只收地址不分片）：完成通知私聊发成功后同步一份过去；
  // 私聊没配置时地址频道可当唯一通知对象（notifyAddressChannel 会按 excludeId 防重复）。
  const notifyAddress = deps.notifyAddressChannel || (async () => false);
  const addressChatId = () => (deps.getAddressChatId ? deps.getAddressChatId() : null);
  const getPrisma = deps.getPrisma;
  // 双机协调：华盛顿 was 总控，新加坡 sin 第二下载线（全套协议同华盛顿）。
  // 任务 assigned_worker 定机器，worker_id+lease_until 原子领取防双抢；
  // worker 模式不发通知（华盛顿统一发）、不抢 webhook/转码/备份/镜像（server 层关）。
  const WORKER_ID = String(deps.workerId || process.env.WORKER_ID || 'was');
  const WORKER_MODE = !!(deps.workerMode || process.env.WORKER_MODE === 'download-worker');
  // 下载线名单（2026-12-21 晚：新加坡 sin 实例已被删、用户决定不碰 Unikraft，
  // 下载线整 9 条 = idx3+idx-tw3+idx-fr3；idx-fr 法国旗只是标记，出口未实测）。
  // 2026-12-22 用户拍板把美国 VPS 第三线 vps-us 接回新主控自动分流（cap2，
  // UDP/TCP 全通）；它在 Aiven 账本没心跳时 onlineWorkers 自动跳过，不会误分。
  // sin/was 不再分配新任务，只保留历史任务徽章/名称。
  const AUTO_WORKERS = ['idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-us', 'idx-ts-download']; // idx-ts-download=8888888bbc正常下载线cap3；idx-ts-probe只测源不入下载候选 // vela-hk=LightVela 香港线 cap3（2026-12-26 用户批准正式线，2核7.4G香港腾讯出口，UDP通）
  // Cloudflare Workers http 线（2026-12-22 用户定）：只接 http/https 直链，
  // 磁力/ed2k/torrent/ftp/视频解析一律不接。Worker 边下边切 4MB 分片回传
  // 主控内部接口，主控存频道+记账本；机器人/账本密钥不进 Worker，
  // Worker 只持一把与主控共享的内部接口密钥（CF_HTTP_KEY，secret 注入）。
  const CF_WORKER = 'cf-http';
  // 影视 VPS 磁力线（2026-12-22 用户拍板）：IDX 出口挡 UDP，磁力 peers 全 0；
  // 影视 VPS UDP/TCP 全通，磁力/ed2k/torrent 优先分 vps-film（cap3，排队也
  // 先排它），它离线（心跳>2分钟）时磁力回 IDX 三线。http 仍三线+cf。
  const VPS_FILM = 'vps-film';
  // 旧金山正常下载线（2026-12-22 用户拍板由测试实例转正）：Unikraft sfo
  // UDP/TCP 全通、同一磁力测试峰值 922KB/s；cap1 只优先接磁力/ed2k/torrent，
  // http/视频仍走 IDX/cf，避免 1GB 小盘和测试线被普通直链占满。
  const UK_SFO = 'uk-test';
  const VELA_HK = 'vela-hk'; // LightVela 香港线（无公网地址，主控靠心跳盯）
  const p2pEligible = kind => ['magnet-bt', 'ed2k', 'torrent'].includes(kind);
  let vpsFilmLastSeenAt = 0; // 防 IDX 线偷走 vps-film 排队的磁力任务
  let ukSfoLastSeenAt = 0; // 防其他线偷走旧金山排队的 P2P 任务
  let velaLastSeenAt = 0; // 香港线最近心跳（health velaLastSeenAgoS，无公网地址靠它盯掉线）
  // 旧金山日流量硬上限 5GB（2026-12-22 用户定，12-24 强调绝不能超）：
  // 按本机网卡今日总流量（下+上）算。旧机制只停领新任务、正在下的不掐，
  // 大文件把当日冲到 9.64GB。现分两道闸留足余量：今日 ≥4GB 不再领新任务
  // （心跳标 traffic-capped，分流跳过）；≥4.5GB 立刻暂停正在下的任务
  // （断点/已转存分片保留，自动入队让给其他线），5 秒一查本机网卡
  // （不查账本）。余量 500MB 覆盖 5 秒间隔的在途流量（按 20MB/s 合计
  // 也只有约 100MB）、正在传的 4MB 分片、心跳/账本小流量，宁可提前停。
  // 次日流量桶翻天（北京时间 0 点）自动恢复。手动锁旧金山仍尊重，但等次日。
  const UK_SFO_DAILY_CAP_BYTES = Number(deps.ukSfoDailyCapBytes) > 0
    ? Number(deps.ukSfoDailyCapBytes)
    : (Number(process.env.UK_SFO_DAILY_GB) > 0 ? Number(process.env.UK_SFO_DAILY_GB) * 1e9 : 5e9);
  let ukSfoCappedKnown = !!deps.ukSfoCapped; // 其他线从心跳模式得知旧金山已封顶
  const UK_SFO_CLAIM_BYTES = Math.max(0, UK_SFO_DAILY_CAP_BYTES - 1e9); // ≥4GB 停领
  const UK_SFO_STOP_BYTES = Math.max(UK_SFO_CLAIM_BYTES, UK_SFO_DAILY_CAP_BYTES - 5e8); // ≥4.5GB 暂停在下
  let ukSfoTodayCache = { at: 0, total: null };
  function ukSfoTrafficState() {
    if (WORKER_ID !== UK_SFO) return { capped: ukSfoCappedKnown, stop: ukSfoCappedKnown,
      todayBytes: null, capBytes: UK_SFO_DAILY_CAP_BYTES,
      claimBytes: UK_SFO_CLAIM_BYTES, stopBytes: UK_SFO_STOP_BYTES };
    if (Date.now() - ukSfoTodayCache.at > 4000) {
      let total = null;
      try { total = Number(deps.getTrafficTodayTotal && deps.getTrafficTodayTotal()); } catch {}
      ukSfoTodayCache = { at: Date.now(), total: Number.isFinite(total) ? total : null };
    }
    const todayBytes = ukSfoTodayCache.total;
    const capped = todayBytes != null && todayBytes >= UK_SFO_CLAIM_BYTES;
    ukSfoCappedKnown = capped; // 本机分配/暂停自动入队也跳过旧金山，不再分回来
    return { capped, stop: todayBytes != null && todayBytes >= UK_SFO_STOP_BYTES,
      todayBytes, capBytes: UK_SFO_DAILY_CAP_BYTES,
      claimBytes: UK_SFO_CLAIM_BYTES, stopBytes: UK_SFO_STOP_BYTES };
  }
  // 硬上限看门狗：只在旧金山本机跑，5 秒查一次本机网卡（不查账本）；
  // 到 4.5GB 暂停正在下的任务，断点保留、自动入队让给其他线，绝不冲过 5GB。
  let ukSfoWatchdogBusy = false;
  async function ukSfoCapWatchdog() {
    if (WORKER_ID !== UK_SFO || ukSfoWatchdogBusy) return false;
    if (!ukSfoTrafficState().stop || !activeTasks.size) return false;
    ukSfoWatchdogBusy = true;
    try {
      for (const id of [...activeTasks]) {
        console.log('旧金山线今日流量到硬上限余量线，暂停任务让给其他线（断点保留）', id);
        await pauseTask(id).catch(e => console.error('旧金山封顶暂停失败', id, e.message));
      }
      return true;
    } finally { ukSfoWatchdogBusy = false; }
  }
  // 公共 tracker（WebTorrent/aria2 共用，2026-12-22 扩充）：原来只有 9 个，
  // 其中 https 的 tamersunion 实测连不上；IDX 出口 UDP 是否通未实测，
  // 所以 UDP+HTTP(S) 都多备几个，任一通就能拿到 peer 列表（peer 本身走 TCP）。
  // 磁力自带的 tr= 由引擎合并，不会被这份列表覆盖。
  // 2026-12-22 实测 announce：https opentrackr:443 / zhuqiy:443 / foreverpirates:443
  // 和 http renfei:8080 都活；tamersunion:443 已死删掉。IDX 出口若只放行
  // 80/443（UDP/高位端口被挡），443 tracker 是唯一能 announce 的通道，
  // 排最前。UDP 列表保留给能出 UDP 的线（aria2 DHT 同理）。
  const BT_TRACKERS = [
    'https://tracker.opentrackr.org:443/announce', 'https://tracker.zhuqiy.com:443/announce',
    'https://tracker.foreverpirates.co:443/announce', 'http://tracker.renfei.net:8080/announce',
    'https://tracker.7471.top:443/announce', // 2026-12-22 实测 announce 200（其余候选 https tracker 多数超时/403/关连接）
    'udp://tracker.opentrackr.org:1337/announce', 'http://tracker.opentrackr.org:1337/announce',
    'udp://open.stealth.si:80/announce', 'udp://tracker.torrent.eu.org:451/announce',
    'udp://exodus.desync.com:6969/announce', 'udp://tracker.dler.org:6969/announce',
    'http://tracker.dler.org:6969/announce', 'udp://open.demonii.com:1337/announce', 'udp://tracker.internetwarriors.net:1337/announce',
    'http://tracker.internetwarriors.net:1337/announce', 'udp://tracker.leechers-paradise.org:6969/announce',
    'udp://coppersurfer.tk:6969/announce', 'udp://tracker.zer0day.to:1337/announce',
    'udp://tracker.bittor.pw:1337/announce',
    'udp://public.popcorn-tracker.org:6969/announce', 'udp://explodie.org:6969/announce',
  ];
  // IDX 出口 UDP 实测全超时（2026-12-22 三线 btDiag warnings 全是 udp timeout），
  // IDX 线只 announce HTTP(S) tracker，省掉每轮十几个 UDP 超时占连接/刷 noPeers；
  // vps-film/was 能出 UDP 保留全列表。DHT 仍开（路由表有节点，靠 TCP peer）。
  // 死 tracker（2026-12-22 实测 ENOTFOUND/连不上）：公共列表和磁力自带 tr= 都删，
  // 免得每轮 announce 先等一串死域名超时、刷 noPeers。
  const DEAD_TRACKER_HOSTS = ['tamersunion', 'moeking', 'openbittorrent', 'opentracker.i2p', 'tracker.tamersunion'];
  const isDeadTracker = t => DEAD_TRACKER_HOSTS.some(h => String(t || '').toLowerCase().includes(h));
  const isIdxWorker = wid => /^idx/.test(String(wid || ''));
  // IDX 只 announce HTTP(S) 且端口 80/443/8080：UDP 全超时、高位 http 端口
  // (1337/6969) 同样大概率被挡，留着只拖慢找源。vps-film 保留全列表。
  const btTrackersFor = wid => isIdxWorker(wid)
    ? BT_TRACKERS.filter(t => /^https?:/.test(t) && !isDeadTracker(t)
        && /:(443|80|8080)\//.test(t))
    : BT_TRACKERS.filter(t => !isDeadTracker(t));
  const trackerAllowedFor = (t, wid) => !isDeadTracker(t)
    && (!isIdxWorker(wid) || (/^https?:/i.test(t) && /:(443|80|8080)\//.test(t)));
  // 磁力自带 tr= 是真凶：引擎会把磁力里的 udp:// tracker 和我们补的列表
  // 合并 announce，之前只过滤公共列表、磁力自带 UDP 照样全超时（2026-12-22
  // 三线 warnings 全是 udp tracker timed out）。进引擎前清洗磁力：IDX 线
  // 只留 http(s) 80/443/8080 的 tr，其余线删死 tracker、保留 UDP。
  // 只改引擎入参，账本里原地址不动（去重/历史判定不受影响）。
  function sanitizeMagnetForWorker(link, wid = WORKER_ID) {
    const str = String(link || '');
    if (!/^magnet:\?/i.test(str)) return str;
    const [head, query = ''] = str.split(/\?(.+)/s).filter((_, i) => i < 2);
    if (!query) return str;
    const kept = [];
    for (const part of query.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const key = eq >= 0 ? part.slice(0, eq) : part;
      if (key.toLowerCase() === 'tr' && eq >= 0) {
        let tr = part.slice(eq + 1);
        try { tr = decodeURIComponent(tr); } catch {}
        if (!trackerAllowedFor(tr, wid)) continue;
      }
      kept.push(part);
    }
    return head + '?' + kept.join('&');
  }
  // aria2 兜底排除（.torrent 文件内 announce 清洗不了磁力那套）：
  // IDX 线排除一切 udp tracker + 死 tracker，vps-film 只排除死的。
  // .torrent 元数据内嵌 announce/announce-list 同样是真凶（2026-12-22 tw 拉了
  // 38d319a 后 warnings 仍有 tamersunion/moeking/openbittorrent ENOTFOUND）：
  // WebTorrent 把 opts.announce 与种子内嵌列表 concat（lib/torrent.js:269），
  // 只清洗磁力 tr= 覆盖不到 torrentB64/.torrent 文件路径。进引擎前把顶层
  // announce/announce-list 整体换成本线过滤后的 tracker；只 splice 顶层两个
  // 键的值字节，info dict 原样不动，infohash 不变。
  function bencodeEnd(buf, pos) {
    const c = String.fromCharCode(buf[pos]);
    if (c === 'i') return buf.indexOf(0x65, pos) + 1; // i<数字>e
    if (c === 'l' || c === 'd') {
      pos++;
      while (buf[pos] !== 0x65) { pos = bencodeEnd(buf, pos); if (c === 'd') pos = bencodeEnd(buf, pos); }
      return pos + 1;
    }
    const colon = buf.indexOf(0x3a, pos);
    const len = parseInt(buf.toString('ascii', pos, colon), 10);
    return colon + 1 + len;
  }
  const bencStr = s => Buffer.from(Buffer.byteLength(s) + ':' + s);
  function sanitizeTorrentBuffer(buf, wid = WORKER_ID) {
    try {
      if (!Buffer.isBuffer(buf) || buf[0] !== 0x64) return buf; // 不是 dict 原样
      const trackers = btTrackersFor(wid);
      const annVal = bencStr(trackers[0]);
      const listVal = Buffer.concat([Buffer.from('l'),
        ...trackers.map(t => Buffer.concat([Buffer.from('l'), bencStr(t), Buffer.from('e')])),
        Buffer.from('e')]);
      const parts = []; let pos = 1; let seenAnn = false; let seenList = false;
      while (buf[pos] !== 0x65) {
        const keyEnd = bencodeEnd(buf, pos);
        const key = buf.toString('utf8', buf.indexOf(0x3a, pos) + 1, keyEnd);
        const valEnd = bencodeEnd(buf, keyEnd);
        if (key === 'announce') { parts.push(buf.subarray(pos, keyEnd), annVal); seenAnn = true; }
        else if (key === 'announce-list') { parts.push(buf.subarray(pos, keyEnd), listVal); seenList = true; }
        else parts.push(buf.subarray(pos, valEnd));
        pos = valEnd;
      }
      const head = [Buffer.from('d')];
      if (!seenAnn) head.push(bencStr('announce'), annVal);
      if (!seenList) head.push(bencStr('announce-list'), listVal);
      return Buffer.concat([...head, ...parts, Buffer.from('e')]);
    } catch { return buf; }
  }
  const aria2ExcludeTrackersFor = wid => isIdxWorker(wid)
    ? '*udp*,' + DEAD_TRACKER_HOSTS.map(h => '*' + h + '*').join(',')
    : DEAD_TRACKER_HOSTS.map(h => '*' + h + '*').join(',');
  // 共享 WebTorrent client（2026-12-22）：原来每任务新建 client，60 秒轮换
  // 一换线 DHT 路由表/peer 发现全清零、永远冷启动找源。共享一个 client，
  // 任务只 add/remove torrent，DHT 路由表跨任务跨轮换保留、越跑越热。
  // peerId 用 qBittorrent 样式：部分 peer 会拒 webtorrent/aria2 默认 peerId。
  let sharedBtClient = null;
  // 固定监听端口（2026-12-22 vps-film 诊断）：原来 torrentPort 默认 0 靠
  // 随机端口，tracker 拿到的是随机高位端口、入站连不进来；vps-film 可入站，
  // 固定 6881（DHT 6882）announce 带有效 port，peer 能直连。IDX 出站
  // announce 同样带这个 port。BT_LISTEN_PORT 可覆盖（同机多实例时错开）。
  const BT_PORT = (() => { const p = parseInt(process.env.BT_LISTEN_PORT, 10);
    return p > 0 && p < 65535 ? p : 6881; })();
  // aria2 独立监听口（2026-12-22 测试线调配到正常下载）：测试线 aria2
  // 独占 6883/6884 实测峰值 922KB/s；正常线原来 aria2 与共享 WebTorrent
  // 同用 6881/6882，同机必撞口（WT 先监听，aria2 入站/DHT 口被占，
  // announce 带的 port 连不进来）。WT 6881/6882、aria2 6883/6884 分开。
  const ARIA2_PORT = (() => { const p = parseInt(process.env.BT_ARIA2_PORT, 10);
    return p > 0 && p < 65535 ? p : 6883; })();
  function getBtClient(WebTorrent, port = BT_PORT) {
    if (sharedBtClient && !sharedBtClient.destroyed) return sharedBtClient;
    // peerId 必须恰好 20 字节：原来把 ASCII 码数字直接 join（48~57 每项
    // 两字符），拼出 32 字节 peerId，HTTP tracker 全回 400（2026-12-22 实锤）。
    const peerId = Buffer.from('-qB4550-' +
      Array.from({ length: 12 }, () => Math.floor(Math.random() * 10)).join(''));
    // DHT bootstrap 扩充（2026-12-22 找源）：默认只有 bittorrent/utorrent/
    // transmission 三个入口，任一被挡路由表就冷；多备 aelitis/bitcomet/
    // libtorrent 入口。PEX（ut_pex）WebTorrent 默认开，不用另加。
    sharedBtClient = new WebTorrent({ maxConns: 200, uploadLimit: 2 * 1024 * 1024, lsd: false, peerId,
      torrentPort: port, dhtPort: port ? port + 1 : 0,
      dht: { bootstrap: ['router.bittorrent.com:6881', 'dht.transmissionbt.com:6881',
        'router.utorrent.com:6881', 'dht.aelitis.com:6881',
        'router.bitcomet.com:6881', 'dht.libtorrent.org:25401'] } });
    sharedBtClient.on('error', e => console.error('webtorrent client error:', e.message));
    return sharedBtClient;
  }
  // announce 前确保 client 已 listening（torrentPort 已定）：没监听就 add，
  // Discovery 拿到的 port 可能是 0，tracker 直接 400「port can't be 0」。
  // 固定端口被占（aria2 同机先占了）就退随机端口，announce 仍带有效 port。
  async function ensureBtClient(WebTorrent) {
    for (const port of [BT_PORT, 0]) {
      const client = getBtClient(WebTorrent, port);
      if (client.listening && client.torrentPort > 0) return client;
      const ok = await new Promise(resolve => {
        const to = setTimeout(() => resolve(client.listening && client.torrentPort > 0), 5000);
        client.once('listening', () => { clearTimeout(to); resolve(client.torrentPort > 0); });
        client.once('error', () => { clearTimeout(to); resolve(false); });
      });
      if (ok && !client.destroyed) return client;
      if (sharedBtClient === client) sharedBtClient = null;
      try { client.destroy(); } catch {}
    }
    return getBtClient(WebTorrent, 0);
  }
  // announce 的 left 必须有限（2026-12-22 实锤根因）：磁力没拿到元数据时
  // webtorrent 1.9.7 的 torrent.length 是 undefined，默认 getAnnounceOpts
  // 算出 left=NaN，querystring 序列化成 left=（空），HTTP tracker 全回
  // 400 Invalid Request——vps-film/IDX 三线 peers 全 0 的真凶之一。
  // 没元数据时用账本已知大小，没有就报 1GB 占位（拿到元数据后自动变真值）。
  function btAnnounceOpts(task, torrentRef) {
    const t = torrentRef && torrentRef();
    const total = (t && t.length) || task.size || 1024 * 1024 * 1024;
    const downloaded = (t && t.downloaded) || 0;
    const left = Math.max(total - downloaded, 0);
    return { left: Number.isFinite(left) ? left : 1024 * 1024 * 1024 };
  }
  const cfEligible = (kind, link) => kind === 'http' && /^https?:\/\//i.test(String(link || 'https://'));
  let cfLastSeenAt = 0; // cf 线最近心跳（claim 轮询/分片回传时更新），防 idx 线偷走它的排队任务
  // HTML 分享页探源解析（2026-12-22）：分享页地址被任何线抢走都会把
  // HTML 当文件下坏（cf 下出 2.7kB 网页、idx 线转存大小对不上）。
  // 分配前（createTask）+ 领取时（本地线/cf 兜底已排队旧任务）统一探：
  // 只探像分享页的地址（无文件扩展名），真直链不探；结果短缓存，
  // 批量提交时预热并发探，不逐个串行拖慢。探不动不判死，引擎侧兜底。
  const shareProbeCache = new Map(); // link -> {at, promise}
  function resolveShareCached(link, name) {
    if (deps.sharePageProbe === false || !sharePage.isSharePageCandidate(link))
      return Promise.resolve({ resolved: false });
    const hit = shareProbeCache.get(link);
    if (hit && Date.now() - hit.at < 120000) return hit.promise;
    const promise = sharePage.resolveSharePage(link, {
      name, fetchImpl: deps.sharePageFetch, timeoutMs: deps.sharePageTimeoutMs,
      allowPrivate: !!deps.sharePageAllowPrivate,
    }).catch(() => ({ resolved: false }));
    shareProbeCache.set(link, { at: Date.now(), promise });
    if (shareProbeCache.size > 200) {
      for (const [k, v] of shareProbeCache)
        if (Date.now() - v.at > 120000) shareProbeCache.delete(k);
    }
    return promise;
  }
  // 批量预热：并发 4 路探分享页，createTask 逐个入队时直接吃缓存结果
  function prewarmShareProbes(links) {
    const cands = [...new Set((links || []).filter(l => sharePage.isSharePageCandidate(l)))];
    let i = 0;
    const worker = async () => { while (i < cands.length) await resolveShareCached(cands[i++]); };
    for (let k = 0; k < Math.min(4, cands.length); k++) worker().catch(() => {});
  }
  const sharePageOf = task => {
    const v = parseStateSafe(task && task.streamState).sharePage;
    return v && typeof v === 'object' ? v : null;
  };
  // 已排队/失败的旧分享页任务领取前改写：提取直链换 link+name，
  // 之前按分享页存的 HTML 分片作废清零（不删电报消息，只清计数重下）；
  // HTML 没直链返回 {htmlNoLink,error} 由调用方明确失败。
  async function resolveTaskSharePage(task) {
    if (!task || task.kind !== 'http' || sharePageOf(task)) return { resolved: false };
    const r = await resolveShareCached(task.link, task.name);
    if (r.htmlNoLink) return r;
    if (!r.resolved) {
      if (r.name && r.name !== task.name) {
        task.name = cleanShareName(r.name);
        await taskStore.update(task.id, { name: task.name }).catch(() => {});
      }
      return r;
    }
    const from = task.link;
    const hadShards = Number(task.uploadedBytes || 0) > 0 || Number(task.chunkCount || 0) > 0;
    task.link = r.link;
    if (r.name) task.name = cleanShareName(r.name);
    task.size = null; // 分享页探到的旧大小（如 9 字节）不可信，真大小下载时探
    const patch = { link: task.link, name: task.name, size: null };
    if (hadShards) Object.assign(patch, { uploadedBytes: 0, chunkCount: 0,
      chunksJson: '[]', mode: '', progress: 0 });
    Object.assign(task, patch);
    await taskStore.update(task.id, patch).catch(() => {});
    await transitionNotifyState(task, st => {
      st.sharePage = { from, at: Date.now() };
    }).catch(() => {});
    console.log('分享页已解析改写直链', task.name, hadShards ? '(旧HTML分片计数清零)' : '');
    return r;
  }
  const WORKER_NAMES = { was: '华盛顿线', sin: '新加坡线', 'vps-us': '美国VPS线', idx: 'IDX线', 'idx-tw': 'idx路线-tw', 'idx-fr': 'idx路线-fr', 'vela-hk': '香港线', 'cf-http': 'cf-http线', 'vps-film': '影视VPS线', 'uk-test': '旧金山线', 'idx-ts-probe': '测源专线', 'idx-ts-download': '888新增下载线' };
  const LEASE_MS = 3 * 60 * 1000;
  // 补分片单 owner 锁（用户重要指令）：同一分片只能一条线补，另一线等待/跳过
  const shardLock = createShardLock({ getPrisma, ownerId: WORKER_ID });
  const isRepairTask = t => t?.mode === 'repair' || !!repairOf(t);
  const repairOf = t => { try { return JSON.parse(t?.streamState || '{}').repair || null; } catch { return null; } };
  const routeOf = () => String((deps.getDownloadWorkerRoute && deps.getDownloadWorkerRoute()) || cfg.downloadWorkerRoute || 'auto');
  let workerTableReady = false;
  async function workerHeartbeat() {
    const prisma = getPrisma(); if (!prisma) return;
    // 主控低频：建表只做一次，续租合并成一条 UPDATE，不再每分钟多条查询
    if (!workerTableReady) {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS app_workers (
        worker_id TEXT PRIMARY KEY, mode TEXT DEFAULT '', active INTEGER DEFAULT 0,
        heartbeat_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`).catch(()=>{});
      // 全线路流量汇总（2026-12-23）：心跳带本机网卡今日/本周/本月，
      // 主控面板汇总各线，不再只算当前服务器一台。
      await prisma.$executeRawUnsafe(
        `ALTER TABLE app_workers ADD COLUMN IF NOT EXISTS traffic_json TEXT DEFAULT ''`).catch(()=>{});
      workerTableReady = true;
    }
    let trafficJson = '';
    try {
      const rep = deps.getTrafficReport && deps.getTrafficReport();
      if (rep) { const out=(sourceProbeLine.isProbeExecutor(WORKER_ID)&&state.sourceProbeLine)?{probe:state.sourceProbeLine,...rep}:rep; trafficJson = JSON.stringify(out).slice(0, 8000); } // probe放最前防截断丢测源状态
    } catch {}
    await prisma.$executeRawUnsafe(
      `INSERT INTO app_workers(worker_id,mode,active,heartbeat_at,traffic_json) VALUES($1,$2,$3,NOW(),$4)
       ON CONFLICT(worker_id) DO UPDATE SET mode=$2,active=$3,heartbeat_at=NOW(),
         traffic_json=CASE WHEN $4<>'' THEN $4 ELSE app_workers.traffic_json END`,
      WORKER_ID, (WORKER_ID === UK_SFO && ukSfoTrafficState().capped)
        ? 'download-worker-traffic-capped'
        : WORKER_MODE ? 'download-worker' : 'primary', activeTasks.size, trafficJson).catch(()=>{});
    if (activeTasks.size)
      await prisma.$executeRawUnsafe(
        `UPDATE offline_tasks SET lease_until=NOW()+($1::int * INTERVAL '1 millisecond'), heartbeat_at=NOW()
         WHERE id = ANY($2::text[]) AND worker_id=$3`, LEASE_MS, [...activeTasks], WORKER_ID).catch(()=>{});
  }
  async function workerFresh(id) {
    const prisma = getPrisma(); if (!prisma) return false;
    const rows = await prisma.$queryRawUnsafe(
      `SELECT active, mode FROM app_workers WHERE worker_id=$1 AND heartbeat_at > NOW() - INTERVAL '2 minutes'`, id).catch(()=>[]);
    return rows && rows.length ? { active: Number(rows[0].active||0), mode: String(rows[0].mode || '') } : null;
  }
  // 全线路流量汇总用：本月内有心跳的线 + 各自上报的流量（小表，面板低频读）
  // 测源状态轻查询：只读执行线两行心跳，面板3秒实时不走全线路流量汇总
  async function probeStatus() {
    const prisma = getPrisma(); if (!prisma) return null;
    const rows = await prisma.$queryRawUnsafe(
      `SELECT worker_id, heartbeat_at, traffic_json FROM app_workers
       WHERE worker_id IN ('vela-hk','idx-ts-probe')`).catch(() => []);
    const probes = [];
    for (const r of rows || []) {
      try { const rep = JSON.parse(r.traffic_json || '{}');
        if (rep.probe) probes.push({ ...rep.probe,
          heartbeatAt: r.heartbeat_at ? new Date(r.heartbeat_at).getTime() : 0 }); } catch {}
    }
    probes.sort((x, y) => ((x.executor === 'vela-hk' ? 0 : 1) - (y.executor === 'vela-hk' ? 0 : 1))
      || ((x.idle ? 1 : 0) - (y.idle ? 1 : 0)) || ((Number(y.at) || 0) - (Number(x.at) || 0)));
    const p = probes[0]; if (!p) return null;
    return { online: Date.now() - Math.max(Number(p.at) || 0, p.heartbeatAt || 0) < 5 * 60e3, ...p };
  }
  async function workerTrafficRows() {
    const prisma = getPrisma(); if (!prisma) return [];
    const rows = await prisma.$queryRawUnsafe(
      `SELECT worker_id, mode, active, heartbeat_at, traffic_json FROM app_workers
       WHERE heartbeat_at > NOW() - INTERVAL '35 days' ORDER BY heartbeat_at DESC LIMIT 50`)
      .catch(() => []);
    return (rows || []).map(r => {
      let traffic = null;
      try { traffic = r.traffic_json ? JSON.parse(r.traffic_json) : null; } catch {}
      return { worker_id: r.worker_id, mode: r.mode || '', active: Number(r.active || 0),
        heartbeat_at: r.heartbeat_at, traffic };
    });
  }
  // 批量分配预留：assign 后任务落库前先占位，后续分配立刻看得到前一个，
  // 一次扔 10 个不会全堆一条线（用户 2026-12-20 重要分配规则）。
  // 落库后 DB 计数接管，预留 15 秒自动过期防调用方失败时永久占位。
  const pendingAssign = new Map(); // workerId -> [{at}]
  function reserveAssign(id) {
    const arr = pendingAssign.get(id) || [];
    arr.push(Date.now());
    pendingAssign.set(id, arr);
  }
  function pendingAssignCount(id) {
    const arr = (pendingAssign.get(id) || []).filter(at => Date.now() - at < 15000);
    pendingAssign.set(id, arr);
    return arr.length;
  }
  // 各线总负载 = 已分配 queued + downloading + uploading（不只看 active）。
  // 批量创建时 active 不变、queued 逐个增长，必须把排队算进去才分得开。
  async function workerLoads() {
    const loads = { was: 0, sin: 0, 'vps-us': 0, idx: 0, 'idx-tw': 0, 'idx-fr': 0, 'vela-hk': 0, 'cf-http': 0, 'vps-film': 0, 'uk-test': 0, 'idx-ts-download': 0 };
    const prisma = getPrisma();
    if (prisma) {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT COALESCE(NULLIF(assigned_worker,''),'was') AS w, COUNT(*)::int AS n
         FROM offline_tasks WHERE status IN ('queued','downloading','uploading')
         GROUP BY 1`).catch(() => null);
      if (rows) for (const r of rows) if (r.w in loads) loads[r.w] = Number(r.n) || 0;
    } else {
      for (const t of memTasks.values())
        if (['queued', 'downloading', 'uploading'].includes(t.status)) {
          const w = t.assignedWorker || 'was';
          if (w in loads) loads[w]++;
        }
    }
    for (const id of Object.keys(loads)) loads[id] += pendingAssignCount(id);
    return loads;
  }
  async function onlineWorkers(kind, link) {
    // 测试可注入 workerIds 模拟各线在线；生产按心跳判活，离线线不分配。
    // 自动候选 AUTO_WORKERS（IDX 三线+vps-us）；cf-http 只在 http/https 直链时加入候选，
    // was 即使有心跳也不自动分配。
    const pool = p2pEligible(kind) ? [UK_SFO, VPS_FILM, ...AUTO_WORKERS]
      : cfEligible(kind, link) ? [...AUTO_WORKERS, CF_WORKER] : AUTO_WORKERS;
    if (Array.isArray(deps.workerIds)) {
      let on = deps.workerIds.filter(id => pool.includes(id));
      if (ukSfoCappedKnown) on = on.filter(id => id !== UK_SFO); // 旧金山今日5GB封顶，自动分流跳过
      if (on.includes(VPS_FILM)) vpsFilmLastSeenAt = Date.now();
      if (on.includes(UK_SFO)) ukSfoLastSeenAt = Date.now();
      if (on.includes(VELA_HK)) velaLastSeenAt = Date.now();
      return on;
    }
    const fresh = await Promise.all(pool.map(id => workerFresh(id)));
    const ukIdx = pool.indexOf(UK_SFO);
    if (ukIdx >= 0 && fresh[ukIdx])
      ukSfoCappedKnown = String(fresh[ukIdx].mode || '').includes('traffic-capped');
    const online = pool.filter((id, i) => fresh[i] && !(id === UK_SFO && ukSfoCappedKnown));
    if (online.includes(CF_WORKER)) cfLastSeenAt = Date.now();
    if (online.includes(VPS_FILM)) vpsFilmLastSeenAt = Date.now();
    if (online.includes(UK_SFO)) ukSfoLastSeenAt = Date.now();
    if (online.includes(VELA_HK)) velaLastSeenAt = Date.now();
    return online;
  }
  const assignBias = id => ({ idx: 0, 'idx-tw': 0.02, 'idx-fr': 0.04, 'vela-hk': 0.01, 'vps-us': 0.01, 'cf-http': 0, 'vps-film': 0, 'uk-test': 0 })[id] ?? 0.2;
  async function assignWorker(kind, link, opts = {}) {
    const route = routeOf();
    // 手动选线绝对尊重（含 was/vps-us 历史线和 idx-fr）：线暂时离线也先排到该线，
    // 不偷偷改分到 was；闲线偷活/再平衡规则照旧。sin 实例已删，旧配置若还选着
    // sin 也不再分配新任务，落到下面自动分流。手动选 cf-http 也只接 http 直链，
    // 其他协议落自动分流，绝不把磁力/ed2k 塞给 cf 线。
    if (route !== 'auto' && route !== 'sin' && WORKER_NAMES[route]
      && !(route === CF_WORKER && !cfEligible(kind, link))
      && !(route === VPS_FILM && !p2pEligible(kind))
      && !(route === UK_SFO && !p2pEligible(kind))
      && !(opts.excludeCf && route === CF_WORKER)) { reserveAssign(route); return route; }
    // 自动均衡（用户重要分配规则）：按各线 queued+downloading+uploading
    // 总负载选最闲的，一次扔多个大致均分到在线的自动候选线（IDX 三线+vps-us）。
    // 离线线不参与；全离线时先排到候选线等它回来，也不分给已删的 sin/was。
    const [online, loads] = await Promise.all([onlineWorkers(kind, link), workerLoads()]);
    // 磁力/ed2k/torrent：vps-film 在线就优先排它（cap3 并发，排队也先排它，
    // IDX 挡 UDP 下磁力 peers=0 白跑）；离线才回 IDX 三线均衡。
    // vps-film 只优先接满 cap3，超额磁力溢出 IDX 三线均衡（2026-12-22 实测：
    // 全塞 vps-film 排队 62 条、IDX 9 个名额全闲置）。影视 VPS 流量也因此封顶。
    // 旧金山 UDP 全通且已实测能供数：P2P 先占它 cap1，满了再影视 VPS/IDX。
    if (p2pEligible(kind) && online.includes(UK_SFO) && !opts.excludeUkSfo
      && (loads[UK_SFO] || 0) < (WORKER_CAPS[UK_SFO] || 1)) {
      reserveAssign(UK_SFO); return UK_SFO;
    }
    if (p2pEligible(kind) && online.includes(VPS_FILM) && !opts.excludeVpsFilm
      && (loads[VPS_FILM] || 0) < (WORKER_CAPS[VPS_FILM] || 3)) {
      reserveAssign(VPS_FILM); return VPS_FILM;
    }
    const candidates = (online.filter(id => id !== VPS_FILM && id !== UK_SFO).length
      ? online.filter(id => id !== VPS_FILM && id !== UK_SFO) : AUTO_WORKERS)
      .filter(id => !(opts.excludeCf && id === CF_WORKER));
    // 按 cap 归一化负载：cf-http cap2、idx 三线各 cap3，http 任务大致 2:9 分给 cf
    const pick = candidates
      .map(id => ({ id, score: (loads[id] || 0) / (WORKER_CAPS[id] || 3) + assignBias(id) }))
      .sort((a, b) => a.score - b.score)[0]?.id || 'idx';
    reserveAssign(pick);
    return pick;
  }
  // 已堆一条线的 queued 再平衡（华盛顿协调，自动模式）：把超额排队任务
  // 改分配到闲线，不等偷活宽限。只动 queued，下载中的不搬；手动选线不干预。
  let lastRebalanceAt = 0;
  async function rebalanceQueuedAssignments(tasks, force = false) {
    if (!['was', 'panel'].includes(WORKER_ID) || routeOf() !== 'auto') return 0; // panel 主控协调再平衡（cap0 不下载）
    if (!force && Date.now() - lastRebalanceAt < 30000) return 0;
    lastRebalanceAt = Date.now();
    const online = await onlineWorkers().catch(() => []);
    if (!online.length) return 0;
    const cfFresh = Date.now() - cfLastSeenAt < 150000
      || !!(await workerFresh(CF_WORKER).catch(() => null));
    if (cfFresh) cfLastSeenAt = Date.now();
    const vpsFresh = !!(await workerFresh(VPS_FILM).catch(() => null))
      || (Array.isArray(deps.workerIds) && deps.workerIds.includes(VPS_FILM));
    if (vpsFresh) vpsFilmLastSeenAt = Date.now();
    const ukFreshRow = await workerFresh(UK_SFO).catch(() => null);
    if (ukFreshRow) ukSfoCappedKnown = String(ukFreshRow.mode || '').includes('traffic-capped');
    const ukFresh = !ukSfoCappedKnown && (!!ukFreshRow
      || (Array.isArray(deps.workerIds) && deps.workerIds.includes(UK_SFO)));
    if (ukFresh) ukSfoLastSeenAt = Date.now();
    const velaFresh = !!(await workerFresh(VELA_HK).catch(() => null))
      || (Array.isArray(deps.workerIds) && deps.workerIds.includes(VELA_HK));
    if (velaFresh) velaLastSeenAt = Date.now();
    const loads = {};
    for (const id of online) loads[id] = 0;
    if (vpsFresh) loads[VPS_FILM] = 0;
    if (ukFresh) loads[UK_SFO] = 0;
    let total = 0;
    for (const t of tasks) {
      if (!['queued', 'downloading', 'uploading'].includes(t.status)) continue;
      total++;
      const w = t.assignedWorker || 'was';
      if (w in loads) loads[w]++;
    }
    if (online.length < 2 && !tasks.some(t => t.status === 'queued' && !(t.assignedWorker in loads))) return 0;
    const cap = Math.ceil(Math.max(0, total - Math.min(loads[VPS_FILM] || 0, WORKER_CAPS[VPS_FILM] || 3) - Math.min(loads[UK_SFO] || 0, WORKER_CAPS[UK_SFO] || 1)) / online.length);
    let moved = 0;
    // 超额线的新排队任务先搬（老任务留原线快轮到），搬到负载最低的线
    const queuedDesc = tasks.filter(t => t.status === 'queued' && restartPriorityOf(t)?.phase !== 'restart-queued') // 重启优先尽量原线路，不再平衡搬走
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    for (const t of queuedDesc) {
      const from = t.assignedWorker || 'was';
      // 白色磁力/电驴/种子排队只归 P2P 线：误分 IDX 的搬香港，已在香港的不搬走
      if (p2pEligible(t.kind) && sourceProbeLine.isVerifiedWaiting(t)
        && sourceProbeLine.whiteP2pBlockedForWorker(t, 'idx')) { // 测通10分钟内先香港，之后IDX正常接不硬搬
        if (from === VELA_HK) continue;
        if (velaFresh && !['vela-hk', 'vps-film', 'uk-test', 'vps-us'].includes(from)) {
          await taskStore.update(t.id, { assignedWorker: VELA_HK,
            error: '🚀测源通过 · 待源优先等候中（香港线优先，空槽先下）' }).catch(() => {});
          t.assignedWorker = VELA_HK; if (from in loads) loads[from]--; loads[VELA_HK] = (loads[VELA_HK] || 0) + 1; moved++;
          console.log('白色P2P排队搬香港线:', t.name, from); continue;
        }
        if (!['vela-hk', 'vps-film', 'uk-test', 'vps-us'].includes(from)) continue; // 香港没活也不搬 IDX 闲线
      }
      // cf-http 的 http 排队任务不搬走（它自己 cron 领）；cf 掉线或误分了非 http 才搬回 idx 三线
      if (from === CF_WORKER && cfFresh && cfEligible(t.kind, t.link)) continue;
      // 存量 P2P 排队先搬旧金山 cap1（UDP 全通、已实测供数）；它满了再影视 VPS。
      if (ukFresh && p2pEligible(t.kind) && from !== UK_SFO
        && (loads[UK_SFO] || 0) < (WORKER_CAPS[UK_SFO] || 1)) {
        await taskStore.update(t.id, { assignedWorker: UK_SFO,
          error: '排队中：已分配到旧金山线（磁力优先），前面完成自动开始' }).catch(() => {});
        t.assignedWorker = UK_SFO; if (from in loads) loads[from]--; loads[UK_SFO]++; moved++;
        console.log('P2P排队搬旧金山线:', t.name, from); continue;
      }
      // 旧金山上的 P2P 不搬走（cap1 内）；超 cap/非 P2P 误分才溢出。
      if (from === UK_SFO && ukFresh && p2pEligible(t.kind)
        && (loads[UK_SFO] || 0) <= (WORKER_CAPS[UK_SFO] || 1)) continue;
      // 磁力存量排队搬去影视VPS线（它在线时）；已在 vps-film 的磁力不搬走
      if (vpsFresh && p2pEligible(t.kind) && from !== VPS_FILM
        && (loads[VPS_FILM] || 0) < (WORKER_CAPS[VPS_FILM] || 3)) {
        await taskStore.update(t.id, { assignedWorker: VPS_FILM,
          error: '排队中：已分配到影视VPS线（磁力优先），前面完成自动开始' }).catch(() => {});
        t.assignedWorker = VPS_FILM; if (from in loads) loads[from]--; loads[VPS_FILM]++; moved++;
        console.log('磁力排队搬影视VPS线:', t.name, from); continue;
      }
      // vps-film 超 cap 的排队（新任务先溢出，老任务留 vps 快轮到）搬 IDX 闲线，
      // 不再 62 条全堵 vps、IDX 全闲。http 误分 vps 也搬回。
      if (from === VPS_FILM && vpsFresh && p2pEligible(t.kind)
        && (loads[VPS_FILM] || 0) <= (WORKER_CAPS[VPS_FILM] || 3)) continue;
      const retired = !(from in loads); // was/cf-http(掉线) 旧排队：搬到候选线，不留在死线（vps-us 在线时在 loads 里，不搬）
      const vpsExcess = (from === VPS_FILM && ((loads[VPS_FILM] || 0) > (WORKER_CAPS[VPS_FILM] || 3) || !p2pEligible(t.kind)))
        || (from === UK_SFO && ((loads[UK_SFO] || 0) > (WORKER_CAPS[UK_SFO] || 1) || !p2pEligible(t.kind)));
      if (!retired && !vpsExcess && loads[from] <= cap) continue;
      const to = online.filter(id => id !== from && (retired || vpsExcess || loads[id] < cap))
        .sort((a, b) => loads[a] - loads[b])[0];
      if (!to) break;
      await taskStore.update(t.id, { assignedWorker: to,
        error: (pausedAutoQueueOf(t) ? '暂停自动入队：' : '') + '排队中：已分配到' + (WORKER_NAMES[to] || to) + '，前面完成自动开始' }).catch(() => {});
      t.assignedWorker = to;
      if (!retired) loads[from]--;
      loads[to]++; moved++;
      console.log('排队再平衡:', t.name, from, '->', to);
    }
    return moved;
  }
  const mine = t => {
    const a = String(t.assignedWorker || '');
    return !a ? WORKER_ID === 'was' : a === WORKER_ID;
  };
  const ready = deps.ready; // () => {ok, error}
  const DIR = path.join(DATA_DIR, 'offline');
  const INCOMING = path.join(DIR, 'incoming');
  const TEMP = path.join(DIR, 'temp');
  const NJ_DIR = path.join(DIR, 'njmule-profile');
  const NJ_INCOMING = path.join(NJ_DIR, 'incoming');
  const njBin = () => [path.join(DATA_DIR,'njmule','njmule'),'/usr/bin/njmule','/usr/local/bin/njmule'].find(f=>fs.existsSync(f)) || null;
  const state = { amule: false, amuleRunning: false, aria2: false, error: '' };
  const memTasks = new Map();
  const running = new Map(); // id -> child process (aria2/fetch)
  // 每线同时下载数（用户 2026-12-20 定）：华盛顿本机1 + 新加坡2 + 美国VPS2，
  // 三线同时共5个任务下载，其余排队分三线。华盛顿还要跑面板/转码/通知，
  // 只下1个保内存；新加坡/VPS专职下载各2个。找源任务也算在 cap 内
  // （找源卡住有停滞轮换换下一个，不再额外开5个找源名额冲破同时5个）。
  // 流式上限与每线 cap 一致（用户截图纠正）：新加坡/VPS 可2个流式，
  // 不能 cap=2 却被流式1个卡住空名额。内存靠每任务分片淘汰上限+RSS刹车。
  const WORKER_CAPS = { was: 1, sin: 2, 'vps-us': 1, idx: 3, 'idx-tw': 3, 'idx-fr': 3, 'vela-hk': 3, 'cf-http': 2, 'vps-film': 3, panel: 0, 'uk-test': 1, 'uk-test-sin': 0, 'uk-test-was': 0, 'idx-ts-probe': 0, 'idx-ts-download': 3, 'railway-nl': 0 }; // 自动线 cap 共14（IDX3+idx-tw3+idx-fr3+vela-hk3+vps-us2）；sin/was 只保留历史徽章；panel=512 主控只做面板/调度/通知/账本，cap0 不领下载
  const MAX_CONCURRENT = WORKER_CAPS[WORKER_ID] ?? 1; // 必须用 ??：panel 的 0 不能被 || 回退成 1
  const MAX_ACTIVE_WITH_PROBING = MAX_CONCURRENT;
  const MAX_STREAM_CONCURRENT = MAX_CONCURRENT;
  const activeTasks = new Set(); // 占着下载名额的任务 id（含电驴，电驴不在 running 里）
  const activeTaskInfo = new Map(); // 本机正在下任务的快照：另一条线把重复任务剔除删行后，靠快照停本机引擎
  const activeStreamTasks = new Set(); // 其中走边下边转存的任务 id
  const pendingCtx = new Map(); // id -> {req, chatId} 排队任务的通知上下文
  const cooldownUntil = new Map(); // 卡住轮换：id -> 冷却到期时间，期间跳过让下一个先下
  // 下载线路机制（用户 2026-12-19 定，三线统一）：无进度 45 秒判定没正常下载，
  // 强行重试（重连源/换 peer/重启引擎）并给满 2 分钟；2 分钟内仍无进度，
  // 放回队列换下一个待下载任务，本线不空闲，原任务冷却后其他线可领。
  const STALL_DETECT_MS = 45 * 1000;
  const FORCE_RETRY_MS = 2 * 60 * 1000;
  // 找源上限（用户 2026-12-20 定）：找源/拿元数据/无 peer 无字节满 60 秒
  // 还没找到源，立即换另一个排队任务找，不一直找浪费时间。已找到源开始
  // 有字节进展后不误杀，转回普通无进度强重试规则。
  const SOURCE_PROBE_MS = Number(deps.sourceProbeMs || 60 * 1000);
  function makeStallTracker(task, onForce, opts = {}) {
    let lastBytes = -1, lastAt = Date.now();
    let forcedAt = opts.forceStartedAt || 0;
    const probeStartedAt = opts.probeStartedAt || Date.now();
    let initialBytes = null, sourceFound = false;
    let rateWinAt = 0, rateWinBytes = 0; // 慢速涓流窗口（BT 用）
    return {
      tick(bytes, found = false) {
        bytes = Number(bytes) || 0;
        const now = Date.now();
        if (initialBytes == null) initialBytes = bytes;
        if (found || bytes > initialBytes) sourceFound = true;
        if (opts.probe && !sourceFound) {
          if (now - probeStartedAt >= SOURCE_PROBE_MS) return 'rotate';
          if (lastBytes < 0) { lastBytes = bytes; lastAt = now; }
          return null; // 找源阶段不做45秒强重启，满60秒直接换任务
        }
        if (lastBytes < 0) { lastBytes = bytes; lastAt = now; return null; }
        if (bytes > lastBytes) {
          // 慢速涓流也算卡住（2026-12-22 实测：peers 7 速度 8KB/s 占名额 57 分钟，
          // 每 5 秒有几 KB 就重置无进度计时，永远不轮换、队列饿死）。
          // opts.minRateKBs：90 秒窗口平均低于它 -> 强重试，再 2 分钟仍慢 -> 换任务。
          if (opts.minRateKBs && sourceFound && !sourceProbeLine.isVerifiedWaiting(task)) { // 白色慢速真下载不误杀
            if (!rateWinAt) { rateWinAt = now; rateWinBytes = bytes; }
            else if (now - rateWinAt >= 90 * 1000) {
              const rateKBs = (bytes - rateWinBytes) / 1024 / ((now - rateWinAt) / 1000);
              rateWinAt = now; rateWinBytes = bytes;
              if (rateKBs < opts.minRateKBs) {
                if (forcedAt && now - forcedAt >= FORCE_RETRY_MS) return 'requeue';
                if (!forcedAt) { forcedAt = now;
                  taskStore.update(task.id, { error: '速度太慢（约 ' + Math.round(rateKBs) + 'KB/s），强行重试换源中，2 分钟仍慢就换下一个任务…' }).catch(() => {});
                  try { onForce && onForce(); } catch {} return 'force'; }
              } else forcedAt = 0;
            }
          }
          lastBytes = bytes; lastAt = now; if (!opts.minRateKBs) forcedAt = 0; return null; }
        if (!forcedAt && now - lastAt >= STALL_DETECT_MS) {
          forcedAt = now;
          taskStore.update(task.id, { error: '无正常下载进度，强行重试中（重连源/换源），2 分钟内仍无进度就换下一个任务…' }).catch(() => {});
          console.log('无进度强行重试', task.kind, task.name);
          try { onForce && onForce(); } catch {}
          return 'force';
        }
        if (forcedAt && now - forcedAt >= FORCE_RETRY_MS) return 'requeue';
        return null;
      },
      get forced() { return !!forcedAt; },
      get probing() { return !!opts.probe && !sourceFound; },
      probeElapsedS() { return Math.max(0, Math.round((Date.now() - probeStartedAt) / 1000)); },
    };
  }
  const requeueErr = () => { const e = new Error('__REQUEUE_STALLED__'); e.requeue = true; return e; };
  // 全协议找源看门狗（2026-12-20 用户实测小谢尔顿 ed2k 几分钟还在链接）：
  // 不依赖各引擎自己的轮询/备注。从领取那刻计时，每5秒查账本真实进度；
  // 满60秒无新字节且速度0（找源/链接/获取信息/无peer），强制停引擎换线，
  // 原线 release 后紧接着领下一个。已转存/进度有增长就重置计时不误杀；
  // 转存中/合并中/进度>=99不杀。引擎自己的 tracker 是第一道，这里兜底。
  const probeWatch = new Map(); // id -> {task, startedAt, lastAdvanceAt, lastBytes, rotating}
  const probeBytesOf = t => Math.max(Number(t.uploadedBytes || 0),
    t.size ? Math.round(Number(t.progress || 0) / 100 * Number(t.size)) : 0);
  function registerProbeWatch(task) {
    const now = Date.now();
    probeWatch.set(task.id, { task: { ...task }, startedAt: now, lastAdvanceAt: now,
      lastBytes: probeBytesOf(task), rotating: false });
    const info = activeTaskInfo.get(task.id);
    if (info) { info.claimedAt = now; info.status = 'downloading'; }
  }
  let probeWatching = false;
  async function probeWatchdogTick(now = Date.now()) {
    if (probeWatching) return 0;
    probeWatching = true;
    let rotated = 0;
    try {
      for (const [id, w] of [...probeWatch]) {
        if (!activeTasks.has(id)) { probeWatch.delete(id); continue; }
        if (w.rotating) continue;
        const cur = await taskStore.getProbe(id).catch(() => null);
        if (!cur) continue; // 账本暂时连不上不误杀
        if (!['downloading'].includes(cur.status)) {
          if (cur.status === 'uploading') { w.lastAdvanceAt = now; continue; }
          probeWatch.delete(id); continue;
        }
        const bytes = probeBytesOf(cur);
        // 涓流不算进展：60秒窗口内至少推进1MB才重置（约17KB/s），防8KB/s占名额57分钟
        if (w.advanceBytes == null) w.advanceBytes = bytes;
        // ed2k 和 BT 同口径：涓流/几 KB 不算进展，60 秒至少推进 1MB 才重置，
        // 防 ed2k 0 速/涓流占名额不轮换（2026-12-22 用户：领了任务不下载）。
        if (bytes - w.advanceBytes >= 1024 * 1024 || ((sourceProbeLine.isVerifiedWaiting(cur)||sourceProbeLine.isVerifiedWaiting(w.task)||!['magnet-bt','torrent','ed2k'].includes(cur.kind)) && bytes > w.advanceBytes)) { w.advanceBytes = bytes; w.lastAdvanceAt = now; }
        if (bytes > w.lastBytes) w.lastBytes = bytes;
        if (Number(cur.speedKbs || 0) >= 16 || ((sourceProbeLine.isVerifiedWaiting(cur)||sourceProbeLine.isVerifiedWaiting(w.task)||!['magnet-bt','torrent','ed2k'].includes(cur.kind)) && Number(cur.speedKbs || 0) > 0)) w.lastAdvanceAt = now; // BT/ed2k涓流<16KB/s不重置
        // 已连上源给到3分钟拿片，防60秒轮换清peers（2026-12-22）；但 ed2k
        // 备注「已连接 X 个源（0 个正在发送）」是已知源不是在下，必须有
        // 正在发送>0 才算找到源，否则 0 速 ed2k 被误判有源占名额 3 分钟。
        const sendM = /（(\d+)\s*个正在发送）/.exec(cur.error || '');
        const peerM = /已连接\s*(\d+)\s*个源/.exec(cur.error || '');
        const hasLivePeer = sendM ? Number(sendM[1]) > 0 : (peerM && Number(peerM[1]) > 0);
        if (hasLivePeer && now - w.startedAt < 180 * 1000) w.lastAdvanceAt = now;
        const info = activeTaskInfo.get(id);
        if (info) Object.assign(info, { status: cur.status, progress: cur.progress,
          uploadedBytes: cur.uploadedBytes, speedKbs: cur.speedKbs, probeElapsedS: Math.round((now - w.startedAt) / 1000) });
        // 只豁免合并/99%：旧版「边下边转存中+有旧分片」永久豁免，白色电驴
        // 卡2片0速永不轮换（2027-01-01）；真在转存字节会推进、上面已重置计时
        if (Number(cur.progress || 0) >= 99 || /合并中/.test(cur.error || '')) {
          w.lastAdvanceAt = now; continue;
        }
        if (now - w.lastAdvanceAt >= SOURCE_PROBE_MS) {
          w.rotating = true; rotated++;
          console.log('找源看门狗60秒无字节换线', cur.kind, cur.name,
            'elapsedS=' + Math.round((now - w.startedAt) / 1000), 'bytes=' + bytes);
          await stopTask(cur).catch(() => {});
          ed2kTrackers.delete(id);
          await requeueStalled(cur, null, persistedNotify(cur),
            '找源1分钟没找到源，已换下一个排队任务（看门狗）').catch(e => console.error('看门狗换线失败', e.message));
          probeWatch.delete(id);
        }
      }
    } finally { probeWatching = false; }
    return rotated;
  }
  let amuleProc = null;
  let amuleStarting = null;

  const binPath = name => ['/usr/bin/', '/usr/local/bin/', '/bin/',
    ...(process.env.PATH || '').split(':').filter(Boolean).map(p => p.replace(/\/?$/, '/'))]
    .map(p => p + name).find(f => fs.existsSync(f)) || null;
  const hasBin = name => !!binPath(name);

  // ---------- 磁盘空间：下载目录在 1GB 持久卷上，Node/引擎/残留都会挤占 ----------
  const RESERVE_BYTES = 16 * 1024 * 1024; // 留给配置/日志/控制文件的余量
  // 边下边转存阈值：文件大于它（或大于当时可用空间）就走流式，不再被卷大小卡死
  const STREAM_THRESHOLD = Number(process.env.STREAM_THRESHOLD_MB || 700) * 1024 * 1024;
  const STREAM_STORE_CAP = 48 * 1024 * 1024; // 内存分片上限（2026-12-22 提速：16MB+12MB窗口让peer没片可下、速度个位数KB）
  const STREAM_STORE_LOW = 16 * 1024 * 1024; // 降到这里以下恢复下载
  const STREAM_WINDOW_BYTES = 32 * 1024 * 1024; // 只选读指针前方这么多 piece，防冷门种子后面的片先下完囤在内存里把实例撑爆
  const fmtMB = n => (Math.max(0, Number(n) || 0) / 1048576).toFixed(1) + 'MB';
  const MAX_BYTES = MAX_MB > 0 ? MAX_MB * 1024 * 1024 : Infinity; // MAX_MB=0 无限制
  const MAX_LABEL = MAX_MB > 0 ? (MAX_MB >= 1024 ? (MAX_MB / 1024) + 'GB' : MAX_MB + 'MB') : '无上限';
  const overMax = n => Number(n) > MAX_BYTES;
  function diskInfo(dir) {
    try {
      const s = fs.statfsSync(dir);
      return { totalMB: Math.round(s.blocks * s.bsize / 1048576),
        freeMB: Math.round(s.bavail * s.bsize / 1048576), freeBytes: s.bavail * s.bsize };
    } catch { return null; }
  }
  // 目录实际占用（按磁盘块算，稀疏文件不虚报）
  function dirDiskBytes(dir) {
    let total = 0;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        try {
          if (e.isDirectory()) total += dirDiskBytes(p);
          // 必须按实际分配块算：aria2 file-allocation=none 会建逻辑大小=全文件、
          // blocks≈0 的稀疏文件，若 blocks 为 0 时回退 st.size，就会把没下的数据
          // 算成“已下载”，空间预检被绕过（2026-12-16 实测 1.5GB 文件因此没拦住）
          else { const st = fs.statSync(p); total += st.blocks != null ? st.blocks * 512 : st.size; }
        } catch {}
      }
    } catch {}
    return total;
  }
  // 清理可安全清理的缓存/残留：引擎压缩包、解压副本、已完成/未知任务的下载目录。
  // 平时失败/暂停/取消任务的目录保留（重试续传）；持久卷吃紧（空闲<180MB）时
  // 清掉这三类任务的残留文件腾空间——任务记录和原始地址保留，已完成不动，
  // 代价是这些任务断点进度没了、重新下载从头开始（流式已转存分片在电报，不受影响）。
  const CLEANUP_FREE_MB = 180;
  async function cleanupStale(forcePressure = false) {
    try { if (njBin()) fs.rmSync(path.join(DIR, 'njmule.tar.xz'), { force: true }); } catch {}
    try {
      const njDir = path.join(DATA_DIR, 'njmule');
      if (fs.existsSync(path.join(njDir, 'njmule')))
        for (const n of fs.readdirSync(njDir))
          if (/^njmule-.*-static$/.test(n)) fs.rmSync(path.join(njDir, n), { recursive: true, force: true });
    } catch {}
    try {
      // keep 集必须覆盖全部非done：旧版 list(200) 最新窗口会把老排队任务
      // 挤出 keep、误删其断点残留（同 2026-12-23 面板挤出问题）
      const tasks = await taskStore.listByStatuses(
        ['downloading', 'queued', 'uploading', 'paused', 'failed', 'cancelled'], 2000).catch(() => []);
      const disk = diskInfo(DATA_DIR);
      const pressure = forcePressure || !!(disk && disk.freeMB < CLEANUP_FREE_MB);
      const keep = new Set(tasks.filter(t => ['downloading', 'queued', 'uploading'].includes(t.status)
        || (!pressure && ['failed', 'cancelled', 'paused'].includes(t.status))).map(t => t.id));
      let freedBytes = 0, cleaned = 0;
      if (fs.existsSync(INCOMING))
        for (const n of fs.readdirSync(INCOMING)) {
          if (keep.has(n)) continue;
          const dir = path.join(INCOMING, n);
          const bytes = dirDiskBytes(dir);
          fs.rmSync(dir, { recursive: true, force: true });
          if (bytes > 0) { freedBytes += bytes; cleaned++; }
        }
      if (pressure && cleaned) {
        // 残留已清的任务：地址保留，进度归零并注明，重新下载从头开始
        for (const t of tasks.filter(t => ['failed', 'cancelled', 'paused'].includes(t.status))) {
          const patch = { error: '残留文件已清理腾空间，原始地址保留，重新下载将从头开始' };
          if (!(t.mode === 'stream' && t.uploadedBytes > 0)) patch.progress = 0;
          await taskStore.update(t.id, patch).catch(() => {});
        }
        const after = diskInfo(DATA_DIR);
        state.lastCleanup = { at: new Date().toISOString(), cleaned,
          freedMB: Math.round(freedBytes / 1048576), freeMB: after ? after.freeMB : null };
        console.log(`offline cleanup: 卷吃紧，清失败/暂停/取消残留 ${cleaned} 个，腾出约 ${state.lastCleanup.freedMB}MB，空闲 ${state.lastCleanup.freeMB}MB`);
      }
    } catch (e) { console.error('offline cleanup:', e.message); }
  }
  // 空间预检：文件比可用空间大就提前说人话，别下到一半 aria2 退出码 9/1
  // alreadyBytes = 本任务已实际占用的磁盘字节（续传部分），可用容量 = 空闲 + 已占 - 余量
  function spaceError(sizeBytes, alreadyBytes = 0) {
    const d = diskInfo(DATA_DIR);
    if (!d || !sizeBytes) return null;
    const already = Math.min(Math.max(0, alreadyBytes || 0), sizeBytes);
    const avail = d.freeBytes + already - RESERVE_BYTES;
    if (sizeBytes <= avail) return null;
    return `文件 ${fmtMB(sizeBytes)}，服务器可用空间约 ${fmtMB(avail)}（当前空闲 ${fmtMB(d.freeBytes)}，已留 ${fmtMB(RESERVE_BYTES)} 给配置/引擎，持久卷共 ${d.totalMB}MB），下不下。换个小一点的文件，或改用磁力/直链地址走边下边转存`;
  }
  // 是否走边下边转存：文件比阈值大、或比当时可用空间大（小文件保留 aria2 路径不回归）
  function shouldStream(sizeBytes) {
    if (!sizeBytes) return false;
    if (sizeBytes > STREAM_THRESHOLD) return true;
    const d = diskInfo(DATA_DIR);
    return !!(d && sizeBytes > d.freeBytes - RESERVE_BYTES);
  }
  const streamable = kind => ['http', 'magnet-bt', 'torrent', 'ed2k', 'video'].includes(kind);
  // 磁力/种子优先 aria2 下完再转存（2026-12-22 引擎供数根因）：
  // WebTorrent 边下边转存只选读指针前方 32MB 窗口、读过的片立刻淘汰，
  // 手里没有片可上传，peer 按 tit-for-tat 把我们 choke 住——连上源
  // 也不供数（五线实测 peers>0 速度 0）；aria2 稀有块优先下全文件、
  // 能上传换 unchoke，是成熟引擎。原来 >700MB 一律强制 WT 流式，
  // aria2 只拿个元数据就被杀切 WT，等于自废主力。改为：磁盘装得下
  // （<可用一半，留并发余量）就 aria2 下完；装不下才 WT 边下边转存。
  // 已转存过分片的任务不切（切 aria2 会整文件重下、已转存分片作废）。
  function aria2KeepDownloadOf(task, size, dir) {
    if (!size || (task.kind !== 'magnet-bt' && task.kind !== 'torrent')) return false;
    if (Number(task.uploadedBytes || 0) > 0) return false;
    const d = diskInfo(dir || DATA_DIR);
    return !!(d && size < (d.freeBytes - RESERVE_BYTES) * 0.8); // 2026-12-22 测试线调配：原 /2 太保守，装得下的也切 WT 被 choke；留 20% 给并发/残留
  }
  const isEd2kStream = t => t.kind === 'ed2k' && (t.mode === 'stream' || shouldStream(t.size));
  // 文件比整个卷还大时永远下不下：清掉这条任务的残留部分文件，把空间还给其他下载
  // （只动本任务 incoming 目录，保留 .torrent 元数据；任务记录和文件名/大小在库里不丢）
  function cleanupImpossiblePartial(task, dir) {
    try {
      const d = diskInfo(DATA_DIR);
      if (!task.size || !d || task.size <= d.totalMB * 1048576 - RESERVE_BYTES) return false;
      let freed = false;
      const walk = p => fs.readdirSync(p, { withFileTypes: true }).forEach(e => {
        const f = path.join(p, e.name);
        if (e.isDirectory()) walk(f);
        else if (!e.name.endsWith('.torrent')) { fs.rmSync(f, { force: true }); freed = true; }
      });
      if (fs.existsSync(dir)) walk(dir);
      return freed;
    } catch { return false; }
  }
  // aria2 退出码翻译成人话，保留退出码供排查，不把英文原文甩给用户
  const ARIA2_ERR_ZH = {
    1: '未知错误', 2: '下载超时，源太慢或没源', 3: '找不到这个资源', 5: '下载速度太慢被中止',
    6: '网络出问题，连接不上源', 7: '下载没完成就中断了', 8: '服务器不支持断点续传',
    9: '服务器磁盘空间不足', 10: '文件分片大小对不上，种子可能有问题',
    11: '同一个文件已经在下载了', 12: '同一个磁力已经在下载了', 13: '文件已经存在',
    14: '文件改名失败', 15: '打不开下载文件', 16: '创建不了下载文件', 17: '读写文件出错',
    18: '创建不了下载目录', 19: '域名解析失败，地址可能不对', 20: '解析不了种子/磁力信息',
    21: 'FTP 服务器拒绝了命令', 22: '服务器返回了异常响应', 23: '跳转次数太多',
    24: '服务器要登录授权，这个地址下不了', 25: '种子信息损坏', 26: '种子文件损坏或缺信息',
    27: '磁力地址格式不对', 28: '下载参数不对', 29: '源服务器太忙，稍后再试',
    32: '文件校验没通过，下载内容损坏',
  };
  function aria2ErrorZh(code, task, dir, tail = '') {
    // 空间不够时 aria2 不一定报退出码 9，重试实测报过退出码 1（未知错误）：
    // 只要日志有空间字样，或已知文件大小超过可用容量，就明确报空间，别报未知错误
    const already = dir ? dirDiskBytes(dir) : 0;
    const sErr = task.size ? spaceError(task.size, already) : null;
    if (code === 9 || /no space left|not enough (disk )?space|disk (is )?full|ENOSPC/i.test(tail) || sErr)
      return '下载失败：服务器磁盘空间不足。' + (sErr || (() => {
        const d = diskInfo(DATA_DIR);
        return d ? `服务器只剩 ${fmtMB(d.freeBytes)} 空闲，下不下` : '下不下';
      })());
    let msg = `下载失败：${ARIA2_ERR_ZH[code] || 'aria2 出错'}（退出码 ${code}）`;
    if ([2, 6, 29].includes(code)) msg += '。可以点重试再试一次';
    // 退出码1「未知错误」把 aria2 日志最后一行真因带上（2026-12-23 idx-fr
    // 一批失败全是未知错误、面板看不出原因）：取 ERROR/Exception 行，没有就取末行
    if (code === 1 && tail) {
      const lines = String(tail).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      const hit = [...lines].reverse().find(x => /error|exception|failed|cannot|unable|denied|refused|timed out/i.test(x)) || lines[lines.length - 1];
      if (hit) msg += '｜' + hit.replace(/\[#[^\]]*\]/g, '').slice(0, 140);
    }
    return msg;
  }
  // 解析 aria2 汇总行 [#hash 已下/总量(百分比) CN:源数 DL:速度]
  // 磁力先下元数据（几十 KB），那一阶段的 99% 不是文件进度，不能写进任务进度误导用户
  const ariaSizeBytes = s => {
    const m = String(s || '').match(/^([\d.]+)([KMG]?i?B)$/i);
    if (!m) return null;
    const unit = m[2].toUpperCase();
    const mul = unit.startsWith('G') ? 1073741824 : unit.startsWith('M') ? 1048576 : unit.startsWith('K') ? 1024 : 1;
    return Number(m[1]) * mul;
  };
  // 速度统一换算 KB/s（用户定主显示 KB/s）：1.2MiB/s -> 1229 KB/s
  function parseSpeedKBs(v) {
    if (typeof v === 'number') return Math.max(0, v);
    const m = String(v || '').match(/([\d.]+)\s*([KMG]i?B)(?:\/s)?/i);
    if (!m) return 0;
    const mul = { B: 1 / 1024, KB: 1, KIB: 1, MB: 1024, MIB: 1024, GB: 1048576, GIB: 1048576 };
    return Math.max(0, Number(m[1]) * (mul[m[2].toUpperCase()] || 0));
  }
  function parseAria2Summary(tail) {
    const all = [...String(tail || '').matchAll(/([\d.]+[KMG]?i?B)\/([\d.]+[KMG]?i?B)\((\d+(?:\.\d+)?)%\)/gi)];
    const last = all[all.length - 1];
    const cn = [...String(tail || '').matchAll(/CN:(\d+)/g)].pop();
    const dl = [...String(tail || '').matchAll(/DL:([\d.]+[KMG]?i?B)/g)].pop();
    return {
      downloadedBytes: last ? ariaSizeBytes(last[1]) : null,
      totalBytes: last ? ariaSizeBytes(last[2]) : null,
      pct: last ? Number(last[3]) : null,
      peers: cn ? cn[1] : null,
      speed: dl ? dl[1] : null,
      metadata: /\[METADATA\]|metadata/i.test(tail || ''),
    };
  }
  // 汇总总量和已知文件大小对不上（差一个数量级）= 还在元数据/找源阶段，百分比不算文件进度
  function isFilePhase(task, sum) {
    if (!sum || sum.pct == null) return false;
    if (task.size && sum.totalBytes != null) return sum.totalBytes >= task.size * 0.5;
    return !sum.metadata;
  }
  // 磁力拿到种子信息后 aria2 会在下载目录存 <hash>.torrent，读出真实文件名/大小回写任务
  function readMetadata(task, dir) {
    try {
      const f = fs.readdirSync(dir).find(n => n.endsWith('.torrent') && n !== 'task.torrent');
      if (!f) return null;
      const meta = parseTorrent(fs.readFileSync(path.join(dir, f)));
      if (meta.name && task.name === 'magnet-download') {
        task.name = cleanShareName(meta.name);
        taskStore.update(task.id, { name: task.name }).catch(() => {});
      }
      if (meta.size && task.size !== meta.size) {
        task.size = meta.size;
        taskStore.update(task.id, { size: meta.size }).catch(() => {});
      }
      return meta;
    } catch { return null; }
  }

  // ---------- 任务存储：Prisma offline_tasks 表，没有库时内存 ----------
  const TASK_STATE_KEYS = ['notifyChatId','notifyState','notifiedDone','notifyTargets',
    'notifyResend20261220StartedAt','notifyResend20261220At','autoRetry','queueDemotion',
    'sourceProbe','sourceProbeLine','restartPriority','pausedAutoQueue','sharePage','repair'];
  // 小键单独存 state_small 列（2026-12-25 任务列表仍超时深查）：stream_state
  // 含 torrentB64 等大值被 TOAST 压缩，列表每刷对 658 行 detoast+::jsonb 解析
  // 整段，在 Aiven 免费小 CPU 上超 10 秒；超时放弃后前端重试又堆一条同查
  // 占 2 连接池，越堆越堵（流量/剔除/最近分享轻查询已回、唯任务 stale 实证）。
  // 写 stream_state 时同步写 state_small（只含 TASK_STATE_KEYS+_smallV 标记），
  // 列表只读 state_small，绝不碰大 stream_state；老行未回填时仅当整段
  // <16KB 才现场提取（pg_column_size 对 TOAST 只看指针不 detoast），大行先
  // 回已有 state_small/空，面板开机分批回填后徽章自动齐，任务本身先出来。
  const smallStateOf = raw => {
    let st = {}; try { st = JSON.parse(raw || '{}') || {}; } catch { st = {}; }
    const out = { _smallV: 1 };
    for (const k of TASK_STATE_KEYS) if (st[k] !== undefined) out[k] = st[k];
    return JSON.stringify(out);
  };
  const smallStateSql = (p = '') => `(SELECT jsonb_build_object(
      ${TASK_STATE_KEYS.map(k => `'${k}', j->'${k}'`).join(',')},'_smallV',1)::text
      FROM (SELECT ${p}stream_state::jsonb AS j) _ss)`;
  const taskListCols = (p = '', panel = false) => `${p}id,${p}kind,${p}name,${p}size,${p}hash,${p}status,${p}progress,${p}error,${p}share_code,${p}mode,
    ${p}uploaded_bytes,${p}chunk_count,${p}assigned_worker,${p}worker_id,${p}lease_until,${p}created_at,${p}updated_at,${p}speed_kbs,
    CASE WHEN ${panel ? `${p}status='done' OR ` : ''}COALESCE(${p}hash,'')<>'' THEN ''
         WHEN ${p}link LIKE 'torrent-file:%' THEN 'torrent-file:md5:' || md5(${p}link) ELSE ${p}link END AS link,
    CASE WHEN COALESCE(${p}state_small,'') LIKE '%"_smallV"%' THEN ${p}state_small
         WHEN COALESCE(${p}stream_state,'') LIKE '{%' AND ${p}stream_state LIKE '%}'
              AND pg_column_size(${p}stream_state) < 16384 THEN ${smallStateSql(p)}
         WHEN COALESCE(${p}state_small,'') LIKE '{%' THEN ${p}state_small
    ELSE '{}' END AS stream_state`;
  const TASK_LIST_COLS = taskListCols();
  const PANEL_LIST_COLS = taskListCols('', true); // 面板 done 不回 link，少 detoast 长磁力/种子串
  const mapTaskRow = r => ({ id: r.id, link: r.link || '', kind: r.kind, name: r.name,
    size: r.size != null ? Number(r.size) : null, hash: r.hash, status: r.status,
    progress: Number(r.progress || 0), error: r.error || '', shareCode: r.share_code || '',
    mode: r.mode || '', uploadedBytes: r.uploaded_bytes != null ? Number(r.uploaded_bytes) : 0,
    chunkCount: Number(r.chunk_count || 0), chunksJson: '', _light: true,
    streamState: r.stream_state || '{}', assignedWorker: r.assigned_worker || '', workerId: r.worker_id || '',
    leaseUntil: r.lease_until || null, createdAt: r.created_at, updatedAt: r.updated_at,
    speedKbs: Number(r.speed_kbs || 0) });
  // KB/s 校正（2026-12-22 用户实测：频道分片一直在涨，面板却多条 0、
  // 一条假 22528KB/s）：引擎瞬时速度会陈旧/归零，不能直接当显示速度。
  // 以真实字节推进为准：已转存分片字节与进度折算字节取大者，180 秒窗口
  // 平均 + 相邻两次字节跳变的间隔速率（4MB 分片慢速时一片要 80 秒以上，
  // 60 秒窗口常无跳变会误报 0，2026-12-22 用户实测分片在涨速度不显示）；
  // 引擎报速只作窗口内的突发参考并封顶。字节 20 秒不推进却报 >4MB/s =
  // 陈旧假速度（真 4MB/s 必有分片/进度推进），归零；慢速电驴分片间隔
  // 可达几十秒，低速报速照常信任，间隔速率保留到 240 秒无推进才归零。
  const speedSamples = new Map(); // id -> {points,lastBytes,lastAdvanceAt,prevAdvanceAt,lastRate}
  function reportedSpeedKbs(t) {
    if (Number(t.speedKbs) > 0) return Math.round(Number(t.speedKbs));
    const m = String(t.error || '').match(/速度\s*([\d.]+)\s*([KMG]i?B)\/s/i)
      || String(t.error || '').match(/·\s*([\d.]+)\s*([KMG]i?B)\/s/i);
    return m ? Math.round(parseSpeedKBs(m[1] + m[2] + '/s')) : 0;
  }
  function calibratedSpeedKbs(t, now = Date.now()) {
    if (!t || !['downloading', 'uploading'].includes(t.status)) {
      if (t && t.id) speedSamples.delete(t.id);
      return 0;
    }
    const uploaded = Number(t.uploadedBytes || 0);
    const byProgress = Number(t.size) > 0 && Number(t.progress) > 0
      ? Number(t.size) * Number(t.progress) / 100 : 0;
    const bytes = uploaded > 0 ? uploaded : byProgress; // 有分片以分片为准，进度陈旧不遮住分片增速
    const bytesKnown = bytes > 0;
    const fresh = !t.updatedAt || now - new Date(t.updatedAt).getTime() < 30000;
    const reported = fresh ? reportedSpeedKbs(t) : 0;
    if (!bytesKnown) return Math.min(reported, 102400);
    let sm = speedSamples.get(t.id);
    if (!sm || bytes < sm.lastBytes) { // 新任务/重启重置：重新起采样
      sm = { points: [{ at: now, bytes }], lastBytes: bytes, lastAdvanceAt: now,
        prevAdvanceAt: null, lastRate: 0 };
      speedSamples.set(t.id, sm);
      return Math.min(reported, 102400);
    }
    if (bytes > sm.lastBytes) {
      const delta = bytes - sm.lastBytes;
      // 2026-12-26 总速度虚高:分片跳变间隔太短(<20秒)算出的瞬时速率不采信,
      // 否则总速度冲到几十MB/s与任务行对不上;以180秒窗口均速为准
      if (sm.prevAdvanceAt && sm.lastAdvanceAt - sm.prevAdvanceAt >= 20000)
        sm.lastRate = delta / (sm.lastAdvanceAt - sm.prevAdvanceAt) * 1000 / 1024;
      sm.prevAdvanceAt = sm.lastAdvanceAt;
      sm.lastBytes = bytes; sm.lastAdvanceAt = now;
    }
    const lastPoint = sm.points[sm.points.length - 1];
    if (bytes !== lastPoint.bytes || now - lastPoint.at >= 5000)
      sm.points.push({ at: now, bytes });
    while (sm.points.length > 2 && sm.points[1].at < now - 240000) sm.points.shift();
    if (speedSamples.size > 500) { // 防采样表无限涨：清掉 5 分钟没推进的
      for (const [id, v] of speedSamples)
        if (now - v.lastAdvanceAt > 300000) speedSamples.delete(id);
    }
    const noAdvanceMs = now - sm.lastAdvanceAt;
    if (noAdvanceMs > 20000 && reported > 4096 && !(sm.lastRate > 4096)) return 0; // 陈旧假高速
    const base = sm.points.find(pt => pt.at >= now - 180000) || sm.points[0];
    const spanMs = now - base.at;
    if (spanMs < 8000) return Math.round(Math.min(Math.max(reported, sm.lastRate || 0), 102400));
    const windowRate = Math.max(0, (bytes - base.bytes) / spanMs * 1000 / 1024);
    if (windowRate > 0 && !sm.lastRate) sm.lastRate = windowRate;
    // 窗口均速封顶间隔速率:间隔速率最多窗口2倍,防跳变尖峰冒充真实速度
    const cappedLast = windowRate > 0 ? Math.min(sm.lastRate || 0, windowRate * 2 + 256) : (sm.lastRate || 0);
    const rate = Math.max(windowRate, noAdvanceMs <= 240000 ? cappedLast : 0);
    if (rate > 0) return Math.round(Math.max(rate, Math.min(reported, rate * 2 + 256)));
    return reported > 4096 ? 0 : reported; // 窗口内没推进：只信低速报速
  }
  const taskStore = {
    async create(t) {
      const prisma = getPrisma();
      if (prisma) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO offline_tasks (id,link,kind,name,size,hash,status,progress,error,share_code,mode,uploaded_bytes,chunk_count,chunks_json,stream_state,state_small,assigned_worker,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,'','',$8,0,0,'',$10,$11,$9,NOW(),NOW())`,
          t.id, t.link, t.kind, t.name, t.size != null ? BigInt(t.size) : null, t.hash || '', t.status, t.mode || '', t.assignedWorker || WORKER_ID, t.streamState || '', smallStateOf(t.streamState || ''));
      } else memTasks.set(t.id, { ...t, progress: 0, error: '', shareCode: '', mode: t.mode || '',
        uploadedBytes: 0, chunkCount: 0, chunksJson: '', streamState: t.streamState || '', createdAt: new Date() });
      return t;
    },
    async list(limit = 30) {
      const prisma = getPrisma();
      if (prisma) {
        // 账本流量优化（2026-12-20 Supabase egress 已超额）：列表只投影面板/
        // 调度需要的字段，stream_state 只取状态小键（绝不拉 torrentB64/整段），
        // 有 hash 时不回长 link，chunks_json 永不进列表。完整行用 get(id)。
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks ORDER BY created_at DESC LIMIT $1`, limit).catch(() => []);
        return rows.map(mapTaskRow);
      }
      return [...memTasks.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    },
    // 面板专用合并查询（2026-12-23 修「已下载完成越来越少」）：旧版
    // listTasks 只 list(200) 全状态按创建时间取最新，排队182+下载13+
    // 失败46 超过200 后，老 done 被挤出面板（账本 done=198 只显示43，
    // 数据没丢看着像丢了）。非 done 与 done 分开取名额、一条 SQL 合并：
    // 非 done 500（下载/排队/暂停优先，排队按创建时间升序保 FIFO 序号，
    // 失败/取消靠后），done 最近 300（有分享码优先、按更新时间倒序）。
    // 投影仍 TASK_LIST_COLS 轻字段；面板 30 秒轮询、只在面板打开时拉，
    // 当前约 440 行。调度不走这里，仍用 listByStatuses 快照。
    async listForPanel(activeLimit = 500, doneLimit = 300) {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `(SELECT ${PANEL_LIST_COLS} FROM offline_tasks WHERE status <> 'done'
             ORDER BY CASE status WHEN 'downloading' THEN 0 WHEN 'uploading' THEN 0
                        WHEN 'queued' THEN 1 WHEN 'paused' THEN 2
                        WHEN 'failed' THEN 3 WHEN 'cancelled' THEN 4 ELSE 5 END,
                      CASE WHEN status IN ('queued','paused') THEN created_at END ASC,
                      created_at DESC LIMIT $1)
           UNION ALL
           (SELECT ${PANEL_LIST_COLS} FROM offline_tasks WHERE status = 'done'
             ORDER BY (COALESCE(share_code,'') <> '') DESC, updated_at DESC LIMIT $2)`,
          activeLimit, doneLimit).catch(e => {
            // 绝不吞错成 []（2026-12-25）：空数组会被面板当真任务0并锁死，
            // 抛错让上层标 tasksStale 保留旧显示+重试，数据没丢不装丢。
            console.error('listForPanel 查询失败', String(e.message || e).slice(0, 200));
            throw e;
          });
        return rows.map(mapTaskRow);
      }
      const rank = { downloading: 0, uploading: 0, queued: 1, paused: 2, failed: 3, cancelled: 4 };
      const all = [...memTasks.values()];
      const active = all.filter(t => t.status !== 'done').sort((a, b) =>
        ((rank[a.status] ?? 5) - (rank[b.status] ?? 5))
        || (['queued', 'paused'].includes(a.status)
          ? new Date(a.createdAt) - new Date(b.createdAt)
          : new Date(b.createdAt) - new Date(a.createdAt))).slice(0, activeLimit);
      const done = all.filter(t => t.status === 'done').sort((a, b) =>
        ((b.shareCode ? 1 : 0) - (a.shareCode ? 1 : 0))
        || new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt)).slice(0, doneLimit);
      const seen = new Set(); const out = [];
      for (const t of [...active, ...done]) if (!seen.has(t.id)) { seen.add(t.id); out.push(t); }
      return out;
    },
    // 最近 done（按更新倒序）：retryTask 查同地址已完成用，不走 list(200)
    // 创建时间窗口，老 done 不被排队任务挤出（同 2026-12-23 面板问题）。
    async listDoneRecent(limit = 500) {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks WHERE status = 'done'
           ORDER BY updated_at DESC LIMIT $1`, limit).catch(() => []);
        return rows.map(mapTaskRow);
      }
      return [...memTasks.values()].filter(t => t.status === 'done')
        .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
        .slice(0, limit);
    },
    async listByStatuses(statuses, limit = 200) {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks WHERE status = ANY($1::text[])
           ORDER BY created_at ASC LIMIT $2`, statuses, limit).catch(() => []);
        return rows.map(mapTaskRow);
      }
      return [...memTasks.values()].filter(t => statuses.includes(t.status))
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(0, limit);
    },
    // 去重扫描只拉真有同 hash/同 link 伙伴的行（通常 0 行），不全表 list(500)。
    async listDuplicateCandidates(limit = 200) {
      const prisma = getPrisma();
      if (prisma) {
        // 列必须带 o. 前缀：不带前缀 id/hash/link 在 o/d 两表间歧义，
        // 整查报错被 catch 吞成空，扫描等于没跑（2026-12-21 failed 重复行不清实测）
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${taskListCols('o.')} FROM offline_tasks o
           WHERE o.status IN ('done','queued','downloading','uploading','paused','failed','cancelled')
             AND EXISTS (SELECT 1 FROM offline_tasks d WHERE d.id<>o.id
               AND d.status IN ('done','queued','downloading','uploading','paused','failed','cancelled')
               AND ((COALESCE(o.hash,'')<>'' AND lower(COALESCE(d.hash,''))=lower(o.hash))
                    OR (COALESCE(o.link,'')<>'' AND d.link=o.link)))
           ORDER BY CASE WHEN o.status IN ('failed','cancelled') THEN 0 ELSE 1 END,
             o.created_at ASC LIMIT $1`, limit).catch(() => []);
        return rows.map(mapTaskRow);
      }
      return [...memTasks.values()];
    },
    // 提交时定向查同地址已有任务（2026-12-21 修剔除失效：旧版 list(200)
    // 按创建时间取最近200，老任务掉出窗口后重发同地址就新建重复行）。
    // 按 hash（含btih两种写法）/种子md5/直链原文定向查，不拉全表、不烧流量。
    async findSameAddress(parsed) {
      const prisma = getPrisma();
      if (!prisma) return [...memTasks.values()]
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      let rows = null;
      if (parsed && parsed.hash) {
        rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks
           WHERE lower(COALESCE(hash,'')) = ANY($1::text[])
           ORDER BY created_at ASC, id ASC LIMIT 50`, hashVariants(parsed.hash)).catch(() => null);
      } else if (parsed && String(parsed.link || '').startsWith('torrent-file:')) {
        const md5 = crypto.createHash('md5').update(parsed.link).digest('hex');
        rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks
           WHERE link LIKE 'torrent-file:%' AND md5(link)=$1
           ORDER BY created_at ASC, id ASC LIMIT 50`, md5).catch(() => null);
      } else if (parsed && parsed.url) {
        const noFrag = String(parsed.url).split('#')[0];
        rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks
           WHERE COALESCE(hash,'')='' AND (link=$1 OR link=$2 OR lower(link)=lower($1))
           ORDER BY created_at ASC, id ASC LIMIT 50`, parsed.url, noFrag).catch(() => null);
      }
      return (rows || []).map(mapTaskRow);
    },
    // 完成通知巡检专用：直接按 done+最近更新查，不走 list(200) 创建时间窗口，
    // 否则排队任务一多，老完成任务会被挤出前 200，通知永远补不到。
    async listRecentDone(limit = 200) {
      const prisma = getPrisma();
      if (prisma) {
        // 任务名常是中文标题、分享文件名才是英文原名：补发匹配必须带分享文件名
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${taskListCols('o.')},
             f."fileName" AS share_name
           FROM offline_tasks o
           LEFT JOIN "FileShare" f ON f."shortCode"=o.share_code
           WHERE o.status='done' AND COALESCE(o.share_code,'')<>''
             AND o.updated_at > NOW() - INTERVAL '7 days'
           ORDER BY o.updated_at ASC LIMIT $1`, limit).catch(() => []);
        return rows.map(r => ({ ...mapTaskRow(r), shareName: r.share_name || '' }));
      }
      return [...memTasks.values()].filter(t => t.status === 'done' && t.shareCode)
        .sort((a, b) => new Date(a.updatedAt || a.createdAt) - new Date(b.updatedAt || b.createdAt)).slice(0, limit);
    },
    // health 计数：聚合一行，不拉 list(200)。
    async counts() {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT status, COUNT(*)::int AS n FROM offline_tasks GROUP BY status`).catch(() => []);
        const lastRows = await prisma.$queryRawUnsafe(
          `SELECT kind,status,progress,size,mode,uploaded_bytes,chunk_count,created_at
           FROM offline_tasks ORDER BY created_at DESC LIMIT 1`).catch(() => []);
        const byStatus = {};
        for (const r of rows) byStatus[r.status] = Number(r.n) || 0;
        const l = lastRows[0];
        return { byStatus, last: l ? { kind: l.kind, status: l.status,
          progress: Math.round(Number(l.progress) || 0), size: l.size != null ? Number(l.size) : null,
          mode: l.mode || null, uploadedBytes: Number(l.uploaded_bytes || 0),
          chunkCount: Number(l.chunk_count || 0), createdAt: l.created_at } : null };
      }
      const byStatus = {};
      for (const t of memTasks.values()) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
      return { byStatus, last: null };
    },
    // 总速度：五线全汇总，与面板单任务同一算法对账（speed_kbs 优先，
    // 为 0 时解析备注里的速度）；30 秒内有更新才算，防旧速度残留。
    // 只查下载中任务的速度小字段（最多十几行），不拉 chunks 等大字段。
    async totalSpeed() {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT id, worker_id, assigned_worker, speed_kbs, error, status,
                  uploaded_bytes, progress, size, updated_at
           FROM offline_tasks WHERE status IN ('downloading','uploading')
             AND updated_at > NOW() - INTERVAL '180 seconds'`).catch(() => null);
        if (!rows) return null;
        let total = 0; const byWorker = {};
        for (const r of rows) {
          const v = calibratedSpeedKbs({ id: r.id, status: r.status,
            uploadedBytes: Number(r.uploaded_bytes || 0), progress: Number(r.progress || 0),
            size: r.size != null ? Number(r.size) : null,
            speedKbs: Number(r.speed_kbs || 0), error: r.error || '',
            updatedAt: r.updated_at }); total += v;
          const w = r.worker_id || r.assigned_worker || 'was';
          byWorker[w] = (byWorker[w] || 0) + v;
        }
        return { totalKBs: Math.round(total), active: rows.length, byWorker };
      }
      let total = 0, n = 0; const byWorker = {};
      for (const t of memTasks.values())
        if (['downloading','uploading'].includes(t.status)) {
          const v = calibratedSpeedKbs(t); total += v; n++;
          const w = t.workerId || t.assignedWorker || 'was';
          byWorker[w] = (byWorker[w] || 0) + v;
        }
      return { totalKBs: Math.round(total), active: n, byWorker };
    },
    async get(id) {
      const prisma = getPrisma();
      if (prisma) {
        // 查询出错要抛出去，不能伪装成「任务不存在」：对账靠这个区分删行和账本暂时连不上
        const rows = await prisma.$queryRawUnsafe(
          'SELECT * FROM offline_tasks WHERE id=$1 LIMIT 1', id);
        if (!rows || !rows.length) return null;
        const r = rows[0];
        return { id: r.id, link: r.link, kind: r.kind, name: r.name,
          size: r.size != null ? Number(r.size) : null, hash: r.hash, status: r.status,
          progress: Number(r.progress || 0), error: r.error || '', shareCode: r.share_code || '',
          mode: r.mode || '', uploadedBytes: r.uploaded_bytes != null ? Number(r.uploaded_bytes) : 0,
          chunkCount: Number(r.chunk_count || 0), chunksJson: r.chunks_json || '',
          streamState: r.stream_state || '', assignedWorker: r.assigned_worker || '', workerId: r.worker_id || '', leaseUntil: r.lease_until || null, createdAt: r.created_at, updatedAt: r.updated_at, speedKbs: Number(r.speed_kbs || 0) };
      }
      return memTasks.get(id) || null;
    },
    // 轻量单行查询（对账用）：同列表投影，不拉 chunks_json/整段 stream_state。
    async getLight(id) {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks WHERE id=$1 LIMIT 1`, id);
        return rows && rows.length ? mapTaskRow(rows[0]) : null;
      }
      return memTasks.get(id) || null;
    },
    // 找源看门狗 5 秒一查：只回判定需要的几个标量，一行几十字节。
    async getProbe(id) {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT id,kind,name,status,progress,size,uploaded_bytes,speed_kbs,error,
             assigned_worker,worker_id,created_at,
             CASE WHEN stream_state LIKE '{%' THEN stream_state::jsonb->>'notifyChatId' END AS notify_chat_id
           FROM offline_tasks WHERE id=$1 LIMIT 1`, id).catch(() => null);
        if (!rows) return null;
        if (!rows.length) return null;
        const r = rows[0];
        return { id: r.id, kind: r.kind, name: r.name, status: r.status,
          progress: Number(r.progress || 0), size: r.size != null ? Number(r.size) : null,
          uploadedBytes: Number(r.uploaded_bytes || 0), speedKbs: Number(r.speed_kbs || 0),
          error: r.error || '', assignedWorker: r.assigned_worker || '', workerId: r.worker_id || '',
          createdAt: r.created_at,
          streamState: JSON.stringify(r.notify_chat_id ? { notifyChatId: r.notify_chat_id } : {}) };
      }
      return memTasks.get(id) || null;
    },
    // stream_state 的 CAS 写：只有库里还是 oldState 时才写 newState。
    // 完成通知的“抢占/确认”靠它防并发与旧快照覆盖（旧版整段覆盖会把
    // notifiedDone 标记冲掉，重启补发就重复发，2026-12-16 实测多条）。
    async casStreamState(id, oldState, newState) {
      const prisma = getPrisma();
      if (prisma) {
        const n = await prisma.$executeRawUnsafe(
          "UPDATE offline_tasks SET stream_state=$1, state_small=$4, updated_at=NOW() WHERE id=$2 AND COALESCE(stream_state,'')=$3",
          newState, id, oldState || '', smallStateOf(newState)).catch(e => { console.error('casStreamState 失败:', e.message); return 0; });
        return Number(n) > 0;
      }
      const t = memTasks.get(id);
      if (!t || (t.streamState || '') !== (oldState || '')) return false;
      t.streamState = newState;
      return true;
    },
    async update(id, patch) {
      const snap = activeTaskInfo.get(id);
      if (snap) Object.assign(snap, patch); // health 快照跟随真实进度/速度
      const prisma = getPrisma();
      if (prisma) {
        const cols = { status: 'status', progress: 'progress', error: 'error', shareCode: 'share_code', name: 'name', size: 'size',
          link: 'link', mode: 'mode', uploadedBytes: 'uploaded_bytes', chunkCount: 'chunk_count', chunksJson: 'chunks_json', streamState: 'stream_state', assignedWorker: 'assigned_worker', workerId: 'worker_id', speedKbs: 'speed_kbs' };
        // 单条 UPDATE 原子落库：逐列更新时进程重启/断连会撕裂，
        // uploaded_bytes 先落、chunks_json 没落，续传偏移比实际分片记录多一片，
        // 最后分片数对不上（2026-12-16 实测 332/333 片卡 99%）
        const entries = Object.entries(patch).filter(([k]) => cols[k]);
        if (patch.streamState !== undefined) entries.push(['stateSmall', smallStateOf(patch.streamState)]);
        if (entries.length) {
          const sets = entries.map(([k], i) => `${k === 'stateSmall' ? 'state_small' : cols[k]}=$${i + 1}`).join(',');
          const vals = entries.map(([k, v]) =>
            (k === 'size' || k === 'uploadedBytes') && v != null ? BigInt(Math.round(v)) : v);
          const n = await prisma.$executeRawUnsafe(
            `UPDATE offline_tasks SET ${sets}, updated_at=NOW() WHERE id=$${entries.length + 1}`,
            ...vals, id).catch(e => { console.error('taskStore.update 失败:', e.message); return 0; });
          // 下载完成监测：任一任务刚完成，立刻扫一遍排队/下载中同地址重复任务并剔除
          if (patch.status === 'done' && Number(n) > 0)
            setTimeout(() => dedupeDoneDuplicates(true).catch(() => {}), 300);
          return Number(n) > 0;
        }
        return false;
      }
      const t = memTasks.get(id);
      if (t) { Object.assign(t, patch);
        if (patch.status === 'done') setTimeout(() => dedupeDoneDuplicates(true).catch(() => {}), 300);
        return true; }
      return false;
    },
    async remove(id) {
      const prisma = getPrisma();
      if (prisma) await prisma.$executeRawUnsafe('DELETE FROM offline_tasks WHERE id=$1', id).catch(() => {});
      memTasks.delete(id);
    },
  };

  // ---------- 下载完成监测去重（用户定） ----------
  // 已下载完成的地址，再出现在排队/下载中/暂停里，一律自动取消并剔除下载状态，
  // 不重复下、不占名额。同一地址判定：hash 优先（磁力 btih/电驴 ed2k，迅雷等包装
  // 地址 parseLink 已解包到同一 hash）；没 hash 的直链按规范化 URL；种子文件按内容哈希。
  function taskKey(t) {
    if (!t) return null;
    if (t.hash) return 'hash:' + (t.kind === 'ed2k' ? String(t.hash).toLowerCase() : normalizeBtih(t.hash));
    const link = String(t.link || t.url || '').trim();
    if (!link) return null;
    if (link.startsWith('torrent-file:md5:')) return 'torrent-md5:' + link.slice(17);
    if (link.startsWith('torrent-file:'))
      return 'torrent-md5:' + crypto.createHash('md5').update(link).digest('hex');
    try {
      const p = parseLink(link);
      if (p.hash) return 'hash:' + (p.kind === 'ed2k' ? String(p.hash).toLowerCase() : normalizeBtih(p.hash));
      const u = new URL(p.url);
      u.protocol = u.protocol.toLowerCase(); u.hostname = u.hostname.toLowerCase();
      if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')
        || (u.protocol === 'ftp:' && u.port === '21')) u.port = '';
      u.hash = '';
      return 'url:' + u.toString();
    } catch { return 'link:' + link.toLowerCase(); }
  }
  const sameTaskKey = (a, b) => { const ka = taskKey(a); return !!ka && ka === taskKey(b); };
  // 重要指令（用户 2026-12-20 示例）：1线和2线同时拿到同地址，2线立马剔除、紧接着领下一个。
  // keeper 判定：同地址已完成优先；否则最早的 queued/downloading/uploading/paused 优先。
  // 只按 hash/无 hash 候选轻量查询（不拉 chunks），领取时和对账时用，防 Supabase egress。
  const isEarlierTask = (a, b) => {
    const ta = new Date(a.createdAt).getTime(), tb = new Date(b.createdAt).getTime();
    return ta < tb || (ta === tb && String(a.id) < String(b.id));
  };
  async function findDuplicateKeeper(task) {
    if (!task || isRepairTask(task) || !taskKey(task)) return null;
    let candidates;
    const prisma = getPrisma();
    if (prisma) {
      const cols = `id,kind,name,hash,status,created_at,worker_id,assigned_worker,
        CASE WHEN COALESCE(hash,'')<>'' THEN ''
             WHEN link LIKE 'torrent-file:%' THEN 'torrent-file:md5:' || md5(link)
             ELSE link END AS link`;
      const rows = task.hash
        ? await prisma.$queryRawUnsafe(
            `SELECT ${cols} FROM offline_tasks
             WHERE id<>$1 AND status IN ('done','queued','downloading','uploading','paused')
               AND lower(COALESCE(hash,'')) = ANY($2::text[])
             ORDER BY created_at ASC, id ASC LIMIT 20`, task.id, hashVariants(task.hash)).catch(() => null)
        : await prisma.$queryRawUnsafe(
            `SELECT ${cols} FROM offline_tasks
             WHERE id<>$1 AND status IN ('done','queued','downloading','uploading','paused')
               AND COALESCE(hash,'')=''
             ORDER BY created_at ASC, id ASC LIMIT 200`, task.id).catch(() => null);
      if (!rows) return null; // 账本暂时连不上：不误杀，下一轮再查
      candidates = rows.map(r => ({ id: r.id, link: r.link, kind: r.kind, name: r.name,
        hash: r.hash, status: r.status, createdAt: r.created_at,
        workerId: r.worker_id || '', assignedWorker: r.assigned_worker || '' }));
    } else {
      candidates = [...memTasks.values()].filter(t => t.id !== task.id);
    }
    const same = candidates.filter(t => t.id !== task.id && sameTaskKey(t, task)
      && ['done', 'queued', 'downloading', 'uploading', 'paused'].includes(t.status));
    const done = same.filter(t => t.status === 'done')
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt) || String(a.id).localeCompare(String(b.id)))[0];
    if (done) return done;
    return same.filter(t => isEarlierTask(t, task))
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt) || String(a.id).localeCompare(String(b.id)))[0] || null;
  }
  // 重复剔除记录（用户 2026-12-20 要求面板可见）：提交剔除+后台跨线剔除都记
  // 文件名/时间/原因/保留的那条/哪条线剔的。生产存账本 dedupe_log 表（五线
  // 谁剔的华盛顿面板都看得到、重启不丢）；本地文件再存一份兜底，账本连不上
  // 也不丢记录。只留最近 500 条（本地 200），不无限涨、不烧账本流量。
  const DEDUPE_REASONS = {
    'submit-existing': '提交时已在下载/排队，同地址不重复下',
    'submit-done': '提交时已下载完成，不重复下',
    'submit-history': '提交时历史库/影视站已入库，不再下载',
    'submit-torrent-existing': '提交种子时已在下载/排队，同种子不重复下',
    'submit-torrent-done': '提交种子时已下载完成，不重复下',
    'submit-torrent-history': '提交种子时历史库/影视站已入库，不再下载',
    'batch': '同一条消息里地址重复，批内剔除',
    'scan': '后台跨线扫描：同地址已有保留任务，剔除重复行',
    'scan-failed': '后台扫描：同地址已有保留任务，剔除失败/取消重复行',
    'queued-scan': '排队扫描：同地址重复排队行剔除',
    'claim': '领取时发现同地址已有更早任务，剔除后到行',
    'claim-guard': '领取守卫拦截：同地址已有保留任务',
    'post-claim': '领取后复检：后到线剔除重复行',
    'reconcile': '对账发现同地址重复，后到线停引擎剔除',
    'history-address': '历史库同地址已入库，剔除重复任务',
    'history-name-size': '历史库同名同大小已入库，剔除重复任务',
    'history-claim': '领取时发现历史库已入库，剔除重复任务',
    'retry-history': '重试时发现历史库已入库，剔除重复任务',
    'retry-done': '重试时发现同地址已完成，剔除重复任务',
    'finish-history': '下载完成时发现历史库已有，剔除重复任务',
  };
  const dedupeLogFile = path.join(DATA_DIR, 'dedupe-log.json');
  let dedupeLocal = null, dedupeLocalCount = 0, dedupeTableReady = false, dedupePruneN = 0;
  let dedupeListCache = { at: 0, rows: null };
  function loadDedupeLocal() {
    if (dedupeLocal) return dedupeLocal;
    try {
      const raw = JSON.parse(fs.readFileSync(dedupeLogFile, 'utf8'));
      if (Array.isArray(raw)) { dedupeLocal = raw; dedupeLocalCount = raw.length; }
      else { dedupeLocal = Array.isArray(raw.rows) ? raw.rows : [];
        dedupeLocalCount = Number(raw.count) || dedupeLocal.length; }
    } catch { dedupeLocal = []; dedupeLocalCount = 0; }
    return dedupeLocal;
  }
  function saveDedupeLocal() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = dedupeLogFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ count: dedupeLocalCount, rows: loadDedupeLocal().slice(0, 200) }));
      fs.renameSync(tmp, dedupeLogFile);
    } catch {}
  }
  async function ensureDedupeTable(prisma) {
    if (dedupeTableReady) return true;
    const ok = await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS dedupe_log (
      id TEXT PRIMARY KEY, name TEXT DEFAULT '', keeper_name TEXT DEFAULT '',
      keeper_status TEXT DEFAULT '', reason TEXT DEFAULT '', via TEXT DEFAULT '',
      worker_id TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
      .then(() => true).catch(() => false);
    if (ok) {
      await prisma.$executeRawUnsafe(
        'CREATE INDEX IF NOT EXISTS dedupe_log_created_idx ON dedupe_log(created_at DESC)').catch(() => {});
      // 精准总数计数器：日志只留最近500条，总数靠计数器累加不封顶、不丢
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS dedupe_counter (
        id INTEGER PRIMARY KEY, n BIGINT NOT NULL DEFAULT 0)`).catch(() => {});
      await prisma.$executeRawUnsafe(
        `INSERT INTO dedupe_counter(id,n) SELECT 1, COUNT(*) FROM dedupe_log
         ON CONFLICT(id) DO NOTHING`).catch(() => {});
      dedupeTableReady = true;
    }
    return ok;
  }
  const noteDedupe = (task, keeper, via) => {
    const rec = { id: crypto.randomUUID(),
      name: String((task && task.name) || '').slice(0, 300),
      keeper: keeper ? String(keeper.name || keeper.id || '').slice(0, 300) : '',
      keeperStatus: keeper ? (keeper.status || '') : '',
      reason: DEDUPE_REASONS[via] || '同地址重复剔除',
      via: via || '', workerId: WORKER_ID, at: new Date().toISOString() };
    state.dedupedDone = (state.dedupedDone || 0) + 1;
    state.lastDedupe = rec;
    loadDedupeLocal(); dedupeLocalCount++;
    dedupeLocal.unshift(rec);
    dedupeLocal = dedupeLocal.slice(0, 200);
    saveDedupeLocal();
    dedupeListCache = { at: 0, rows: null };
    const prisma = getPrisma();
    if (prisma) (async () => {
      if (!(await ensureDedupeTable(prisma))) return;
      const ins = await prisma.$executeRawUnsafe(
        `INSERT INTO dedupe_log(id,name,keeper_name,keeper_status,reason,via,worker_id,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz) ON CONFLICT(id) DO NOTHING`,
        rec.id, rec.name, rec.keeper, rec.keeperStatus, rec.reason, rec.via, rec.workerId, rec.at)
        .catch(() => 0);
      if (Number(ins) > 0)
        await prisma.$executeRawUnsafe(
          `INSERT INTO dedupe_counter(id,n) VALUES(1,1)
           ON CONFLICT(id) DO UPDATE SET n=dedupe_counter.n+1`).catch(() => {});
      if (++dedupePruneN % 20 === 0)
        await prisma.$executeRawUnsafe(
          `DELETE FROM dedupe_log WHERE id NOT IN
           (SELECT id FROM dedupe_log ORDER BY created_at DESC LIMIT 500)`).catch(() => {});
    })().catch(() => {});
    return rec;
  };
  async function listDedupeLog(limit = 20) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    if (dedupeListCache.rows && Date.now() - dedupeListCache.at < 10000)
      return dedupeListCache.rows.slice(0, n);
    let rows = null;
    const prisma = getPrisma();
    if (prisma && await ensureDedupeTable(prisma)) {
      const r = await prisma.$queryRawUnsafe(
        `SELECT name,keeper_name,keeper_status,reason,via,worker_id,created_at
         FROM dedupe_log ORDER BY created_at DESC LIMIT $1`, n).catch(() => null);
      if (r) rows = r.map(x => ({ name: x.name || '', keeper: x.keeper_name || '',
        keeperStatus: x.keeper_status || '', reason: x.reason || '', via: x.via || '',
        workerId: x.worker_id || '',
        at: x.created_at ? new Date(x.created_at).toISOString() : null }));
    }
    if (!rows || !rows.length) {
      const local = loadDedupeLocal().slice(0, n);
      if (local.length) rows = local;
    }
    rows = rows || [];
    dedupeListCache = { at: Date.now(), rows };
    return rows;
  }
  // 精准剔除总数（面板只显示这个数字）：账本计数器为准（五线都累加），
  // 账本连不上时用本地计数兜底。
  async function dedupeCount() {
    loadDedupeLocal();
    const prisma = getPrisma();
    if (prisma && await ensureDedupeTable(prisma)) {
      const r = await prisma.$queryRawUnsafe(
        'SELECT n FROM dedupe_counter WHERE id=1').catch(() => null);
      if (r && r[0]) return Math.max(Number(r[0].n) || 0, 0);
    }
    return dedupeLocalCount;
  }
  let deduping = false; let lastDedupeAt = 0;
  async function dedupeDoneDuplicates(force = false) {
    // 跨线强制去重（用户规则）：三条线相同下载地址一律剔除、不重样下载。
    // 提交/领取/完成三处都拦；重复任务直接剔除不询问。
    // 保留规则：有已完成保留已完成；否则保留最早的进行中任务，其余同地址
    // 排队/下载/暂停任务全部删行+停引擎（另一条线靠 reconcile 停本机引擎）。
    if (deduping) return 0;
    if (!force && Date.now() - lastDedupeAt < 15000) return 0;
    lastDedupeAt = Date.now();
    deduping = true;
    let removed = 0;
    try {
      const tasks = await taskStore.listDuplicateCandidates(500).catch(() => []);
      const byKey = new Map();
      for (const t of tasks) {
        if (isRepairTask(t)) continue; // 补片任务同地址合法，不剔
        if (!['done', 'queued', 'downloading', 'uploading', 'paused', 'failed', 'cancelled'].includes(t.status)) continue;
        const k = taskKey(t); if (!k) continue;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(t);
      }
      for (const group of byKey.values()) {
        if (group.length < 2) continue;
        // 同毫秒建的重复行必须 id 决胜，与 findDuplicateKeeper/原子领取守卫一致，
        // 否则三线扫描各保留一条、互删对方保留的那条，最后一条不剩（压力测试实测）
        const byAgeThenId = (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
          || String(a.id).localeCompare(String(b.id));
        // failed/cancelled 也参与剔除（2026-12-21：XXX失败行与同地址
        // 排队/下载/已完成并存看着像剔除失效）：有done/active保留那条，
        // 失败重复行删；只有失败行时保留已转存最多的一条供续传、其余删。
        // 绝不删done行（分享/分片不动），删的只是重复任务行。
        const done = group.filter(t => t.status === 'done').sort(byAgeThenId)[0];
        const active = group.filter(t => ['queued', 'downloading', 'uploading', 'paused'].includes(t.status)).sort(byAgeThenId)[0];
        const failedKeeper = group.filter(t => ['failed', 'cancelled'].includes(t.status))
          .sort((a, b) => (Number(b.uploadedBytes) || 0) - (Number(a.uploadedBytes) || 0) || byAgeThenId(a, b))[0];
        const keeper = done || active || failedKeeper;
        for (const t of group) {
          if (t.id === keeper.id || t.status === 'done') continue;
          if (mine(t) || activeTasks.has(t.id)) await stopTask(t).catch(() => {});
          cooldownUntil.delete(t.id);
          try { fs.rmSync(path.join(INCOMING, t.id), { recursive: true, force: true }); } catch {}
          await taskStore.remove(t.id);
          releaseTask(t.id);
          removed++;
          noteDedupe(t, keeper, ['failed', 'cancelled'].includes(t.status) ? 'scan-failed' : 'scan');
          console.log('跨线去重：已剔除重复任务', t.name, '保留:', keeper.name, keeper.shareCode || keeper.status);
        }
      }
      const hist = await auditHistoricalDuplicates(force).catch(() => null);
      const totalRemoved = removed + (hist ? hist.removed : 0);
      // dedupedDone 已由 noteDedupe 逐条累加（scan/history），这里不再重复加
      return totalRemoved;
    } catch (e) { console.error('跨线去重失败:', e.message); return removed; }
    finally { deduping = false; }
  }
  // 排队重复立马剔除（不占名额也剔）：华盛顿 cap=1 时重复行排在 keeper
  // 后面，领取判定要等名额空才轮到它；调度每轮用已拉的列表顺手删掉
  // 后到 queued 重复，只保留最早/已完成那条（重要指令）。
  async function dedupeQueuedDuplicates(tasks) {
    const byKey = new Map();
    for (const t of tasks || []) {
      if (isRepairTask(t)) continue;
      if (!['done', 'queued', 'downloading', 'uploading', 'paused'].includes(t.status)) continue;
      const k = taskKey(t); if (!k) continue;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(t);
    }
    let removed = 0;
    const byAgeThenId = (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
      || String(a.id).localeCompare(String(b.id));
    for (const group of byKey.values()) {
      if (group.length < 2) continue;
      const keeper = group.filter(t => t.status === 'done').sort(byAgeThenId)[0]
        || group.slice().sort(byAgeThenId)[0];
      for (const t of group) {
        if (t.id === keeper.id || t.status !== 'queued') continue;
        cooldownUntil.delete(t.id);
        try { fs.rmSync(path.join(INCOMING, t.id), { recursive: true, force: true }); } catch {}
        await taskStore.remove(t.id).catch(() => {});
        noteDedupe(t, keeper, 'queued-scan');
        removed++;
        console.log('排队去重：已剔除重复排队任务', t.name, '保留:', keeper.name || keeper.id, keeper.status);
      }
    }
    return removed;
  }


  // ---------- 历史库剔除（用户2026-12-20重要指令） ----------
  // 已分片下载好/影视站已上传好的旧历史，一律不再下载。历史来源：
  // done任务 + FileShare分享行（影视站目录正是由FileShare生成）。
  // 可靠键：规范化地址/hash；或规范化文件名+精确大小。不同集数文件名不同，
  // 不同hash且文件名/大小不同不会命中；同名不同大小不命中，避免误删。
  const normalizeHistoryName = name => {
    let n = safeDecode(String(name || '')).split(/[\\/]/).pop().normalize('NFKC').toLowerCase();
    n = cleanShareName(n).replace(/\.(part\d*|!ut|crdownload)$/i, '');
    return n.replace(/[\s._\-+[\](){}【】（）]+/g, ' ').trim();
  };
  const historyFileKey = (name, size) => {
    const n = normalizeHistoryName(name), z = Number(size) || 0;
    if (!z || n.length < 4 || ['magnet download','torrent download','download','file'].includes(n)) return null;
    return `file:${z}:${n}`;
  };
  let historyIndexCache = null, historyIndexAt = 0;
  async function historicalIndex(force = false) {
    if (!force && historyIndexCache && Date.now() - historyIndexAt < 120000) return historyIndexCache;
    const byAddress = new Map(), byFile = new Map();
    let doneTasks = [], shares = [];
    const prisma = getPrisma();
    if (prisma) {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT id,kind,name,size,hash,share_code,created_at,
          CASE WHEN COALESCE(hash,'')<>'' THEN '' WHEN link LIKE 'torrent-file:%' THEN 'torrent-file:md5:' || md5(link) ELSE link END AS link
         FROM offline_tasks WHERE status='done' ORDER BY created_at ASC LIMIT 1000`).catch(() => null);
      if (!rows) return historyIndexCache || { byAddress, byFile, doneCount: 0, shareCount: 0, unavailable: true };
      doneTasks = rows.map(r => ({ id: r.id, kind: r.kind, name: r.name, size: r.size != null ? Number(r.size) : null,
        hash: r.hash, link: r.link, shareCode: r.share_code || '', status: 'done', createdAt: r.created_at }));
      const srows = await prisma.$queryRawUnsafe(
        `SELECT "shortCode","fileName","sizeBytes","createdAt" FROM "FileShare"
         ORDER BY "createdAt" ASC LIMIT 1000`).catch(() => null);
      if (!srows) return historyIndexCache || { byAddress, byFile, doneCount: doneTasks.length, shareCount: 0, unavailable: true };
      shares = srows.map(r => ({ shortCode: r.shortCode, fileName: r.fileName,
        sizeBytes: r.sizeBytes != null ? Number(r.sizeBytes) : null, createdAt: r.createdAt }));
    } else {
      doneTasks = [...memTasks.values()].filter(t => t.status === 'done');
      shares = deps.historicalShares ? await deps.historicalShares().catch(() => []) : [];
    }
    for (const t of doneTasks) {
      const hit = { source: 'done-task', name: t.name, shareCode: t.shareCode || '', taskId: t.id };
      const ak = taskKey(t); if (ak && !byAddress.has(ak)) byAddress.set(ak, hit);
      const fk = historyFileKey(t.name, t.size); if (fk && !byFile.has(fk)) byFile.set(fk, hit);
    }
    for (const f of shares) {
      const hit = { source: 'fileshare-movie', name: f.fileName, shareCode: f.shortCode || '' };
      const fk = historyFileKey(f.fileName, f.sizeBytes);
      if (fk && !byFile.has(fk)) byFile.set(fk, hit);
    }
    historyIndexCache = { byAddress, byFile, doneCount: doneTasks.length, shareCount: shares.length,
      at: new Date().toISOString() };
    historyIndexAt = Date.now();
    return historyIndexCache;
  }
  async function findHistoricalDuplicate(task, opts = {}) {
    if (!task) return null;
    const idx = await historicalIndex(!!opts.force);
    if (idx.unavailable) return null;
    const ak = taskKey(task);
    const byAddr = ak && idx.byAddress.get(ak);
    if (byAddr && (!task.id || byAddr.taskId !== task.id) && !(opts.excludeShareCodes || []).includes(byAddr.shareCode))
      return { ...byAddr, via: 'address' };
    const fk = historyFileKey(task.name || task.fileName, task.size ?? task.sizeBytes);
    const byFile = fk && idx.byFile.get(fk);
    if (byFile && (!task.id || byFile.taskId !== task.id) && !(opts.excludeShareCodes || []).includes(byFile.shareCode))
      return { ...byFile, via: 'name-size' };
    return null;
  }
  let historyAuditing = false, lastHistoryAuditAt = 0;
  async function auditHistoricalDuplicates(force = false) {
    if (historyAuditing) return state.historyAudit || null;
    if (!force && state.historyAudit && Date.now() - lastHistoryAuditAt < 5 * 60 * 1000) return state.historyAudit;
    lastHistoryAuditAt = Date.now();
    historyAuditing = true;
    try {
      const idx = await historicalIndex(force);
      const prisma = getPrisma();
      let candidates = [];
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          `SELECT ${TASK_LIST_COLS} FROM offline_tasks
           WHERE status IN ('queued','downloading','uploading','paused')
           ORDER BY created_at ASC LIMIT 500`).catch(() => null);
        if (!rows) return state.historyAudit || null;
        candidates = rows.map(mapTaskRow);
      } else candidates = [...memTasks.values()].filter(t =>
        ['queued','downloading','uploading','paused'].includes(t.status));
      let removed = 0; const removedNames = [];
      for (const t of candidates) {
        if (isRepairTask(t)) continue;
        const hit = await findHistoricalDuplicate(t);
        if (!hit) continue;
        if (mine(t) || activeTasks.has(t.id)) await stopTask(t).catch(() => {});
        cooldownUntil.delete(t.id);
        try { fs.rmSync(path.join(INCOMING, t.id), { recursive: true, force: true }); } catch {}
        await taskStore.remove(t.id);
        releaseTask(t.id);
        removed++; removedNames.push(t.name);
        noteDedupe(t, { name: hit.name, status: 'done' }, 'history-' + hit.via);
        console.log('历史库剔除：旧历史已入库，不再下载', t.name, '历史:', hit.name, hit.source, hit.via);
      }
      state.historyAudit = { at: new Date().toISOString(), queuedChecked: candidates.filter(t => t.status === 'queued').length,
        activeChecked: candidates.length, doneCount: idx.doneCount, shareCount: idx.shareCount,
        removed, removedNames: removedNames.slice(0, 20) };
      if (removed) scheduleQueue().catch(() => {});
      return state.historyAudit;
    } finally { historyAuditing = false; }
  }

  // ---------- njMule（电驴引擎，headless 静态包） ----------
  function njPassword() {
    if (!cfg.amulePassword) { cfg.amulePassword = crypto.randomBytes(12).toString('hex'); try { saveCfg(); } catch {} }
    return cfg.amulePassword;
  }
  function njCmd(args, timeout = 30000) {
    return new Promise(resolve => {
      execFile(njBin(), ['--config-dir', NJ_DIR, ...args], { timeout },
        (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') }));
    });
  }
  async function fetchToFile(url, dest, timeoutMs = 20000) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return false;
      fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
      return fs.statSync(dest).size > 0;
    } catch { return false; }
  }
  async function ensureAmule() {
    state.amule = !!njBin();
    if (!state.amule) { installEngines().catch(() => {}); state.error = '电驴引擎正在后台安装，等 1-2 分钟再发一次地址'; return false; }
    if (amuleProc && !amuleProc.killed) return true;
    if (amuleStarting) return amuleStarting;
    amuleStarting = (async () => {
      fs.mkdirSync(NJ_INCOMING, { recursive: true });
      fs.mkdirSync(INCOMING, { recursive: true });
      // 大文件边下边转存：预览块优先（先下首尾，连续前缀早点能转存）+
      // 最小空闲空间降到 32MB（默认 512MB 会让大文件在 1GB 卷上一直等空间）
      try {
        const props = [];
        const walk = d => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name);
          if (e.isDirectory() && !/temp|incoming/.test(e.name)) walk(f);
          else if (e.name === 'njmule.properties') props.push(f);
        } } catch {} };
        walk(NJ_DIR);
        if (!props.length) { fs.mkdirSync(path.join(NJ_DIR, 'config'), { recursive: true });
          props.push(path.join(NJ_DIR, 'config', 'njmule.properties'), path.join(NJ_DIR, 'njmule.properties')); }
        for (const f of props) {
          let txt = ''; try { txt = fs.readFileSync(f, 'utf8'); } catch {}
          for (const [k, v] of [['download.previewFirst', 'true'], ['download.minFreeSpaceMiB', '32']]) {
            txt = new RegExp('^' + k.replace(/\./g, '\\.') + '=.*$', 'm').test(txt)
              ? txt.replace(new RegExp('^' + k.replace(/\./g, '\\.') + '=.*$', 'm'), k + '=' + v)
              : txt + (txt && !txt.endsWith('\n') ? '\n' : '') + k + '=' + v + '\n';
          }
          fs.writeFileSync(f, txt);
        }
      } catch (e) { console.error('njMule 配置写入失败:', e.message); }
      const pwFile = path.join(DIR, 'njmule-webui-password');
      fs.writeFileSync(pwFile, njPassword(), { mode: 0o600 });
      // 首次设置 webui 密码 + 开 remote API（设置命令会退出）
      await njCmd(['--webui-password-file', pwFile, '--webui-api'], 30000).catch(() => {});
      const serverMet = path.join(DIR, 'server.met');
      if (!fs.existsSync(serverMet))
        await fetchToFile('https://upd.emule-security.org/server.met', serverMet);
      const args = ['--config-dir', NJ_DIR];
      if (fs.existsSync(serverMet)) args.push('--add-servers', serverMet);
      amuleProc = spawn(njBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
      amuleProc.stdout.on('data', d => process.stdout.write('[njmule] ' + d));
      amuleProc.stderr.on('data', d => process.stderr.write('[njmule] ' + d));
      amuleProc.on('exit', code => { console.error('njmule 退出', code); amuleProc = null; state.amuleRunning = false; });
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 2000));
        const st = await njCmd(['--remote', 'status'], 10000);
        if (st.ok && !/failed|refused|error/i.test(st.out)) {
          state.amuleRunning = true; state.error = '';
          njCmd(['--remote', 'connect']).catch(() => {});
          njCmd(['--remote', 'kad', 'connect']).catch(() => {});
          return true;
        }
      }
      state.error = 'njMule 启动了但 remote API 连不上，等一会再试';
      return false;
    })().finally(() => { amuleStarting = null; });
    return amuleStarting;
  }

  // ---------- 下载完成 -> 分片转存电报 ----------
  async function uploadLocalFile(filePath, fileName, req) {
    const stat = fs.statSync(filePath);
    const chunks = [];
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(CHUNK_BYTES);
      let pos = 0;
      while (pos < stat.size || (stat.size === 0 && pos === 0)) {
        const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, pos);
        if (n <= 0 && stat.size > 0) break;
        chunks.push(await uploadChunkRetry(buf.subarray(0, n), fileName)); // 429 按 retry after 等待重试，不把下完的文件判失败
        pos += n;
        if (n === 0) break;
      }
    } finally { fs.closeSync(fd); }
    const row = await saveShare({
      file: { fileId: chunks[0].fileId, fileUniqueId: chunks[0].fileUniqueId,
        fileName: cleanShareName(fileName), mimeType: mimeOf(fileName), sizeBytes: BigInt(stat.size) },
      chatId: chunks[0].chatId, messageId: chunks[0].messageId, uploaderId: 'offline', chunks, downloadWorker: WORKER_ID,
    });
    // 不在这里发地址消息：完成通知统一由 notifyDoneOnce 发一条（旧版这里发📥、
    // 完成处再发✅、重启再补发，一次完成收到多条，2026-12-16 实测）
    return row;
  }
  async function finishTask(task, files, req) {
    for (const f of files) {
      let size = null; try { size = fs.statSync(f.path).size; } catch {}
      const hist = await findHistoricalDuplicate({ ...task, name: f.name, size }, { force: true }).catch(() => null);
      if (hist) {
        noteDedupe({ name: f.name }, { name: hist.name, status: 'done' }, 'finish-history');
        await taskStore.remove(task.id); releaseTask(task.id);
        await auditHistoricalDuplicates(true).catch(() => {});
        return { fileName: hist.name, sizeBytes: size, shortCode: hist.shareCode, history: hist };
      }
    }
    await taskStore.update(task.id, { status: 'uploading', progress: 100 });
    let first = null;
    for (const f of files) {
      const row = await uploadLocalFile(f.path, f.name, req);
      if (!first) first = row;
      try { fs.unlinkSync(f.path); } catch {}
    }
    await setAutoRetry(task, null).catch(() => {});
    await taskStore.update(task.id, { status: 'done', progress: 100, shareCode: first.shortCode, error: '' });
    releaseTask(task.id);
    return first;
  }
  // ---------- 出错自动重试（用户 2026-12-20 定） ----------
  // 突然出错：红色 XXX 显示，2 分钟后优先于普通排队自动重试一次（断点续传，
  // 已转存分片不重下）；优先重试仍出错：直接进普通排队待下载，不再加长冷却、
  // 不多轮优先重试反复折腾。普通排队那次仍出错就停在红色 XXX 等手动继续，
  // 不无限循环。硬错误（DRM/付费/私密/地址无效/文件不存在等）不自动重试。
  const AUTO_RETRY_DELAY_MS = Number(deps.autoRetryDelayMs || 2 * 60 * 1000);
  const parseStateSafe = v => { try { return JSON.parse(v || '') || {}; } catch { return {}; } };
  const autoRetryOf = task => {
    const ar = parseStateSafe(task && task.streamState).autoRetry;
    return ar && typeof ar === 'object' ? ar : null;
  };
  // 反复出错/找不到源降队尾（用户 2026-12-20）：更新 queuedAt 到当前队尾，
  // 排在重启优先/优先重试/普通排队之后，不挡正常任务；全是队尾任务时仍补满名额。
  const queueDemotionOf = task => {
    const v = parseStateSafe(task && task.streamState).queueDemotion;
    return v && typeof v === 'object' ? v : null;
  };
  async function setQueueDemotion(task, reason, cooldownMs = 0) {
    const cur = await taskStore.get(task.id).catch(() => null) || task;
    const prev = queueDemotionOf(cur) || {};
    const now = Date.now();
    const value = { at: now, queuedAt: now, reason: String(reason || '反复出错/找不到源').slice(0, 160),
      count: (Number(prev.count) || 0) + 1, cooldownUntil: cooldownMs ? now + cooldownMs : null };
    await transitionNotifyState(cur, st => { st.queueDemotion = value; }).catch(() => {});
    return value;
  }
  async function clearQueueDemotion(task) {
    return transitionNotifyState(task, st => { delete st.queueDemotion; }).catch(() => ({ ok: false }));
  }
  // 找源换线轮换（用户 2026-12-20）：某线找源1分钟没找到，立刻换没找过的
  // 线继续找，原线领下一个排队；各条线都找过仍没源才降队尾。tried 记录
  // 已找过的线，防同一线马上重领、防无限换线。
  const sourceProbeOf = task => {
    const v = parseStateSafe(task && task.streamState).sourceProbe;
    return v && typeof v === 'object' ? v : null;
  };
  async function setSourceProbe(task, value) {
    return transitionNotifyState(task, st => {
      if (value) st.sourceProbe = value; else delete st.sourceProbe;
    }).catch(() => ({ ok: false }));
  }
  function isHardFailure(msg) {
    return /DRM|付费|会员|premium|私密|需登录|需要登录|登录后|年龄限制|地区限制|直播|不认识这个地址|地址无效|无效地址|文件不存在|资源不存在|页面不存在|HTTP\s*(404|410)|404\s*Not Found|410\s*Gone|种子文件是空|种子文件太大了|超过上限|磁盘空间不足|服务器空间不足|分片记录缺 sha256|位置不明|另一条线正在补这个分片|HTML 分享页.*没找到文件直链/i
      .test(String(msg || ''));
  }
  // 引擎内部销毁/电报限流不是任务本身的错（2026-12-22 tw/fr 磁力全 XXX）：
  // WebTorrent client.destroy() 第二次调用会同步抛 'client already destroyed'
  // （停引擎后 finally 再 destroy、或 client 内部出错自毁后 finally 再 destroy），
  // 旧代码把这个掩盖性错误当下载失败、还二次 failTask 烧光重试次数停在
  // 「已停下点继续」。这类错误永不判停：直接回队列，下一轮新建引擎断点续传。
  // 电报 429 Too Many Requests 同理：等 retry after 后自动重试，不判死。
  const isEngineDestroyedError = msg =>
    /client already destroyed|client is destroyed|torrent is destroyed|swarm already destroyed/i.test(String(msg || ''));
  const isTelegramRateLimit = msg =>
    /Too Many Requests|retry after \d+/i.test(String(msg || ''));
  const rateLimitWaitMs = msg => {
    const m = String(msg || '').match(/retry after (\d+)/i);
    return (m ? Math.min(300, Number(m[1])) : 30) * 1000;
  };
  // 存量两类失败自动捞回一次（2026-12-23 核查：5bcc134 只给退出码1加了日志
  // 真因、没写自动重排，空间不足又被 isHardFailure 判 hard，失败数不降反升）：
  // ①旧「服务器磁盘空间不足」——现在边下边转存能下，不该卡着等逐个点重试；
  // ②aria2「未知错误（退出码 1）」已把重试次数烧光停下的——新版带真因再试一次。
  // 只捞一次：legacyRescueAt 标记随 failTask 保留，再失败就停下等手动，不循环。
  const isLegacySpaceOrExit1 = msg =>
    /磁盘空间不足|服务器空间不足|未知错误（退出码 ?1）|aria2 出错（退出码 ?1）/.test(String(msg || ''));
  // 幂等销毁 WebTorrent client：已销毁/重复调用都不抛，不掩盖原始错误
  function destroyBtClient(client) {
    if (!client || client.destroyed) return;
    try { client.destroy(() => {}); } catch {}
  }
  async function setAutoRetry(task, ar) {
    // transitionNotifyState 是通用 CAS 合并写（定义在完成通知处，函数声明提升）
    return transitionNotifyState(task, st => {
      if (ar) st.autoRetry = ar; else delete st.autoRetry;
    }).catch(() => ({ ok: false }));
  }
  async function clearLease(id) {
    const prisma = getPrisma();
    if (prisma) await prisma.$executeRawUnsafe(
      'UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1', id).catch(() => {});
  }
  async function failTask(task, msg, chatId, progress) {
    const cur = await taskStore.get(task.id).catch(() => null);
    if (cur && ['paused', 'cancelled', 'done'].includes(cur.status)) { releaseTask(task.id); return; }
    // 已被看门狗/找源轮换回排队（换线/降队尾）：引擎迟到的退出不能把排队任务打成失败。
    // 只拦已换到别线或找源轮换状态的；本线 priority-active 出错仍走正常重试逻辑。
    if (cur && cur.status === 'queued'
      && ((cur.assignedWorker && cur.assignedWorker !== WORKER_ID)
        || ['rotate-queued', 'exhausted'].includes(sourceProbeOf(cur)?.phase))) {
      releaseTask(task.id); return;
    }
    const base = cur || task;
    const prev = autoRetryOf(base) || {};
    const failures = (Number(prev.failures) || 0) + 1;
    const now = Date.now();
    const raw = String(msg || '下载出错');
    let patch, ar, notifyText = null, demoteCooldownMs = 0;
    if (isEngineDestroyedError(raw) || isTelegramRateLimit(raw)) {
      // 引擎已销毁/电报限流：不计失败次数、不判停，直接回队列自动重试。
      // 冷却防引擎秒毁时紧循环重领；429 按 retry after 等够再领。
      const assignedWorker = await assignWorker(base.kind, base.link).catch(() => WORKER_ID);
      demoteCooldownMs = isTelegramRateLimit(raw) ? rateLimitWaitMs(raw) + 5000 : 30000;
      ar = { failures: 0, phase: 'priority-queued', failedAt: now, retryAt: null,
        queuedAt: now, lastError: raw.slice(0, 200) };
      patch = { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
        error: (isTelegramRateLimit(raw)
          ? '电报限流，稍等自动重试转存（已下载/已转存分片不重下）：'
          : '下载引擎已重建，自动回队列断点续传（已转存分片不重下）：') + raw.slice(0, 160) };
    } else if (isHardFailure(raw)) {
      ar = { failures, phase: 'hard', failedAt: now, retryAt: null, lastError: raw.slice(0, 200) };
      patch = { status: 'failed', workerId: null, speedKbs: 0,
        error: (raw.slice(0, 220) + ' XXX 出错：这类错误自动重试也没用，已停下等手动处理').slice(0, 300) };
      notifyText = `❌ 离线下载失败：${task.name}\n${raw.slice(0, 200)}`;
    } else if (prev.phase === 'priority-active') {
      // 优先重试仍出错：直接普通排队待下载（队尾顺序靠 queuedAt 排），不加冷却
      const assignedWorker = await assignWorker(base.kind, base.link).catch(() => WORKER_ID);
      ar = { failures, phase: 'normal-queued', failedAt: now, retryAt: null,
        queuedAt: now, lastError: raw.slice(0, 200) };
      patch = { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
        error: ('优先重试仍出错，已分配到排队最后面：' + raw).slice(0, 300) };
    } else if (prev.phase === 'normal-active' || failures >= 3) {
      ar = { failures, phase: 'stopped', failedAt: now, retryAt: null, lastError: raw.slice(0, 200) };
      patch = { status: 'failed', workerId: null, speedKbs: 0,
        error: (raw.slice(0, 220) + ' XXX 出错：优先重试和排队重试都试过了，已停下，点继续可手动再试').slice(0, 300) };
      notifyText = `❌ 离线下载失败：${task.name}\n${raw.slice(0, 200)}\n优先重试和排队重试都试过了，已停下。`;
    } else {
      ar = { failures, phase: 'priority-wait', failedAt: now,
        retryAt: now + AUTO_RETRY_DELAY_MS, lastError: raw.slice(0, 200) };
      patch = { status: 'failed', workerId: null, speedKbs: 0,
        error: (raw.slice(0, 220) + ' XXX 出错：2分钟后优先自动重试（断点续传，已转存分片不重下）').slice(0, 300) };
      notifyText = `❌ 离线下载出错：${task.name}\n${raw.slice(0, 200)}\n2分钟后优先自动重试，断点续传。`;
    }
    if (progress != null) patch.progress = progress;
    if (prev.legacyRescueAt) ar.legacyRescueAt = prev.legacyRescueAt; // 捞回标记不丢，防反复捞
    await setAutoRetry(base, ar);
    if (ar.phase === 'normal-queued') await setQueueDemotion(base, '优先重试仍出错：' + raw).catch(() => {});
    if (demoteCooldownMs) await setQueueDemotion(base, raw, demoteCooldownMs).catch(() => {});
    await setRestartPriority(base, null).catch(() => {});
    Object.assign(task, patch);
    await taskStore.update(task.id, patch);
    await clearLease(task.id);
    releaseTask(task.id);
    const ft = WORKER_MODE ? null : (chatId || persistedNotify(base) || notifyId(null));
    if (ft && notifyText) tgSend(ft, notifyText).catch(() => {});
  }
  // 到点把 priority-wait 的失败任务提为优先排队：单 owner 锁防三线同时提，
  // 分配到当前最闲可用线；调度排序里 priority-queued 排在普通排队前面。
  let lastAutoRetryScanAt = 0;
  async function promoteDueAutoRetries(force = false) {
    if (!force && Date.now() - lastAutoRetryScanAt < 4000) return 0;
    lastAutoRetryScanAt = Date.now();
    const tasks = await taskStore.listByStatuses(['failed'], 500).catch(() => []); // 失败超200时老失败也要能被自动重试扫描到
    let promoted = 0, legacyRescued = 0;
    for (const t of tasks.filter(x => x.status === 'failed')) {
      const ar = autoRetryOf(t);
      if (!ar) {
        // 部署前已失败的旧任务：硬错误标 hard；其余从现在起 2 分钟后优先重试一次，
        // 不一部署就立刻全冲上去。单 owner 锁防三线重复初始化。
        const hard = isHardFailure(t.error);
        const r = await shardLock.withLock('auto-retry:' + t.id, 30000, async () => {
          const cur = await taskStore.get(t.id).catch(() => null);
          if (!cur || cur.status !== 'failed' || autoRetryOf(cur)) return false;
          const now = Date.now();
          await setAutoRetry(cur, hard
            ? { failures: 1, phase: 'hard', failedAt: now, retryAt: null, lastError: String(t.error || '').slice(0, 200) }
            : { failures: 1, phase: 'priority-wait', failedAt: now, retryAt: now + AUTO_RETRY_DELAY_MS, lastError: String(t.error || '').slice(0, 200) });
          if (!hard) await taskStore.update(t.id, {
            error: (String(t.error || '下载出错').slice(0, 220) + ' XXX 出错：2分钟后优先自动重试（断点续传）').slice(0, 300) }).catch(() => {});
          return true;
        }).catch(() => ({ skipped: true }));
        continue;
      }
      // 存量已停任务若是引擎销毁/电报限流造成的（2026-12-22 大批 XXX），
      // 自动捞回队列重试，不等用户逐个点继续；真硬错误/真重试耗尽不动。
      if (['stopped', 'hard'].includes(ar.phase)
        && (isEngineDestroyedError(ar.lastError || t.error) || isTelegramRateLimit(ar.lastError || t.error))) {
        if (isTelegramRateLimit(ar.lastError || t.error)
          && (ar.failedAt || 0) + rateLimitWaitMs(ar.lastError || t.error) > Date.now()) continue;
        const r = await shardLock.withLock('auto-retry:' + t.id, 30000, async () => {
          const cur = await taskStore.get(t.id).catch(() => null);
          const curAr = cur && autoRetryOf(cur);
          if (!cur || cur.status !== 'failed' || !curAr
            || !['stopped', 'hard'].includes(curAr.phase)) return false;
          const assignedWorker = await assignWorker(cur.kind, cur.link).catch(() => WORKER_ID);
          await setAutoRetry(cur, { failures: 0, phase: 'priority-queued',
            failedAt: curAr.failedAt || Date.now(), retryAt: null, queuedAt: Date.now(),
            lastError: curAr.lastError || '' });
          await taskStore.update(t.id, { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
            error: '引擎/限流问题已自动恢复排队，断点续传（已转存分片不重下）' });
          await clearLease(t.id);
          return true;
        }).catch(() => ({ skipped: true }));
        if (!r.skipped && r.result) { promoted++; console.log('引擎销毁/限流失败自动回队列', t.name); }
        continue;
      }
      // 存量空间不足/退出码1已停任务：捞回普通排队尾只试一次（排在普通排队
      // 后面，不冲掉正在排的正常任务；分到各线由 assignWorker 定）。每轮最多
      // 捞 20 条防账本突发，30 秒一轮几分钟捞完；真死源再失败就停，不循环。
      if (['stopped', 'hard'].includes(ar.phase) && !ar.legacyRescueAt
        && legacyRescued < 20
        && (isLegacySpaceOrExit1(ar.lastError) || isLegacySpaceOrExit1(t.error))) {
        const r = await shardLock.withLock('auto-retry:' + t.id, 30000, async () => {
          const cur = await taskStore.get(t.id).catch(() => null);
          const curAr = cur && autoRetryOf(cur);
          if (!cur || cur.status !== 'failed' || !curAr || curAr.legacyRescueAt
            || !['stopped', 'hard'].includes(curAr.phase)
            || !(isLegacySpaceOrExit1(curAr.lastError) || isLegacySpaceOrExit1(cur.error))) return false;
          const assignedWorker = await assignWorker(cur.kind, cur.link).catch(() => WORKER_ID);
          await setAutoRetry(cur, { failures: 0, phase: 'normal-queued',
            failedAt: curAr.failedAt || Date.now(), retryAt: null, queuedAt: Date.now(),
            legacyRescueAt: Date.now(), lastError: curAr.lastError || '' });
          await taskStore.update(t.id, { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
            error: '旧空间不足/未知错误已自动重新排队（边下边转存，断点续传，已转存分片不重下）' });
          await clearLease(t.id);
          return true;
        }).catch(() => ({ skipped: true }));
        if (!r.skipped && r.result) { promoted++; legacyRescued++; console.log('存量空间不足/退出码1自动重新排队', t.name); }
        continue;
      }
      if (ar.phase !== 'priority-wait' || !ar.retryAt || ar.retryAt > Date.now()) continue;
      const r = await shardLock.withLock('auto-retry:' + t.id, 30000, async () => {
        const cur = await taskStore.get(t.id).catch(() => null);
        const curAr = cur && autoRetryOf(cur);
        if (!cur || cur.status !== 'failed' || !curAr || curAr.phase !== 'priority-wait'
          || curAr.retryAt > Date.now()) return false;
        const assignedWorker = await assignWorker(cur.kind, cur.link).catch(() => WORKER_ID);
        await setAutoRetry(cur, { ...curAr, phase: 'priority-queued', queuedAt: Date.now() });
        await taskStore.update(t.id, { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
          error: '出错优先重试排队中：前面正在下载的下完就优先续传（已转存分片不重下）' });
        await clearLease(t.id);
        return true;
      }).catch(() => ({ skipped: true }));
      if (!r.skipped && r.result) { promoted++; console.log('出错优先重试入队', t.name); }
    }
    if (promoted) setTimeout(() => scheduleQueue().catch(() => {}), 300);
    return promoted;
  }

  // ---------- 全部暂停自动入队（用户 2026-12-20 明确，含手动一键暂停） ----------
  // 所有 paused 都转 queued，不长期停暂停；断点/已转存分片保留，按三线总负载
  // 分配，cap 华盛顿1/新加坡2/美国VPS2、同地址只留1、补分片单 owner 规则不变。
  // 安全边界：跨线刚暂停、原线引擎还没停且租约未过期时先等原线对账停引擎，
  // 避免原引擎还在下、另一线又领同一任务双下；原线停后由它调度入队，
  // 原线掉线则租约过期后任一线接管入队。done/cancelled/failed 不动，
  // 硬错误失败仍停红色 XXX，不误入队。
  const pausedAutoQueueOf = task => {
    const v = parseStateSafe(task && task.streamState).pausedAutoQueue;
    return v && typeof v === 'object' ? v : null;
  };
  let promotingPaused = false;
  let lastPausedScanAt = 0;
  async function hasPausedTasks() {
    const prisma = getPrisma();
    if (prisma) {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT 1 AS x FROM offline_tasks WHERE status='paused' LIMIT 1`).catch(() => null);
      return !!(rows && rows.length);
    }
    return [...memTasks.values()].some(t => t.status === 'paused');
  }
  async function promotePausedTasks(force = false) {
    if (bulkPausing || promotingPaused) return 0;
    if (!force && Date.now() - lastPausedScanAt < 4000) return 0;
    lastPausedScanAt = Date.now();
    if (!await hasPausedTasks().catch(() => false)) return 0;
    promotingPaused = true;
    try {
      // 全局单 owner 串行分配：三线同时扫暂停时只有一条线逐个分配，
      // 每入队一个后续负载立刻看得到，批量暂停不堆一条线。
      const locked = await shardLock.withLock('paused-auto-queue', 120000, async () => {
        await dedupeDoneDuplicates(true).catch(() => {}); // 同地址只留1，重复暂停行先剔除
        const paused = (await taskStore.listByStatuses(['paused'], 500).catch(() => []))
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)
            || String(a.id).localeCompare(String(b.id)));
        let promoted = 0, waiting = 0;
        for (const t of paused) {
          if (activeTasks.has(t.id)) { waiting++; continue; } // 本机引擎还没停完
          const leaseFresh = t.workerId && t.workerId !== WORKER_ID
            && t.leaseUntil && new Date(t.leaseUntil).getTime() > Date.now();
          if (leaseFresh) { waiting++; continue; } // 等原线停引擎/租约过期，防双下
          const assignedWorker = await assignWorker(t.kind, t.link).catch(() => WORKER_ID);
          const now = Date.now();
          const note = '暂停自动入队：排队中，前面任务完成自动开始（断点/已转存分片保留）';
          const prisma = getPrisma();
          let ok = false;
          if (prisma) {
            const n = await prisma.$executeRawUnsafe(
              `UPDATE offline_tasks AS o SET status='queued', assigned_worker=$2,
                 worker_id=NULL, lease_until=NULL, heartbeat_at=NULL, speed_kbs=0,
                 error=$3,
                 stream_state=(CASE WHEN COALESCE(stream_state,'') LIKE '{%'
                   THEN stream_state::jsonb ELSE '{}'::jsonb END
                   || jsonb_build_object('pausedAutoQueue',
                        jsonb_build_object('at',$5::bigint,'queuedAt',$5::bigint)))::text,
                 state_small=(CASE WHEN COALESCE(state_small,'') LIKE '{%'
                   THEN state_small::jsonb ELSE '{}'::jsonb END
                   || jsonb_build_object('pausedAutoQueue',
                        jsonb_build_object('at',$5::bigint,'queuedAt',$5::bigint)))::text,
                 updated_at=NOW()
               WHERE o.id=$1 AND o.status='paused'
                 AND (o.worker_id IS NULL OR o.worker_id='' OR o.worker_id=$4
                      OR o.lease_until IS NULL OR o.lease_until < NOW())
                 AND NOT EXISTS (
                   SELECT 1 FROM offline_tasks d
                   WHERE d.id<>o.id
                     AND d.status IN ('done','queued','downloading','uploading','paused')
                     AND ((COALESCE(o.hash,'')<>'' AND lower(COALESCE(d.hash,''))=lower(o.hash))
                          OR d.link=o.link)
                     AND (d.status='done' OR d.created_at<o.created_at
                          OR (d.created_at=o.created_at AND d.id<o.id)))`,
              t.id, assignedWorker, note, WORKER_ID, now).catch(e => {
                console.error('暂停自动入队失败:', t.name, e.message); return 0;
              });
            ok = Number(n) > 0;
          } else {
            const cur = memTasks.get(t.id);
            const keeper = cur && [...memTasks.values()].find(d => d.id !== cur.id
              && ['done', 'queued', 'downloading', 'uploading', 'paused'].includes(d.status)
              && sameTaskKey(d, cur) && (d.status === 'done' || isEarlierTask(d, cur)));
            if (cur && cur.status === 'paused' && !keeper) {
              const st = parseStateSafe(cur.streamState);
              st.pausedAutoQueue = { at: now, queuedAt: now };
              Object.assign(cur, { status: 'queued', assignedWorker, workerId: null,
                leaseUntil: null, speedKbs: 0, error: note, streamState: JSON.stringify(st) });
              ok = true;
            }
          }
          if (ok) {
            promoted++;
            cooldownUntil.delete(t.id);
            console.log('暂停自动入队:', t.name, '->', assignedWorker);
          } else waiting++;
        }
        state.lastPausedAutoQueue = { at: new Date().toISOString(), promoted, waiting };
        return promoted;
      }).catch(e => { console.error('暂停自动入队扫描失败:', e.message); return { skipped: true }; });
      return locked.skipped ? 0 : (locked.result || 0);
    } finally { promotingPaused = false; }
  }

  // ---------- 服务器重启优先恢复（用户 2026-12-20 补充） ----------
  // 重启前 downloading/uploading 标记优先恢复，重启后优先于普通排队和
  // 暂停自动入队继续断点下载，尽量原线路，cap 华盛顿1/新加坡2/VPS2共5。
  const restartPriorityOf = task => {
    const v = parseStateSafe(task && task.streamState).restartPriority;
    return v && typeof v === 'object' ? v : null;
  };
  const queueRankOf = t => restartPriorityOf(t)?.phase === 'restart-queued' ? 0
    : sourceProbeLine.isVerifiedWaiting(t) ? 1 // 测源通过待源优先等候：下载满也排最前，空槽先领
    : sourceProbeOf(t)?.phase === 'rotate-queued' ? 2
    : autoRetryOf(t)?.phase === 'priority-queued' ? 3
    : (queueDemotionOf(t) || autoRetryOf(t)?.phase === 'normal-queued') ? 5 : 4;
  const queueTimeOf = t => queueRankOf(t) === 5
    ? (Number(queueDemotionOf(t)?.queuedAt) || Number(autoRetryOf(t)?.queuedAt) || Date.now())
    : Number(restartPriorityOf(t)?.queuedAt) || Number(sourceProbeOf(t)?.queuedAt)
      || Number(autoRetryOf(t)?.queuedAt) || new Date(t.createdAt).getTime() || 0;
  async function setRestartPriority(task, value) {
    return transitionNotifyState(task, st => {
      if (value) st.restartPriority = value; else delete st.restartPriority;
    }).catch(() => ({ ok: false }));
  }
  async function recoverRestartTasks() {
    const tasks = await taskStore.listByStatuses(['downloading', 'uploading'], 500).catch(() => []); // 只查下载中，不被新排队挤出恢复窗口
    let recovered = 0;
    for (const t of tasks.filter(x => mine(x) && ['downloading', 'uploading'].includes(x.status))
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)
        || String(a.id).localeCompare(String(b.id)))) {
      const originalWorker = ['was', 'sin', 'vps-us', 'idx', 'idx-tw', 'idx-fr', 'vela-hk', 'vps-film', 'uk-test'].includes(t.workerId || t.assignedWorker)
        ? (t.workerId || t.assignedWorker) : WORKER_ID;
      const now = Date.now();
      const note = '重启优先恢复：排队最前，马上断点续传（已转存分片不重下）';
      const prisma = getPrisma();
      let ok = false;
      if (prisma) {
        const n = await prisma.$executeRawUnsafe(
          `UPDATE offline_tasks SET status='queued', assigned_worker=$2, worker_id=NULL,
             lease_until=NULL, heartbeat_at=NULL, speed_kbs=0, error=$3,
             stream_state=(CASE WHEN COALESCE(stream_state,'') LIKE '{%'
               THEN stream_state::jsonb ELSE '{}'::jsonb END
               || jsonb_build_object('restartPriority',
                    jsonb_build_object('phase','restart-queued','at',$4::bigint,
                      'queuedAt',$4::bigint,'worker',$2)))::text,
             state_small=(CASE WHEN COALESCE(state_small,'') LIKE '{%'
               THEN state_small::jsonb ELSE '{}'::jsonb END
               || jsonb_build_object('restartPriority',
                    jsonb_build_object('phase','restart-queued','at',$4::bigint,
                      'queuedAt',$4::bigint,'worker',$2)))::text,
             updated_at=NOW()
           WHERE id=$1 AND status IN ('downloading','uploading')`,
          t.id, originalWorker, note, now).catch(e => {
            console.error('重启优先恢复标记失败:', t.name, e.message); return 0;
          });
        ok = Number(n) > 0;
      } else {
        const cur = memTasks.get(t.id);
        if (cur && ['downloading', 'uploading'].includes(cur.status)) {
          const st = parseStateSafe(cur.streamState);
          st.restartPriority = { phase: 'restart-queued', at: now, queuedAt: now, worker: originalWorker };
          Object.assign(cur, { status: 'queued', assignedWorker: originalWorker, workerId: null,
            leaseUntil: null, speedKbs: 0, error: note, streamState: JSON.stringify(st) });
          ok = true;
        }
      }
      if (ok) { recovered++; console.log('重启优先恢复入队:', t.name, '原线路', originalWorker); }
    }
    if (recovered) state.lastRestartRecovery = { at: new Date().toISOString(), recovered };
    return recovered;
  }

  // ---------- 边下边转存：顺序下载 + 4MB 分片转存电报 + 删已转存部分 ----------
  // 大文件（>700MB 或 >可用空间）走这里，磁盘只留少量缓冲，内存分片存储有上限。
  // 已转存分片记录落 Prisma（chunks_json/uploaded_bytes/stream_state），重启/重试按已转存偏移续传，
  // 不重复上传已转存分片。取消时已转存分片保留在电报会话（不删用户文件），任务标记 cancelled 可重试续传。
  const parseJsonSafe = (s, dflt) => { try { return JSON.parse(s || '') ?? dflt; } catch { return dflt; } };
  // 完成/失败通知目标落库（streamState.notifyChatId，含 bot2: 前缀）：
  // 旧版只存内存 pendingCtx，排队期间一重启/部署就丢，完成地址回落主机器人，
  // xlooop 私聊收不到（2026-12-18 实测：前面收到了、后面排队的没收到）。
  const persistedNotify = task => {
    const v = parseJsonSafe(task && task.streamState, {}).notifyChatId;
    return v != null && v !== '' ? v : null;
  };
  async function rememberNotify(task, chatId) {
    if (!task || !task.id || chatId == null || chatId === '') return;
    if (String(persistedNotify(task)) === String(chatId)) return;
    // 用 CAS 合并写（不用 saveStreamState，它会把 mode 标 stream，小文件会被误判流式）
    const r = await transitionNotifyState(task, st => {
      if (String(st.notifyChatId) === String(chatId)) return 'skip';
      st.notifyChatId = chatId;
    }).catch(e => { console.error('通知目标落库失败', task.name, e.message); return null; });
    if (r && !r.ok && !r.skipped) console.error('通知目标落库失败（CAS 多次冲突）', task.name);
  }
  async function uploadChunkRetry(buf, name) {
    let lastErr;
    for (let a = 0; a < 6; a++) {
      try { const rec = await sendChunkToTelegram(buf, cleanShareName(name), 'application/octet-stream');
        // 影视VPS线流量桶：分片转存成功字节记 rx/tx（本机 traffic.json 持久化）
        if (WORKER_ID === VPS_FILM || WORKER_ID === UK_SFO) { try { deps.recordTraffic && deps.recordTraffic(
          { kind: 'builtin', id: WORKER_ID, name: WORKER_NAMES[WORKER_ID] }, buf.length, buf.length); } catch {} }
        return rec; }
      catch (e) {
        lastErr = e;
        const m = String(e.message || '').match(/retry after (\d+)/i);
        const wait = m ? Math.min(120, Number(m[1])) * 1000 : 2000 * (a + 1);
        console.error('分片转存电报失败重试', a + 1, e.message);
        await new Promise(r => setTimeout(r, wait));
      }
    }
    throw new Error('分片转存电报失败（重试6次）：' + lastErr.message);
  }
  // 分片上传器：攒满 4MB 就上传并落库，内存里只留不到一片的尾巴
  class ChunkUploader {
    constructor(task, fileName, fileSize, resume) {
      this.task = task; this.fileName = fileName; this.fileSize = fileSize || null;
      this.chunks = resume?.chunks || [];
      this.uploaded = resume?.uploaded || 0; // 已转存字节（续传偏移）
      // 续传对账：以分片记录大小总和为准，不信 uploaded_bytes 列。
      // 落库撕裂时 uploaded_bytes 可能比分片记录多一片（尾片/整片记录丢了）：
      // 丢的是尾片（不足 4MB）或还没下完时的最近一片，退回记录总和处只补那一段；
      // 已下满且丢了整片、文件大小又不是 4MB 整数倍时，缺口位置不明，
      // 标 gapUnknown 让 finish 明确报错，绝不拼出损坏文件冒充完成。
      this.gapUnknown = false;
      if (this.chunks.length) {
        const sum = this.chunks.reduce((a, c) => a + (Number(c.size) || CHUNK_BYTES), 0);
        if (sum !== this.uploaded) {
          const gap = this.uploaded - sum;
          console.log('流式续传对账', fileName, 'uploadedBytes=', this.uploaded, '分片记录总和=', sum, '差=', gap);
          if (gap === CHUNK_BYTES && this.fileSize && this.uploaded >= this.fileSize
            && this.fileSize % CHUNK_BYTES !== 0) this.gapUnknown = true;
          this.uploaded = sum;
        }
      }
      this.received = this.uploaded; // 已接收字节（含未攒满一片的）
      this.parts = []; this.partsLen = 0;
      this.onProgress = null; // (uploader) => {} 外层写任务备注
    }
    async persist(note, force) {
      this.task.uploadedBytes = this.uploaded; this.task.chunkCount = this.chunks.length;
      // 大文件片数多时落库节流：chunks_json 全量写，片数上千后每片写几百KB 太重。
      // 512 片内每片落；之后每 16 片或 60 秒落一次，崩了最多重下最近 15 片（记录与偏移一致，不拼坏文件）。
      const now = Date.now();
      if (!force && this.chunks.length > 512 && this.chunks.length % 16 !== 0 && now - (this.lastPersistAt || 0) < 60000) {
        if (this.onProgress) { try { this.onProgress(this); } catch {} }
        return;
      }
      this.lastPersistAt = now;
      const pct = this.fileSize ? Math.min(99, Math.round(this.uploaded / this.fileSize * 100)) : 0;
      await taskStore.update(this.task.id, {
        mode: 'stream', uploadedBytes: this.uploaded, chunkCount: this.chunks.length,
        chunksJson: JSON.stringify(this.chunks), progress: pct,
        ...(note ? { error: note } : {}),
      }).catch(() => {});
      if (this.onProgress) { try { this.onProgress(this); } catch {} }
    }
    async uploadOne(buf) {
      const rec = await uploadChunkRetry(buf, this.fileName);
      rec.size = buf.length;
      rec.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      this.chunks.push(rec);
      this.uploaded += buf.length;
      this.task.uploadedBytes = this.uploaded; this.task.chunkCount = this.chunks.length;
      await this.persist(`边下边转存中：已转存 ${fmtMB(this.uploaded)}（${this.chunks.length} 片）${this.fileSize ? ' / 共 ' + fmtMB(this.fileSize) : ''}`);
    }
    async write(data) {
      if (!data || !data.length) return;
      this.received += data.length;
      this.parts.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      this.partsLen += data.length;
      while (this.partsLen >= CHUNK_BYTES) {
        const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.partsLen);
        const one = all.subarray(0, CHUNK_BYTES);
        const rest = all.subarray(CHUNK_BYTES);
        this.parts = rest.length ? [Buffer.from(rest)] : [];
        this.partsLen = rest.length;
        await this.uploadOne(Buffer.from(one));
      }
    }
    async finish() {
      if (this.partsLen > 0 || this.chunks.length === 0) {
        const tail = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.partsLen);
        this.parts = []; this.partsLen = 0;
        await this.uploadOne(Buffer.from(tail));
      }
      // 完整性校验：以每片大小覆盖总长为准（总大小 + 分片数 + 每片大小）
      if (this.gapUnknown)
        throw new Error('有一整片分片记录丢失且位置不明，已中止避免生成损坏文件（需定位缺口后补片）');
      const cover = this.chunks.reduce((a, c) => a + (Number(c.size) || 0), 0);
      if (this.fileSize != null && (this.uploaded !== this.fileSize || cover !== this.fileSize))
        throw new Error(`转存大小对不上：已转存 ${this.uploaded} 字节，分片覆盖 ${cover} 字节，文件应是 ${this.fileSize} 字节`);
      const expectChunks = this.fileSize != null
        ? Math.max(1, Math.ceil(this.fileSize / CHUNK_BYTES)) : this.chunks.length;
      if (this.chunks.length !== expectChunks)
        throw new Error(`分片数对不上：${this.chunks.length} 片，应是 ${expectChunks} 片`);
      for (let i = 0; i < this.chunks.length - 1; i++)
        if (this.chunks[i].size !== CHUNK_BYTES) throw new Error(`第 ${i + 1} 片大小不对`);
      await this.persist('边下边转存完成，正在生成分享', true);
      return this.chunks;
    }
    // 缺口补片：上传缺失段并插入正确位置（不是追加到末尾）
    async insertChunkAt(index, buf) {
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      // 已补好的分片识别并跳过（用户重要指令）：这一片已在记录里就不重复上传
      if (this.chunks[index]?.sha256 === sha || this.chunks.some(c => c.sha256 === sha)) {
        console.log('补片跳过：这一片已补好，不重复补', this.fileName, '第', index + 1, '片');
        this.gapUnknown = false;
        return false;
      }
      const rec = await uploadChunkRetry(buf, this.fileName);
      rec.size = buf.length;
      rec.sha256 = sha;
      this.chunks.splice(index, 0, rec);
      this.uploaded += buf.length;
      this.received = this.uploaded;
      this.gapUnknown = false;
      await this.persist(`已补上缺失的第 ${index + 1} 片（${fmtMB(buf.length)}），分片记录已对齐`, true);
    }
  }
  // 补片前重读账本分片记录：另一线已补好的识别并采用，不重复补（重要指令）。
  // 返回 true 表示记录已完整覆盖文件、无需再补。
  async function reloadPersistedChunks(uploader) {
    const cur = await taskStore.get(uploader.task.id).catch(() => null);
    const persisted = parseJsonSafe(cur?.chunksJson, null);
    if (Array.isArray(persisted) && persisted.length > uploader.chunks.length) {
      uploader.chunks = persisted;
      uploader.uploaded = persisted.reduce((a, c) => a + (Number(c.size) || 0), 0);
      uploader.received = uploader.uploaded;
      console.log('补片识别：账本分片记录已更新到', persisted.length, '片，采用最新记录');
    }
    if (uploader.fileSize && uploader.chunks.length
      && uploader.chunks.reduce((a, c) => a + (Number(c.size) || 0), 0) >= uploader.fileSize) {
      uploader.gapUnknown = false;
      return true;
    }
    return false;
  }
  // 定位丢失的整片：记录里每片有 sha256，二分比对文件段哈希，
  // 只下载约 log2(片数) 个 4MB 段找缺口，不重下整文件、不重传已转存分片。
  // readSegment(i) 返回文件第 i 段（4MB）内容。找到后只补那一片。
  // 单 owner（用户重要指令）：同一任务缺口只能一条线补；另一线在补时本线
  // 等待它补完/失败后顺序接管，绝不两条线同时补同一片。接管前重读记录，
  // 已补好的跳过。等待超时才报错（重试续传会再识别）。
  async function repairGap(uploader, readSegment, opts = {}) {
    const lockKey = 'repair:' + uploader.task.id;
    const ttlMs = opts.lockTtlMs || 10 * 60 * 1000;
    const waitMs = opts.lockWaitMs ?? 5 * 60 * 1000;
    const pollMs = opts.lockPollMs || 5000;
    const deadline = Date.now() + waitMs;
    for (;;) {
      let claimed = false;
      try { claimed = await shardLock.claim(lockKey, ttlMs); }
      catch (e) { console.error('补片锁抢占失败:', e.message); }
      if (claimed) break;
      if (Date.now() >= deadline)
        throw new Error('另一条线正在补这个分片，本线不重复补；等它补完点重试即可续传（已补分片不会重补）');
      console.log('补片等待：另一条线正在补同一分片，本线不并行补，等顺序接管');
      await sleepMs(pollMs);
      if (await reloadPersistedChunks(uploader)) return { skipped: true, reason: 'already-repaired' };
    }
    const beat = setInterval(() => { shardLock.renew(lockKey, ttlMs).catch(() => {}); },
      Math.max(5000, Math.floor(ttlMs / 3)));
    beat.unref?.();
    try {
      if (await reloadPersistedChunks(uploader)) return { skipped: true, reason: 'already-repaired' };
      return await repairGapLocked(uploader, readSegment);
    } finally {
      clearInterval(beat);
      await shardLock.release(lockKey);
    }
  }
  async function repairGapLocked(uploader, readSegment) {
    const chunks = uploader.chunks;
    const full = chunks.length - (chunks.length && chunks[chunks.length - 1].size < CHUNK_BYTES ? 1 : 0);
    if (!full || chunks.slice(0, full).some(c => !c.sha256))
      throw new Error('分片记录缺 sha256，定位不了缺口位置，已中止避免生成损坏文件');
    const cache = new Map();
    const seg = async i => {
      if (!cache.has(i)) cache.set(i, await readSegment(i));
      return cache.get(i);
    };
    let lo = 0, hi = full; // 缺口在 [lo,hi]：lo 之前记录与文件段对齐
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const buf = await seg(mid);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      if (hash === chunks[mid].sha256) lo = mid + 1; else hi = mid;
    }
    const buf = await seg(lo);
    console.log('流式缺口定位: 缺第', lo + 1, '片, 补', buf.length, '字节');
    await uploader.insertChunkAt(lo, buf);
  }
  async function finishStreamFile(task, uploader, fileName, fileSize, req, workerId) {
    const chunks = await uploader.finish();
    const row = await saveShare({
      file: { fileId: chunks[0].fileId, fileUniqueId: chunks[0].fileUniqueId,
        fileName: cleanShareName(fileName), mimeType: mimeOf(fileName),
        sizeBytes: BigInt(fileSize != null ? fileSize : uploader.uploaded) },
      chatId: chunks[0].chatId, messageId: chunks[0].messageId, uploaderId: 'offline', chunks, downloadWorker: workerId || WORKER_ID,
    });
    // 不在这里发地址消息：完成通知统一由 notifyDoneOnce 发一条（旧版这里发📥、
    // 完成处再发✅、重启再补发，一次完成收到多条，2026-12-16 实测）
    return row;
  }

  // ---------- Cloudflare Workers http 下载线（cf-http）主控侧 ----------
  // Worker 只做取源+切 4MB 分片，逐片 POST 回主控；存频道、记账本、完成
  // 通知全在主控走现有链路。单主人：领取用与 idx 线同一套原子租约+防重复
  // 守卫 SQL，剔除规则不变；分片只接受 offset==已存偏移的顺序追加，
  // 重发同片（sha 相同）幂等跳过，offset 对不上回 409 带期望偏移让
  // Worker 从已存偏移 Range 续传。失败回队列换 idx 线（分片保留续传），
  // 永不删任务。cap 2：同时最多 2 条 cf 任务在下。
  const cfChunkLocks = new Map();
  const cfLock = (id, fn) => {
    const prev = cfChunkLocks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    cfChunkLocks.set(id, run.catch(() => {}));
    return run;
  };
  async function cfHeartbeat(active) {
    cfLastSeenAt = Date.now();
    const prisma = getPrisma(); if (!prisma) return;
    if (!workerTableReady) {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS app_workers (
        worker_id TEXT PRIMARY KEY, mode TEXT DEFAULT '', active INTEGER DEFAULT 0,
        heartbeat_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`).catch(() => {});
      workerTableReady = true;
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO app_workers(worker_id,mode,active,heartbeat_at) VALUES($1,'cf-http',$2,NOW())
       ON CONFLICT(worker_id) DO UPDATE SET mode='cf-http',active=$2,heartbeat_at=NOW()`,
      CF_WORKER, Number(active) || 0).catch(() => {});
  }
  const cfTaskPayload = t => {
    const chunks = parseJsonSafe(t.chunksJson, []);
    const offset = chunks.reduce((a, c) => a + (Number(c.size) || 0), 0);
    return { id: t.id, link: t.link, name: t.name, size: t.size || null,
      offset, chunkCount: chunks.length, chunkBytes: CHUNK_BYTES };
  };
  async function cfClaim() {
    const all = await taskStore.listByStatuses(['queued', 'downloading'], 400).catch(() => []); // 排队超200时 cf 分配的任务别被挤出领取窗口
    const mineCf = all.filter(t => t.assignedWorker === CF_WORKER || t.workerId === CF_WORKER);
    const active = mineCf.filter(t => t.status === 'downloading'
      && t.leaseUntil && new Date(t.leaseUntil).getTime() > Date.now()).length;
    await cfHeartbeat(active);
    if (active >= WORKER_CAPS[CF_WORKER]) return { ok: true, task: null, active };
    // 先续租约过期的 cf 在下任务（Worker 重启/超时后断点续传），再领排队新任务
    const candidates = mineCf
      .filter(t => cfEligible(t.kind, t.link) && !sourceProbeLine.needsProbeFirst(t) // 测源先挑
        && (t.status === 'queued'
          || (t.status === 'downloading' && (!t.leaseUntil || new Date(t.leaseUntil).getTime() <= Date.now()))))
      .sort((a, b) => (a.status === b.status ? 0 : a.status === 'downloading' ? -1 : 1)
        || new Date(a.createdAt) - new Date(b.createdAt));
    for (const cand of candidates) {
      const full = await taskStore.get(cand.id).catch(() => null);
      if (!full || !cfEligible(full.kind, full.link)) continue;
      // 已排队旧分享页任务：给 cf 前先解析改写直链，HTML 没直链明确失败
      // 不再把网页发给 cf 下（新任务 createTask 已解析，这里兜底存量）
      if (full.status === 'queued') {
        const sr = await resolveTaskSharePage(full).catch(() => ({ resolved: false }));
        if (sr.htmlNoLink) {
          await setAutoRetry(full, { failures: 1, phase: 'hard', failedAt: Date.now(),
            retryAt: null, lastError: sr.error }).catch(() => {});
          await taskStore.update(full.id, { status: 'failed', workerId: '', speedKbs: 0,
            error: (sr.error + ' XXX 出错：这类错误自动重试也没用，已停下等手动处理').slice(0, 300) }).catch(() => {});
          continue;
        }
        if (!cfEligible(full.kind, full.link)) continue;
      }
      // 领取前剔除：同地址已有完成版/更早任务，后到行删掉领下一个（重要指令）
      const hist = await findHistoricalDuplicate(full).catch(() => null);
      if (hist) { await taskStore.remove(full.id); noteDedupe(full, { name: hist.name, status: 'done' }, 'history-claim'); continue; }
      const keeper = await findDuplicateKeeper(full).catch(() => null);
      if (keeper) { await taskStore.remove(full.id); noteDedupe(full, keeper, 'claim'); continue; }
      const prisma = getPrisma();
      if (prisma) {
        const claimed = await prisma.$executeRawUnsafe(
          `UPDATE offline_tasks AS o SET status='downloading', worker_id=$2, assigned_worker=$2,
             lease_until=NOW()+($3::int * INTERVAL '1 millisecond'), heartbeat_at=NOW(),
             mode='stream', error='cf-http线下载中：边下边切4MB分片回传主控…', updated_at=NOW()
           WHERE o.id=$1 AND (o.status='queued'
             OR (o.status='downloading' AND (o.lease_until IS NULL OR o.lease_until < NOW())))
             AND (o.lease_until IS NULL OR o.lease_until < NOW() OR o.worker_id=$2)
             AND NOT EXISTS (
               SELECT 1 FROM offline_tasks d
               WHERE d.id<>o.id
                 AND d.status IN ('done','queued','downloading','uploading','paused')
                 AND ((COALESCE(o.hash,'')<>'' AND lower(COALESCE(d.hash,''))=lower(o.hash))
                      OR d.link=o.link)
                 AND (d.status='done' OR d.created_at<o.created_at
                      OR (d.created_at=o.created_at AND d.id<o.id)))`,
          full.id, CF_WORKER, LEASE_MS).catch(() => 0);
        if (!Number(claimed)) continue; // 被别线抢了/守卫拦下，领下一个
      } else {
        full.status = 'downloading'; full.workerId = CF_WORKER; full.assignedWorker = CF_WORKER;
        full.leaseUntil = new Date(Date.now() + LEASE_MS); full.mode = 'stream';
        await taskStore.update(full.id, { status: 'downloading', workerId: CF_WORKER,
          assignedWorker: CF_WORKER, mode: 'stream', error: 'cf-http线下载中：边下边切4MB分片回传主控…' });
      }
      const fresh = await taskStore.get(full.id).catch(() => full);
      await cfHeartbeat(active + 1);
      return { ok: true, task: cfTaskPayload(fresh || full), active: active + 1 };
    }
    return { ok: true, task: null, active };
  }
  async function cfChunk(taskId, offset, buf, meta = {}) {
    return cfLock(taskId, async () => {
      cfLastSeenAt = Date.now();
      const t = await taskStore.get(taskId).catch(() => null);
      if (!t) return { status: 404, body: { error: '任务不存在' } };
      if (t.workerId !== CF_WORKER || t.status !== 'downloading')
        return { status: 409, body: { error: '任务不在 cf-http 线下载中', taskStatus: t.status } };
      if (!Buffer.isBuffer(buf) || !buf.length || buf.length > CHUNK_BYTES)
        return { status: 400, body: { error: '分片大小不对' } };
      // 主控兜底：源站 HTML 页（拦截/登录页）冒充文件，首片就拒，
      // Worker 收到 400 会判失败回队列换 idx 线，绝不当完成存。
      const srcType = String(meta.contentType || '').toLowerCase();
      const taskExt = (String(t.name || '').match(/\.([a-z0-9]{1,8})$/i) || [])[1] || '';
      if (/text\/html|application\/xhtml/.test(srcType)
          && !['html', 'htm'].includes(taskExt.toLowerCase()))
        return { status: 400, body: { error: '源站返回 HTML 页，不是文件' } };
      const chunks = parseJsonSafe(t.chunksJson, []);
      const uploaded = chunks.reduce((a, c) => a + (Number(c.size) || 0), 0);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      // 重发已存分片（回传超时重试）：sha 对上就幂等确认，不重复存频道
      if (Number(offset) < uploaded) {
        let pos = 0;
        for (const c of chunks) {
          if (pos === Number(offset) && c.sha256 === sha && Number(c.size) === buf.length)
            return { status: 200, body: { ok: true, duplicate: true, offset: uploaded, chunkCount: chunks.length } };
          pos += Number(c.size) || 0;
        }
        return { status: 409, body: { error: '偏移对不上', expectedOffset: uploaded } };
      }
      if (Number(offset) !== uploaded)
        return { status: 409, body: { error: '偏移对不上', expectedOffset: uploaded } };
      const total = Number(meta.totalSize) > 0 ? Number(meta.totalSize) : (t.size || null);
      if (total && uploaded + buf.length > total)
        return { status: 400, body: { error: '分片超过文件总大小' } };
      if (buf.length < CHUNK_BYTES && total && uploaded + buf.length < total)
        return { status: 400, body: { error: '非尾片不足 4MB' } };
      const name = meta.name ? cleanShareName(String(meta.name)) : t.name;
      const rec = await uploadChunkRetry(buf, name);
      rec.size = buf.length; rec.sha256 = sha;
      chunks.push(rec);
      const nowUploaded = uploaded + buf.length;
      await taskStore.update(taskId, { mode: 'stream', name, size: total,
        uploadedBytes: nowUploaded, chunkCount: chunks.length,
        chunksJson: JSON.stringify(chunks),
        progress: total ? Math.min(99, Math.round(nowUploaded / total * 100)) : t.progress,
        speedKbs: Math.max(0, Math.round(Number(meta.speedKbs) || 0)),
        error: `cf-http线边下边转存中：已转存 ${fmtMB(nowUploaded)}（${chunks.length} 片）${total ? ' / 共 ' + fmtMB(total) : ''}` });
      const prisma = getPrisma();
      if (prisma) await prisma.$executeRawUnsafe(
        `UPDATE offline_tasks SET lease_until=NOW()+($1::int * INTERVAL '1 millisecond'), heartbeat_at=NOW()
         WHERE id=$2 AND worker_id=$3`, LEASE_MS, taskId, CF_WORKER).catch(() => {});
      // 流量计数：源站->Worker 记 rx、Worker->主控记 tx，进现有线路流量桶
      try { deps.recordTraffic && deps.recordTraffic(
        { kind: 'builtin', id: CF_WORKER, name: 'cf-http线' }, buf.length, buf.length); } catch {}
      return { status: 200, body: { ok: true, offset: nowUploaded, chunkCount: chunks.length } };
    });
  }
  async function cfFinish(taskId, meta = {}) {
    return cfLock(taskId, async () => {
      cfLastSeenAt = Date.now();
      const t = await taskStore.get(taskId).catch(() => null);
      if (!t) return { status: 404, body: { error: '任务不存在' } };
      if (t.status === 'done' && t.shareCode)
        return { status: 200, body: { ok: true, duplicate: true, shareCode: t.shareCode } };
      if (t.workerId !== CF_WORKER || t.status !== 'downloading')
        return { status: 409, body: { error: '任务不在 cf-http 线下载中', taskStatus: t.status } };
      const chunks = parseJsonSafe(t.chunksJson, []);
      const uploaded = chunks.reduce((a, c) => a + (Number(c.size) || 0), 0);
      const total = Number(meta.totalSize) > 0 ? Number(meta.totalSize) : (t.size || uploaded);
      if (!chunks.length || uploaded !== total)
        return { status: 409, body: { error: '分片还没存满', expectedOffset: uploaded, totalSize: total } };
      for (let i = 0; i < chunks.length - 1; i++)
        if (Number(chunks[i].size) !== CHUNK_BYTES)
          return { status: 409, body: { error: `第 ${i + 1} 片大小不对` } };
      const name = meta.name ? cleanShareName(String(meta.name)) : t.name;
      const uploader = { chunks, uploaded, finish: async () => chunks };
      const row = await finishStreamFile(t, uploader, name, total, null, CF_WORKER);
      await doneStreamTask(t, [row], null, persistedNotify(t)); // 现有完成通知链路（双私聊）
      return { status: 200, body: { ok: true, shareCode: row.shortCode } };
    });
  }
  async function cfFail(taskId, error) {
    return cfLock(taskId, async () => {
      cfLastSeenAt = Date.now();
      const t = await taskStore.get(taskId).catch(() => null);
      if (!t) return { status: 404, body: { error: '任务不存在' } };
      if (['done', 'cancelled'].includes(t.status))
        return { status: 200, body: { ok: true, ignored: t.status } };
      // 失败回队列换 idx 线接管（已存分片保留、按偏移续传），不删任务
      const to = await assignWorker(t.kind, t.link, { excludeCf: true }).catch(() => 'idx');
      await taskStore.update(taskId, { status: 'queued', assignedWorker: to, workerId: '',
        speedKbs: 0, error: `cf-http线失败已回队列换${WORKER_NAMES[to] || to}续传：${String(error || '取源失败').slice(0, 120)}` });
      const prisma = getPrisma();
      if (prisma) await prisma.$executeRawUnsafe(
        'UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1', taskId).catch(() => {});
      return { status: 200, body: { ok: true, requeuedTo: to } };
    });
  }

  // ---------- 完成通知：双私聊都确认才算 sent（幂等） ----------
  // 2026-12-20 05:19 实测又丢 5 条：旧版只确认第一个 target 就标 sent，
  // 第二机器人副本 fire-and-forget 吞错；target 若落到频道/群，主私聊甚至
  // 根本没发，health 还显示 pending=0。新版把主机器人私聊 + 第二机器人
  // 私聊都列为必需目标，逐个 await、逐个把 ok/messageId/error 落库，
  // 任一必需私聊失败绝不标 sent，巡检/重试只补失败的那个，不重复已成功的。
  // 地址频道是可选副本，同样记录结果，但不阻塞双私聊确认。
  const NOTIFY_CLAIM_TTL_MS = 5 * 60 * 1000;
  const NOTIFY_KEYS = ['notifyState', 'notifyClaimAt', 'notifiedDone', 'notifiedDoneAt',
    'notifyTargets', 'notifyResend20261220StartedAt', 'notifyResend20261220At', 'backlogResentAt'];
  const notifyInFlight = new Set();
  const notifySentLocal = new Set();
  const sleepMs = ms => new Promise(r => setTimeout(r, ms));
  const notifyStateOf = st => (st.notifiedDone || st.notifyState === 'sent') ? 'sent'
    : st.notifyState === 'claiming' ? 'claiming' : '';
  const claimFresh = st => notifyStateOf(st) === 'claiming'
    && Date.now() - (Number(st.notifyClaimAt) || 0) < NOTIFY_CLAIM_TTL_MS;
  const isPrivateNotifyId = id => {
    if (id == null || id === '') return false;
    const v = String(id);
    if (v.startsWith('bot2:')) return /^\d+$/.test(v.slice(5));
    if (/^-?\d+$/.test(v)) return !v.startsWith('-'); // 负数是频道/群，不是私聊
    return true; // 测试/非数字别名按私聊处理
  };
  function requiredNotifyTargets(source) {
    const targets = [];
    const add = (label, id) => {
      if (id == null || id === '' || targets.some(t => String(t.id) === String(id))) return;
      targets.push({ label, id });
    };
    const main = notifyId(null);
    if (isPrivateNotifyId(main)) add('main', main);
    const bot2 = deps.getBot2NotifyChatId ? deps.getBot2NotifyChatId() : null;
    if (bot2) add('bot2', bot2);
    // 来源是另一个私聊时也必须回它；来源是频道/群时不拿它冒充私聊确认。
    if (isPrivateNotifyId(source)) add(String(source).startsWith('bot2:') ? 'bot2' : 'source', source);
    if (!targets.length && addressChatId()) add('address', addressChatId());
    return targets;
  }
  const notifyTargetsComplete = (st, targets) => {
    const got = st.notifyTargets || {};
    return targets.length > 0 && targets.every(t => got[t.label]?.ok);
  };
  // 已标 sent 的只看明确失败记录：第二机器人后来才配置时，不能把历史完成
  // 全补发一遍；发送当时失败的会落 ok:false，巡检据此只补那个。
  const notifyTargetsFailed = (st, targets) => {
    const got = st.notifyTargets || {};
    return targets.some(t => got[t.label] && !got[t.label].ok);
  };
  function noteNotifyResult(task, results, complete) {
    const entry = { at: new Date().toISOString(), task: String(task.id).slice(-6),
      shareCode: task.shareCode || null, complete,
      targets: Object.fromEntries(Object.entries(results).map(([k, v]) =>
        [k, { ok: !!v.ok, messageId: v.messageId || null, error: v.error || null }])) };
    const prev = state.notifyBacklog || { pending: 0, oldestMin: 0, lastSweepAt: null, lastSent: 0 };
    state.notifyBacklog = { ...prev, lastResults: [entry, ...(prev.lastResults || [])].slice(0, 10),
      lastError: complete ? null : entry };
    console.log('完成通知结果', task.name, JSON.stringify(entry.targets), complete ? '双私聊确认' : '未确认待重试');
  }
  // 基于库里最新 streamState 合并修改并 CAS 落库；mutate 返回 'skip' 表示不用写。
  async function transitionNotifyState(task, mutate) {
    for (let a = 0; a < 4; a++) {
      const cur = await taskStore.get(task.id).catch(() => null);
      if (!cur) { await sleepMs(300 * (a + 1)); continue; }
      const st = parseJsonSafe(cur.streamState, {});
      if (mutate(st) === 'skip') return { ok: false, skipped: true, state: st };
      const newState = JSON.stringify(st);
      if (await taskStore.casStreamState(task.id, cur.streamState || '', newState)) {
        task.streamState = newState;
        return { ok: true, state: st };
      }
      await sleepMs(300 * (a + 1)); // 有人同时改了 streamState，重读合并再试
    }
    return { ok: false, skipped: false };
  }
  const claimDoneNotify = (task, targets) => transitionNotifyState(task, st => {
    if (claimFresh(st)) return 'skip';
    // 旧版 sent 且没有逐目标记录：默认已发，避免升级后把历史完成全重发；
    // 新版 sent 但必需目标不全（或新加了第二机器人）：重新抢占只补缺的。
    if (notifyStateOf(st) === 'sent' && !notifyTargetsFailed(st, targets)) return 'skip';
    st.notifyState = 'claiming'; st.notifyClaimAt = Date.now(); delete st.notifiedDone;
  });
  const recordNotifyTarget = (task, label, result) => transitionNotifyState(task, st => {
    st.notifyTargets = { ...(st.notifyTargets || {}), [label]: result };
  });
  const confirmDoneNotify = (task, results) => transitionNotifyState(task, st => {
    st.notifyTargets = { ...(st.notifyTargets || {}), ...results };
    st.notifyState = 'sent'; st.notifiedDone = true; st.notifiedDoneAt = Date.now();
    delete st.notifyClaimAt;
  });
  const releaseDoneNotify = (task, results) => transitionNotifyState(task, st => {
    if (results) st.notifyTargets = { ...(st.notifyTargets || {}), ...results };
    if (notifyStateOf(st) !== 'claiming') return results ? undefined : 'skip';
    delete st.notifyState; delete st.notifyClaimAt;
  });
  async function notifyDoneOnce(task, text, chatId, attempt = 0) {
    if (WORKER_MODE) return false; // 第二线只下载转存写账本，完成通知华盛顿统一发（防双发）
    // 自动校正扣通知：分享仍有坏片登记时不发完成地址，补齐清登记后由补片通知告知
    if (String(text || '').includes('离线下载完成') && getPrisma()) {
      const code = task?.shareCode || (String(text).match(/\/p\/([A-Za-z0-9_-]+)/) || [])[1];
      if (code) {
        const reg = await chunkRepair.readRegistry(getPrisma()).catch(() => ({}));
        if (chunkRepair.effectiveBad(reg, code).length) {
          console.log('完成通知扣住（坏片自动补片中）', code);
          ensureAutoRepair(code, chunkRepair.effectiveBad(reg, code), task).catch(() => {});
          return false;
        }
      }
    }
    const source = chatId || persistedNotify(task) || null;
    const targets = requiredNotifyTargets(source);
    if (!targets.length || !task || !task.id) return false; // 没必需私聊就不抢占，留待补发
    if (notifyInFlight.has(task.id)) return false;
    notifyInFlight.add(task.id);
    try {
      const claim = await claimDoneNotify(task, targets);
      if (!claim.ok) {
        if (!claim.skipped) {
          console.error('完成通知抢占落库失败，稍后重试（不先发，防重启重复）', task.name);
          scheduleNotifyRetry(task, text, chatId, attempt);
        }
        return false;
      }
      const results = { ...(claim.state?.notifyTargets || {}) };
      for (const target of targets) {
        if (results[target.label]?.ok) continue; // 已确认的私聊绝不重发
        const sent = await tgSend(target.id, text).catch(e => ({ ok: false, error: e.message }));
        results[target.label] = sent?.ok
          ? { ok: true, at: Date.now(), messageId: sent.result?.message_id || null }
          : { ok: false, at: Date.now(), error: String(sent?.error || sent?.description || '发送失败').slice(0, 200) };
        const rec = await recordNotifyTarget(task, target.label, results[target.label]);
        if (!rec.ok && !rec.skipped)
          console.error('完成通知单目标结果落库失败', task.name, target.label, results[target.label].ok ? '已发' : '未发');
      }
      // 地址频道可选副本：await 并记录，失败不拖双私聊，但不再静默吞掉。
      const addr = addressChatId();
      if (addr && !targets.some(t => String(t.id) === String(addr)) && !results.address?.ok) {
        const sent = await notifyAddress(text, null).catch(() => false);
        results.address = sent === true || sent?.ok
          ? { ok: true, at: Date.now(), messageId: sent?.result?.message_id || null }
          : { ok: false, at: Date.now(), error: '地址频道发送失败' };
        await recordNotifyTarget(task, 'address', results.address).catch(() => {});
      }
      const complete = targets.every(t => results[t.label]?.ok);
      noteNotifyResult(task, results, complete);
      if (complete) {
        notifySentLocal.add(task.id);
        const confirmed = await confirmDoneNotify(task, results);
        if (!confirmed.ok && !confirmed.skipped)
          console.error('完成通知双私聊已发但确认标记落库失败，巡检会按逐目标记录补确认不重发', task.name);
        return true;
      }
      await releaseDoneNotify(task, results);
      console.error('完成通知必需私聊未全成功，已保留逐目标结果，稍后只补失败的', task.name);
      scheduleNotifyRetry(task, text, chatId, attempt);
      return false;
    } finally { notifyInFlight.delete(task.id); }
  }
  function scheduleNotifyRetry(task, text, chatId, attempt) {
    if (attempt >= 5) return;
    const timer = setTimeout(() => notifyDoneOnce(task, text, chatId, attempt + 1).catch(() => {}), 60000);
    if (timer.unref) timer.unref();
  }
  // 完成通知防丢（重要：没地址全完蛋）：巡检每分钟按 done 最近 7 天查，
  // 未确认/必需私聊不全的全部逐条补发；失败保留逐目标结果下一轮只补缺的。
  // 一次性补发 2026-12-20 05:19 用户圈出的 5 条（旧版误标 sent、双私聊都没收到）：
  // 按文件名片段精确匹配、每片段只取最新一条，notifyResend20261220At 防重复。
  const NOTIFY_RESEND_20261220 = [
    /The\.Institute\.S02E04/i, /16\.Episode\.16/i, /Lanterns\.1x02/i,
    /Lanterns\.1x01/i, /(^|[ ._-])19[ ._-].*2160p/i,
  ];
  const resend20261220Key = t => {
    const hay = `${t.name || ''} ${t.shareName || ''}`;
    const i = NOTIFY_RESEND_20261220.findIndex(re => re.test(hay));
    return i < 0 ? null : i;
  };

  // 圈出的 5 条里有的只有分享行、任务行已被去重/对不上：再按 FileShare
  // 文件名补发，逐目标结果存 app_config 防重复，双私聊都 ok 才算 done。
  async function resendShares20261220(excludeCodes) {
    const prisma = getPrisma();
    if (!prisma) return { matched: 0, done: 0, sent: 0 };
    const rows = await prisma.$queryRawUnsafe(
      `SELECT "shortCode","fileName","sizeBytes","createdAt" FROM "FileShare"
       WHERE "createdAt" > NOW() - INTERVAL '3 days'
       ORDER BY "createdAt" DESC LIMIT 200`).catch(() => []);
    const byKey = new Map();
    for (const r of rows) {
      const k = NOTIFY_RESEND_20261220.findIndex(re => re.test(String(r.fileName || '')));
      if (k < 0 || byKey.has(k)) continue; // 每片段最新一条
      byKey.set(k, r);
    }
    let done = 0, sent = 0;
    const targets = requiredNotifyTargets(null);
    for (const r of byKey.values()) {
      if (excludeCodes.has(r.shortCode)) { done++; continue; }
      const markerKey = 'notifyResend20261220:' + r.shortCode;
      const markerRows = await prisma.$queryRawUnsafe(
        'SELECT value FROM app_config WHERE key=$1', markerKey).catch(() => []);
      const marker = parseJsonSafe(markerRows[0]?.value, {});
      if (marker.doneAt) { done++; continue; }
      if (!targets.length) continue;
      const results = { ...(marker.targets || {}) };
      const text = `✅ 离线下载完成：${r.fileName}（${fmtSize(r.sizeBytes)}）\n▶️ 播放地址：${playUrl(r.shortCode, null)}\n⬇️ 下载地址：${downloadUrl(r.shortCode, null)}\n🔗 分享页：${shareUrl(r.shortCode, null)}`;
      for (const target of targets) {
        if (results[target.label]?.ok) continue;
        const res = await tgSend(target.id, text).catch(e => ({ ok: false, error: e.message }));
        results[target.label] = res?.ok
          ? { ok: true, at: Date.now(), messageId: res.result?.message_id || null }
          : { ok: false, at: Date.now(), error: String(res?.error || res?.description || '发送失败').slice(0, 200) };
      }
      const complete = targets.every(t => results[t.label]?.ok);
      noteNotifyResult({ id: 'share-' + r.shortCode, name: r.fileName, shareCode: r.shortCode }, results, complete);
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)`).catch(() => {});
      await prisma.$executeRawUnsafe(
        `INSERT INTO app_config(key,value) VALUES($1,$2)
         ON CONFLICT(key) DO UPDATE SET value=$2`,
        markerKey, JSON.stringify({ targets: results, doneAt: complete ? Date.now() : null })).catch(() => {});
      console.log('按分享行补发完成通知', r.fileName, complete ? '双私聊成功' : '未全成功待重试');
      if (complete) { done++; sent++; }
      await sleepMs(1200);
    }
    return { matched: byKey.size, done, sent };
  }
  let resendTimer = null;
  let resendRunning = false;
  let lastNotifyAlertAt = 0;
  async function resendLostDoneNotifications() {
    if (resendRunning) return;
    resendRunning = true;
    try {
      const tasks = await taskStore.listRecentDone(200).catch(() => []);
      const doneAt = t => new Date(t.updatedAt || t.createdAt).getTime() || 0;
      // 每片段只留最新一条，避免同名重复任务把补发刷成多条。
      const exactByKey = new Map();
      for (const t of tasks) {
        const k = resend20261220Key(t);
        if (k == null) continue;
        const prev = exactByKey.get(k);
        if (!prev || doneAt(t) > doneAt(prev)) exactByKey.set(k, t);
      }
      const exactIds = new Set([...exactByKey.values()].map(t => t.id));
      const pending = tasks.filter(t => {
        if (t.status !== 'done' || !t.shareCode) return false;
        const st = parseJsonSafe(t.streamState, {});
        if (exactIds.has(t.id) && !st.notifyResend20261220At) return true;
        if (Date.now() - doneAt(t) >= 7 * 24 * 3600 * 1000) return false;
        if (notifyStateOf(st) !== 'sent') return true;
        // 新版已标 sent 但必需私聊记录不全：仍算积压，只补缺的那个。
        return notifyTargetsFailed(st, requiredNotifyTargets(persistedNotify(t)));
      }).sort((a, b) => doneAt(a) - doneAt(b));
      const prevBacklog = state.notifyBacklog || {};
      state.notifyBacklog = { pending: pending.length,
        oldestMin: pending.length ? Math.round((Date.now() - doneAt(pending[0])) / 60000) : 0,
        lastSweepAt: new Date().toISOString(), lastSent: prevBacklog.lastSent || 0,
        lastResults: prevBacklog.lastResults || [], lastError: prevBacklog.lastError || null,
        resend20261220: { matched: exactIds.size,
          done: [...exactByKey.values()].filter(t => parseJsonSafe(t.streamState, {}).notifyResend20261220At).length } };
      const shareResend = await resendShares20261220(
        new Set([...exactByKey.values()].filter(t =>
          parseJsonSafe(t.streamState, {}).notifyResend20261220At).map(t => t.shareCode))).catch(() => ({ matched: 0, done: 0, sent: 0 }));
      state.notifyBacklog.resend20261220 = {
        matched: Math.max(exactIds.size, shareResend.matched),
        done: Math.max(state.notifyBacklog.resend20261220.done, shareResend.done),
        shareMatched: shareResend.matched, shareDone: shareResend.done };
      if (shareResend.sent) state.notifyBacklog.lastSent = shareResend.sent;
      if (!pending.length) return;
      if (!requiredNotifyTargets(null).length) {
        console.log('有未通知的完成任务', pending.length, '条，但必需私聊未配置，暂不标记');
        return;
      }
      let waitMs = 0, sentNow = 0;
      for (const t of pending) {
        const st = parseJsonSafe(t.streamState, {});
        if (claimFresh(st)) {
          waitMs = Math.max(waitMs, NOTIFY_CLAIM_TTL_MS - (Date.now() - (Number(st.notifyClaimAt) || 0)) + 5000);
          continue;
        }
        const exact = exactIds.has(t.id) && !st.notifyResend20261220At;
        if (exact && st.notifyResend20261220StartedAt
            && notifyStateOf(st) === 'sent'
            && notifyTargetsComplete(st, requiredNotifyTargets(persistedNotify(t)))) {
          // 上轮双私聊已确认、只差补发标记落库：补标记即可，绝不重发。
          await transitionNotifyState(t, s => { s.notifyResend20261220At = Date.now(); });
          sentNow++;
          continue;
        }
        if (exact && !st.notifyResend20261220StartedAt) {
          // 一次性补发：清旧 sent/逐目标记录后双私聊重发；StartedAt 防崩溃后整批重刷。
          await transitionNotifyState(t, s => {
            s.notifyResend20261220StartedAt = Date.now();
            delete s.notifyState; delete s.notifiedDone; delete s.notifiedDoneAt; delete s.notifyTargets;
          });
          notifySentLocal.delete(t.id);
        }
        const ok = await notifyDoneOnce(t,
          `✅ 离线下载完成：${t.shareName || t.name}（${fmtSize(t.size)}）\n▶️ 播放地址：${playUrl(t.shareCode, null)}\n⬇️ 下载地址：${downloadUrl(t.shareCode, null)}\n🔗 分享页：${shareUrl(t.shareCode, null)}`, persistedNotify(t));
        console.log('补发完成通知', t.name, ok ? '双私聊成功' : '未全成功（下一轮只补失败私聊）');
        if (ok) {
          sentNow++;
          if (exact) await transitionNotifyState(t, s => { s.notifyResend20261220At = Date.now(); });
        }
        await sleepMs(1200); // 逐条间隔，防电报限流把整批打失败
      }
      state.notifyBacklog.lastSent = sentNow;
      const still = pending.length - sentNow;
      if (still > 0 && state.notifyBacklog.oldestMin >= 10
        && Date.now() - lastNotifyAlertAt > 3600 * 1000 && notifyId(null)) {
        lastNotifyAlertAt = Date.now();
        await tgSend(notifyId(null),
          `⚠️ 完成通知积压：还有 ${still} 条下载完成地址没双私聊确认（最老已等 ${state.notifyBacklog.oldestMin} 分钟），后台每分钟自动只补失败的私聊，地址在面板「已下载完成」里也能看到。`).catch(() => {});
      }
      if (waitMs && !resendTimer) {
        resendTimer = setTimeout(() => { resendTimer = null; resendLostDoneNotifications().catch(() => {}); }, waitMs);
        if (resendTimer.unref) resendTimer.unref();
      }
    } finally { resendRunning = false; }
  }
  async function doneStreamTask(task, rows, req, chatId) {
    const hist = await findHistoricalDuplicate(
      { ...task, name: rows[0]?.fileName || task.name, size: rows[0]?.sizeBytes ?? task.size },
      { force: true, excludeShareCodes: rows.map(r => r.shortCode) }).catch(() => null);
    if (hist) {
      await taskStore.remove(task.id); releaseTask(task.id);
      await auditHistoricalDuplicates(true).catch(() => {});
      if (chatId || persistedNotify(task) || notifyId(null))
        await notifyDoneOnce(task, `✅ 历史库/影视站已经有了，不重复下载：${hist.name}\n▶️ 播放地址：${playUrl(hist.shareCode, req)}\n⬇️ 下载地址：${downloadUrl(hist.shareCode, req)}\n🔗 分享页：${shareUrl(hist.shareCode, req)}`, chatId).catch(() => {});
      fs.rmSync(path.join(INCOMING, task.id), { recursive: true, force: true });
      return;
    }
    await setAutoRetry(task, null).catch(() => {});
    // 自动校正：逐片校验不过不发完成通知，坏片自动补，补齐由补片完成通知告知
    const badRows = [];
    for (const r of rows) {
      const bad = await verifyShareChunks(task, r).catch(() => []);
      if (bad.length) badRows.push({ r, bad });
    }
    await taskStore.update(task.id, { status: 'done', progress: 100,
      shareCode: rows[0].shortCode,
      error: badRows.length ? `自动校正发现坏片 ${badRows.map(x => x.bad.map(i => i + 1).join('、')).join('；')}，已自动补片，补齐再通知` : '' });
    releaseTask(task.id);
    if (badRows.length) {
      fs.rmSync(path.join(INCOMING, task.id), { recursive: true, force: true });
      return;
    }
    if (chatId || persistedNotify(task) || notifyId(null)) {
      const lines = rows.map(r =>
        `✅ 离线下载完成：${r.fileName}（${fmtSize(r.sizeBytes)}）\n▶️ 播放地址：${playUrl(r.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(r.shortCode, req)}\n🔗 分享页：${shareUrl(r.shortCode, req)}`);
      await notifyDoneOnce(task, lines.join('\n\n'), chatId);
    }
    fs.rmSync(path.join(INCOMING, task.id), { recursive: true, force: true });
  }
  function streamResume(task) {
    const st = parseJsonSafe(task.streamState, {});
    return { state: st, chunks: parseJsonSafe(task.chunksJson, []),
      uploaded: Number(task.uploadedBytes || 0) };
  }
  async function saveStreamState(task, st) {
    // 合并库里最新状态再 CAS 写：通知标记以库里为准，旧快照整段覆盖会把
    // notifiedDone 冲掉导致重启重复补发；doneCodes/torrentB64 等也不被旧快照冲掉。
    for (let a = 0; a < 4; a++) {
      const cur = await taskStore.get(task.id).catch(() => null);
      if (!cur) { await sleepMs(300 * (a + 1)); continue; }
      const curSt = parseJsonSafe(cur.streamState, {});
      const merged = { ...curSt, ...st };
      for (const k of NOTIFY_KEYS) { if (k in curSt) merged[k] = curSt[k]; else delete merged[k]; }
      if (!('notifyChatId' in st) && 'notifyChatId' in curSt) merged.notifyChatId = curSt.notifyChatId;
      const newState = JSON.stringify(merged);
      if (await taskStore.casStreamState(task.id, cur.streamState || '', newState)) {
        task.streamState = newState;
        Object.assign(st, merged);
        await taskStore.update(task.id, { mode: 'stream' }).catch(() => {});
        return true;
      }
      await sleepMs(300 * (a + 1));
    }
    console.error('saveStreamState 落库失败（保留库里原状态，不盲目覆盖）', task.name);
    return false;
  }


  // ---------- 自动校正补片（2027-01-02 用户批准）----------
  // 下载完成逐片校验（记录+电报探活，探活在下载线跑不经主控大流量），
  // 坏片自动用原任务地址建 repair 补片，补齐前扣住完成通知；
  // 播放时发现坏片也走这里，用户不用回去找地址。
  async function ensureAutoRepair(shareCode, indices, originTask) {
    const prisma = getPrisma();
    const bad = chunkRepair.normIdx(indices);
    if (!prisma || !shareCode || !bad.length) return null;
    let reg = await chunkRepair.readRegistry(prisma).catch(() => ({}));
    for (const i of bad) reg = chunkRepair.markBad(reg, shareCode, i);
    await chunkRepair.writeRegistry(prisma, reg).catch(() => {});
    const act = await prisma.$queryRawUnsafe(
      `SELECT id FROM offline_tasks WHERE mode='repair' AND status IN ('queued','downloading','uploading','paused')
       AND stream_state LIKE $1 LIMIT 1`, '%"shareCode":"' + shareCode + '"%').catch(() => []);
    if (act?.length) return { existing: true, id: act[0].id };
    let origin = originTask?.link ? originTask : null;
    if (!origin) {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT link,kind,hash,name FROM offline_tasks WHERE share_code=$1 AND link<>''
         ORDER BY created_at DESC LIMIT 1`, shareCode).catch(() => []);
      origin = rows?.[0] || null;
    }
    if (!origin?.link) { console.error('自动补片找不到原地址', shareCode); return null; }
    const shares = await prisma.$queryRawUnsafe(
      'SELECT "fileName","sizeBytes" FROM "FileShare" WHERE "shortCode"=$1', shareCode).catch(() => []);
    const size = Number(shares?.[0]?.sizeBytes) || origin.size || null;
    const fileName = shares?.[0]?.fileName || origin.name;
    const kind = origin.kind || parseLink(origin.link).kind;
    const task = { id: crypto.randomUUID(), link: origin.link, kind,
      name: cleanShareName(fileName), size, hash: origin.hash || '',
      status: 'downloading', mode: 'repair',
      streamState: JSON.stringify({ repair: { shareCode, indices: bad, size, fileName }, autoRepair: true,
        ...(persistedNotify(originTask || {}) != null ? { notifyChatId: persistedNotify(originTask) } : {}) }),
      assignedWorker: await assignWorker(kind, origin.link) };
    await taskStore.create(task);
    console.log('自动补片任务已建', shareCode, '坏片', bad.map(i => i + 1).join(','));
    await enqueueTask(task, null, persistedNotify(originTask || {})).catch(() => {});
    return { task };
  }
  async function verifyShareChunks(task, row) {
    const chunks = parseJsonSafe(row?.chunks, []);
    const total = Number(row?.sizeBytes || task?.size || 0);
    const rec = chunkRepair.verifyChunkRecords(chunks, total, CHUNK_BYTES);
    const bad = new Set(rec.bad);
    // 逐片探活：只取每片首字节（Range），4 并行；取不到/0字节即坏片。
    // 在下载线执行（doneStreamTask 调用方），主控不跑播放/下载大流量。
    if (deps.probeChunk && chunks.length) {
      let next = 0;
      const worker = async () => { while (next < chunks.length) {
        const i = next++;
        if (bad.has(i)) continue;
        const ok = await deps.probeChunk(chunks[i], row).catch(() => false);
        if (!ok) bad.add(i);
      } };
      await Promise.all([worker(), worker(), worker(), worker()]);
    }
    const badIdx = chunkRepair.normIdx([...bad]);
    if (badIdx.length) {
      console.error('自动校正发现坏片', row.shortCode, badIdx.map(i => i + 1).join(','));
      await ensureAutoRepair(row.shortCode, badIdx, task).catch(e =>
        console.error('自动补片建任务失败', row.shortCode, e.message));
    } else console.log('自动校正通过', row.shortCode, chunks.length, '片');
    return badIdx;
  }
  // ---------- 补片模式执行（2027-01-02）----------
  async function applyRepairChunks(task, repair, readSegment, fileName, fileSize) {
    const prisma = getPrisma();
    if (!prisma) throw new Error('补片需要账本连接');
    const rows = await prisma.$queryRawUnsafe(
      'SELECT chunks,"sizeBytes" FROM "FileShare" WHERE "shortCode"=$1', repair.shareCode);
    if (!rows?.length) throw new Error('补片目标分享不存在：' + repair.shareCode);
    const chunks = parseJsonSafe(rows[0].chunks, []);
    const total = Number(rows[0].sizeBytes || fileSize || 0);
    if (fileSize && total && fileSize !== total)
      throw new Error(`补片源文件大小对不上（源 ${fileSize} / 已入库 ${total}），已中止防补错片`);
    const doneIdx = [];
    for (const index of chunkRepair.normIdx(repair.indices)) {
      const expect = Math.min(CHUNK_BYTES, total - index * CHUNK_BYTES);
      if (expect <= 0) continue;
      await taskStore.update(task.id, { error: `补片中：第 ${index + 1} 片（只下这一片，其余不重下）…` }).catch(() => {});
      const buf = await readSegment(index);
      if (!buf || buf.length !== expect) throw new Error(`补片第 ${index + 1} 片大小不对（${buf?.length || 0}/${expect}），已中止`);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const old = chunks[index];
      if (old?.sha256 && old.sha256 !== sha)
        throw new Error(`补片第 ${index + 1} 片校验与入库记录对不上，源可能不是同一文件，已中止`);
      const rec = await uploadChunkRetry(buf, fileName || task.name);
      rec.size = buf.length; rec.sha256 = sha;
      chunks[index] = rec; doneIdx.push(index);
      await prisma.$executeRawUnsafe(
        'UPDATE "FileShare" SET chunks=$1,"updatedAt"=NOW() WHERE "shortCode"=$2',
        JSON.stringify(chunks), repair.shareCode);
    }
    const reg = await chunkRepair.readRegistry(prisma);
    await chunkRepair.writeRegistry(prisma, chunkRepair.clearBad(reg, repair.shareCode, doneIdx));
    return doneIdx;
  }
  async function finishRepairTask(task, repair, doneIdx, req, chatId) {
    await taskStore.update(task.id, { status: 'done', progress: 100, shareCode: repair.shareCode,
      error: `补片完成：第 ${doneIdx.map(i => i + 1).join('、')} 片已回填，其余分片未重下` });
    releaseTask(task.id);
    await notifyDoneOnce(task,
      `✅ 补片完成：${task.name} 第 ${doneIdx.map(i => i + 1).join('、')} 片已补好\n▶️ 播放地址：${playUrl(repair.shareCode, req)}`,
      chatId).catch(() => {});
    setTimeout(() => scheduleQueue().catch(() => {}), 300);
  }

  // HTTP/FTP 直链流式：满 4MB 转存，断线按已转存偏移 Range 续传
  async function runHttpStream(task, req, chatId) {
    const handle = { stream: true, cancelled: false, destroy() { this.cancelled = true; if (this.abort) this.abort.abort(); if (this.child) this.child.kill(); } };
    running.set(task.id, handle);
    try {
      const resume = streamResume(task);
      let { chunks, uploaded } = resume;
      // 先探大小/文件名（HEAD 不行就靠 GET 响应头）
      let total = task.size || null;
      let fileName = task.name;
      if (/^https?:/i.test(task.link)) {
        try {
          const h = await fetch(fetchUrl(task.link), { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(20000) });
          const len = Number(h.headers.get('content-length')) || null;
          if (len) total = len;
          const cd = h.headers.get('content-disposition') || '';
          const m = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
          if (m) fileName = cleanShareName(safeDecode(m[1].trim()));
        } catch {}
      }
      if (total && overMax(total)) throw new Error(`文件 ${fmtMB(total)} 超过上限 ${MAX_LABEL}`);
      if (total && uploaded === 0 && !shouldStream(total) && hasBin('aria2c')) {
        // 探明是小文件：走原 aria2 路径，不回归
        running.delete(task.id);
        task.size = total; task.name = fileName;
        await taskStore.update(task.id, { size: total, name: fileName, mode: '' });
        return runAria2(task, req, chatId);
      }
      task.name = fileName; if (total) task.size = total;
      await taskStore.update(task.id, { mode: repairOf(task) ? 'repair' : 'stream', name: fileName, size: total,
        error: `边下边转存中：直链流式下载（线路：${dlLineName()}），满 4MB 转存电报${uploaded ? '，从已转存 ' + fmtMB(uploaded) + ' 续传' : ''}` });
      let uploader = new ChunkUploader(task, fileName, total, { chunks, uploaded });
      const repairHttp = repairOf(task);
      if (repairHttp) {
        const doneIdx = await applyRepairChunks(task, repairHttp, async i => {
          const start = i * CHUNK_BYTES;
          const expect = Math.min(CHUNK_BYTES, (total || 0) - start);
          const r = await fetch(fetchUrl(task.link), { redirect: 'follow',
            headers: { Range: `bytes=${start}-${start + expect - 1}` },
            signal: AbortSignal.timeout(180000) });
          if (r.status !== 206) throw new Error('源服务器不支持 Range，补不了片，已中止（不整文件重下）');
          return Buffer.from(await r.arrayBuffer());
        }, fileName, total);
        await finishRepairTask(task, repairHttp, doneIdx, req, chatId);
        return;
      }
      if (uploader.gapUnknown) {
        await taskStore.update(task.id, { error: '发现一整片分片记录丢失，正在定位缺口只补那一片（已转存分片不重传）…' });
        await repairGap(uploader, async i => {
          const start = i * CHUNK_BYTES;
          const r = await fetch(fetchUrl(task.link), { redirect: 'follow',
            headers: { Range: `bytes=${start}-${start + CHUNK_BYTES - 1}` },
            signal: AbortSignal.timeout(120000) });
          if (r.status !== 206) throw new Error('服务器不支持 Range，定位不了缺口，已中止避免生成损坏文件');
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length !== CHUNK_BYTES) throw new Error('补片段大小不对，已中止');
          return buf;
        });
      }
      let attempts = 0;
      let httpRequeue = false;
      const httpTracker = makeStallTracker(task, () => { try { handle.abort && handle.abort.abort(); } catch {} try { handle.child && handle.child.kill(); } catch {} }, { probe: true });
      let lastSpeedAt = Date.now(), lastSpeedBytes = uploader.received;
      const httpStallTimer = setInterval(() => {
        if (handle.cancelled) return;
        { const now = Date.now(), dt = (now - lastSpeedAt) / 1000;
          if (dt >= 2) { const kbps = Math.max(0, Math.round((uploader.received - lastSpeedBytes) / dt / 1024));
            taskStore.update(task.id, { speedKbs: kbps }).catch(() => {});
            lastSpeedAt = now; lastSpeedBytes = uploader.received; } }
        { const ht = httpTracker.tick(uploader.received);
          if (ht === 'requeue' || ht === 'rotate') {
          httpRequeue = ht;
          try { handle.abort && handle.abort.abort(); } catch {}
          try { handle.child && handle.child.kill(); } catch {}
          } }
      }, 2000);
      try {
      for (;;) {
        if (handle.cancelled) return; // cancelTask 已处理状态
        try {
          if (/^ftp:/i.test(task.link)) {
            await curlStream(task, uploader, handle);
          } else {
            const ac = new AbortController(); handle.abort = ac;
            const headers = uploader.uploaded > 0 ? { Range: `bytes=${uploader.uploaded}-` } : {};
            const r = await fetch(fetchUrl(task.link), { redirect: 'follow', headers, signal: ac.signal });
            if (r.status === 416 && total && uploader.uploaded >= total) break; // 已下完
            if (!r.ok) throw new Error('直链返回 ' + r.status + (r.status === 403 || r.status === 401 ? '（服务器要登录授权，这个地址下不了）' : ''));
            if (uploader.uploaded > 0 && r.status === 200) {
              // 服务器不支持 Range：已转存分片没法续，只能从头重下（旧分片留在电报会话不删）
              await taskStore.update(task.id, { error: '服务器不支持断点续传，从头重新边下边转存（之前转存的分片保留在电报会话）' });
              uploader = new ChunkUploader(task, fileName, total, null);
              await uploader.persist();
            }
            if (!total) {
              const len = Number(r.headers.get('content-length')) || null;
              if (len) { total = uploader.uploaded + (r.status === 206 ? len : len); if (r.status !== 206) total = len;
                uploader.fileSize = total; task.size = total;
                await taskStore.update(task.id, { size: total }); }
            }
            if (total && overMax(total)) throw new Error(`文件 ${fmtMB(total)} 超过上限 ${MAX_LABEL}`);
            const reader = r.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (handle.cancelled) { try { await reader.cancel(); } catch {} return; }
              await uploader.write(Buffer.from(value));
              if (overMax(uploader.received)) throw new Error(`文件超过上限 ${MAX_LABEL}`);
            }
          }
          break; // 流读完
        } catch (e) {
          if (handle.cancelled) return;
          if (httpRequeue) throw requeueErr();
          attempts++;
          if (attempts > 5 || /超过上限|要登录授权/.test(e.message)) throw e;
          console.error('直链流式断线重试', attempts, e.message);
          await taskStore.update(task.id, { error: `直链断线，第 ${attempts} 次从已转存 ${fmtMB(uploader.uploaded)} 处续传…` }).catch(() => {});
          // 未攒满一片的部分丢弃，按已转存偏移重下这一片
          uploader.parts = []; uploader.partsLen = 0; uploader.received = uploader.uploaded;
          await new Promise(r => setTimeout(r, 3000 * attempts));
        }
      }
      } finally { clearInterval(httpStallTimer); }
      if (handle.cancelled) return;
      if (total == null) total = uploader.received;
      uploader.fileSize = total;
      const row = await finishStreamFile(task, uploader, fileName, total, req);
      await doneStreamTask(task, [row], req, chatId);
    } catch (e) {
      if (e.requeue && !handle.cancelled) return requeueStalled(task, req, chatId, httpRequeue === 'rotate' ? '找源1分钟没找到源，已换下一个排队任务' : '直链强行重试 2 分钟仍无进度');
      if (!handle.cancelled) failTask(task, e.message, chatId);
    } finally { if (running.get(task.id) === handle) running.delete(task.id); }
  }
  // FTP 直链流式：curl 输出管道，-r 按已转存偏移续传
  function curlStream(task, uploader, handle) {
    return new Promise((resolve, reject) => {
      const args = ['-L', '--fail', '--silent', '--show-error', '--connect-timeout', '30'];
      if (uploader.uploaded > 0) args.push('-r', `${uploader.uploaded}-`);
      args.push(task.link);
      const child = spawn(binPath('curl') || 'curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      handle.child = child;
      let errTail = '';
      let chain = Promise.resolve();
      child.stdout.on('data', d => { chain = chain.then(() => uploader.write(d)); });
      child.stderr.on('data', d => { errTail = (errTail + d).slice(-500); });
      child.on('error', reject);
      child.on('exit', async code => {
        try { await chain; } catch (e) { return reject(e); }
        if (code === 0 || handle.cancelled) resolve();
        else reject(new Error('FTP 下载失败（curl 退出码 ' + code + '）：' + errTail.trim().slice(0, 150)));
      });
    });
  }

  // 磁力/种子流式：WebTorrent 顺序下载 + 内存分片存储淘汰 + 限速，逐文件转存
  async function runBtStream(task, req, chatId) {
    let client = null; let torrentRef = null;
    // 共享 client 不能 destroy（会清 DHT 路由表），只 remove 本任务 torrent
    const destroyClient = () => {
      const t = torrentRef; torrentRef = null; handle.client = null;
      if (t && !t.destroyed) { try { t.destroy(); } catch {} }
    };
    const handle = { stream: true, cancelled: false,
      destroy() { this.cancelled = true; destroyClient(); } };
    running.set(task.id, handle);
    try {
      let WebTorrent;
      try { WebTorrent = require('webtorrent'); }
      catch (e) { throw new Error('边下边转存引擎（webtorrent）没装上：' + e.message); }
      const resume = streamResume(task);
      const st = resume.state || {};
      st.fileIndex = st.fileIndex || 0;
      st.doneCodes = st.doneCodes || [];
      const trackers = btTrackersFor(WORKER_ID);
      client = await ensureBtClient(WebTorrent); // 共享 client+已 listening：DHT 不清零、announce port 有效
      handle.client = client;
      let input = sanitizeMagnetForWorker(task.link, WORKER_ID);
      if (task.kind === 'torrent')
        input = sanitizeTorrentBuffer(Buffer.from(task.link.replace(/^torrent-file:/, ''), 'base64'), WORKER_ID);
      else if (st.torrentB64)
        // aria2 已拿到的元数据，不用再找源拿；内嵌 announce 先清洗（死/UDP tracker）
        input = sanitizeTorrentBuffer(Buffer.from(st.torrentB64, 'base64'), WORKER_ID);
      const torrent = client.add(input, { announce: trackers, strategy: 'sequential', store: EvictStore, storeOpts: { taskId: task.id }, storeCacheSlots: 0,
        getAnnounceOpts: () => btAnnounceOpts(task, () => torrentRef) });
      torrentRef = torrent;
      // 找源诊断进 health：announce 发没发、tracker 报什么错、DHT 节点数，
      // 不再只能猜 peers=0 是 tracker 死、UDP 挡还是 peer 连不上。
      handle.btDiag = { infoHash8: String(torrent.infoHash || '').slice(0, 8),
        port: client.torrentPort || 0,
        announces: 0, noPeers: 0, wires: 0, warnings: [] };
      torrent.on('trackerAnnounce', () => { handle.btDiag.announces++; });
      torrent.on('noPeers', src => { handle.btDiag.noPeers++; handle.btDiag.lastNoPeers = src; });
      torrent.on('warning', e => {
        const m = String(e && e.message || e).slice(0, 120);
        if (!handle.btDiag.warnings.includes(m))
          handle.btDiag.warnings = [...handle.btDiag.warnings.slice(-4), m];
      });
      // 上一轮/上一条线找到的 peer 直接连，不等 tracker/DHT 重新发现
      // （60 秒轮换后引擎全新建，DHT 路由表和 peer 列表全丢、从头找源，
      // 冷门种子每轮都差一点就被换走，永远链接中——2026-12-22 实测）。
      if (Array.isArray(st.peers)) for (const p of st.peers.slice(0, 50))
        try { torrent.addPeer(p); } catch {}
      const rememberPeers = () => {
        try {
          const peers = [...new Set((torrent.wires || [])
            .map(w => w.remoteAddress && w.remotePort ? w.remoteAddress + ':' + w.remotePort : null)
            .filter(Boolean))].slice(0, 50);
          if (peers.length && JSON.stringify(peers) !== JSON.stringify(st.peers || [])) {
            st.peers = peers;
            saveStreamState(task, st).catch(() => {});
          }
        } catch {}
      };
      torrent.on('wire', () => { if (handle.btDiag) handle.btDiag.wires++; rememberPeers(); });
      const getStore = () => EvictStore.byTask.get(task.id) || null;
      await taskStore.update(task.id, { mode: repairOf(task) ? 'repair' : 'stream',
        error: '找源/获取文件信息中：大文件走边下边转存，拿到文件大小后顺序下载、满 4MB 转存电报（无入站端口，冷门文件找源可能很久）' });
      // 找源/下载状态常显：源数、已下、已转存每 15 秒写备注，别让用户只看到“链接中”。
      // 之前只在没拿到元数据时写备注，带 .torrent 元数据重启的任务永远不更新源数（2026-12-16 实测）。
      let lastProgressAt = Date.now(); let lastDownloaded = 0; let noteTick = 0;
      handle.btRequeue = false;
      const btTracker = makeStallTracker(task, () => {
        // 强行重试：断开 choke 住我们且零下载的 wire（pause/resume 不断
        // 连接、换不了源，纯摆设），重新 announce 拉新 peer，重置选择
        try { for (const w of [...(torrent.wires || [])])
          if (w.peerChoking && !w.downloaded) { try { w.destroy(); } catch {} } } catch {}
        try { torrent.discovery && torrent.discovery.tracker
          && torrent.discovery.tracker.update({ numwant: 200,
            left: btAnnounceOpts(task, () => torrentRef).left }); } catch {}
        try { torrent.discovery && torrent.discovery._dhtAnnounce
          && torrent.discovery._dhtAnnounce(); } catch {}
        handle.selReset = true;
        try { if (Math.round(process.memoryUsage().rss / 1048576) < 650) client.throttleDownload(-1); } catch {}
      }, { probe: true, minRateKBs: 16 });
      const noteTimer = setInterval(() => {
        if (handle.cancelled) return;
        const dl = torrent.downloaded || 0;
        if (dl > lastDownloaded) { lastDownloaded = dl; lastProgressAt = Date.now(); }
        { const btTick = btTracker.tick(dl, dl > 0 || (!!torrent.metadata && (torrent.numPeers || 0) > 0)); if (btTick === 'requeue' || btTick === 'rotate') handle.btRequeue = btTick; }
        // 独立内存刹车（每 5 秒）：读片可能堵在分片转存电报上，刹车不能只靠读片循环。
        // store 超上限就淘汰读指针窗口外的片并清 bitfield（以后重下），撤选+限速停新请求。
        const st = getStore();
        const rssMB = Math.round(process.memoryUsage().rss / 1048576);
        state.rssMB = rssMB;
        if (rssMB > 800) { try { client.throttleDownload(256 * 1024); } catch {} } // 真实RSS刹车，不空名额
        if (st && st.bytes > STREAM_STORE_CAP && torrent.metadata) {
          const rp = handle.readPiece ?? 0;
          const evicted = st.evictOutside(rp,
            Math.min(handle.endPiece ?? rp, rp + (handle.windowPieces || 8) - 1));
          if (evicted.length) {
            try {
              const Piece = require('torrent-piece');
              for (const i of evicted) {
                torrent.bitfield.set(i, false);
                torrent.pieces[i] = new Piece(i === torrent.pieces.length - 1 ? torrent.lastPieceLength : torrent.pieceLength);
                torrent._reservations[i] = [];
              }
              console.log('流式刹车淘汰窗口外分片', evicted.length, '片，storeMB=', Math.round(st.bytes / 1048576));
            } catch (e) { console.error('刹车淘汰失败:', e.message); }
          }
          if (Array.isArray(torrent._selections)) torrent._selections = [];
          handle.selReset = true;
          /* 不用 client 全局限速：共享 client 一条线满全线被限 256KB/s（2026-12-22） */
        } else if (st && st.bytes < STREAM_STORE_LOW && rssMB < 650) {
          try { if (Math.round(process.memoryUsage().rss / 1048576) < 650) client.throttleDownload(-1); } catch {}
        }
        ++noteTick; // 备注/速度 5 秒写一次（总速度实时对账），刹车同频
        // 找源期主动 re-announce（2026-12-22）：torrent-discovery 默认 15 分钟
        // 才 announce 一次，tracker 回的 interval 更长（opentrackr 实测
        // interval 3516 秒）；peers 少/没速度时每 20 秒手动 update 一次
        // （numwant 200 多要 peer）+ DHT 再 announce，不干等下一轮。
        // 发现的 peer（不止已连 wire）也落库，换线直接 addPeer 不从头找。
        if (!handle.discoveryHooked && torrent.discovery) {
          handle.discoveryHooked = true;
          try { torrent.discovery.on('peer', p => {
            if (!st || typeof p !== 'string' || !/:\d+$/.test(p)) return; // st 未初始化时 peer 先到，别空指针打断找源
            const cur = Array.isArray(st.peers) ? st.peers : [];
            if (!cur.includes(p)) { st.peers = [...cur, p].slice(-50);
              saveStreamState(task, st).catch(() => {}); }
          }); } catch {}
        }
        if (noteTick % 4 === 0 && (torrent.numPeers || 0) < 10
            && (torrent.downloadSpeed || 0) < 16 * 1024) {
          try { torrent.discovery && torrent.discovery.tracker
            && torrent.discovery.tracker.update({ numwant: 200,
              left: btAnnounceOpts(task, () => torrentRef).left }); } catch {}
          try { torrent.discovery && torrent.discovery._dhtAnnounce
            && torrent.discovery._dhtAnnounce(); } catch {}
          if (handle.btDiag) handle.btDiag.reannounces = (handle.btDiag.reannounces || 0) + 1;
        }
        const peers = torrent.numPeers || 0;
        state.streamPeers = (client.torrents || []).reduce((a,t)=>a+(t.numPeers||0),0); state.streamDownloadedMB = Math.round(dl / 1048576);
        state.streamSpeedKBs = Math.round((client.torrents || []).reduce((a,t)=>a+(t.downloadSpeed||0),0) / 1024);
        if (handle.btDiag) { handle.btDiag.peers = peers; handle.btDiag.dhtNodes = client.dht && client.dht.nodes ? client.dht.nodes.count() : null;
          // choke 诊断：连上不供数到底是被 choke 还是没请求，一眼看清
          const ws = torrent.wires || [];
          handle.btDiag.choked = ws.filter(w => w.peerChoking).length;
          handle.btDiag.unchoked = ws.filter(w => !w.peerChoking).length;
          handle.btDiag.reqs = ws.reduce((a, w) => a + (w.requests ? w.requests.length : 0), 0);
          handle.btDiag.upKBs = Math.round((torrent.uploadSpeed || 0) / 1024); }
        const speed = fmtMB(torrent.downloadSpeed || 0) + '/s';
        const note = btTracker.probing
          ? `找源中 ${btTracker.probeElapsedS()}/60秒：已连接 ${peers} 个源，还没开始下文件；满1分钟没找到就换下一个排队任务`
          : `边下边转存中：已连接 ${peers} 个源，速度 ${speed}，已下 ${fmtMB(dl)}${task.size ? ' / 共 ' + fmtMB(task.size) : ''}，已转存 ${fmtMB(task.uploadedBytes || 0)}（${task.chunkCount || 0} 片）`;
        taskStore.update(task.id, { error: note, speedKbs: Math.round((torrent.downloadSpeed || 0) / 1024) }).catch(() => {});
      }, 5000);
      handle.noteTimer = noteTimer;
      try {
        await new Promise((resolve, reject) => {
          const stall = setInterval(() => {
            if (handle.cancelled) { clearInterval(stall); reject(new Error('已取消')); }
            else if (handle.btRequeue) {
              clearInterval(stall);
              reject(requeueErr());
            }
            else if (!st.torrentB64 && task.kind === 'magnet-bt' && hasBin('aria2c')
              && Date.now() - lastProgressAt > 30 * 1000 && !(torrent.downloaded > 0)) {
              // 有 wire 但拿不到元数据（peer choke/只连不给）也切 aria2，
              // 原来只认 peers=0，这类任务干等 60 秒轮换永远循环。
              st.wtNoPeersAt = Date.now(); saveStreamState(task, st).catch(() => {});
              // WebTorrent 30 秒一个源都连不上/拿不到元数据：切 aria2 拿元数据
              // （它有持久化 DHT 路由表+peer exchange），拿到后带着 .torrent
              // 切回边下边转存，不会循环。原来写 180 秒，但找源 60 秒轮换先触发，
              // 这条兜底永远轮不到（死代码，2026-12-22 排查确认）。
              clearInterval(stall);
              const err = new Error('__WT_METADATA_FALLBACK__');
              err.fallbackAria2 = true;
              reject(err);
            }
          }, 5000);
          // 带 .torrent 元数据启动时 metadata 可能在注册监听前就已发出，漏听会永远等下去：
          // 下载在后台囤片、读片/转存永不开始、约 30 分钟 OOM 重启循环（2026-12-16 根因）
          if (torrent.metadata) { clearInterval(stall); resolve(); }
          else torrent.on('metadata', () => { clearInterval(stall); resolve(); });
          torrent.on('error', e => { clearInterval(stall); reject(new Error('磁力下载出错：' + e.message)); });
        });
      } catch (e) { clearInterval(noteTimer); throw e; }
      if (handle.cancelled) { clearInterval(noteTimer); return; }
      // 元数据落库：下一轮/换线直接带 .torrent 启动，不再重新找源拿元数据
      // （原来只有 aria2 路径存 torrentB64，WebTorrent 拿到的不存）。
      if (!st.torrentB64 && torrent.torrentFile && torrent.torrentFile.length < 2 * 1024 * 1024) {
        st.torrentB64 = Buffer.from(torrent.torrentFile).toString('base64');
        saveStreamState(task, st).catch(() => {});
      }
      rememberPeers();
      const store = getStore();
      // 内存分片硬上限：超了直接暂停种子等转存排空（只限速 128K 仍会慢慢囤满，约 30 分钟 OOM 重启，2026-12-16 实测 RSS 每分钟涨约 30MB）
      let pausedForStore = false;
      if (store) store.onBytes = bytes => {
        // torrent.pause() 只挡新连接、已有 peer 照下（实测 store 仍涨到 59MB），必须用限速刹车
        if (bytes > STREAM_STORE_CAP && !pausedForStore) { pausedForStore = true; /* 不用 client 全局限速：共享 client 一条线满全线被限 256KB/s（2026-12-22） */ }
        else if (bytes < STREAM_STORE_LOW && pausedForStore) { pausedForStore = false; try { if (Math.round(process.memoryUsage().rss / 1048576) < 650) client.throttleDownload(-1); } catch {} }
      };
      // 取消整种选择：默认全选会把读指针后面的片也下下来囤内存；下面按窗口逐段选
      try { torrent.deselect(0, torrent.pieces.length - 1, false); } catch {}
      if (Array.isArray(torrent._selections))
        torrent._selections = torrent._selections.filter(s => s.priority);
      if (store && store.onBytes) store.onBytes(store.bytes);
      state.streamStage='metadata-ok';
      const total = torrent.length;
      if (overMax(total)) throw new Error(`文件 ${fmtMB(total)} 超过上限 ${MAX_LABEL}`);
      task.size = total;
      if (task.name === 'magnet-download' && torrent.name) task.name = cleanShareName(torrent.name);
      await taskStore.update(task.id, { size: total, name: task.name });
      if (!repairOf(task) && st.fileIndex === 0 && !resume.uploaded && hasBin('aria2c')
        && (!shouldStream(total) || aria2KeepDownloadOf(task, total))) {
        // 探明大小且磁盘装得下：切 aria2 下完（WT 窗口选片被 choke 不供数）
        task.mode = '';
        await taskStore.update(task.id, { mode: '', error: '' });
        destroyClient();
        if (running.get(task.id) === handle) running.delete(task.id);
        return runAria2(task, req, chatId);
      }
      const files = torrent.files.filter(f => f.length > 0);
      if (!files.length) throw new Error('种子里没有可下载的文件');
      const skipped = torrent.files.length - files.length;
      if (files.length > 1)
        await taskStore.update(task.id, { error: `多文件种子共 ${files.length} 个文件，逐个边下边转存${skipped ? `（跳过 ${skipped} 个空文件）` : ''}` });
      const repairBt = repairOf(task);
      if (repairBt) {
        const file = chunkRepair.pickRepairFile(files, repairBt);
        if (!file) throw new Error('补片源里找不到坏片对应文件（按文件名/大小匹配失败），已中止防补错片');
        const fileName = cleanShareName(path.basename(file.path || file.name));
        const doneIdx = await applyRepairChunks(task, repairBt, async i => {
          const start = i * CHUNK_BYTES;
          const end = Math.min(start + CHUNK_BYTES, file.length);
          const fromP = Math.floor((file.offset + start) / torrent.pieceLength);
          const toP = Math.floor((file.offset + end - 1) / torrent.pieceLength);
          handle.readPiece = fromP; handle.endPiece = toP; handle.windowPieces = toP - fromP + 1;
          try { torrent.select(fromP, toP, true); torrent.critical(fromP, Math.min(toP, fromP + 2)); } catch {}
          const parts = []; let waitStart = Date.now();
          for (let piece = fromP; piece <= toP; piece++) {
            while (!torrent.bitfield || !torrent.bitfield.get(piece)) {
              if (handle.cancelled) throw new Error('已取消');
              if (Date.now() - waitStart > 30 * 60 * 1000)
                throw new Error('补片找源超时：坏片段 30 分钟没下到，可重试');
              await new Promise(r => setTimeout(r, 1000));
            }
            waitStart = Date.now();
            const buf = await new Promise((resolve, reject) =>
              torrent.store.get(piece, {}, (err, b) => err ? reject(err) : resolve(b)));
            const pieceStartInFile = piece * torrent.pieceLength - file.offset;
            parts.push(buf.subarray(Math.max(0, start - pieceStartInFile),
              Math.min(buf.length, end - pieceStartInFile)));
          }
          try { torrent.deselect(fromP, toP, true); } catch {}
          return Buffer.concat(parts);
        }, fileName, file.length);
        clearInterval(noteTimer);
        await finishRepairTask(task, repairBt, doneIdx, req, chatId);
        destroyClient();
        return;
      }
      const rows = [];
      state.streamStage='files-'+files.length+'-fi'+st.fileIndex;
      for (let fi = st.fileIndex; fi < files.length; fi++) {
        if (handle.cancelled) return;
        const file = files[fi];
        const fileName = cleanShareName(path.basename(file.path || file.name));
        const isResumeFile = fi === st.fileIndex && resume.uploaded > 0;
        const uploader = new ChunkUploader(task, fileName, file.length,
          isResumeFile ? { chunks: resume.chunks, uploaded: resume.uploaded } : null);
        if (!isResumeFile) {
          await taskStore.update(task.id, { uploadedBytes: 0, chunkCount: 0, chunksJson: '[]' });
        }
        let lastNote = 0;
        uploader.onProgress = up => {
          if (Date.now() - lastNote < 10000) return;
          lastNote = Date.now();
          taskStore.update(task.id, { error:
            `边下边转存中：${fileName} 已转存 ${fmtMB(up.uploaded)}（${up.chunks.length} 片）/ 共 ${fmtMB(file.length)}，已连接 ${torrent.numPeers || 0} 个源，速度 ${fmtMB(torrent.downloadSpeed || 0)}/s` }).catch(() => {});
        };
        await saveStreamState(task, st);
        if (uploader.gapUnknown) {
          await taskStore.update(task.id, { error: '发现一整片分片记录丢失，正在定位缺口只补那一片（已转存分片不重传）…' });
          await repairGap(uploader, async i => {
            // 只选这一段的 piece 下载比对哈希，读完淘汰，不囤内存
            const start = i * CHUNK_BYTES;
            const end = Math.min(start + CHUNK_BYTES, file.length);
            const fromP = Math.floor((file.offset + start) / torrent.pieceLength);
            const toP = Math.floor((file.offset + end - 1) / torrent.pieceLength);
            handle.readPiece = fromP; handle.endPiece = toP; handle.windowPieces = toP - fromP + 1;
            try { torrent.select(fromP, toP, true); torrent.critical(fromP, Math.min(toP, fromP + 2)); } catch {}
            const parts = [];
            let waitStart = Date.now();
            for (let piece = fromP; piece <= toP; piece++) {
              while (!torrent.bitfield || !torrent.bitfield.get(piece)) {
                if (handle.cancelled) throw new Error('已取消');
                if (Date.now() - waitStart > 10 * 60 * 1000)
                  throw new Error('补片找源超时：缺失段 10 分钟没下到，可以点重试再试');
                if (store && store.bytes > STREAM_STORE_CAP)
                  store.evictOutside(fromP, toP);
                await new Promise(r => setTimeout(r, 1000));
              }
              waitStart = Date.now();
              const buf = await new Promise((resolve, reject) =>
                torrent.store.get(piece, {}, (err, b) => err ? reject(err) : resolve(b)));
              const pieceStartInFile = piece * torrent.pieceLength - file.offset;
              const from = Math.max(0, start - pieceStartInFile);
              const to = Math.min(buf.length, end - pieceStartInFile);
              parts.push(buf.subarray(from, to));
            }
            try { torrent.deselect(fromP, toP, true); } catch {}
            if (store) store.evictBefore(toP + 1);
            const out = Buffer.concat(parts);
            if (out.length !== end - start) throw new Error('补片段大小不对，已中止');
            return out;
          });
        }
        // 窗口选片顺序读：只选读指针前方约 12MB 的 piece。
        // file.createReadStream 会整文件高优先全选，冷门种子前面片没源、后面片先下完，
        // 全囤在内存分片存储里，RSS 约每分钟涨 30MB、半小时 OOM 重启、找源从头来（2026-12-16 实测）。
        // 断点续传：从已转存偏移 uploader.uploaded 开始读，已转存分片不重下；
        // 已下但未攒满 4MB 转存的部分重启后会重下这一小段（最多约一个窗口）。
        const pieceLen = torrent.pieceLength;
        const startPiece = Math.floor((file.offset + uploader.uploaded) / pieceLen);
        const endPiece = Math.floor((file.offset + file.length - 1) / pieceLen);
        const windowPieces = Math.max(2, Math.ceil(STREAM_WINDOW_BYTES / pieceLen));
        let selFrom = -1, selTo = -1;
        const selectWindow = cur => {
          const from = Math.min(cur, endPiece);
          const to = Math.min(endPiece, from + windowPieces - 1);
          if (from === selFrom && to === selTo) return;
          if (selFrom >= 0) { try { torrent.deselect(selFrom, selTo, true); } catch {} }
          try { torrent.select(from, to, true); } catch {}
          try { torrent.critical(from, Math.min(endPiece, from + 2)); } catch {}
          selFrom = from; selTo = to;
        };
        let pos = uploader.uploaded; // 文件内偏移
        handle.endPiece = endPiece; handle.windowPieces = windowPieces; state.streamStage='reading'; state.streamPieceLen=pieceLen;
        while (pos < file.length) {
          if (handle.cancelled) return;
          const piece = Math.floor((file.offset + pos) / pieceLen);
          handle.readPiece = piece;
          if (handle.selReset) { handle.selReset = false; selFrom = -1; selTo = -1; }
          // 硬刹车：内存分片超上限就撤掉窗口选择，不再请求新片，等转存排空再选回来。
          // pause/throttle 实测都挡不住已有 peer 继续下（store 涨到 70MB+），撤选才停新请求。
          if (store && store.bytes > STREAM_STORE_CAP && !(torrent.bitfield && torrent.bitfield.get(piece))) {
            // 当前片还没下到、后面片囤满了：淘汰窗口外的片并清 bitfield/piece 状态，
            // 以后读到那里再重下；不然 store 排不空、当前片又没人请求，死锁。
            const evicted = store.evictOutside(piece, Math.min(endPiece, piece + windowPieces - 1));
            if (evicted.length) {
              try {
                const Piece = require('torrent-piece');
                for (const i of evicted) {
                  torrent.bitfield.set(i, false);
                  torrent.pieces[i] = new Piece(i === torrent.pieces.length - 1 ? torrent.lastPieceLength : pieceLen);
                  torrent._reservations[i] = [];
                }
                console.log('流式淘汰窗口外分片', evicted.length, '片，storeMB=', Math.round(store.bytes / 1048576));
              } catch (e) { console.error('淘汰分片重置失败:', e.message); }
            }
            if (selFrom >= 0) { try { torrent.deselect(selFrom, selTo, true); } catch {} selFrom = -1; selTo = -1; }
            if (Array.isArray(torrent._selections)) torrent._selections = [];
            /* 不用 client 全局限速：共享 client 一条线满全线被限 256KB/s（2026-12-22） */
            await new Promise(r => setTimeout(r, 2000));
            continue;
          }
          if (store && store.bytes < STREAM_STORE_LOW) { try { if (Math.round(process.memoryUsage().rss / 1048576) < 650) client.throttleDownload(-1); } catch {} }
          selectWindow(piece);
          if (!torrent.bitfield || !torrent.bitfield.get(piece)) {
            if (handle.btRequeue) throw requeueErr();
            await new Promise(r => setTimeout(r, 1000));
            continue;
          }
          const buf = await new Promise((resolve, reject) =>
            torrent.store.get(piece, {}, (err, b) => err ? reject(err) : resolve(b)));
          const pieceStartInFile = piece * pieceLen - file.offset;
          const from = Math.max(0, pos - pieceStartInFile);
          const to = Math.min(buf.length, file.length - pieceStartInFile);
          if (to > from) {
            await uploader.write(buf.subarray(from, to));
            pos += to - from;
          } else pos = pieceStartInFile + buf.length;
          // 读过的片保留约 8MB 上传缓存再淘汰：全淘汰=没片上传，
          // peer tit-for-tat choke 我们，连上也不供数（2026-12-22 根因）
          if (store) store.evictBefore(piece - Math.max(1, Math.ceil(8 * 1024 * 1024 / pieceLen)));
        }
        if (selFrom >= 0) { try { torrent.deselect(selFrom, selTo, true); } catch {} }
        if (handle.cancelled) return;
        const row = await finishStreamFile(task, uploader, fileName, file.length, req);
        rows.push(row);
        st.doneCodes.push(row.shortCode);
        st.fileIndex = fi + 1;
        resume.uploaded = 0; resume.chunks = [];
        await saveStreamState(task, st);
        await taskStore.update(task.id, { uploadedBytes: 0, chunkCount: 0, chunksJson: '[]',
          shareCode: st.doneCodes[0] });
      }
      // 全部文件完成（重启续传时 rows 可能为空，分享码在 st.doneCodes 里）
      if (!rows.length && st.doneCodes.length) {
        await taskStore.update(task.id, { status: 'done', progress: 100, shareCode: st.doneCodes[0], error: '' });
        releaseTask(task.id);
        await notifyDoneOnce(task, `✅ 离线下载完成：${task.name}（${fmtSize(task.size)}）\n▶️ 播放地址：${playUrl(st.doneCodes[0], req)}\n⬇️ 下载地址：${downloadUrl(st.doneCodes[0], req)}\n🔗 分享页：${shareUrl(st.doneCodes[0], req)}`, chatId);
        fs.rmSync(path.join(INCOMING, task.id), { recursive: true, force: true });
      } else {
        await doneStreamTask(task, rows, req, chatId);
      }
    } catch (e) {
      if (e.requeue && !handle.cancelled) {
        destroyClient();
        if (running.get(task.id) === handle) running.delete(task.id);
        return requeueStalled(task, req, chatId, handle.btRequeue === 'rotate' ? '找源1分钟没找到源，已换下一个排队任务（已转存分片保留）' : '强行重试 2 分钟仍无进度，已转存分片保留续传');
      }
      if (e.fallbackAria2 && !handle.cancelled) {
        destroyClient();
        task.mode = '';
        await taskStore.update(task.id, { mode: '',
          error: '找源慢，换 aria2 先拿文件信息，拿到后自动边下边转存…' }).catch(() => {});
        if (running.get(task.id) === handle) running.delete(task.id);
        return runAria2(task, req, chatId);
      }
      if (!handle.cancelled) failTask(task, e.message, chatId);
    } finally {
      if (handle.noteTimer) clearInterval(handle.noteTimer);
      destroyClient();
      if (running.get(task.id) === handle) running.delete(task.id);
    }
  }
  function startStream(task, req, chatId) {
    if ([...activeStreamTasks].filter(id => id !== task.id).length >= MAX_STREAM_CONCURRENT) {
      // 流式名额满（与每线cap一致：华盛顿1/新加坡2/VPS2）：回队列等，任务不删
      task.mode = 'stream';
      pendingCtx.set(task.id, { req, chatId });
      activeTasks.delete(task.id);
      taskStore.update(task.id, { status: 'queued', mode: 'stream',
        error: '排队中：等当前边下边转存任务完成后再开始' }).catch(() => {});
      setTimeout(() => scheduleQueue().catch(() => {}), 500);
      return;
    }
    task.mode = 'stream';
    activeStreamTasks.add(task.id); // aria2 中途切流式也占流式名额
    const p = task.kind === 'http' ? runHttpStream(task, req, chatId) : runBtStream(task, req, chatId);
    p.catch(e => failTask(task, e.message, chatId));
  }

  // ---------- aria2 / fetch（磁力、直链） ----------
  // 退出码13「文件已经存在」自动处理：残留完整文件直接当下载完成转存；
  // 残留不完整/大小不明就把冲突文件改名保留（不删），重试一次重新下。
  // 已转存电报的分片不在本地目录，绝不触碰。
  function recoverAria2Exit13(task, dir) {
    const files = [];
    const walk = d => { try {
      fs.readdirSync(d, { withFileTypes: true }).forEach(e => {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (!e.name.endsWith('.aria2') && e.name !== 'task.torrent'
          && !e.name.includes('.residual-') && fs.statSync(p).size > 0)
          files.push({ path: p, name: e.name, size: fs.statSync(p).size });
      });
    } catch {} };
    walk(dir);
    const total = files.reduce((a, f) => a + f.size, 0);
    if (task.size && total >= task.size && files.length)
      return { action: 'complete', files: files.map(({ path: p, name }) => ({ path: p, name })) };
    let moved = 0;
    for (const f of files) {
      try { fs.renameSync(f.path, f.path + '.residual-' + Date.now()); moved++; } catch {}
    }
    // 控制文件也改名保留，避免 aria2 拿旧控制文件对新文件
    try {
      for (const n of fs.readdirSync(dir))
        if (n.endsWith('.aria2')) fs.renameSync(path.join(dir, n), path.join(dir, n + '.residual-' + Date.now()));
    } catch {}
    return { action: moved ? 'retry' : 'fail', moved };
  }
  function runAria2(task, req, chatId, opts = {}) {
    const dir = path.join(INCOMING, task.id);
    fs.mkdirSync(dir, { recursive: true });
    // 已知是大文件：直接边下边转存，不占卷（WT 刚连不上 peer 的除外，防死循环）
    if (streamable(task.kind) && shouldStream(task.size) && !aria2KeepDownloadOf(task, task.size, dir))
      return startStream(task, req, chatId);
    // 已知大小（种子/重试/直链 xl）先预检，空间不够直接失败，不启动 aria2 白下
    if (task.size) {
      const preErr = spaceError(task.size, dirDiskBytes(dir));
      if (preErr) {
        cleanupImpossiblePartial(task, dir);
        failTask(task, '下载失败：服务器磁盘空间不足。' + preErr, chatId, 0);
        return;
      }
    }
    let input = sanitizeMagnetForWorker(task.link, WORKER_ID);
    if (task.kind === 'torrent') { // 种子文件存 base64 在 link 里，重启也能恢复
      input = path.join(dir, 'task.torrent');
      fs.writeFileSync(input, sanitizeTorrentBuffer(
        Buffer.from(task.link.replace(/^torrent-file:/, ''), 'base64'), WORKER_ID));
    }
    const args = ['--dir=' + dir, '--seed-time=0', '--max-connection-per-server=8', '--split=8',
      // allow-overwrite+continue：残留文件无 .aria2 控制文件时续传/校验，
      // 不再退出码13「文件已经存在」白失败（2026-12-20 VPS 三集实测）
      '--min-split-size=1M', '--continue=true', '--allow-overwrite=true',
      '--auto-file-renaming=false', '--follow-torrent=true',
      // 不预分配：aria2 默认 prealloc 会先把整个文件占满 1GB 持久卷，文件稍大就退出码 9 磁盘不足
      '--file-allocation=none', '--disk-cache=8M', '--bt-save-metadata=true',
      '--summary-interval=2', '--console-log-level=notice', '--bt-stop-timeout=0', '--max-download-limit=0']; // summary 2 秒同测试线：速度/源数刷新快，找源判定不滞后
    if (task.kind === 'magnet-bt' || task.kind === 'torrent') {
      // 裸磁力（只有 xt、没 tr/dn）只能靠 DHT 找源，无入站端口时很慢：
      // 补公共 tracker + DHT 入口 + 持久化 DHT 路由表，提高找到源的概率
      const trackers = btTrackersFor(WORKER_ID).join(',');
      fs.mkdirSync(DIR, { recursive: true });
      args.push('--bt-tracker=' + trackers,
        '--bt-exclude-tracker=' + aria2ExcludeTrackersFor(WORKER_ID),
        // aria2 独立口 6883/6884（同测试线），不与 WT 6881/6882 撞口
        '--listen-port=' + ARIA2_PORT, '--dht-listen-port=' + (ARIA2_PORT + 1),
        '--enable-dht=true', '--enable-dht6=true', '--enable-peer-exchange=true',
        '--dht-entry-point=router.bittorrent.com:6881',
        '--dht-entry-point=dht.transmissionbt.com:6881',
        '--dht-entry-point=router.utorrent.com:6881',
        '--dht-entry-point=dht.aelitis.com:6881',
        '--dht-entry-point=router.bitcomet.com:6881',
        // 不用共享 dht.dat：同线 3 个 aria2 并发写同一文件互锁/写坏（测试线单任务无此文件照样找源）
        // bt-request-peer-speed-limit：整体速度低于 100K 时 aria2 主动扩 peer
        // 数找源（原来 0=关，慢速涓流就守着几个 peer 不扩，2026-12-22）
        // bt-tracker-interval：tracker 回 interval 动辄几千秒，120 秒刷新 peer 表
        '--bt-max-peers=400', '--bt-request-peer-speed-limit=500K', '--bt-tracker-interval=120', // peer上限400找更多供数（2027-01-01速度上不去）
        // 复用上轮存的 .torrent 元数据，轮换/重启不再重新找源拿元数据
        '--bt-load-saved-metadata=true',
        // 上传给足换 unchoke（tit-for-tat）：限太低 peer 不供数
        '--max-overall-upload-limit=5M', // 上传给足换unchoke
        '--bt-require-crypto=false', '--bt-min-crypto-level=plain',
        '--peer-id-prefix=-qB4550-', '--peer-agent=qBittorrent/4.5.5',
        '--bt-tracker-connect-timeout=10', '--bt-tracker-timeout=10');
      taskStore.update(task.id, { progress: 0,
        error: '找源/获取文件信息中：还没开始下文件，拿到文件大小先查空间够不够' }).catch(() => {});
    }
    if (task.kind === 'http' && /^https?:/i.test(input)) input = fetchUrl(input); // 直链经所选下载线路取源
    args.push(input);
    if (task.kind === 'http') args.splice(args.length - 1, 0, '--out=' + task.name.replace(/[\\/]/g, '_'));
    const child = spawn(binPath('aria2c') || 'aria2c', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    running.set(task.id, child);
    // 拿到种子信息就回写真实文件名/大小；文件比可用空间大立刻停，别下满磁盘才失败。
    // 检查要密（1 秒 + 每批输出）：aria2 拿到元数据后几秒内就能把盘写满/退出
    let spaceFailMsg = '';
    let stallFailMsg = '';
    let forceRestarting = false;
    const ariaStartedAt = Date.now();
    let lastAdvanceAt = Date.now(); let lastDlBytes = 0; let lastPeers = 0;
    const ariaTracker = makeStallTracker(task, () => {
      // 强行重试：杀掉 aria2 重启引擎重连源/换 peer（续传已下部分）
      forceRestarting = true;
      clearInterval(metaTimer);
      try { child.kill('SIGTERM'); } catch {}
    }, { forceStartedAt: opts.forceStartedAt || 0,
      probe: !opts.forceStartedAt }); // 全协议找源60秒（直链链接中也算）
    let switchingToStream = false;
    let tail = '';
    const aria2KeepDownload = size => aria2KeepDownloadOf(task, size, dir);
    const checkSpace = () => {
      if (spaceFailMsg || stallFailMsg || switchingToStream) return true;
      // 找源满60秒没字节立即换任务；已下文件后无进度45秒强重试、满2分钟换任务
      { const ariaTick = ariaTracker.tick(lastDlBytes, lastPeers > 0); // 已连上源=找到源（同看门狗3分钟宽限口径），别满60秒轮换清 peers；续传旧字节不算
        if (ariaTick === 'rotate') stallFailMsg = '__ROTATE_PROBE__';
        else if (ariaTick === 'requeue') stallFailMsg = '__REQUEUE_STALLED__';
        if (stallFailMsg) { clearInterval(metaTimer); try { child.kill('SIGTERM'); } catch {} return true; } }
      if (false) {
        stallFailMsg = '__REQUEUE_STALLED__';
        clearInterval(metaTimer);
        try { child.kill('SIGTERM'); } catch {}
        return true;
      }
      if (forceRestarting) return true;
      const meta = readMetadata(task, dir);
      const size = (meta && meta.size) || task.size;
      if (size && streamable(task.kind) && shouldStream(size) && !aria2KeepDownload(size)) {
        // 拿到元数据发现是大文件：停 aria2，改边下边转存（已下部分丢弃，流式从头顺序下）
        switchingToStream = true;
        task.size = size;
        clearInterval(metaTimer);
        taskStore.update(task.id, { size, mode: 'stream',
          error: `文件 ${fmtMB(size)} 比较大，改边下边转存：顺序下载、满 4MB 转存电报，不占满服务器空间` }).catch(() => {});
        try { child.kill('SIGTERM'); } catch {}
        return true;
      }
      if (size) {
        const err = spaceError(size, dirDiskBytes(dir));
        if (err) {
          spaceFailMsg = '下载失败：服务器磁盘空间不足。' + err;
          clearInterval(metaTimer);
          try { child.kill('SIGTERM'); } catch {}
          return true;
        }
      }
      return false;
    };
    const metaTimer = setInterval(checkSpace, 5000); // 主控低频：目录递归扫描 5 秒一次足够防爆盘
    console.log('离线任务启动 aria2', task.kind, task.hash || '', task.name);
    child.on('error', e => { // spawn 失败没人接会把整个面板进程打崩（页面闪退）
      clearInterval(metaTimer);
      running.delete(task.id);
      console.error('aria2 启动失败', task.id, e.message);
      failTask(task, 'aria2 引擎启动失败：' + e.message, chatId);
    });
    let lastNote = 0;
    let lastCheck = 0;
    child.stdout.on('data', d => {
      tail = (tail + d).slice(-4000);
      if (Date.now() - lastCheck > 1000) { lastCheck = Date.now(); if (checkSpace()) return; }
      const sum = parseAria2Summary(tail);
      if (sum.peers != null) lastPeers = sum.peers;
      const filePhase = isFilePhase(task, sum);
      if (filePhase && sum.downloadedBytes != null && sum.downloadedBytes > lastDlBytes) {
        lastDlBytes = sum.downloadedBytes; lastAdvanceAt = Date.now();
      }
      // 只有文件阶段的百分比才是文件进度；元数据阶段进度保持 0 并标注阶段
      if (filePhase && sum.pct != null)
        taskStore.update(task.id, { progress: Math.min(99, sum.pct),
          speedKbs: Math.round(parseSpeedKBs(sum.speed || '0B')) }).catch(() => {});
      // 直链总量从汇总行得知时也查空间（提交时不知道大小）；大文件切边下边转存
      if (!task.size && sum.totalBytes && isFilePhase(task, sum)) {
        if (streamable(task.kind) && shouldStream(sum.totalBytes) && !aria2KeepDownload(sum.totalBytes)) {
          if (!switchingToStream) {
            switchingToStream = true;
            task.size = sum.totalBytes;
            clearInterval(metaTimer);
            taskStore.update(task.id, { size: task.size, mode: 'stream',
              error: `文件 ${fmtMB(task.size)} 比较大，改边下边转存：顺序下载、满 4MB 转存电报，不占满服务器空间` }).catch(() => {});
            try { child.kill('SIGTERM'); } catch {}
          }
          return;
        }
        const err = spaceError(sum.totalBytes, dirDiskBytes(dir));
        if (err && !spaceFailMsg) {
          spaceFailMsg = '下载失败：服务器磁盘空间不足。' + err;
          clearInterval(metaTimer);
          try { child.kill('SIGTERM'); } catch {}
          return;
        }
      }
      // 找源阶段也要有动静：每 15 秒把连接数/速度写进任务备注，别让用户以为没反应
      if (Date.now() - lastNote > 3000 && (sum.peers != null || sum.metadata)) {
        lastNote = Date.now();
        const peers = sum.peers ?? '0';
        const speed = sum.speed || '0B';
        const note = filePhase && sum.pct > 0
          ? `文件下载中：已下 ${Math.round(sum.pct)}%，连接 ${peers} 个源，速度 ${speed}/s`
          : ariaTracker.probing
            ? `找源中 ${ariaTracker.probeElapsedS()}/60秒：已连接 ${peers} 个源，还没开始下文件；满1分钟没找到就换下一个排队任务`
            : `找源/获取文件信息中：已连接 ${peers} 个源，还没开始下文件`;
        taskStore.update(task.id, { error: note, speedKbs: Math.round(parseSpeedKBs(speed)) }).catch(() => {});
      }
    });
    child.stderr.on('data', d => { tail = (tail + d).slice(-4000); });
    child.on('exit', async code => {
      clearInterval(metaTimer);
      running.delete(task.id);
      if (forceRestarting) {
        // 强行重试的引擎重启：带着 2 分钟窗口继续，仍无进度就换任务
        return runAria2(task, req, chatId, { forceStartedAt: Date.now() });
      }
      readMetadata(task, dir); // 失败也要把真实文件名/大小记下来，任务列表才看得懂
      if (switchingToStream) {
        // aria2 拿到的 .torrent 元数据交给 WebTorrent，免得它再找源拿元数据（无入站端口时很慢）
        try {
          const tf = fs.readdirSync(dir).find(n => n.endsWith('.torrent') && n !== 'task.torrent');
          if (tf) {
            const buf = fs.readFileSync(path.join(dir, tf));
            if (buf.length < 2 * 1024 * 1024) {
              const st = parseJsonSafe(task.streamState, {});
              st.torrentB64 = buf.toString('base64');
              await saveStreamState(task, st);
            }
          }
        } catch {}
        // 清掉 aria2 已下的部分文件（流式从头顺序下），保留任务记录和已转存状态
        fs.rmSync(dir, { recursive: true, force: true });
        return startStream(task, req, chatId);
      }
      try {
        if (stallFailMsg === '__ROTATE_PROBE__') return requeueStalled(task, req, chatId, '找源1分钟没找到源，已换下一个排队任务');
        if (stallFailMsg === '__REQUEUE_STALLED__') return requeueStalled(task, req, chatId, 'aria2 强行重试 2 分钟仍无进度');
        if (stallFailMsg) throw new Error(stallFailMsg);
        if (spaceFailMsg) throw new Error(spaceFailMsg);
        if (code === 13 && !opts.recovered13) {
          // 文件已经存在：完整残留直接转存，不完整改名保留后自动重试一次
          const rec = recoverAria2Exit13(task, dir);
          console.log('aria2 退出码13自动处理', task.name, rec.action);
          if (rec.action === 'retry') {
            await taskStore.update(task.id, { progress: 0,
              error: '发现残留文件，已改名保留并自动重新下载（已转存分片不受影响）' }).catch(() => {});
            return runAria2(task, req, chatId, { ...opts, recovered13: true });
          }
          if (rec.action !== 'complete') throw new Error(aria2ErrorZh(code, task, dir, tail));
          const row13 = await finishTask(task, rec.files, req);
          await notifyDoneOnce(task, `✅ 离线下载完成：${row13.fileName}（${fmtSize(row13.sizeBytes)}）\n▶️ 播放地址：${playUrl(row13.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(row13.shortCode, req)}\n🔗 分享页：${shareUrl(row13.shortCode, req)}`, chatId);
          fs.rmSync(dir, { recursive: true, force: true });
          return;
        }
        if (code !== 0) {
          console.error('aria2 退出', code, task.kind, tail.slice(-300));
          throw new Error(aria2ErrorZh(code, task, dir, tail));
        }
        const files = [];
        const walk = d => fs.readdirSync(d, { withFileTypes: true }).forEach(e => {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          // 排除 aria2 控制文件和磁力元数据 .torrent（bt-save-metadata 存的），别把种子文件当下载成果转存
          else if (!e.name.endsWith('.aria2') && e.name !== 'task.torrent'
            && !((task.kind === 'magnet-bt' || task.kind === 'torrent') && e.name.endsWith('.torrent') && e.name !== task.name)
            && fs.statSync(p).size > 0) files.push({ path: p, name: e.name });
        });
        walk(dir);
        if (!files.length) throw new Error('下载完了但没找到文件');
        const total = files.reduce((a, f) => a + fs.statSync(f.path).size, 0);
        if (overMax(total)) throw new Error('文件超过上限 ' + MAX_LABEL);
        const row = await finishTask(task, files, req);
        await notifyDoneOnce(task, `✅ 离线下载完成：${row.fileName}（${fmtSize(row.sizeBytes)}）\n▶️ 播放地址：${playUrl(row.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}`, chatId);
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        // 空间失败：进度按实际已占字节算（元数据阶段≈0），别停在误导的 99%；
        // 文件比整个卷大时清残留部分文件，把空间还出来
        const isSpace = /磁盘空间不足|下不下/.test(e.message);
        let progress;
        if (isSpace) {
          progress = task.size ? Math.min(99, Math.round(dirDiskBytes(dir) / task.size * 100)) : 0;
          if (cleanupImpossiblePartial(task, dir)) progress = 0;
        }
        failTask(task, e.message, chatId, progress);
      }
    });
  }
  async function runFetch(task, req, chatId) {
    // 没有 aria2 时 http 直链兜底
    const dir = path.join(INCOMING, task.id);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, task.name.replace(/[\\/]/g, '_'));
    let fetchRequeue = false, fetchTimer = null;
    try {
      const ac = new AbortController();
      let gotBytes = 0;
      const fetchTracker = makeStallTracker(task, () => ac.abort(), { probe: true });
      fetchTimer = setInterval(() => {
        const ft = fetchTracker.tick(gotBytes);
        if (ft === 'requeue' || ft === 'rotate') { fetchRequeue = ft; ac.abort(); }
      }, 5000);
      let r;
      try { r = await fetch(fetchUrl(task.link), { redirect: 'follow', signal: ac.signal }); }
      catch (e) { clearInterval(fetchTimer); if (fetchRequeue) return requeueStalled(task, req, chatId, fetchRequeue === 'rotate' ? '找源1分钟没找到源，已换下一个排队任务' : '直链强行重试 2 分钟仍无进度'); throw e; }
      if (!r.ok) throw new Error('直链返回 ' + r.status);
      const total = Number(r.headers.get('content-length')) || task.size || 0;
      if (overMax(total)) throw new Error('文件超过上限 ' + MAX_LABEL);
      const sErr = spaceError(total);
      if (sErr) throw new Error('下载失败：服务器磁盘空间不足。' + sErr);
      const ws = fs.createWriteStream(dest);
      let got = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length; gotBytes = got;
        if (overMax(got)) { ws.destroy(); throw new Error('文件超过上限 ' + MAX_LABEL); }
        if (!ws.write(Buffer.from(value))) await new Promise(r2 => ws.once('drain', r2));
        if (total) taskStore.update(task.id, { progress: Math.min(99, Math.round(got / total * 100)) }).catch(() => {});
      }
      await new Promise(r2 => ws.end(r2));
      clearInterval(fetchTimer);
      const row = await finishTask(task, [{ path: dest, name: task.name }], req);
      await notifyDoneOnce(task, `✅ 离线下载完成：${row.fileName}\n▶️ 播放地址：${playUrl(row.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}`, chatId);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if (fetchTimer) clearInterval(fetchTimer);
      if (fetchRequeue) return requeueStalled(task, req, chatId, fetchRequeue === 'rotate' ? '找源1分钟没找到源，已换下一个排队任务' : '直链强行重试 2 分钟仍无进度');
      failTask(task, e.message, chatId);
    }
  }


  // ---------- 全球视频网站解析下载（yt-dlp，只公开无 DRM） ----------
  // 引擎优先官方独立版 yt-dlp_linux（约 39MB，带 curl_cffi 浏览器指纹，
  // TikTok/IG/X 常需要；zipapp 版没有 impersonate 会被判机器人/不支持）。
  // 独立版下不来/跑不了再退 zipapp+python3。存持久卷，重启不重下。
  // 不传账号/登录 cookies，DRM/付费/私密/直播明确拒绝。
  const YTDLP_PATH = path.join(DATA_DIR, 'yt-dlp');
  const YTDLP_BIN = path.join(DATA_DIR, 'yt-dlp_linux');
  const YTDLP_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
  const YTDLP_BIN_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';
  let ytdlpInstalling = null;
  let ytdlpBinOk = null; // 独立版是否能跑（null 未测）
  function ytdlpCmd() {
    if (fs.existsSync(YTDLP_BIN) && ytdlpBinOk !== false)
      return { bin: YTDLP_BIN, prefix: [], impersonate: true };
    if (hasBin('yt-dlp')) return { bin: binPath('yt-dlp'), prefix: [], impersonate: false };
    if (fs.existsSync(YTDLP_PATH) && hasBin('python3'))
      return { bin: binPath('python3'), prefix: [YTDLP_PATH], impersonate: false };
    return null;
  }
  const runCheck = (bin, args) => new Promise(resolve => {
    execFile(bin, args, { timeout: 30000 }, (err, stdout) =>
      resolve(!err && String(stdout || '').trim().length > 0));
  });
  async function ensureYtDlp() {
    if (ytdlpInstalling) return ytdlpInstalling;
    ytdlpInstalling = (async () => {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      // 独立版缺失或超过 14 天：(重)下载最新版（站点反爬变得快，旧引擎最容易全挂）
      let needBin = !fs.existsSync(YTDLP_BIN) && !hasBin('yt-dlp'); // 系统已装 yt-dlp 就用系统的
      if (!needBin && fs.existsSync(YTDLP_BIN)) {
        try { needBin = Date.now() - fs.statSync(YTDLP_BIN).mtimeMs > 14 * 864e5; } catch { needBin = true; }
      }
      if (needBin) {
        console.log('下载 yt-dlp 独立版解析引擎…');
        const tmp = YTDLP_BIN + '.tmp';
        if (await fetchToFile(YTDLP_BIN_URL, tmp, 300000)) {
          try { fs.chmodSync(tmp, 0o755); } catch {}
          if (await runCheck(tmp, ['--version'])) {
            fs.renameSync(tmp, YTDLP_BIN); ytdlpBinOk = true;
          } else { fs.rmSync(tmp, { force: true }); ytdlpBinOk = false; }
        } else fs.rmSync(tmp, { force: true });
      }
      if (fs.existsSync(YTDLP_BIN) && ytdlpBinOk === null)
        ytdlpBinOk = await runCheck(YTDLP_BIN, ['--version']);
      let cmd = ytdlpCmd();
      if (cmd) { console.log('yt-dlp 就绪' + (cmd.impersonate ? '（独立版，带浏览器指纹）' : '')); return cmd; }
      // 退路：zipapp + python3
      if (!hasBin('python3')) {
        console.log('安装 python3（yt-dlp 运行需要）…');
        await new Promise(r => execFile(binPath('bash') || 'bash', ['-c',
          'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3 && apt-get clean && rm -rf /var/lib/apt/lists/*'],
          { timeout: 600000 }, () => r()));
      }
      if (!fs.existsSync(YTDLP_PATH)) {
        console.log('下载 yt-dlp 解析引擎…');
        const tmp = YTDLP_PATH + '.tmp';
        if (await fetchToFile(YTDLP_URL, tmp, 120000)) {
          fs.renameSync(tmp, YTDLP_PATH);
          try { fs.chmodSync(YTDLP_PATH, 0o755); } catch {}
        } else fs.rmSync(tmp, { force: true });
      }
      cmd = ytdlpCmd();
      if (!cmd) throw new Error('视频解析引擎安装失败（yt-dlp 没装上），稍后重试');
      console.log('yt-dlp 就绪');
      return cmd;
    })().finally(() => { ytdlpInstalling = null; });
    return ytdlpInstalling;
  }
  // 短链还原：vm/vt.tiktok.com、b23.tv、t.co 等跟跳转拿到完整播放页地址。
  // 短链在机房 IP 下常被跳到首页（yt-dlp 报 Unsupported URL），先还原再解析。
  async function resolveShortLink(url) {
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { return url; }
    if (!/^(vm|vt)\.tiktok\.com$|^b23\.tv$|^t\.co$|^dai\.ly$|^fb\.watch$/.test(host)) return url;
    let cur = url;
    for (let i = 0; i < 5; i++) {
      try {
        const r = await fetch(cur, { redirect: 'manual', signal: AbortSignal.timeout(15000),
          headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' } });
        const loc = r.headers.get('location');
        try { await r.body?.cancel(); } catch {}
        if (!loc) break;
        cur = new URL(loc, cur).toString();
        if (/tiktok\.com\/@[^/]+\/video\/\d+/.test(cur) || /bilibili\.com\/video\//.test(cur)) break;
      } catch { break; }
    }
    // 跳到首页 = 短链被站点拦了，还原失败就用原地址让解析报错说清
    try {
      const u = new URL(cur);
      if ((u.hostname.endsWith('tiktok.com') && (u.pathname === '/' || u.pathname === ''))) return url;
    } catch {}
    return cur;
  }
  // 西瓜/抖音匿名会话：现取分享页 Set-Cookie（无登录信息）写 Netscape 文件给 yt-dlp。
  // 海外 IP 下分享页 item_list 为空（is_oversea），那是地区限制，明确报出来不硬绕。
  async function anonCookieFile(url, dir) {
    const share = videoSite.normalizeVideoUrl(url);
    const r = await fetch(share, { signal: AbortSignal.timeout(20000),
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' } });
    const text = await r.text().catch(() => '');
    if (/"is_oversea":1/.test(text) && /"item_list":\[\]/.test(text))
      throw new Error('西瓜/抖音对海外服务器不给公开数据（海外 IP 返回空数据），不是你的账号问题。当前服务器在华盛顿，这类国内站公开视频也解析不了；换 B站/YouTube/TikTok 等地址，或用直链/磁力');
    const cookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    if (!cookies.length) return null;
    const lines = ['# Netscape HTTP Cookie File'];
    for (const c of cookies) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      for (const dom of ['.iesdouyin.com', '.douyin.com', '.ixigua.com'])
        lines.push([dom, 'TRUE', '/', 'TRUE', '1893456000', name, value].join('\t'));
    }
    if (lines.length < 2) return null;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'anon-cookies.txt');
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
    return file;
  }
  const ffmpegPath = () => {
    const local = path.join(DATA_DIR, 'ffmpeg', 'ffmpeg');
    if (fs.existsSync(local)) return local;
    return hasBin('ffmpeg') ? 'ffmpeg' : null;
  };
  // 跑 yt-dlp 并收集输出；onLine 逐行回调（进度），stdout 可流式消费（边下边转存）
  function spawnYtDlp(cmd, args, { timeoutMs = 0, onLine = null, onStdout = null } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd.bin, [...cmd.prefix, ...args],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let out = '', err = '', lineBuf = '', settled = false;
      const timer = timeoutMs ? setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      }, timeoutMs) : null;
      child.stdout.on('data', d => {
        if (onStdout) { onStdout(d); return; }
        if (out.length < 32 * 1024 * 1024) out += d;
      });
      child.stderr.on('data', d => {
        err += d; if (err.length > 200000) err = err.slice(-100000);
        if (onLine) {
          lineBuf += d;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop();
          for (const l of lines) if (l.trim()) onLine(l.trim());
        }
      });
      child.on('error', e => { if (!settled) { settled = true; if (timer) clearTimeout(timer); reject(e); } });
      child.on('close', code => {
        if (settled) return; settled = true; if (timer) clearTimeout(timer);
        resolve({ code, out, err, child });
      });
      // 供暂停/取消杀整个进程组（含合并用的 ffmpeg 子进程）
      resolve.child = child;
      spawnYtDlp.lastChild = child;
    });
  }
  async function runVideo(task, req, chatId, opts = {}) {
    const dir = path.join(INCOMING, task.id);
    const handle = { stream: true, child: null,
      destroy() { if (this.child) { try { process.kill(-this.child.pid, 'SIGKILL'); } catch { try { this.child.kill('SIGKILL'); } catch {} } } },
      kill() { this.destroy(); } };
    running.set(task.id, handle);
    let videoForceRestart = false, videoRequeue = false;
    const videoTracker = makeStallTracker(task, () => { videoForceRestart = true; handle.destroy(); },
      { forceStartedAt: opts.forceStartedAt || 0, probe: !opts.forceStartedAt });
    const videoTimer = setInterval(() => {
      const vt = videoTracker.tick(dirDiskBytes(dir));
      if (vt === 'requeue' || vt === 'rotate') { videoRequeue = vt; handle.destroy(); }
    }, 5000);
    try {
      await taskStore.update(task.id, { status: 'downloading',
        error: '来源 ' + videoSite.sourceOf(task.link).icon + ' ' + videoSite.sourceOf(task.link).label + ' · 解析中（只公开、无 DRM、无需登录）…' }).catch(() => {});
      const cmd = await ensureYtDlp();
      // 1) 先解析元数据把关：DRM/付费/私密/需登录/直播直接拒绝，不硬下。
      // 机房 IP 常被站点当机器人（YouTube/TikTok 实测只有 X/IG 能过）：
      // 依次换公开策略重试（node JS 运行时、YouTube 公开客户端、浏览器指纹、
      // 西瓜/抖音匿名会话），哪种探通下载就用哪种；硬拒绝不重试。
      const resolved = await resolveShortLink(task.link);
      const attempts = videoSite.probeAttempts(resolved, { impersonate: !!cmd.impersonate,
        lineProxy: deps.getLineProxy ? deps.getLineProxy() : null });
      let meta = null, win = null, lastErr = '';
      for (const att of attempts) {
        const extra = [...att.extra];
        if (att.extra.includes('--proxy') && cmd.impersonate) extra.push('--impersonate', 'chrome');
        if (att.anonCookie) {
          const cookieFile = await anonCookieFile(att.url, dir); // 海外空数据在这里明确抛
          if (cookieFile) extra.push('--cookies', cookieFile);
        }
        await taskStore.update(task.id, { status: 'downloading',
          error: '来源 ' + videoSite.sourceOf(task.link).icon + ' ' + videoSite.sourceOf(task.link).label +
            ' · 解析中（' + att.label + '，只公开、无 DRM、无需登录）…' }).catch(() => {});
        const probePromise = spawnYtDlp(cmd,
          ['-J', '--skip-download', '-f', videoSite.formatSelector({ hasFfmpeg: !!ffmpegPath() }),
            ...videoSite.baseArgs(att.url, { nodePath: process.execPath, extra })], { timeoutMs: 120000 });
        handle.child = spawnYtDlp.lastChild;
        const probe = await probePromise;
        if (probe.code === 0) {
          try { meta = JSON.parse(probe.out); } catch { meta = null; }
          if (meta) { win = { url: att.url, extra }; break; }
          lastErr = '视频网站解析结果读不懂，换单个视频地址再试';
          continue;
        }
        lastErr = videoSite.mapYtDlpError(probe.err);
        if (!videoSite.isRetryableProbeError(probe.err)) throw new Error(lastErr);
      }
      if (!meta || !win) throw new Error(lastErr || '视频解析失败，稍后重试');
      if (meta && meta._type === 'playlist' && Array.isArray(meta.entries) && meta.entries[0])
        meta = meta.entries[0];
      videoSite.assertPublicMeta(meta);
      const estSize = videoSite.estimateSize(meta);
      let fileName = cleanShareName(videoSite.videoFileName(meta));
      task.name = fileName; if (estSize) task.size = estSize;
      await taskStore.update(task.id, { name: fileName, size: estSize || task.size || null,
        error: `来源 ${videoSite.sourceOf(task.link).icon} ${videoSite.sourceOf(task.link).label} · 解析成功：${meta.title || fileName}${meta.duration ? '（' + Math.round(meta.duration / 60) + ' 分钟）' : ''}，开始下载（优选 HD ≤1080p）…` }).catch(() => {});
      fs.mkdirSync(dir, { recursive: true });
      const ff = ffmpegPath();
      const diskAvail = (diskInfo(DATA_DIR) || {}).freeBytes || 0;
      // 2) 大到卷上放不下：单文件格式边下边转存电报，不占卷（画质为单文件最高）
      if (estSize && estSize > diskAvail - RESERVE_BYTES) {
        await taskStore.update(task.id, { mode: 'stream',
          error: `文件约 ${fmtMB(estSize)}，卷上放不下，边下边转存电报（单文件最高画质）…` }).catch(() => {});
        const resume = streamResume(task);
        // 流式续传对不上（换格式字节流不同）：已有分片就从头重下会拼坏，直接明确失败等用户删任务重发
        if (resume.uploaded > 0)
          throw new Error('这个大视频上次边下边转存中断过，字节流没法续传。删掉这个任务重新发地址从头下');
        const uploader = new ChunkUploader(task, fileName, null, { chunks: [], uploaded: 0 });
        let writeChain = Promise.resolve(), writeErr = null;
        const dlPromise = spawnYtDlp(cmd,
          ['-f', videoSite.formatSelector({ single: true }), '--newline',
            '--progress-template', 'download:%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
            '-o', '-', ...videoSite.baseArgs(win.url, { nodePath: process.execPath, extra: win.extra })],
          { onStdout: d => { writeChain = writeChain.then(() => uploader.write(d)).catch(e => { writeErr = e; }); },
            onLine: l => { const pr = videoSite.parseProgressLine(l);
              if (pr) taskStore.update(task.id, { progress: pr.percent,
                speedKbs: Math.round(parseSpeedKBs(pr.speed)),
                error: `边下边转存中：${pr.percent}%${pr.speed ? ' · ' + pr.speed : ''}${pr.eta ? ' · 剩余 ' + pr.eta : ''}，已转存 ${fmtMB(uploader.uploaded)}` }).catch(() => {}); } });
        handle.child = spawnYtDlp.lastChild;
        const dl = await dlPromise;
        await writeChain;
        if (writeErr) throw writeErr;
        if (dl.code !== 0) throw new Error(videoSite.mapYtDlpError(dl.err));
        if (!uploader.uploaded && !uploader.partsLen) throw new Error('视频下载下来是空的，站点可能拦了服务器，稍后重试');
        const row = await finishStreamFile(task, uploader, fileName, null, req);
        task.size = uploader.uploaded;
        await taskStore.update(task.id, { size: uploader.uploaded }).catch(() => {});
        await doneStreamTask(task, [row], req, chatId);
        return;
      }
      // 3) 常规：下到卷上（音视频合并 mp4），完成分片转存电报
      const outTpl = path.join(dir, '%(title).120B.%(ext)s');
      const args = ['-f', videoSite.formatSelector({ hasFfmpeg: !!ff }),
        '--merge-output-format', 'mp4', '--continue', '--newline',
        '--progress-template', 'download:%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
        '-o', outTpl];
      if (ff) args.push('--ffmpeg-location', ff);
      args.push(...videoSite.baseArgs(win.url, { nodePath: process.execPath, extra: win.extra }));
      let lastNoteAt = 0;
      const dlPromise = spawnYtDlp(cmd, args, {
        onLine: l => {
          const pr = videoSite.parseProgressLine(l);
          if (!pr) return;
          const now = Date.now();
          if (now - lastNoteAt < 3000 && pr.percent < 99) return;
          lastNoteAt = now;
          taskStore.update(task.id, { progress: pr.percent, speedKbs: Math.round(parseSpeedKBs(pr.speed)),
            error: `来源 ${videoSite.sourceOf(task.link).icon} ${videoSite.sourceOf(task.link).label} · 下载中：${pr.percent}%${pr.speed ? ' · ' + pr.speed : ''}${pr.eta ? ' · 剩余 ' + pr.eta : ''}` }).catch(() => {});
        } });
      handle.child = spawnYtDlp.lastChild;
      const dl = await dlPromise;
      if (dl.code !== 0) throw new Error(videoSite.mapYtDlpError(dl.err));
      // 找成品文件（排除 .part/.ytdl 等中间文件），取最大那个
      const files = fs.readdirSync(dir)
        .filter(n => !/\.(part|ytdl|temp|tmp)$/i.test(n) && !n.endsWith('.part-Frag1'))
        .map(n => { const f = path.join(dir, n); try { return { path: f, name: n, size: fs.statSync(f).size }; } catch { return null; } })
        .filter(f => f && f.size > 0)
        .sort((a, b) => b.size - a.size);
      if (!files.length) throw new Error('视频下载完成但没找到成品文件，站点可能改了格式，稍后重试');
      const file = files[0];
      const finalName = cleanShareName(file.name);
      task.name = finalName; task.size = file.size;
      await taskStore.update(task.id, { name: finalName, size: file.size }).catch(() => {});
      const row = await finishTask(task, [{ path: file.path, name: finalName }], req);
      await notifyDoneOnce(task, `✅ 离线下载完成：${row.fileName}（${fmtSize(row.sizeBytes)}）\n🎬 来源：${videoSite.sourceOf(task.link).icon} ${videoSite.sourceOf(task.link).label}\n▶️ 播放地址：${playUrl(row.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}`, chatId);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      const cur = await taskStore.get(task.id).catch(() => null);
      if (cur && ['paused', 'cancelled'].includes(cur.status)) { releaseTask(task.id); return; }
      if (videoRequeue) return requeueStalled(task, req, chatId, videoRequeue === 'rotate' ? '找源1分钟没找到源，已换下一个排队任务' : '视频解析强行重试 2 分钟仍无进度');
      if (videoForceRestart && !opts.forceStartedAt)
        return runVideo(task, req, chatId, { forceStartedAt: Date.now() });
      failTask(task, e.message, chatId);
    } finally {
      clearInterval(videoTimer);
      if (running.get(task.id) === handle) running.delete(task.id);
    }
  }

  // ---------- 排队调度：最多 MAX_CONCURRENT 个同时下载 ----------
  // 是否走边下边转存（流式同时只跑 1 个，防两个 WebTorrent 把内存挤爆）
  // 未知大小的磁力先走 aria2 拿元数据，不占流式名额：否则 0 源卡在找源阶段
  // 会堵住后面所有大文件排队（2026-12-17 实测 downloading1/queued2 全停）。
  // 真正切流式时 startStream 再占名额，名额满则回队列等。
  const isStreamTask = t => t.kind === 'video' || (streamable(t.kind) && (t.mode === 'stream' || shouldStream(t.size)));
  // 重流式名额只卡 WebTorrent/视频解析（吃内存）；电驴是 njMule 单进程+前缀转存，程序不大，
  // 新加坡第二线可两个电驴任务同时进行（总并发仍 2、超5GB仍独占，1GB 内存防 OOM）。
  const isHeavyStreamTask = t => t.kind !== 'ed2k' && isStreamTask(t);
  // 超5GB不再独占空名额（2026-12-20截图纠正三线必须同时5条）：边下边转存+
  // 分片淘汰+RSS刹车保护内存，大文件也按每线cap排队领取。
  const BIG_BYTES = 5 * 1024 * 1024 * 1024;
  const isBigTask = t => Number(t && t.size) > BIG_BYTES;
  let scheduling = false;
  let scheduleAgain = false; // 调度中又有任务释放名额：本轮结束立刻再调度，不等45秒看门狗空名额
  let scheduleGen = 0;
  let bulkPausing = false; // 一键全部暂停期间禁止出队，免得停一个顶上一个
  let lastScheduleFingerprint = '';
  let lastFullScheduleAt = 0;
  async function scheduleFingerprint() {
    const prisma = getPrisma();
    if (!prisma) return null;
    const rows = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) FILTER (WHERE status='queued')::int AS q,
              COUNT(*) FILTER (WHERE status='paused')::int AS p,
              COALESCE(MAX(updated_at) FILTER (WHERE status IN ('queued','paused','failed')), 'epoch'::timestamptz) AS mx
       FROM offline_tasks`).catch(() => null);
    return rows && rows[0] ? `${rows[0].q}:${rows[0].p}:${new Date(rows[0].mx).getTime()}` : null;
  }
  async function scheduleQueue(opts = {}) {
    if (MAX_CONCURRENT <= 0) {
      // panel 主控 cap0 不领下载/不偷活，但要协调再平衡：存量排队溢出到闲线。
      // rebalance 自带 30 秒节流；panel 定时调度 2 分钟一轮，低频不抢流量。
      const snapshot = await taskStore.listByStatuses(
        ['queued', 'downloading', 'uploading', 'paused'], 400).catch(() => []); // 排队已182，200窗口快满，扩到400防排队挤不进调度/再平衡
      await rebalanceQueuedAssignments(snapshot).catch(() => {});
      return;
    }
    // 账本流量优化：定时调度先查一行指纹，队列没变且刚全量调度过就跳过，
    // 不再三线每 45 秒/空名额每 5 秒反复拉任务列表。事件触发（入队/释放）强制。
    if (!opts.force) {
      const fp = await scheduleFingerprint().catch(() => null);
      const maxSkipMs = activeTasks.size < MAX_CONCURRENT ? 15000 : 120000;
      if (fp && fp === lastScheduleFingerprint && Date.now() - lastFullScheduleAt < maxSkipMs) return;
      if (fp) lastScheduleFingerprint = fp;
    }
    if (bulkPausing) return;
    // 调度防卡死：上一轮超 90 秒没结束（账本慢/网络挂）就强制接管，
    // 免得 scheduling 标志永远 true、整条线不再领活看着偷懒（2026-12-19 华盛顿实测）
    if (scheduling && Date.now() - (state.lastScheduleAt || 0) < 90000) { scheduleAgain = true; return; }
    const gen = ++scheduleGen;
    scheduling = true;
    state.lastScheduleAt = Date.now();
    lastFullScheduleAt = Date.now();
    try {
      await promoteDueAutoRetries().catch(() => {}); // 出错满2分钟的优先重试先入队
      await promotePausedTasks().catch(() => {}); // 全部暂停自动入队（含手动暂停）
      await dedupeDoneDuplicates(); // 出队前先剔除与已完成同地址的排队任务，别让它开始下
      // 清幽灵占位：本机 active 里账本已终态/已回队列的任务释放名额，
      // 免得 active 虚高看着在干活、实际引擎早停了还堵着排队任务（2026-12-19 实测）
      // 本轮只拉一份轻量快照（queued/downloading/uploading/paused + 重复候选），
      // 幽灵清理/再平衡/领取/排队备注全复用，不再一轮调度拉 4-6 次 list(200)。
      const snapshot = await taskStore.listByStatuses(
        ['queued', 'downloading', 'uploading', 'paused'], 400).catch(() => []); // 排队已182，200窗口快满，扩到400防排队挤不进调度/再平衡
      for (const t of await taskStore.listDuplicateCandidates(200).catch(() => []))
        if (!snapshot.some(x => x.id === t.id)) snapshot.push(t);
      const dropFromSnapshot = id => {
        const i = snapshot.findIndex(x => x.id === id);
        if (i >= 0) snapshot.splice(i, 1);
      };
      {
        const all = snapshot;
        // 排队重复立马剔除（cap 满也剔，不等名额轮到它）
        await dedupeQueuedDuplicates(all).catch(() => {});
        for (const id of [...activeTasks]) {
          const cur = all.find(t => t.id === id);
          if (!cur || ['done', 'failed', 'paused', 'cancelled'].includes(cur.status)
            || (cur.status === 'queued' && cur.workerId !== WORKER_ID)) {
            await stopTask(cur || activeTaskInfo.get(id) || { id }).catch(() => {});
            activeStreamTasks.delete(id); activeTaskInfo.delete(id); activeTasks.delete(id);
            console.log('调度清理幽灵占位', id, cur ? cur.status : 'gone', 'active=' + activeTasks.size);
          }
        }
      }
      // 已堆一条线的排队任务尽快再平衡到闲线（华盛顿协调，30 秒节流）
      await rebalanceQueuedAssignments(snapshot).catch(() => {});
      // 刷新旧金山心跳认知（偷活保护用），30 秒节流
      if (WORKER_ID !== UK_SFO && Date.now() - ukSfoLastSeenAt > 30000
        && snapshot.some(t => t.status === 'queued' && t.assignedWorker === UK_SFO)) {
        const ukRow = await workerFresh(UK_SFO).catch(() => null);
        if (ukRow) { ukSfoCappedKnown = String(ukRow.mode || '').includes('traffic-capped');
          if (!ukSfoCappedKnown) ukSfoLastSeenAt = Date.now(); }
        else if (Array.isArray(deps.workerIds) && deps.workerIds.includes(UK_SFO) && !ukSfoCappedKnown) ukSfoLastSeenAt = Date.now();
      }
      // 刷新 vps-film 心跳认知（偷活保护用），30 秒节流
      if (WORKER_ID !== VPS_FILM && Date.now() - vpsFilmLastSeenAt > 30000
        && snapshot.some(t => t.status === 'queued' && t.assignedWorker === VPS_FILM)) {
        if (await workerFresh(VPS_FILM).catch(() => null)) vpsFilmLastSeenAt = Date.now();
        else if (Array.isArray(deps.workerIds) && deps.workerIds.includes(VPS_FILM)) vpsFilmLastSeenAt = Date.now();
      }
      const attemptedClaim = new Set(); // 本轮领不到的行不再重试，防租约/账本异常时死循环
      await ukSfoCapWatchdog().catch(() => {}); // 到余量线先暂停在下的，再谈领活
      const trafficCappedHere = WORKER_ID === UK_SFO && ukSfoTrafficState().capped;
      if (trafficCappedHere) console.log('旧金山线今日流量已达停领线（4GB），不再领新任务，排队让给其他线');
      // 白色抢槽（2027-01-01）：白色测速528KB/s排队等槽、槽被找源0速占着总速度395。
      // 本线满槽且有白色排队时，踢一条0/低速找源任务回队（进度保留），白色立刻接。
      if (activeTasks.size >= MAX_CONCURRENT && MAX_CONCURRENT > 0) {
        const whiteQ = snapshot.some(t => t.status === 'queued' && sourceProbeLine.isVerifiedWaiting(t));
        if (whiteQ) {
          const victim = [...activeTaskInfo.values()]
            .filter(t => t && !sourceProbeLine.isVerifiedWaiting(t) && Number(t.speedKbs || 0) < 16)
            .sort((a, b) => Number(a.speedKbs || 0) - Number(b.speedKbs || 0))[0];
          if (victim) {
            await stopTask(victim).catch(() => {});
            activeTasks.delete(victim.id); activeStreamTasks.delete(victim.id); activeTaskInfo.delete(victim.id);
            await taskStore.update(victim.id, { status: 'queued', workerId: null, speedKbs: 0,
              error: '白色快源优先，找源任务先回队等候（进度保留）' }).catch(() => {});
            const row = snapshot.find(t => t.id === victim.id);
            if (row) { row.status = 'queued'; row.workerId = null; }
            console.log('白色抢槽踢回找源任务', victim.name);
          }
        }
      }
      while (!trafficCappedHere && activeTasks.size < MAX_ACTIVE_WITH_PROBING) {
        const tasks = snapshot;
        // 空闲线尽快捡活（用户强调）：给分配线 10 秒先领，闲线随后立刻领，
        // 不等 90 秒；有空下载名额 20 秒、满载 45 秒。三线不闲置、排队不干等。
        const stealAfter = activeTasks.size === 0 ? 10000 : activeTasks.size < MAX_CONCURRENT ? 20000 : 45000;
        // 出错优先重试：分配线忙而本线闲时立刻可领，不等偷活宽限
        const stealable = t => {
          if (mine(t)) return false;
          // vps-film 在线时它的磁力排队不许 IDX 偷走（IDX 挡 UDP 下不动）；
          // 心跳停 >150 秒才放行接管。
          if (t.assignedWorker === UK_SFO && p2pEligible(t.kind) && !ukSfoCappedKnown
            && Date.now() - ukSfoLastSeenAt < 150000
            && tasks.filter(x => x.assignedWorker === UK_SFO
              && ['downloading', 'uploading'].includes(x.status)).length < (WORKER_CAPS[UK_SFO] || 1)) return false;
          if (t.assignedWorker === VPS_FILM && p2pEligible(t.kind)
            && Date.now() - vpsFilmLastSeenAt < 150000
            && tasks.filter(x => x.assignedWorker === VPS_FILM
              && ['downloading', 'uploading'].includes(x.status)).length < (WORKER_CAPS[VPS_FILM] || 3)) return false;
          // vps-film 已满 cap 时 IDX 闲线可溢出领取其排队（原子领取防重复）
          // cf-http 在线时它的排队 http 任务不许 idx 线偷走（cf 每分钟 cron 领）；
          // cf 心跳停了（>150秒）才放行偷活/接管，不让任务干等。
          if (t.assignedWorker === CF_WORKER && Date.now() - cfLastSeenAt < 150000) return false;
          const sp = sourceProbeOf(t);
          if (sp?.phase === 'rotate-queued')
            return !(sp.tried || []).includes(WORKER_ID)
              && Date.now() - (Number(sp.queuedAt) || 0) > stealAfter; // 分配线先领，闲的没找过线才捡
          return sourceProbeLine.isVerifiedWaiting(t) // 白色测通地址任何闲线立刻接，不等分配线
            || restartPriorityOf(t)?.phase === 'restart-queued'
            || autoRetryOf(t)?.phase === 'priority-queued'
            || Date.now() - new Date(t.createdAt).getTime() > stealAfter;
        };
        // 排序：出错优先重试最前；普通排队重试按入队时间跟普通队列走（队尾），其余先来先下
        const qRank = queueRankOf;
        const qTime = queueTimeOf;
        const queued = tasks.filter(t => t.status === 'queued' && !activeTasks.has(t.id) && (mine(t) || stealable(t))
          && !(!isRepairTask(t) && restartPriorityOf(t)?.phase !== 'restart-queued' && sourceProbeLine.needsProbeFirst(t)) // 测源先挑，下载线不抢未测新地址
          && !(WORKER_ID === UK_SFO && !p2pEligible(t.kind))) // 旧金山 cap1 只领 P2P，不偷 http/视频
          .sort((a, b) => qRank(a) - qRank(b) || qTime(a) - qTime(b)
            || String(a.id).localeCompare(String(b.id)));
        const readyQueued = queued.filter(t => !attemptedClaim.has(t.id)
          && (cooldownUntil.get(t.id) || 0) <= Date.now()
          && (sourceProbeLine.isVerifiedWaiting(t) || !(Number(queueDemotionOf(t)?.cooldownUntil) > Date.now()))); // 白色不被旧队尾冷却卡住
        // 队尾冷却任务不挡正常任务；若只剩队尾任务，仍领最早队尾补满5条不空名额
        const eligible = readyQueued.length ? readyQueued
          : queued.filter(t => !attemptedClaim.has(t.id));
        // ed2k 限并发：每线同时最多 1 条 ed2k（vps-film 2 条），防三条名额
        // 全被 0 速电驴占住、磁力/http 没名额；队列只剩 ed2k 时放行补满不空等。
        const ed2kActive = [...activeTaskInfo.values()].filter(x => x.kind === 'ed2k').length;
        const ed2kCap = WORKER_ID === VPS_FILM ? 2 : 1;
        const hasNonEd2k = eligible.some(t => t.kind !== 'ed2k');
        // 流式名额满时跳过流式任务，让后面的电驴/小文件先下，不堵队列
        const next = eligible.find(t => !(isHeavyStreamTask(t) && activeStreamTasks.size >= MAX_STREAM_CONCURRENT)
          // 白色磁力/电驴/种子只给 P2P 通的线接（香港/影视VPS/旧金山/美国VPS），
          // IDX 挡 P2P 接了速度低分片不动（用户2027-01-01：白色磁力也优先香港线，
          // 别让 IDX 接）；白色 IDX 立刻优先接，空闲下其他地址
          && !sourceProbeLine.whiteP2pBlockedForWorker(t, WORKER_ID)
          && !(['vela-hk', 'vps-film', 'uk-test', 'vps-us'].includes(WORKER_ID) && false)
          && !(t.kind === 'ed2k' && ed2kActive >= ed2kCap && hasNonEd2k && !sourceProbeLine.isVerifiedWaiting(t))); // 白色电驴优先接，不被电驴上限卡2片
        if (!next) break;
        // 领取前跨线拦重复（重要指令）：同地址已有更早的排队/下载/上传/暂停，
        // 或已有完成版，这个后到排队行立马剔除、不启动引擎，同一轮紧接着领下一个。
        // 只看 downloading 会漏竞态：两线同时领两个重复 queued 行时都看不到对方在下。
        const histKeeper = isRepairTask(next) ? null : await findHistoricalDuplicate(next).catch(() => null);
        if (histKeeper) {
          cooldownUntil.delete(next.id);
          try { fs.rmSync(path.join(INCOMING, next.id), { recursive: true, force: true }); } catch {}
          await taskStore.remove(next.id); dropFromSnapshot(next.id);
          noteDedupe(next, { name: histKeeper.name, status: 'done' }, 'history-claim');
          console.log('历史库领取剔除：已入库不再下载', next.name, '历史:', histKeeper.name, histKeeper.source);
          continue;
        }
        const dupKeeper = isRepairTask(next) ? null : tasks.filter(t => t.id !== next.id && !isRepairTask(t) && sameTaskKey(t, next)
          && ['done', 'queued', 'downloading', 'uploading', 'paused'].includes(t.status)
          && (t.status === 'done' || isEarlierTask(t, next)))
          .sort((a, b) => (a.status === 'done' ? 0 : 1) - (b.status === 'done' ? 0 : 1)
            || new Date(a.createdAt) - new Date(b.createdAt)
            || String(a.id).localeCompare(String(b.id)))[0];
        if (dupKeeper) {
          cooldownUntil.delete(next.id);
          try { fs.rmSync(path.join(INCOMING, next.id), { recursive: true, force: true }); } catch {}
          await taskStore.remove(next.id); dropFromSnapshot(next.id);
          noteDedupe(next, dupKeeper, 'claim');
          console.log('领取去重：已剔除重复排队任务', next.name, '保留:', dupKeeper.name || dupKeeper.id, dupKeeper.status);
          continue; // 同一轮调度立刻领下一个不同地址，不空闲
        }
        // 原子领取：只有抢到租约的机器能下；领取条件同时带防重复守卫——
        // 库里已有同 hash/同 link 的更早任务或完成版时，这行领不到（防两线同时领重复行）。
        const prisma = getPrisma();
        if (prisma) {
          const claimed = await prisma.$executeRawUnsafe(
            `UPDATE offline_tasks AS o SET status='downloading', worker_id=$2, assigned_worker=$2,
               lease_until=NOW()+($3::int * INTERVAL '1 millisecond'), heartbeat_at=NOW(),
               error='排队结束，开始下载…',
               stream_state=(CASE WHEN COALESCE(o.stream_state,'') LIKE '{%'
                 THEN o.stream_state::jsonb ELSE '{}'::jsonb END
                 || jsonb_build_object('restartPriority',
                      jsonb_build_object(
                        'phase', CASE WHEN COALESCE(o.stream_state,'') LIKE '{%'
                          AND (o.stream_state::jsonb->'restartPriority'->>'phase')='restart-queued'
                          THEN 'restart-active' ELSE 'active' END,
                        'at',(EXTRACT(EPOCH FROM NOW())*1000)::bigint,
                        'queuedAt', CASE WHEN COALESCE(o.stream_state,'') LIKE '{%'
                          THEN COALESCE((o.stream_state::jsonb->'restartPriority'->>'queuedAt')::bigint,
                            (EXTRACT(EPOCH FROM NOW())*1000)::bigint)
                          ELSE (EXTRACT(EPOCH FROM NOW())*1000)::bigint END,
                        'worker',$2)))::text,
               state_small=(CASE WHEN COALESCE(o.state_small,'') LIKE '{%'
                 THEN o.state_small::jsonb ELSE '{}'::jsonb END
                 || jsonb_build_object('restartPriority',
                      jsonb_build_object(
                        'phase', CASE WHEN COALESCE(o.stream_state,'') LIKE '{%'
                          AND (o.stream_state::jsonb->'restartPriority'->>'phase')='restart-queued'
                          THEN 'restart-active' ELSE 'active' END,
                        'at',(EXTRACT(EPOCH FROM NOW())*1000)::bigint,
                        'queuedAt', CASE WHEN COALESCE(o.stream_state,'') LIKE '{%'
                          THEN COALESCE((o.stream_state::jsonb->'restartPriority'->>'queuedAt')::bigint,
                            (EXTRACT(EPOCH FROM NOW())*1000)::bigint)
                          ELSE (EXTRACT(EPOCH FROM NOW())*1000)::bigint END,
                        'worker',$2)))::text,
               updated_at=NOW()
             WHERE o.id=$1 AND o.status='queued'
               AND (o.lease_until IS NULL OR o.lease_until < NOW() OR o.worker_id=$2)
               AND (COALESCE(o.mode,'')='repair' OR NOT EXISTS (
                 SELECT 1 FROM offline_tasks d
                 WHERE d.id<>o.id
                   AND d.status IN ('done','queued','downloading','uploading','paused')
                   AND ((COALESCE(o.hash,'')<>'' AND lower(COALESCE(d.hash,''))=lower(o.hash))
                        OR d.link=o.link)
                   AND (d.status='done' OR d.created_at<o.created_at
                        OR (d.created_at=o.created_at AND d.id<o.id))))`,
            next.id, WORKER_ID, LEASE_MS).catch(() => 0);
          if (!Number(claimed)) {
            attemptedClaim.add(next.id);
            // 领不到可能是被防重复守卫拦下：确认有 keeper 就删掉这个重复行，
            // 否则它还留在 queued，下一轮还会选它、死循环堵队列。
            const keeper = await findDuplicateKeeper(next).catch(() => null);
            if (keeper) {
              cooldownUntil.delete(next.id);
              try { fs.rmSync(path.join(INCOMING, next.id), { recursive: true, force: true }); } catch {}
              await taskStore.remove(next.id); dropFromSnapshot(next.id);
              noteDedupe(next, keeper, 'claim-guard');
              console.log('领取去重（原子守卫）：已剔除重复排队任务', next.name, '保留:', keeper.name || keeper.id, keeper.status);
            }
            continue;
          }
        }
        activeTasks.add(next.id);
        activeTaskInfo.set(next.id, { ...next, status: 'downloading', claimedAt: Date.now() });
        registerProbeWatch(next);
        if (isHeavyStreamTask(next)) activeStreamTasks.add(next.id);
        // 领取后、启动引擎前复检：两线同瞬间领了两个重复行时，后到线在这里
        // 看到更早的 keeper，立刻删行释放名额并领下一个，引擎根本不启动。
        const postKeeper = await findDuplicateKeeper(next).catch(() => null);
        if (postKeeper) {
          activeStreamTasks.delete(next.id); activeTaskInfo.delete(next.id); activeTasks.delete(next.id);
          cooldownUntil.delete(next.id);
          try { fs.rmSync(path.join(INCOMING, next.id), { recursive: true, force: true }); } catch {}
          await taskStore.remove(next.id); dropFromSnapshot(next.id);
          noteDedupe(next, postKeeper, 'post-claim');
          console.log('领取后去重：后到线剔除重复任务', next.name, '保留:', postKeeper.name || postKeeper.id, postKeeper.status);
          continue;
        }
        { const ar = autoRetryOf(next);
          if (ar && (ar.phase === 'priority-queued' || ar.phase === 'normal-queued'))
            await setAutoRetry(next, { ...ar, phase: ar.phase === 'priority-queued' ? 'priority-active' : 'normal-active' }).catch(() => {}); }
        if (queueDemotionOf(next)) await clearQueueDemotion(next).catch(() => {});
        { const sp = sourceProbeOf(next);
          if (sp?.phase === 'rotate-queued')
            await setSourceProbe(next, { ...sp, phase: 'rotate-active',
              tried: [...new Set([...(sp.tried || []), WORKER_ID])], at: Date.now() }).catch(() => {}); }
        // 列表是轻量投影（有 hash 时 link 为空、stream_state 只有小键）：
        // 启动引擎前按 id 拉完整一行（link/chunks/stream_state），只拉这一行。
        const fullNext = await taskStore.get(next.id).catch(() => null);
        if (fullNext) Object.assign(next, fullNext);
        // 已排队旧分享页任务：启动引擎前解析改写直链（新任务分配前已解析），
        // 免得 idx/华盛顿线把 HTML 当文件下坏；没直链明确失败释放名额领下一个
        if (next.kind === 'http') {
          const sr = await resolveTaskSharePage(next).catch(() => ({ resolved: false }));
          if (sr.htmlNoLink) {
            const nChat0 = (pendingCtx.get(next.id) || {}).chatId || persistedNotify(next);
            pendingCtx.delete(next.id);
            await failTask(next, sr.error, nChat0);
            continue;
          }
          if (sr.resolved) {
            activeTaskInfo.set(next.id, { ...next, status: 'downloading', claimedAt: Date.now() });
            // 改写后可能与已有直链任务重复：后到行剔除，引擎不启动
            const keeper2 = await findDuplicateKeeper(next).catch(() => null);
            if (keeper2) {
              activeStreamTasks.delete(next.id); activeTaskInfo.delete(next.id); activeTasks.delete(next.id);
              cooldownUntil.delete(next.id);
              await taskStore.remove(next.id); dropFromSnapshot(next.id);
              noteDedupe(next, keeper2, 'post-claim');
              console.log('分享页改写后去重：剔除重复任务', next.name, '保留:', keeper2.name || keeper2.id);
              continue;
            }
          }
        }
        const ctx = pendingCtx.get(next.id) || {};
        pendingCtx.delete(next.id);
        next.status = 'downloading'; next.workerId = WORKER_ID;
        if (!prisma) {
          const st = parseStateSafe(next.streamState);
          const wasRestartQueued = st.restartPriority?.phase === 'restart-queued';
          st.restartPriority = { phase: wasRestartQueued ? 'restart-active' : 'active',
            at: Date.now(), queuedAt: st.restartPriority?.queuedAt || null, worker: WORKER_ID };
          next.streamState = JSON.stringify(st);
          await taskStore.update(next.id, { status: 'downloading', streamState: next.streamState,
            error: wasRestartQueued ? '重启优先恢复：断点续传中…' : '排队结束，开始下载…' }).catch(() => {});
        }
        console.log('离线任务出队开始', next.kind, next.name, 'active=' + activeTasks.size);
        // 电驴 startTask 只是把任务加进 njMule 就返回，名额要等 poll 完成/失败才释放；
        // 其他引擎的完成/失败走 finishTask/failTask/doneStreamTask 释放。
        const nChat = ctx.chatId || persistedNotify(next);
        startTask(next, ctx.req || null, nChat)
          .catch(e => failTask(next, e.message, nChat));
      }
      // 刷新排队备注，让面板/机器人看得出在等（复用本轮快照）
      const tasks = snapshot;
      const qRank2 = queueRankOf;
      const qTime2 = queueTimeOf;
      const queued = tasks.filter(t => t.status === 'queued' && mine(t))
        .sort((a, b) => qRank2(a) - qRank2(b) || qTime2(a) - qTime2(b)
          || String(a.id).localeCompare(String(b.id)));
      for (let i = 0; i < queued.length; i++) {
        const cool = (cooldownUntil.get(queued[i].id) || 0) - Date.now();
        const arNote = autoRetryOf(queued[i]);
        const demoteNote = queueDemotionOf(queued[i]);
        const probeNote = sourceProbeOf(queued[i]);
        const pausedPrefix = restartPriorityOf(queued[i])?.phase === 'restart-queued'
          ? '重启优先恢复：' : pausedAutoQueueOf(queued[i]) ? '暂停自动入队：' : '';
        const note = (WORKER_ID === UK_SFO && ukSfoTrafficState().capped)
          ? '排队中：旧金山线今日流量已达5GB封顶，任务自动让给其他线（手动锁旧金山则明天恢复）'
          : pausedPrefix + (probeNote?.phase === 'rotate-queued'
            ? `换线找源：已找过 ${(probeNote.tried || []).length} 条线没找到，换到本线继续找（第 ${i + 1} 位）`
            : /找源1分钟/.test(requeueReason.get(queued[i].id) || '') && cool > 0
            ? `找源1分钟没找到源，已换下一个排队任务；这个排队第 ${i + 1} 位等待再找（已转存/断点保留）`
            : arNote?.phase === 'priority-queued'
            ? `出错优先重试排队中：第 ${i + 1} 位，前面正在下载的下完就优先续传（已转存分片不重下）`
            : demoteNote || arNote?.phase === 'normal-queued'
              ? `已分配到排队最后面：第 ${i + 1} 位（${String(demoteNote?.reason || arNote?.lastError || '反复出错/找不到源').slice(0, 80)}；前面正常任务先下）`
              : cool > 0
            ? `强行重试 2 分钟仍无进度，已换下一个先下，这个约 ${Math.ceil(cool / 60000)} 分钟后自动重试（其他线路也可领）`
            : `排队中：${WORKER_NAMES[WORKER_ID] || WORKER_ID}第 ${i + 1} 位，前面任务完成/失败/取消后自动开始（本线最多 ${MAX_CONCURRENT} 个同时下载）`);
        if (queued[i].error !== note) await taskStore.update(queued[i].id, { error: note }).catch(() => {});
      }
    } catch (e) { console.error('scheduleQueue:', e.message); }
    finally {
      if (gen === scheduleGen) scheduling = false;
      if (scheduleAgain) { scheduleAgain = false; setTimeout(() => scheduleQueue().catch(() => {}), 300); }
    }
  }
  // 入队：先标 queued 再调度，有空位立刻开始，没空位排队等
  async function enqueueTask(task, req, chatId) {
    pendingCtx.set(task.id, { req, chatId });
    await rememberNotify(task, chatId);
    task.status = 'queued';
    await taskStore.update(task.id, { status: 'queued',
      error: `排队中：前面任务完成/失败/取消后自动开始（最多 ${MAX_CONCURRENT} 个同时下载）` }).catch(() => {});
    await scheduleQueue();
    const now = await taskStore.getLight(task.id).catch(() => null);
    if (now) task.status = now.status;
    return task;
  }
  // 卡住轮换（用户定）：无进度强行重试 2 分钟仍不行，放回排队换下一个任务，
  // 本线冷却 3 分钟不重领同一任务（先下别的），清租约/分配让其他线可领；
  // 不删任务、不判失败、不阻塞队列，同地址去重规则不变
  const requeueReason = new Map();
  const requeueing = new Set();
  async function requeueStalled(task, req, chatId, reason) {
    if (requeueing.has(task.id)) return;
    requeueing.add(task.id);
    try { return await requeueStalledInner(task, req, chatId, reason); }
    finally { requeueing.delete(task.id); }
  }
  async function requeueStalledInner(task, req, chatId, reason) {
    requeueReason.set(task.id, reason || '找源慢');
    await setRestartPriority(task, null).catch(() => {});
    // 白色测通却卡住0速轮换：测通失效，降回测源重测（旧版白色永久保留，
    // 下载线反复接住卡2片不动、测源也不再测它，2027-01-01 深查）
    const curW = await taskStore.get(task.id).catch(() => null) || task;
    if (sourceProbeLine.isVerifiedWaiting(curW)) {
      const spW = sourceProbeLine.probeStateOf(curW) || {};
      const slow = Number(curW.speedKbs||0) > 0 || /速度太慢/.test(reason||'');
      const hasProgress = Number(curW.chunkCount||0) > 0 || Number(curW.uploadedBytes||0) > 0 || Number(curW.progress||0) > 0;
      // 有分片/进度或真速度的白色永不消失（用户2027-01-01：下着下着一闪不见）：
      // 慢速换线不限次数保留白色；只有零进度零速度卡住才降回重测防卡2片。
      if (hasProgress || (slow && (Number(spW.slowRotations)||0) < 3)) {
        await transitionNotifyState(curW, st => { st.sourceProbeLine = { ...spW, phase:'verified-waiting', slowRotations:(Number(spW.slowRotations)||0)+1, queuedAt:Date.now(), verifiedAt:Date.now() }; }).catch(()=>{});
        await taskStore.update(task.id,{status:'queued',workerId:null,speedKbs:0,assignedWorker:curW.assignedWorker,error:'🚀白色慢速换线继续下（白色保留，IDX优先接）'}).catch(()=>{});
        const prW=getPrisma(); if(prW) await prW.$executeRawUnsafe('UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1',task.id).catch(()=>{});
        releaseTask(task.id); pendingCtx.set(task.id,{req,chatId}); return;
      }
      await transitionNotifyState(curW, st => { st.sourceProbeLine =
        { phase: 'probing', attempts: 0, firstAt: Date.now(), nextAt: Date.now() }; }).catch(() => {});
      await setSourceProbe(task, null).catch(() => {});
      await taskStore.update(task.id, { status: 'queued', workerId: null, speedKbs: 0,
        error: '🛰️白色地址卡住无速度 · 降回测源专线重测（测通再扔下载线）' }).catch(() => {});
      const prisma0 = getPrisma();
      if (prisma0) await prisma0.$executeRawUnsafe(
        'UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1', task.id).catch(() => {});
      releaseTask(task.id); pendingCtx.set(task.id, { req, chatId });
      console.log('白色卡住降回测源重测', task.name);
      return;
    }
    const lineName = WORKER_NAMES;
    if (/找源1分钟/.test(reason || '')) {
      const cur = await taskStore.get(task.id).catch(() => null) || task;
      const prev = sourceProbeOf(cur) || {};
      const tried = [...new Set([...(prev.tried || []), WORKER_ID])];
      const online = await onlineWorkers(task.kind, task.link).catch(() => [...AUTO_WORKERS]);
      const loads = await workerLoads().catch(() => ({}));
      const untried = online.filter(id => !tried.includes(id));
      // 电驴换线只换 P2P 通的线，IDX 挡 P2P 换过去还是卡（2027-01-01）
      const p2pLines = untried.filter(id => ['vela-hk', 'vps-film', 'uk-test', 'vps-us'].includes(id));
      const nextLine = (task.kind === 'ed2k' && p2pLines.length ? p2pLines : untried)
        .sort((a, b) => (loads[a] || 0) - (loads[b] || 0))[0];
      if (nextLine) {
        cooldownUntil.set(task.id, Date.now() + 3 * 60 * 1000); // 原线不马上重领
        await setSourceProbe(cur, { phase: 'rotate-queued', tried, at: Date.now(), queuedAt: Date.now() });
        await taskStore.update(task.id, { status: 'queued', assignedWorker: nextLine, workerId: null, speedKbs: 0,
          error: `换线找源：${lineName[WORKER_ID] || WORKER_ID}找源1分钟没找到，换${lineName[nextLine] || nextLine}继续找（已找过${tried.length}条线）` }).catch(() => {});
        const prisma = getPrisma();
        if (prisma) await prisma.$executeRawUnsafe(
          'UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1', task.id).catch(() => {});
        releaseTask(task.id);
        pendingCtx.set(task.id, { req, chatId });
        console.log('找源换线', task.name, WORKER_ID, '->', nextLine, 'tried=' + tried.join(','));
        return;
      }
      // 各条线都找过仍没源：降队尾，冷却后轮到再找，不无限换线
      await setSourceProbe(cur, { phase: 'exhausted', tried, at: Date.now(), queuedAt: Date.now() }).catch(() => {});
      cooldownUntil.set(task.id, Date.now() + 3 * 60 * 1000);
      await setQueueDemotion(cur, '各条线都找过仍没找到源', 3 * 60 * 1000).catch(() => {});
      const assignedWorker = await assignWorker(task.kind, task.link).catch(() => WORKER_ID);
      await taskStore.update(task.id, { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
        error: '各条线都找过仍没找到源，已分配到排队最后面；前面正常任务先下（已转存/断点保留）' }).catch(() => {});
      const prisma = getPrisma();
      if (prisma) await prisma.$executeRawUnsafe(
        'UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1', task.id).catch(() => {});
      releaseTask(task.id);
      pendingCtx.set(task.id, { req, chatId });
      console.log('找源各线都试过降队尾', task.name);
      return;
    }
    cooldownUntil.set(task.id, Date.now() + 3 * 60 * 1000);
    await setQueueDemotion(task, reason || '找不到源/反复无进度', 3 * 60 * 1000).catch(() => {});
    const assignedWorker = await assignWorker(task.kind, task.link).catch(() => WORKER_ID);
    await taskStore.update(task.id, { status: 'queued', assignedWorker, workerId: null, speedKbs: 0,
      error: `强行重试仍无正常下载，已分配到排队最后面；前面正常任务先下（${reason || '找源慢'}）` }).catch(() => {});
    const prisma = getPrisma();
    if (prisma) await prisma.$executeRawUnsafe(
      'UPDATE offline_tasks SET lease_until=NULL, heartbeat_at=NULL WHERE id=$1', task.id).catch(() => {});
    releaseTask(task.id); // 立刻调度下一个待下载任务，本线不空闲
    pendingCtx.set(task.id, { req, chatId });
    console.log('离线任务强重试无进度，换下一个任务', task.kind, task.name);
  }
  // 释放名额并让下一个排队任务开始（完成/失败/取消都走这里，重复调用无害）
  function releaseTask(id) {
    probeWatch.delete(id);
    activeStreamTasks.delete(id);
    activeTaskInfo.delete(id);
    if (activeTasks.delete(id)) console.log('离线任务释放名额', id, 'active=' + activeTasks.size);
    pendingCtx.delete(id);
    setTimeout(() => scheduleQueue().catch(() => {}), 500);
  }

  // ---------- 创建任务 ----------
  async function createTask(rawLink, req, chatId) {
    const parsed = parseLink(rawLink);
    if (parsed.size && overMax(parsed.size))
      throw new Error(`文件 ${fmtSize(parsed.size)} 超过上限 ${MAX_LABEL}`);
    const r = ready();
    if (!r.ok) throw new Error(r.error);
    // 分配前探源：HTML 分享页先提取真实直链改写再分线，cf/idx 都下真文件；
    // 页面里没文件直链直接明确报错，不入队把网页当文件下。
    if (parsed.kind === 'http') {
      const sr = await resolveShareCached(parsed.url, parsed.name);
      if (sr.htmlNoLink) throw new Error(sr.error);
      if (sr.resolved) {
        parsed.originalUrl = parsed.url;
        parsed.url = sr.link;
        if (sr.name) parsed.name = sr.name;
        parsed.size = null;
      } else {
        if (sr.name) parsed.name = sr.name;
        if (sr.size && !parsed.size) parsed.size = sr.size;
      }
    }
    await cleanupStale();
    // 电驴大文件走边下边转存（连续前缀满 4MB 转存+打洞释放），不被卷大小拦
    let tasks = await taskStore.findSameAddress(parsed);
    if (parsed.originalUrl) {
      // 改写前已按分享页地址建的旧任务也要认（去重不因改写失效）
      const orig = await taskStore.findSameAddress(
        { kind: 'http', url: parsed.originalUrl, hash: null }).catch(() => []);
      const seenIds = new Set(tasks.map(t => t.id));
      tasks = tasks.concat(orig.filter(t => !seenIds.has(t.id)));
    }
    const sameAny = t => sameTaskKey(t, parsed)
      || (parsed.originalUrl && taskKey(t) === taskKey({ link: parsed.originalUrl }));
    // 下载完成监测：这个地址已经下好过，不再排队重复下，直接回已完成任务（含分享码）；
    // 顺带把队列里同地址的旧重复任务一并取消剔除
    // 同地址已有重复行时认最早那条（keeper），别把通知挂到稍后会被剔除的重复行上
    const byAgeThenId = (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
      || String(a.id).localeCompare(String(b.id));
    const hist = await findHistoricalDuplicate(parsed).catch(() => null)
      || (parsed.originalUrl
        ? await findHistoricalDuplicate({ ...parsed, url: parsed.originalUrl, link: parsed.originalUrl }).catch(() => null)
        : null);
    const doneDup = tasks.filter(t => t.status === 'done' && sameAny(t)).sort(byAgeThenId)[0];
    // 补片模式：已入库但有坏片登记时，同源重扔不被去重挡，只补坏片。
    // 全季打包磁力去重命中的是整季任务，坏片登记在单集 FileShare 上：
    // 按标题/集号匹配坏片登记文件（OAWiy2X9），不只认去重命中的 shareCode。
    let repairCode = hist?.shareCode || doneDup?.shareCode || '';
    let repairShare = null;
    {
      const reg0 = await chunkRepair.readRegistry(getPrisma()).catch(() => ({}));
      const badCodes = Object.keys(chunkRepair.withSeed(reg0))
        .filter(c => c !== '__fixed' && chunkRepair.effectiveBad(reg0, c).length);
      if (badCodes.length && getPrisma()) {
        const rows = await getPrisma().$queryRawUnsafe(
          'SELECT "shortCode","fileName","sizeBytes" FROM "FileShare" WHERE "shortCode" = ANY($1)',
          badCodes).catch(() => []);
        repairShare = rows.find(r => r.shortCode === repairCode)
          || chunkRepair.matchBadShare(parsed.name, rows);
        if (repairShare) repairCode = repairShare.shortCode;
      }
    }
    if (repairCode) {
      const reg = await chunkRepair.readRegistry(getPrisma()).catch(() => ({}));
      const bad = chunkRepair.effectiveBad(reg, repairCode);
      if (bad.length) {
        const existingRepair = tasks.find(t => isRepairTask(t)
          && repairOf(t)?.shareCode === repairCode
          && ['queued','downloading','uploading','paused'].includes(t.status));
        if (existingRepair) return { task: existingRepair, duplicate: true, repair: true };
        // size/fileName 必须是坏片单集的（全季包总大小会选错文件）
        const size = Number(repairShare?.sizeBytes) || hist?.size || doneDup?.size || parsed.size || null;
        const repairFileName = repairShare?.fileName || hist?.name || doneDup?.name || parsed.name;
        const task = { id: crypto.randomUUID(), link: parsed.url, kind: parsed.kind,
          name: cleanShareName(repairFileName),
          size, hash: parsed.hash || doneDup?.hash || '', status: 'downloading',
          mode: 'repair',
          streamState: JSON.stringify({ repair: { shareCode: repairCode, indices: bad, size, fileName: repairFileName },
            ...(chatId != null ? { notifyChatId: chatId } : {}) }),
          assignedWorker: await assignWorker(parsed.kind, parsed.url) };
        await taskStore.create(task);
        console.log('补片任务已建', repairCode, '坏片', bad.map(i => i + 1).join(','));
        await enqueueTask(task, req, chatId);
        return { task, repair: true, badChunks: bad };
      }
    }
    if (hist) { noteDedupe(parsed, { name: hist.name, status: 'done' }, 'submit-history');
      await auditHistoricalDuplicates().catch(() => {});
      return { task: { id: hist.taskId || ('history:' + hist.shareCode), name: hist.name,
        shareCode: hist.shareCode, status: 'done' }, duplicate: true, alreadyDone: true, history: hist }; }
    if (doneDup) { noteDedupe(parsed, doneDup, 'submit-done');
      await dedupeDoneDuplicates(); return { task: doneDup, duplicate: true, alreadyDone: true }; }
    const existing = tasks.filter(t =>
      sameAny(t) && ['downloading', 'uploading', 'queued'].includes(t.status)).sort(byAgeThenId)[0];
    if (existing) { noteDedupe(parsed, existing, 'submit-existing');
      await rememberNotify(existing, chatId); const c=pendingCtx.get(existing.id); if(c) c.chatId=chatId; return { task: existing, duplicate: true }; }
    // 同一磁力之前失败/取消过：复活原任务续传（流式按已转存偏移，aria2 续传已下部分），不新建
    const failed = tasks.filter(t => sameAny(t) && ['failed', 'cancelled', 'paused'].includes(t.status))
      .sort((a, b) => (Number(b.uploadedBytes) || 0) - (Number(a.uploadedBytes) || 0) || byAgeThenId(a, b))[0];
    if (failed) {
      const dir = path.join(INCOMING, failed.id);
      const size = failed.size || parsed.size;
      if (!streamable(failed.kind) || !shouldStream(size)) {
        const err = spaceError(size, dirDiskBytes(dir));
        if (err) {
          const msg = '下载失败：服务器磁盘空间不足。' + err;
          cleanupImpossiblePartial({ ...failed, size }, dir);
          await taskStore.update(failed.id, { error: msg, progress: 0 });
          throw new Error(msg);
        }
      }
      if (parsed.originalUrl && failed.link !== parsed.url) {
        const fullFailed = await taskStore.get(failed.id).catch(() => null);
        if (fullFailed) Object.assign(failed, fullFailed);
        failed.link = parsed.url; failed.name = cleanShareName(parsed.name);
        failed.size = parsed.size || null;
        failed.uploadedBytes = 0; failed.chunkCount = 0; failed.chunksJson = '[]'; failed.mode = '';
        await taskStore.update(failed.id, { link: failed.link, name: failed.name,
          size: failed.size, uploadedBytes: 0, chunkCount: 0, chunksJson: '[]',
          mode: '', progress: 0 }).catch(() => {});
        await transitionNotifyState(failed, st => {
          st.sharePage = { from: parsed.originalUrl, at: Date.now() };
        }).catch(() => {});
      }
      failed.status = 'downloading';
      await setAutoRetry(failed, { failures: 0, phase: 'manual-active' }).catch(() => {});
      if (size) failed.size = size;
      const pct = failed.mode === 'stream' && size
        ? Math.min(99, Math.round((failed.uploadedBytes || 0) / size * 100))
        : size ? Math.min(99, Math.round(dirDiskBytes(dir) / size * 100)) : 0;
      await taskStore.update(failed.id, { status: 'downloading', progress: pct,
        error: failed.mode === 'stream' ? '重试中：从已转存处续传…' : '重试中：续传已下部分…' });
      failed.assignedWorker = await assignWorker(failed.kind, failed.link);
      await taskStore.update(failed.id, { assignedWorker: failed.assignedWorker }).catch(() => {});
      await enqueueTask(failed, req, chatId);
      return { task: failed, retried: true };
    }
    if (!streamable(parsed.kind)) {
      const err = spaceError(parsed.size);
      if (err) throw new Error(err);
    }
    const task = { id: crypto.randomUUID(), link: parsed.url, kind: parsed.kind,
      name: cleanShareName(parsed.name), size: parsed.size, hash: parsed.hash || '', status: 'downloading',
      streamState: parsed.originalUrl
        ? JSON.stringify({ sharePage: { from: parsed.originalUrl, at: Date.now() } }) : '',
      assignedWorker: await assignWorker(parsed.kind, parsed.url) };
    await taskStore.create(task);
    console.log('离线任务已建', task.kind, task.hash || '', task.name);
    await enqueueTask(task, req, chatId);
    return { task };
  }
  /**
   * 一条文本里的全部地址逐个入队（无数量上限，用户定）。
   * 顺序处理保证批内/跨线/已完成去重判定准确；某一条坏地址只记它自己的
   * 错误，不阻止其他地址。自家 /p//s//d/ 地址只跳过该条（skippedOwn）。
   * 返回 { total, results, summary }，results 与提取顺序一致：
   * { link, task?, duplicate?, retried?, alreadyDone?, skippedOwn?, error? }
   */
  async function createTasks(rawText, req, chatId, opts = {}) {
    const { links, skippedOwn } = extractDownloadLinksDetailed(rawText, { ownHosts: opts.ownHosts || [] });
    prewarmShareProbes(links); // 分享页探源并发预热，批量不逐个串行等
    const results = [];
    const seen = new Map(); // 批内去重：canonical key -> 第一条结果
    for (const link of links) {
      const key = taskKey({ link });
      if (key && seen.has(key)) {
        const first = seen.get(key);
        let dupName = (first.task && first.task.name) || '';
        if (!dupName) { try { dupName = parseLink(link).name; } catch {} }
        noteDedupe({ name: dupName }, first.task || null, 'batch');
        results.push({ link, task: first.task || null, duplicate: true, batchDuplicate: true,
          alreadyDone: !!first.alreadyDone, error: first.error || undefined });
        continue;
      }
      let result;
      try {
        result = { link, ...(await createTask(link, req, chatId)) };
      } catch (e) {
        result = { link, error: e.message };
      }
      if (key) seen.set(key, result);
      results.push(result);
    }
    for (const link of skippedOwn) results.push({ link, skippedOwn: true });
    const summary = { total: results.length, started: 0, queued: 0, duplicate: 0,
      alreadyDone: 0, retried: 0, skippedOwn: 0, errors: 0 };
    for (const r of results) {
      if (r.skippedOwn) summary.skippedOwn++;
      else if (r.error && !r.batchDuplicate) summary.errors++;
      else if (r.alreadyDone) summary.alreadyDone++;
      else if (r.duplicate) summary.duplicate++;
      else if (r.retried) summary.retried++;
      else if (r.task && r.task.status === 'queued') summary.queued++;
      else summary.started++;
    }
    return { total: results.length, links, results, summary };
  }

  async function runRepairEd2k(task, req, chatId) {
    const repair = repairOf(task);
    if (!(await ensureAmule())) throw new Error(state.error || '电驴引擎没起来');
    const res = await njCmd(['--remote', 'add', task.link]);
    if (!res.ok) throw new Error('njMule 添加失败：' + res.out.slice(0, 200));
    await taskStore.update(task.id, { status: 'downloading', mode: 'repair',
      error: '补片中：电驴只等坏片段下到，其余不转存…' });
    const deadline = Date.now() + 6 * 3600 * 1000;
    for (;;) {
      if (!activeTasks.has(task.id)) return;
      const found = findPartFiles(task.hash);
      if (found) {
        const gaps = found.meta.gaps || [];
        const ready = chunkRepair.normIdx(repair.indices).every(i => {
          const a = i * CHUNK_BYTES, b = a + CHUNK_BYTES;
          return !gaps.some(g => g.start < b && (g.end ?? g.start) > a);
        });
        if (ready) {
          const doneIdx = await applyRepairChunks(task, repair, async i => {
            const start = i * CHUNK_BYTES;
            const expect = Math.min(CHUNK_BYTES, Number(task.size || repair.size) - start);
            const buf = Buffer.alloc(expect);
            const fd = fs.openSync(found.partPath, 'r');
            try { fs.readSync(fd, buf, 0, expect, start); } finally { fs.closeSync(fd); }
            return buf;
          }, task.name, Number(task.size || repair.size));
          await finishRepairTask(task, repair, doneIdx, req, chatId);
          return;
        }
      }
      if (Date.now() > deadline) throw new Error('补片电驴找源超时，可重试');
      await sleepMs(15000);
    }
  }

  async function startTask(task, req, chatId) {
    if (task._light) { const full = await taskStore.get(task.id).catch(() => null); if (full) Object.assign(task, full); }
    if (repairOf(task)) {
      if (task.kind === 'http') runHttpStream(task, req, chatId);
      else if (task.kind === 'ed2k') runRepairEd2k(task, req, chatId).catch(e => failTask(task, e.message, chatId));
      else runBtStream(task, req, chatId);
    } else if (task.kind === 'video') {
      runVideo(task, req, chatId).catch(e => failTask(task, e.message, chatId));
    } else if (task.kind === 'ed2k') {
      if (!(await ensureAmule())) throw new Error(state.error || '电驴引擎没起来');
      const res = await njCmd(['--remote', 'add', task.link]);
      if (!res.ok) throw new Error('njMule 添加失败：' + res.out.slice(0, 200));
      const stream = isEd2kStream(task);
      await taskStore.update(task.id, { status: 'downloading', ...(stream ? { mode: 'stream' } : {}),
        error: stream
          ? '电驴找源中 0/60秒：边下边转存，连续前缀满 4MB 就转存电报；满1分钟没找到就换线'
          : '电驴找源中 0/60秒：已交给电驴引擎，正在连接服务器/Kad 找源；满1分钟没找到就换线' });
    } else if ((task.kind === 'magnet-bt' || task.kind === 'torrent') && hasBin('aria2c')
      && task.size && aria2KeepDownloadOf(task, task.size)) {
      // 磁力磁盘装得下：aria2 下完（存量 mode=stream 任务也切回来，
      // 不再困在 WebTorrent 窗口选片被 choke；已转存分片的上面已排除）
      if (task.mode === 'stream') { task.mode = ''; await taskStore.update(task.id, { mode: '' }).catch(() => {}); }
      state.aria2 = true;
      runAria2(task, req, chatId);
    } else if (task.kind !== 'ed2k' && streamable(task.kind) && (task.mode === 'stream' || shouldStream(task.size)
      || (task.kind === 'http' && /^https?:/i.test(task.link) && !task.size)
      || ((task.kind === 'magnet-bt' || task.kind === 'torrent') && !hasBin('aria2c')))) {
      // 大文件边下边转存；http 未知大小先流式探大小，探明小文件会切回 aria2；
      // 磁力未知大小且 aria2 还没装好时先用 WebTorrent 拿元数据，小文件再切回 aria2
      startStream(task, req, chatId);
    } else if (hasBin('aria2c')) {
      state.aria2 = true;
      runAria2(task, req, chatId);
    } else if (task.kind === 'http' && /^https?:/i.test(task.link)) {
      runFetch(task, req, chatId);
    } else {
      // 重启恢复任务时 aria2 可能还没装好（延迟安装）：等引擎就绪再下，别直接判失败
      await taskStore.update(task.id, { error: '离线引擎安装中，装好自动开始下载…' }).catch(() => {});
      installEngines().catch(() => {});
      for (let i = 0; i < 60 && !hasBin('aria2c'); i++)
        await new Promise(r => setTimeout(r, 5000));
      if (!hasBin('aria2c')) throw new Error('aria2 引擎安装超时，重启实例或稍后再发一次地址');
      state.aria2 = true;
      runAria2(task, req, chatId);
    }
  }


  // ---------- 电驴大文件边下边转存 ----------
  // njMule 按稀有块优先下，.part 是全尺寸稀疏文件，.part.met 的 gap 标签
  // 记录还没下的区间。连续前缀 = 第一个 gap 的起点（无 gap = 全下完）。
  // 前缀满 4MB 就转存电报并对 .part 打洞释放磁盘（keep-size，njMule 逻辑不变；
  // 代价：已转存部分不再能上传分享，重启若 njMule 重校验会重下前缀，
  // 已转存记录在 Prisma 里不会重复转存，打洞会再次释放）。
  const ED2K_PART_BYTES = 9728000; // eD2k 分块 9.28MB
  function parsePartMet(buf) {
    if (!buf || buf.length < 27) return null;
    let off = 1 + 4;
    const hash = buf.subarray(off, off + 16).toString('hex'); off += 16;
    const nParts = buf.readUInt16LE(off); off += 2 + nParts * 16;
    if (off + 4 > buf.length) return null;
    const nTags = buf.readUInt32LE(off); off += 4;
    const gaps = new Map(); let size = null, name = null;
    for (let i = 0; i < nTags && off + 3 <= buf.length; i++) {
      const type = buf[off]; const nameLen = buf.readUInt16LE(off + 1); off += 3;
      if (off + nameLen > buf.length) break;
      const nameBytes = buf.subarray(off, off + nameLen); off += nameLen;
      let val = null;
      const need = n => { if (off + n > buf.length) throw new Error('truncated'); };
      try {
        if (type === 0x01) { need(16); off += 16; }
        else if (type === 0x02) { need(2); const l = buf.readUInt16LE(off); off += 2; need(l);
          val = buf.subarray(off, off + l).toString('utf8'); off += l; }
        else if (type === 0x03) { need(4); val = buf.readUInt32LE(off); off += 4; }
        else if (type === 0x04) { need(4); off += 4; }
        else if (type === 0x05 || type === 0x09) { need(1); val = buf[off]; off += 1; }
        else if (type === 0x06) { need(2); const bits = buf.readUInt16LE(off); off += 2 + Math.floor(bits / 8) + 1; }
        else if (type === 0x07) { need(4); const l = buf.readUInt32LE(off); off += 4 + l; }
        else if (type === 0x08) { need(2); val = buf.readUInt16LE(off); off += 2; }
        else if (type === 0x0a) { need(2); const l = buf.readUInt16LE(off); off += 2 + l; }
        else if (type === 0x0b) { need(8); val = Number(buf.readBigUInt64LE(off)); off += 8; }
        else if (type >= 0x11 && type <= 0x20) { const l = type - 0x10; need(l);
          val = buf.subarray(off, off + l).toString('utf8'); off += l; }
        else break; // 不认识的类型，后面没法对齐，停
      } catch { break; }
      if (nameLen === 1 && nameBytes[0] === 0x01 && typeof val === 'string') name = val;
      if (nameLen === 1 && (nameBytes[0] === 0x02 || nameBytes[0] === 0x11) && typeof val === 'number') size = val;
      if (nameLen > 1 && typeof val === 'number' && (nameBytes[0] === 0x09 || nameBytes[0] === 0x0a)) {
        const key = nameBytes.subarray(1).toString('ascii');
        const g = gaps.get(key) || {}; gaps.set(key, g);
        if (nameBytes[0] === 0x09) g.start = val; else g.end = val; // end = 第一个已下字节
      }
    }
    const gapList = [...gaps.values()].filter(g => g.start != null)
      .sort((a, b) => a.start - b.start);
    return { hash, nParts, size, name, gaps: gapList,
      prefix: gapList.length ? gapList[0].start : size };
  }
  function findPartFiles(hash) {
    const roots = [path.join(NJ_DIR, 'temp'), NJ_DIR];
    const seen = new Set();
    for (const root of roots) {
      let entries = [];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      const dirs = [root, ...entries.filter(e => e.isDirectory()).map(e => path.join(root, e.name))];
      for (const dir of dirs) {
        if (seen.has(dir)) continue; seen.add(dir);
        let names = []; try { names = fs.readdirSync(dir); } catch { continue; }
        for (const n of names.filter(x => x.endsWith('.part.met'))) {
          try {
            const meta = parsePartMet(fs.readFileSync(path.join(dir, n)));
            if (meta && meta.hash === String(hash).toLowerCase())
              return { meta, partPath: path.join(dir, n.slice(0, -4)) }; // 去掉 .met
          } catch {}
        }
      }
    }
    return null;
  }
  const ed2kUploaders = new Map(); // taskId -> ChunkUploader（跨 poll 保持）
  function punchHole(file, offset, length) {
    if (!length || offset % 4096 || !hasBin('fallocate')) return Promise.resolve(false);
    return new Promise(r => execFile(binPath('fallocate') || 'fallocate',
      ['--punch-hole', '--keep-size', '-o', String(offset), '-l', String(length), file],
      { timeout: 30000 }, e => r(!e)));
  }
  // 把连续前缀里还没转存的整 4MB 片转存电报；complete=true 时连尾巴一起转完
  async function ed2kTransferPrefix(task, partPath, prefix, complete) {
    if (task._light && Number(task.uploadedBytes || 0) > 0) { const full = await taskStore.get(task.id).catch(() => null); if (full) Object.assign(task, full); }
    let up = ed2kUploaders.get(task.id);
    if (!up) {
      const resume = streamResume(task);
      up = new ChunkUploader(task, task.name, task.size, resume);
      ed2kUploaders.set(task.id, up);
    }
    if (up.gapUnknown) throw new Error('有一整片分片记录丢失且位置不明，已中止避免生成损坏文件');
    const target = complete ? task.size : Math.floor(prefix / CHUNK_BYTES) * CHUNK_BYTES;
    if (target > up.uploaded) {
      const fd = fs.openSync(partPath, 'r');
      try {
        let pos = up.uploaded;
        while (pos < target) {
          const len = Math.min(CHUNK_BYTES, target - pos);
          const buf = Buffer.alloc(len);
          const n = fs.readSync(fd, buf, 0, len, pos);
          if (n <= 0) throw new Error('读 .part 文件失败，偏移 ' + pos);
          await up.write(buf.subarray(0, n));
          pos += n;
        }
      } finally { fs.closeSync(fd); }
    }
    // 已转存部分打洞释放磁盘（只打整 4MB 对齐段，尾巴留着）
    const punchTo = Math.floor(up.uploaded / CHUNK_BYTES) * CHUNK_BYTES;
    if (punchTo > (up.punchedTo || 0)) {
      if (await punchHole(partPath, up.punchedTo || 0, punchTo - (up.punchedTo || 0)))
        up.punchedTo = punchTo;
    }
    return up;
  }

  // ---------- 轮询电驴进度/完成 ----------
  let polling = false;
  const ed2kTrackers = new Map(); // id -> stall tracker（电驴无进度强重试/换任务）
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      // 按本机 active id 逐个查，绝不能 list(50) 按创建时间倒序截断：
      // 任务总数>50 时老 ed2k 任务被挤出前50，轮询永远看不到它，
      // 找源60秒计时从未触发、一直显示链接中（2026-12-20 小谢尔顿实测根因）。
      const tasks = [];
      for (const id of [...activeTasks]) {
        const info = activeTaskInfo.get(id);
        if (!info || info.kind !== 'ed2k') continue;
        const cur = await taskStore.getLight(id).catch(() => null);
        if (cur && cur.kind === 'ed2k' && cur.status === 'downloading')
          tasks.push({ ...info, ...cur, link: cur.link || info.link, claimedAt: info.claimedAt });
      }
      if (!tasks.length) return;
      if (!(await ensureAmule())) return;
      const show = await njCmd(['--remote', 'downloads']);
      for (const task of tasks) {
        // 完成：Incoming 里有同名文件且大小对得上
        let dest = path.join(NJ_INCOMING, task.name);
        if (!(fs.existsSync(dest) && (!task.size || fs.statSync(dest).size === task.size))) {
          // njMule 可能改文件名（特殊字符），按大小在 incoming 里找
          const hit = task.size && fs.readdirSync(NJ_INCOMING)
            .map(n => path.join(NJ_INCOMING, n))
            .find(f => { try { return fs.statSync(f).isFile() && fs.statSync(f).size === task.size; } catch { return false; } });
          if (hit) dest = hit;
        }
        if (fs.existsSync(dest) && (!task.size || fs.statSync(dest).size === task.size)) {
          try {
            let row;
            if (isEd2kStream(task) && (task.uploadedBytes > 0 || ed2kUploaders.has(task.id))) {
              // 已边下边转存过：只补最后没转存的尾巴，校验拼回生成分享
              const up = await ed2kTransferPrefix(task, dest, task.size, true);
              row = await finishStreamFile(task, up, task.name, task.size, null);
              ed2kUploaders.delete(task.id);
              try { fs.unlinkSync(dest); } catch {}
              await taskStore.update(task.id, { status: 'done', progress: 100, shareCode: row.shortCode, error: '' });
              releaseTask(task.id);
            } else {
              row = await finishTask(task, [{ path: dest, name: task.name }], null);
            }
            await notifyDoneOnce(task, `✅ 离线下载完成：${row.fileName}（${fmtSize(row.sizeBytes)}）\n▶️ 播放地址：${playUrl(row.shortCode, null)}\n⬇️ 下载地址：${downloadUrl(row.shortCode, null)}\n🔗 分享页：${shareUrl(row.shortCode, null)}`, persistedNotify(task));
            njCmd(['--remote', 'cancel', task.hash]).catch(() => {}); // 移除共享，省磁盘/流量
            console.log('离线完成', task.name, row.shortCode);
          } catch (e) { await failTask(task, '转存电报失败：' + e.message); }
          continue;
        }
        // 大文件边下边转存：连续前缀满 4MB 转存电报+打洞释放磁盘
        if (isEd2kStream(task) && task.hash && task.size) {
          try {
            const found = findPartFiles(task.hash);
            if (found && found.meta.prefix != null && fs.existsSync(found.partPath)) {
              const up = await ed2kTransferPrefix(task, found.partPath, found.meta.prefix, false);
              task.uploadedBytes = up.uploaded; task.chunkCount = up.chunks.length;
              if (up.uploaded > 0)
                await taskStore.update(task.id, { mode: 'stream',
                  error: `电驴边下边转存中：连续前缀 ${fmtMB(found.meta.prefix)}，已转存 ${fmtMB(up.uploaded)}（${up.chunks.length} 片）/ 共 ${fmtMB(task.size)}，已转存部分已释放磁盘` }).catch(() => {});
            }
          } catch (e) { console.error('电驴边下边转存失败:', task.name, e.message); }
        }
        // 进度+源数：从 downloads 输出里找含 hash 或文件名的段落。
        // njMule 源数格式是“正在发送/已知源”如 6/48；解析不到也要写备注，别只显示链接中。
        const lines = show.out.split('\n');
        const idx = lines.findIndex(l => (task.hash && l.toLowerCase().includes(task.hash)) || l.includes(task.name));
        if (idx >= 0) {
          const seg = lines.slice(idx, idx + 3).join(' ');
          const pct = seg.match(/(\d+(?:\.\d+)?)\s*%/);
          const src = seg.match(/(\d+)\s*\/\s*(\d+)(?!\s*%)/);
          const speed = seg.match(/([\d.]+)\s*(KB|MB|KiB|MiB)\/s/i);
          const patch = { speedKbs: speed ? Math.round(parseSpeedKBs(speed[1] + speed[2] + '/s')) : 0 };
          if (pct) patch.progress = Math.min(99, Number(pct[1]));
          const streamNote = isEd2kStream(task) && task.uploadedBytes > 0
            ? `，已转存 ${fmtMB(task.uploadedBytes)}（${task.chunkCount || 0} 片）` : '';
          const probeS = Math.max(0, Math.round((Date.now() - (task.claimedAt || Date.now())) / 1000));
          patch.error = src && Number(src[1]) > 0
            ? `电驴下载中：已连接 ${src[2]} 个源（${src[1]} 个正在发送）${speed ? '，速度 ' + speed[1] + speed[2] + '/s' : ''}${pct ? '，已下 ' + pct[1] + '%' : '，还没开始下文件'}${streamNote}`
            : `电驴找源中 ${Math.min(probeS, 60)}/60秒：${src ? '已连接 ' + src[2] + ' 个源（0 个正在发送）' : '已连上电驴网络，正在找源'}${pct ? '，已下 ' + pct[1] + '%' : '，还没开始下文件'}${streamNote}；满1分钟没找到就换线`;
          await taskStore.update(task.id, patch);
          // 无进度判定：百分比折算字节+已转存；45 秒强行重试（取消重加换源），
          // 强重试 2 分钟仍无进度放回队列换下一个任务
          {
            const sig = Math.round((pct ? Number(pct[1]) / 100 : 0) * (task.size || 0)) + (task.uploadedBytes || 0);
            if (!ed2kTrackers.has(task.id)) ed2kTrackers.set(task.id, makeStallTracker(task, async () => {
              await njCmd(['--remote', 'cancel', task.hash]).catch(() => {});
              await njCmd(['--remote', 'add', task.link]).catch(() => {});
            }, { probe: true, probeStartedAt: task.claimedAt || Date.now(), minRateKBs: 16 }));
            // 历史进度(sig>已转存)不算本轮找到源：续传任务一进来就绕过60秒
            // 找源、0速占名额。只认本轮真速度/真字节增长，涓流<16KB/s轮换。
            { const edTick = ed2kTrackers.get(task.id).tick(sig, patch.speedKbs > 0);
              if (edTick === 'requeue' || edTick === 'rotate') {
                ed2kTrackers.delete(task.id);
                await njCmd(['--remote', 'cancel', task.hash]).catch(() => {});
                ed2kUploaders.delete(task.id);
                await requeueStalled(task, null, persistedNotify(task),
                  edTick === 'rotate' ? '电驴找源1分钟没找到源，已换下一个排队任务' : '电驴强行重试 2 分钟仍无进度');
                continue;
              } }
          }
        } else {
          { const probeS = Math.max(0, Math.round((Date.now() - (task.claimedAt || Date.now())) / 1000));
            await taskStore.update(task.id, { error: `电驴找源中 ${Math.min(probeS, 60)}/60秒：任务已交给电驴引擎，正在连接服务器/Kad 找源；满1分钟没找到就换线` }).catch(() => {}); }
          if (!ed2kTrackers.has(task.id)) ed2kTrackers.set(task.id, makeStallTracker(task, async () => {
            await njCmd(['--remote', 'cancel', task.hash]).catch(() => {});
            await njCmd(['--remote', 'add', task.link]).catch(() => {});
          }, { probe: true, probeStartedAt: task.claimedAt || Date.now(), minRateKBs: 16 }));
          { const edTick = ed2kTrackers.get(task.id).tick(task.uploadedBytes || 0, false);
            if (edTick === 'requeue' || edTick === 'rotate') {
              ed2kTrackers.delete(task.id);
              await njCmd(['--remote', 'cancel', task.hash]).catch(() => {});
              ed2kUploaders.delete(task.id);
              await requeueStalled(task, null, persistedNotify(task),
                edTick === 'rotate' ? '电驴找源1分钟没找到源，已换下一个排队任务' : '电驴强行重试 2 分钟仍无进度');
              continue;
            } }
        }
      }
    } catch (e) { console.error('offline poll:', e.message); }
    finally { polling = false; }
  }

  // 引擎延迟安装（面板先起来，避免 apt/npm 抢 1GB 内存 OOM；启动脚本后台进程在 Unikraft 不可靠）
  let enginesInstalling = false;
  async function installEngines() {
    if (enginesInstalling) return;
    enginesInstalling = true;
    try {
      if (!hasBin('aria2c')) {
        console.log('安装 aria2…');
        await new Promise(r => execFile(binPath('bash') || 'bash', ['-c',
          'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends aria2 xz-utils python3 && apt-get clean && rm -rf /var/lib/apt/lists/*'],
          { timeout: 600000 }, (e, so, se) => { if (e) console.error('aria2 安装失败:', String(se || e.message).slice(-300)); r(); }));
      }
      if (!njBin()) {
        console.log('下载 njMule 电驴引擎…');
        const dir = path.join(DATA_DIR, 'njmule');
        fs.mkdirSync(dir, { recursive: true });
        const tarPath = path.join(DIR, 'njmule.tar.xz');
        fs.mkdirSync(DIR, { recursive: true });
        if (await fetchToFile('https://github.com/njMule/njMule/releases/download/v0.9.0/njmule-0.9.0-linux-x64-static.tar.xz', tarPath)) {
          await new Promise(r => execFile(binPath('tar') || 'tar', ['-xJf', tarPath, '-C', dir],
            { timeout: 120000 }, (e, so, se) => { if (e) console.error('njMule 解压失败:', String(se || e.message).slice(-300)); r(); }));
          const inner = path.join(dir, 'njmule-0.9.0-linux-x64-static', 'njmule');
          if (fs.existsSync(inner)) { fs.copyFileSync(inner, path.join(dir, 'njmule')); fs.chmodSync(path.join(dir, 'njmule'), 0o755); }
          // 压缩包和解压副本都删掉，别占持久卷（下载目录也在卷上）
          fs.rmSync(tarPath, { force: true });
          fs.rmSync(path.join(dir, 'njmule-0.9.0-linux-x64-static'), { recursive: true, force: true });
        } else console.error('njMule 下载失败');
      }
      await ensureYtDlp().catch(e => console.error('yt-dlp 预装失败（发视频地址时会再试）:', e.message));
      console.log('离线引擎就绪: aria2=' + hasBin('aria2c') + ' njmule=' + !!njBin() + ' yt-dlp=' + !!ytdlpCmd());
    } catch (e) { console.error('引擎安装失败:', e.message); }
    finally { enginesInstalling = false; }
  }

  // 指令对账：另一条线暂停/取消/完成去重剔除本机任务时停本机引擎。
  // 剔除是直接删行（cur=null），必须靠 activeTaskInfo 快照拿到 kind/hash 停引擎，
  // 否则电驴/aria2 会成孤儿继续下、干重复活（用户定：同地址直接剔除）。
  async function reconcileActiveTasks() {
    for (const id of [...activeTasks]) {
      let cur;
      try { cur = await taskStore.getLight(id); } catch { continue; } // 账本暂时连不上：这轮不动，别误杀正在下的
      if (!cur || ['paused', 'cancelled', 'done', 'failed'].includes(cur.status)) {
        await stopTask(cur || activeTaskInfo.get(id) || { id }).catch(() => {});
        if (!cur) fs.rmSync(path.join(INCOMING, id), { recursive: true, force: true });
        releaseTask(id);
        continue;
      }
      // 已同时下载同地址的竞态兜底（重要指令）：本机是后到重复行时，
      // 立刻停引擎删行释放名额，releaseTask 紧接着调度下一个不同地址。
      // 对账 10 秒一轮 + 轻量 hash 查询，最多约 10 秒发现，不烧账本流量。
      if (['downloading', 'uploading', 'queued'].includes(cur.status)) {
        const keeper = await findDuplicateKeeper(cur).catch(() => null);
        if (keeper) {
          await stopTask(cur).catch(() => {});
          cooldownUntil.delete(id);
          try { fs.rmSync(path.join(INCOMING, id), { recursive: true, force: true }); } catch {}
          await taskStore.remove(id);
          noteDedupe(cur, keeper, 'reconcile');
          console.log('对账去重：后到线停引擎剔除重复任务', cur.name, '保留:', keeper.name || keeper.id, keeper.status);
          releaseTask(id);
        }
      }
    }
  }

  // 老行 state_small 分批回填（只主控跑，低频小批不抢池）：每批 40 行
  // detoast 提取小键，批间歇 800ms；回填完列表查询永不再碰大 stream_state。
  async function backfillStateSmall() {
    const prisma = getPrisma();
    if (!prisma || WORKER_MODE) return 0;
    let total = 0;
    for (let batch = 0; batch < 40; batch++) {
      const n = await prisma.$executeRawUnsafe(
        `UPDATE offline_tasks SET state_small=CASE
           WHEN COALESCE(stream_state,'') LIKE '{%' AND stream_state LIKE '%}'
             THEN ${smallStateSql('')}
           ELSE '{"_smallV":1}' END
         WHERE id IN (SELECT id FROM offline_tasks
           WHERE COALESCE(state_small,'') NOT LIKE '%"_smallV"%'
           ORDER BY updated_at DESC LIMIT 40)`).catch(e => {
             console.error('state_small 回填失败:', String(e.message || e).slice(0, 160)); return 0; });
      total += Number(n) || 0;
      if (!Number(n)) break;
      await new Promise(r => setTimeout(r, 800));
    }
    if (total) console.log('state_small 回填完成 rows=' + total);
    return total;
  }
  async function init() {
    setTimeout(() => installEngines().catch(() => {}), WORKER_MODE ? 5000 : 60000); // 第二线专职下载，引擎尽快装；华盛顿推迟防抢内存
    state.amule = !!njBin();
    state.aria2 = hasBin('aria2c');
    fs.mkdirSync(INCOMING, { recursive: true });
    await recoverRestartTasks().catch(() => {}); // 重启前下载中优先恢复，原线路排队最前
    await promotePausedTasks(true).catch(() => {}); // 再把全部暂停入队，保住断点残留不被清理
    await cleanupStale();
    // 修正旧版误报的空间失败：进度停在元数据阶段 99%、错误是“未知错误（退出码1）”的，
    // 改成明确提示并清掉残留；磁力/直链大文件现在能边下边转存，提示点重试即可
    for (const t of (await taskStore.listByStatuses(['failed'], 500).catch(() => []))
      .filter(t => t.size)) {
      const dir = path.join(INCOMING, t.id);
      const err = spaceError(t.size, dirDiskBytes(dir));
      if (err && /未知错误|退出码|磁盘|空间|下不下/.test(t.error || '')) {
        cleanupImpossiblePartial(t, dir);
        const msg = streamable(t.kind) && shouldStream(t.size)
          ? `文件 ${fmtMB(t.size)} 比较大，之前因服务器空间不足失败。现在支持边下边转存，点重试即可顺序下载、满 4MB 转存电报`
          : '下载失败：服务器磁盘空间不足。' + err;
        await taskStore.update(t.id, { progress: 0, error: msg }).catch(() => {});
      }
    }
    // 下载完成监测：重启先扫一遍，与已完成同地址的排队/下载中任务自动取消剔除，不恢复重复下载
    await dedupeDoneDuplicates().catch(() => {});
    // 恢复未完成任务：全部先入队，最多 2 个同时下（重启不能一股脑全拉起来把内存撑爆）。
    // 只自动重试“引擎没装好”类失败，磁盘不足等失败等用户点重试，别重启就反复下满磁盘
    const tasks = await taskStore.listByStatuses(['downloading', 'queued', 'uploading', 'failed'], 1000).catch(() => []); // 重启恢复覆盖全部未完成，老排队不被挤出
    for (const t of tasks.filter(t => mine(t) && restartPriorityOf(t)?.phase !== 'restart-queued' && (['downloading', 'queued', 'uploading'].includes(t.status)
      || (t.status === 'failed' && /引擎安装|引擎启动|安装超时/.test(t.error || ''))
      // 退出码13残留文件白失败（VPS S01E07/08/09 实测）：重启自动重新排队，
      // 新版 allow-overwrite+自动改名重试处理，不用用户逐个点重试
      || (t.status === 'failed' && /文件已经存在|退出码 ?13/.test(t.error || ''))
      // 分片校验失败可自动修复（对账补尾片/定位缺口补整片），重启后自动排队重试，
      // 已转存分片不重传；修复再失败就停在 failed 等用户，不循环
      || (t.status === 'failed' && t.mode === 'stream'
        && /分片数对不上|位置不明|转存大小对不上|合并分片/.test(t.error || ''))))) {
      await taskStore.update(t.id, { status: 'queued',
        error: `排队中：重启后恢复，前面任务完成/失败/取消后自动开始（最多 ${MAX_CONCURRENT} 个同时下载）` }).catch(() => {});
    }
    // 补发真丢失的完成通知：只华盛顿发（第二线完成也由它统一发，CAS 防双发）
    if (!WORKER_MODE) {
      await resendLostDoneNotifications().catch(e => console.error('补发完成通知出错:', e.message));
      setInterval(() => resendLostDoneNotifications().catch(() => {}), 60000).unref?.();
    }
    await workerHeartbeat().catch(() => {});
    setInterval(() => workerHeartbeat().catch(() => {}), 60000).unref?.();
    if (WORKER_ID === UK_SFO) {
      ukSfoCapWatchdog().catch(() => {}); // 开机先查：已超余量线立刻暂停，不等调度
      setInterval(() => ukSfoCapWatchdog().catch(() => {}), 5000).unref?.();
    }
    // 指令轮询：面板在华盛顿暂停/取消/删除新加坡任务时，本机看到状态变化停引擎；
    // 华盛顿看门狗：新加坡租约过期（掉线）的下载中任务收回华盛顿续传
    setInterval(async () => {
      try {
        await reconcileActiveTasks();
        if (!WORKER_MODE) {
          const prisma = getPrisma();
          if (prisma) {
            const expired = await prisma.$queryRawUnsafe(
              `SELECT id, kind, link FROM offline_tasks
               WHERE status IN ('downloading','uploading') AND COALESCE(assigned_worker,'') IN ('sin','idx','idx-tw','idx-fr','vela-hk','vps-us','cf-http','vps-film','uk-test')
                 AND lease_until IS NOT NULL AND lease_until < NOW() - INTERVAL '2 minutes'`).catch(() => []);
            for (const row of expired || []) {
              const to = await assignWorker(row.kind, row.link, { excludeCf: true }).catch(() => 'idx');
              await prisma.$executeRawUnsafe(
                `UPDATE offline_tasks SET status='queued', assigned_worker=$2, worker_id='',
                   lease_until=NULL, error='下载线掉线，已换线接管续传…', updated_at=NOW()
                 WHERE id=$1 AND status IN ('downloading','uploading')`, row.id, to).catch(() => {});
            }
          }
        }
      } catch {}
    }, 20000).unref?.(); // 主控低频：20秒对账（重复行被删/同地址后到线停引擎，轻量查询）
    // 延迟几秒再出队：面板先起来、引擎延迟安装，别开机瞬间全挤在一起
    setTimeout(() => scheduleQueue().catch(() => {}), 8000);
    setInterval(poll, 15000); // 主控低频：电驴找源计时15秒一查，满60秒换线精度足够
    setInterval(() => probeWatchdogTick().catch(() => {}), 5000).unref?.(); // 纯内存计时，保60秒换线精度，不查库
    setInterval(() => scheduleQueue({ force: false }).catch(() => {}), 120000); // 主控低频：队列看门狗2分钟（指纹跳过+事件触发为主）
    setInterval(() => { if (activeTasks.size < MAX_CONCURRENT) scheduleQueue({ force: false }).catch(() => {}); }, 10000).unref?.(); // 空名额10秒内补领（指纹一行查询），5条不空等
    setInterval(async () => { // 合并：出错重试到点+暂停自动入队，30秒一轮（原两个10秒定时器）
      await promoteDueAutoRetries().catch(() => {});
      const n = await promotePausedTasks().catch(() => 0);
      if (n) scheduleQueue().catch(() => {});
    }, 30000).unref?.();
    poll().catch(() => {});
    if(sourceProbeLine.isProbeExecutor(WORKER_ID)){ // 测源永不停（香港线主测，IDX线备用）
      setTimeout(()=>{for(let i=0;i<3;i++)probeLineTick().catch(()=>{});},3000).unref?.(); // 测源3条并行专挑快源
      probeLineTimer=setInterval(()=>{for(let i=0;i<3;i++)probeLineTick().catch(()=>{});},5000); probeLineTimer.unref?.();
    }
    if (!WORKER_MODE) setTimeout(() => backfillStateSmall().catch(() => {}), 15000).unref?.();
    // 没源自动清：只主控（下载线 WORKER_MODE 不跑、备用影视不调 init），
    // 开机错峰 5 分钟后首扫、之后 10 分钟一轮；默认 dry-run 只记不删，
    // NO_SOURCE_AUTO_CLEAN=on 才真删、=off 停扫（改环境须重启）。
    if (!WORKER_MODE && NO_SOURCE_AUTO_CLEAN_MODE !== 'off') {
      const tickNoSource = () => autoCleanupNoSource(
        { dryRun: NO_SOURCE_AUTO_CLEAN_MODE !== 'on' }).catch(() => {});
      setTimeout(tickNoSource, 5 * 60000).unref?.();
      setInterval(tickNoSource, 10 * 60000).unref?.();
    }
  }

  async function createTorrentTask(buffer, fileName, req, chatId) {
    if (!buffer || buffer.length < 10) throw new Error('种子文件是空的');
    if (buffer.length > 5 * 1024 * 1024) throw new Error('种子文件太大了（上限 5MB）');
    const meta = parseTorrent(buffer);
    if (meta.size && overMax(meta.size))
      throw new Error(`种子内容 ${fmtSize(meta.size)} 超过上限 ${MAX_LABEL}`);
    const r = ready();
    if (!r.ok) throw new Error(r.error);
    await cleanupStale();
    // 下载完成监测：同一种子已下好/在下，不重复排队
    const pseudo = { link: 'torrent-file:' + buffer.toString('base64'),
      name: cleanShareName(meta.name || fileName), size: meta.size };
    const hist = await findHistoricalDuplicate(pseudo).catch(() => null);
    if (hist) { noteDedupe(pseudo, { name: hist.name, status: 'done' }, 'submit-torrent-history');
      await auditHistoricalDuplicates().catch(() => {});
      return { task: { id: hist.taskId || ('history:' + hist.shareCode), name: hist.name,
        shareCode: hist.shareCode, status: 'done' }, duplicate: true, alreadyDone: true, history: hist }; }
    const tasks = await taskStore.findSameAddress(pseudo);
    const doneDup = tasks.find(t => t.status === 'done' && sameTaskKey(t, pseudo));
    if (doneDup) { noteDedupe(pseudo, doneDup, 'submit-torrent-done');
      await dedupeDoneDuplicates(); return { task: doneDup, duplicate: true, alreadyDone: true }; }
    const existing = tasks.find(t => sameTaskKey(t, pseudo)
      && ['downloading', 'uploading', 'queued'].includes(t.status));
    if (existing) { noteDedupe(pseudo, existing, 'submit-torrent-existing');
      await rememberNotify(existing, chatId); const c=pendingCtx.get(existing.id); if(c) c.chatId=chatId; return { task: existing, duplicate: true }; }
    // 大种子走边下边转存，不再被卷大小拦
    const task = { id: crypto.randomUUID(), link: pseudo.link,
      kind: 'torrent', name: cleanShareName(meta.name || fileName), size: meta.size, hash: '', status: 'downloading', assignedWorker: await assignWorker('torrent') };
    await taskStore.create(task);
    await enqueueTask(task, req, chatId);
    return { task };
  }

  async function retryTask(id, req, chatId) {
    // 按 id 直查：旧版 list(200) 窗口外老失败任务点「继续」会报任务不存在
    const t = await taskStore.getLight(id).catch(() => null);
    if (!t) return { ok: false, error: '任务不存在' };
    if (running.has(id) || ['downloading', 'uploading', 'queued'].includes(t.status))
      return { ok: false, error: '这个任务已经在下载了' };
    if (t.status === 'done') return { ok: false, error: '这个任务已经完成了' };
    const hist = await findHistoricalDuplicate(t).catch(() => null);
    if (hist) {
      noteDedupe(t, { name: hist.name, status: 'done' }, 'retry-history');
      await stopTask(t).catch(() => {});
      fs.rmSync(path.join(INCOMING, t.id), { recursive: true, force: true });
      await taskStore.remove(t.id); releaseTask(t.id);
      return { ok: false, alreadyDone: true, history: hist,
        error: '这个文件历史库/影视站已经有了，重复任务已自动剔除，不再下载' };
    }
    // 下载完成监测：同地址已有完成任务，这个重复任务自动取消剔除，不再继续下
    const doneDup = (await taskStore.listDoneRecent(500).catch(() => []))
      .find(x => x.id !== t.id && sameTaskKey(x, t));
    if (doneDup) {
      noteDedupe(t, doneDup, 'retry-done');
      await stopTask(t).catch(() => {});
      fs.rmSync(path.join(INCOMING, t.id), { recursive: true, force: true });
      await taskStore.remove(t.id);
      releaseTask(t.id);
      return { ok: false, alreadyDone: true, error: '这个地址已经下载完成了，重复任务已自动取消剔除，看「已下载完成」里的播放/下载' };
    }
    await cleanupStale();
    const dir = path.join(INCOMING, t.id);
    if (!streamable(t.kind) || !shouldStream(t.size)) {
      const err = spaceError(t.size, dirDiskBytes(dir));
      if (err) {
        const msg = '下载失败：服务器磁盘空间不足。' + err;
        cleanupImpossiblePartial(t, dir);
        await taskStore.update(t.id, { error: msg, progress: 0 });
        return { ok: false, error: msg };
      }
    }
    t.status = 'downloading';
    await setAutoRetry(t, { failures: 0, phase: 'manual-active' }).catch(() => {});
    t.assignedWorker = await assignWorker(t.kind, t.link);
    const pct = t.mode === 'stream' && t.size
      ? Math.min(99, Math.round((t.uploadedBytes || 0) / t.size * 100))
      : t.size ? Math.min(99, Math.round(dirDiskBytes(dir) / t.size * 100)) : 0;
    await taskStore.update(t.id, { status: 'downloading', progress: pct, assignedWorker: t.assignedWorker,
      error: t.mode === 'stream' ? '重试中：从已转存处续传…' : '重试中：续传已下部分…' });
    await enqueueTask(t, req, chatId);
    return { ok: true, task: t };
  }

  // 停引擎但不删任务/链接/已下部分：暂停和取消共用，之后可继续/重试续传
  async function stopTask(t) {
    const child = running.get(t.id);
    if (child) {
      if (child.stream) child.destroy(); else child.kill();
      running.delete(t.id);
    }
    if (t.kind === 'ed2k' && t.hash && state.amuleRunning) await njCmd(['--remote', 'cancel', t.hash]).catch(() => {});
    ed2kUploaders.delete(t.id);
    pendingCtx.delete(t.id);
  }
  async function pauseTask(id) {
    const t = await taskStore.getLight(id).catch(() => null); // 按id查，老任务不在list(50)里也不能看不见
    if (!t || !['downloading', 'queued', 'uploading'].includes(t.status)) return { ok: false, error: '只有排队/下载中的任务能暂停' };
    const wasMine = mine(t) || t.workerId === WORKER_ID;
    if (wasMine) await stopTask(t);
    await setRestartPriority(t, null).catch(() => {});
    await taskStore.update(id, { status: 'paused', speedKbs: 0,
      ...(wasMine ? { workerId: null } : {}),
      error: '已暂停，马上自动加入排队（断点/已转存部分保留）' });
    if (wasMine) await clearLease(id);
    releaseTask(id); // 本机名额释放；跨线任务等原线对账停引擎后自动入队，防双下
    const queued = await promotePausedTasks(true).catch(() => 0);
    await scheduleQueue().catch(() => {});
    return { ok: true, queued, autoQueued: queued > 0 };
  }
  // 一键全部暂停后自动入队（用户明确全部暂停都入队）：先停引擎，再把所有
  // paused 按三线负载转 queued；跨线引擎未停的等原线对账停后自动入队。
  async function pauseAll() {
    bulkPausing = true;
    let paused = 0;
    try {
      const tasks = await taskStore.listByStatuses(['downloading', 'queued', 'uploading'], 1000).catch(() => []); // 一键暂停覆盖全部进行中，不被新任务挤出
      for (const t of tasks) {
        const wasMine = mine(t) || t.workerId === WORKER_ID;
        if (wasMine) await stopTask(t).catch(() => {});
        cooldownUntil.delete(t.id);
        await taskStore.update(t.id, { status: 'paused', speedKbs: 0,
          ...(wasMine ? { workerId: null } : {}),
          error: '已一键全部暂停，马上自动加入排队（断点/已转存部分保留）' }).catch(() => {});
        if (wasMine) await clearLease(t.id);
        activeStreamTasks.delete(t.id); activeTaskInfo.delete(t.id); activeTasks.delete(t.id); pendingCtx.delete(t.id);
        paused++;
      }
    } finally { bulkPausing = false; }
    const queued = await promotePausedTasks(true).catch(() => 0);
    await scheduleQueue().catch(() => {});
    return { ok: true, paused, queued };
  }
  // 一键全部下载/继续：已取消/失败的全重新排队（暂停已自动入队，不在这里重复领；
  // 流式1个、超5GB独占等规矩照旧由 scheduleQueue 把关），已完成/在下的不动
  async function resumeAll(req, chatId) {
    const tasks = (await taskStore.listByStatuses(['cancelled', 'failed'], 500).catch(() => [])) // 一键全部下载覆盖全部失败/取消，老失败不漏
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    let resumed = 0, skipped = 0;
    for (const t of tasks) {
      cooldownUntil.delete(t.id); // 手动一键继续就不等卡住轮换的冷却了
      const r = await retryTask(t.id, req, chatId).catch(e => ({ ok: false, error: e.message }));
      if (r.ok) resumed++; else skipped++;
    }
    return { ok: true, resumed, skipped, total: tasks.length };
  }
  async function cancelTask(id) {
    const t = await taskStore.getLight(id).catch(() => null); // 按id查，老任务不在list(50)里也不能看不见
    if (!t) return false;
    if (t.status === 'done') return false;
    if (mine(t)) await stopTask(t);
    // 取消只停下载，任务和原始地址保留（之前非流式任务取消会删记录，网址就没了）
    await taskStore.update(id, { status: 'cancelled',
      error: t.mode === 'stream' && (t.uploadedBytes > 0 || t.chunkCount > 0)
        ? `已取消。原始地址保留，已转存 ${fmtMB(t.uploadedBytes)}（${t.chunkCount} 片）在电报会话；点「继续」可从已转存处续传，点「删除任务」才移除`
        : '已取消。原始地址保留，点「继续」可重新下载，点「删除任务」才移除' });
    releaseTask(id);
    return true;
  }
  // tracker 碎片清理（2026-12-20 用户批准）：magnet 的 &tr= 参数曾被切成
  // announce 碎片任务入队。严格匹配：kind=http、未完成、无分享码，且
  // name 是 announce/announce&tr=… 或 link 路径以 /announce 结尾带 tr 参数。
  // 剧集/正常任务/已完成/分享绝不命中。dryRun 只列不删。
  function isTrackerFragment(t) {
    if (!t || t.kind !== 'http' || t.status === 'done' || t.shareCode) return false;
    const name = String(t.name || '').trim();
    const link = String(t.link || '').trim();
    if (/^announce(\.php)?(&tr=.*)?$/i.test(name)) return true;
    if (/^https?:\/\/[^/]+\/announce(\.php)?(&tr=.*)?$/i.test(link)) return true;
    try {
      const u = new URL(link);
      const base = safeDecode(path.basename(u.pathname)) || '';
      if (/^announce(\.php)?$/i.test(base.split('&')[0])
        && (/[?&]tr=|&tr=/.test(link) || /tracker/i.test(u.hostname)
          || /^\/announce(\.php)?$/i.test(u.pathname))) return true;
    } catch { /* link 不是完整 URL 时只认 name 规则 */ }
    return false;
  }
  async function cleanupTrackerFragments(dryRun = true) {
    const tasks = await taskStore.listByStatuses(['downloading', 'queued', 'uploading', 'paused', 'failed', 'cancelled'], 1000).catch(() => []);
    const hits = tasks.filter(isTrackerFragment);
    const sample = hits.slice(0, 10).map(t => ({ id: t.id, name: t.name,
      kind: t.kind, status: t.status,
      link: String(t.link || '').slice(0, 120) }));
    if (dryRun) return { ok: true, dryRun: true, matched: hits.length, sample };
    let deleted = 0; const failed = [];
    for (const t of hits) {
      const r = await deleteTask(t.id).catch(e => ({ ok: false, error: e.message }));
      if (r.ok) deleted++; else failed.push({ id: t.id, error: r.error || '' });
      await new Promise(r2 => setTimeout(r2, 50)); // 主控低频，逐条轻删
    }
    return { ok: failed.length === 0, dryRun: false, matched: hits.length,
      deleted, failed, sample };
  }
  // ---------- 清理没下到的失败任务（用户 2026-12-23，口径修正版） ----------
  // 三区（拿不准归可救、不归可删）：
  // 🛟 可救·重新排队 R：failed、无进度/无转存分片/无分享码，且属可重试类——
  //   旧空间不足/边下边转存文案、aria2 退出码1/未知错误、引擎销毁、电报限流、
  //   网络/连接/超时/解析类（换线可能就通）、还没停死的（priority-wait 等
  //   还会自动重试）、以及创建时间在最近 48 小时内的（昨晚刚扔的新资源，
  //   不能当老死源清掉，用户 2026-12-23 补充）。重新排队不受 legacyRescueAt
  //   旧标记挡（a00f030 自动捞回只捞一次，再失败就停死，名单里堆了上百条
  //   空间不足类，就是这个原因）。
  // 🧹 可剔除 D：只剩真多次失败死源——autoRetry stopped/hard、非可重试类、
  //   无进度/无分片/无分享码、且创建时间超过 48 小时。
  // 🛟 中途停了·待救：failed/cancelled/paused 且有进度/分片，不删（见下）。
  // done/下载中/排队/上传中/暂停永不命中可救/可剔除。
  const CLEANUP_FRESH_MS = 48 * 3600 * 1000;
  const isRescuableError = msg =>
    /空间不足|边下边转存|磁盘|下不下|未知错误|退出码 ?1|引擎|destroyed|限流|Too Many|retry after|连接|网络|超时|timeout|ECONN|ETIMEDOUT|EAI_AGAIN|socket|解析|海外|返回空|spawn|ENOENT|ENOMEM|内存|找源中|正在找源/i
      .test(String(msg || ''));
  // 没源死源判定（用户 2026-12-31 口径）：failed、从没下载过（零进度/
  // 零已转存/零分片/无分享码）、累计失败>=3、错误是没找到片源类。
  // classify（手动面板/签名维护口）与自动清共用这一份，防两处正则漂移。
  const NO_SOURCE_RE = /没找到片源|找不到片源|没找到源|找不到源|各条线都找过|满 ?1 ?分钟没找到/;
  const NO_SOURCE_MIN_FAILURES = 3;
  function isNoSourceDead(t) {
    if (!t || t.status !== 'failed') return false;
    if (Number(t.progress || 0) > 0 || Number(t.uploadedBytes || 0) > 0
      || Number(t.chunkCount || 0) > 0 || t.shareCode) return false;
    const ar = autoRetryOf(t);
    if (Number(ar?.failures || 0) < NO_SOURCE_MIN_FAILURES) return false;
    return NO_SOURCE_RE.test(String(t.error || '') + ' ' + String(ar?.lastError || ''));
  }
  function classifyFailedCleanup(t, now = Date.now()) {
    if (!t || t.status !== 'failed') return null;
    if (Number(t.progress || 0) > 0 || Number(t.uploadedBytes || 0) > 0
      || Number(t.chunkCount || 0) > 0 || t.shareCode) return null;
    const ar = autoRetryOf(t);
    const errText = String(t.error || '') + ' ' + String(ar?.lastError || '');
    // 用户 2026-12-31：从没下到、没找到片源、连续3次重试的通通删，
    // 不受48h/可救文案挡（零进度/分片/分享已在上面前置拦截）。
    if (isNoSourceDead(t)) return 'D';
    const stopped = (ar && ['stopped', 'hard'].includes(ar.phase))
      || /已停下/.test(String(t.error || ''));
    const createdMs = t.createdAt ? new Date(t.createdAt).getTime() : 0;
    const fresh = createdMs > 0 && now - createdMs < CLEANUP_FRESH_MS;
    if (!stopped || fresh || isRescuableError(errText)) return 'R';
    return 'D';
  }
  // 中途停了·待救（用户 2026-12-23 硬约束）：failed/cancelled/paused 且已有
  // 进度/已转存分片的，绝不进可删名单，单列出来后面想办法救。
  // HTML 分享页误下坏任务：回到队伍大概率还会失败，建议剔除后重投真地址；
  // 但不替用户删，仍允许点回到队伍（用户 2026-12-23）。
  const isSharePageBadError = msg =>
    /HTML|分享页|没找到文件直链|不是文件|页面里没找到/i.test(String(msg || ''));
  function isRescueTask(t) {
    return t && ['failed', 'cancelled', 'paused'].includes(t.status)
      && (Number(t.progress || 0) > 0 || Number(t.uploadedBytes || 0) > 0
        || Number(t.chunkCount || 0) > 0);
  }
  async function listFailedCleanup() {
    const tasks = await taskStore.listByStatuses(['failed', 'cancelled', 'paused'], 1000).catch(() => []);
    const items = [], requeue = [], rescue = [];
    for (const t of tasks) {
      if (isRescueTask(t)) {
        rescue.push({ id: t.id, name: t.name, kind: t.kind, status: t.status,
          progress: Math.round(Number(t.progress || 0)),
          uploadedMB: Math.round(Number(t.uploadedBytes || 0) / 104857.6) / 10,
          chunkCount: Number(t.chunkCount || 0),
          error: String(t.error || '').slice(0, 160),
          sharePageBad: isSharePageBadError(t.error),
          createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : null });
        continue;
      }
      const cat = classifyFailedCleanup(t);
      if (!cat) continue;
      const row = { id: t.id, name: t.name, kind: t.kind, cat,
        error: String(t.error || '').slice(0, 160),
        failures: Number(autoRetryOf(t)?.failures || 0),
        noSource: isNoSourceDead(t),
        createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : null };
      (cat === 'R' ? requeue : items).push(row);
    }
    return { ok: true, total: items.length, items,
      requeueTotal: requeue.length, requeue,
      rescueTotal: rescue.length, rescue };
  }
  // 可救批量重新排队：逐 id 复核口径，清 autoRetry 停止/legacyRescueAt 旧标记，
  // 改 queued 排队尾（queuedAt 逐条递增错开，不一股脑冲），自动分流下载。
  async function requeueFailedTasks(ids) {
    const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    const { requeue } = await listFailedCleanup();
    let queued = 0; const skipped = [];
    for (const it of requeue) {
      if (want && !want.has(String(it.id))) continue;
      const cur = await taskStore.getLight(it.id).catch(() => null);
      if (!cur || classifyFailedCleanup(cur) !== 'R') { skipped.push(it.id); continue; }
      cooldownUntil.delete(it.id);
      const assignedWorker = await assignWorker(cur.kind, cur.link).catch(() => WORKER_ID);
      await setAutoRetry(cur, { failures: 0, phase: 'normal-queued',
        failedAt: Date.now(), retryAt: null, queuedAt: Date.now() + queued * 1000,
        lastError: '' }).catch(() => {});
      await taskStore.update(it.id, { status: 'queued', assignedWorker,
        workerId: null, speedKbs: 0,
        error: '可救任务已重新排队（边下边转存，自动分流，排在队尾）' }).catch(() => {});
      await clearLease(it.id).catch(() => {});
      queued++;
      await new Promise(r2 => setTimeout(r2, 30)); // 主控低频
    }
    if (queued) setTimeout(() => scheduleQueue().catch(() => {}), 300);
    return { ok: true, queued, skipped: skipped.length,
      remaining: (await listFailedCleanup()).requeueTotal };
  }
  // 待救回到队伍（用户 2026-12-23：中途停了2条没看到按钮）：逐 id 复核
  // isRescueTask，改 queued 排队尾，清 autoRetry 停止/legacyRescueAt 标记，
  // 保留 progress/uploaded_bytes/chunk_count/chunks_json 断点续传（不碰这些
  // 字段），assignedWorker 重新自动分流换线（ENOMEM 那条避开原线内存问题，
  // 调度无内存维度时靠自动分流+闲线偷活）。done/下载中/排队永不动。
  async function requeueRescueTasks(ids) {
    const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    const { rescue } = await listFailedCleanup();
    let queued = 0; const skipped = [];
    for (const it of rescue) {
      if (want && !want.has(String(it.id))) continue;
      const cur = await taskStore.getLight(it.id).catch(() => null);
      if (!cur || !isRescueTask(cur)) { skipped.push(it.id); continue; }
      cooldownUntil.delete(it.id);
      const assignedWorker = await assignWorker(cur.kind, cur.link).catch(() => WORKER_ID);
      await setAutoRetry(cur, { failures: 0, phase: 'normal-queued',
        failedAt: Date.now(), retryAt: null, queuedAt: Date.now() + queued * 1000,
        lastError: '' }).catch(() => {});
      await taskStore.update(it.id, { status: 'queued', assignedWorker,
        workerId: null, speedKbs: 0,
        error: '待救任务已回到队伍（断点续传，已转存分片不重下，排在队尾自动分流）' }).catch(() => {});
      await clearLease(it.id).catch(() => {});
      queued++;
      await new Promise(r2 => setTimeout(r2, 30)); // 主控低频
    }
    if (queued) setTimeout(() => scheduleQueue().catch(() => {}), 300);
    return { ok: true, queued, skipped: skipped.length,
      remaining: (await listFailedCleanup()).rescueTotal };
  }
  // 批量剔除：不信任前端名单，逐 id 重新读账本复核口径（只删 D 区，
  // 48 小时内/可救类服务端同样拦截）；前端没传 ids 时按当前 D 口径全删。
  // 剔除后同地址可重新扔进来（用户 2026-12-23）：清 dedupe_log 同名且
  // keeper 不是 done 的残留+冷却标记+失效历史缓存，keeper=done 绝不清。
  async function clearDedupeHistoryFor(task) {
    cooldownUntil.delete(task.id);
    historyIndexCache = null; historyIndexAt = 0;
    loadDedupeLocal();
    const before = dedupeLocal.length;
    dedupeLocal = dedupeLocal.filter(r =>
      !(r.name === task.name && r.keeperStatus !== 'done'));
    if (dedupeLocal.length !== before) saveDedupeLocal();
    const prisma = getPrisma();
    if (prisma && await ensureDedupeTable(prisma))
      await prisma.$executeRawUnsafe(
        `DELETE FROM dedupe_log WHERE name=$1 AND COALESCE(keeper_status,'')<>'done'`,
        String(task.name || '')).catch(() => {});
  }
  async function cleanupFailedTasks(ids) {
    const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    const { items } = await listFailedCleanup();
    let deleted = 0; const skipped = [];
    for (const it of items) {
      if (want && !want.has(String(it.id))) continue;
      const cur = await taskStore.getLight(it.id).catch(() => null);
      if (!cur || classifyFailedCleanup(cur) !== 'D') { skipped.push(it.id); continue; }
      const r = await deleteTask(it.id).catch(e => ({ ok: false, error: e.message }));
      if (r.ok) { deleted++; await clearDedupeHistoryFor(cur).catch(() => {}); }
      else skipped.push(it.id);
      await new Promise(r2 => setTimeout(r2, 30)); // 主控低频
    }
    return { ok: true, deleted, skipped: skipped.length,
      remaining: (await listFailedCleanup()).total };
  }
  // ---------- 没源自动清（2026-12-31 口径，dry-run 先行） ----------
  // 自动清比手动多两道闸：①phase 必须已停死（stopped/hard），还挂着
  // priority-wait/normal-queued 的会自动重试，不抢；②第 3 次失败后
  // 30 分钟宽限（failedAt 起算，缺失退 updatedAt，都没有不删），给
  // 用户看见/手动继续留窗口。模式 NO_SOURCE_AUTO_CLEAN=dry-run（默认，
  // 只扫只记不删）|on（真删）|off；部署新代码默认不删，真删须显式改
  // 环境并重启。只主控 init() 起定时器，下载线/备用影视不跑。
  const NO_SOURCE_GRACE_MS = Number(deps.noSourceGraceMs || 30 * 60 * 1000);
  const NO_SOURCE_AUTO_CLEAN_MODE = String(deps.noSourceAutoCleanMode
    || process.env.NO_SOURCE_AUTO_CLEAN || 'dry-run').toLowerCase();
  const NO_SOURCE_AUTO_CLEAN_LIMIT = 50; // 单轮上限，主控低频防账本突发
  function noSourceFailedAt(t) {
    const ar = autoRetryOf(t);
    const ms = Number(ar?.failedAt || 0)
      || (t.updatedAt ? new Date(t.updatedAt).getTime() : 0);
    return ms > 0 ? ms : null;
  }
  function isNoSourceAutoClean(t, now = Date.now()) {
    if (!isNoSourceDead(t)) return false;
    const ar = autoRetryOf(t);
    if (!ar || !['stopped', 'hard'].includes(ar.phase)) return false;
    const failedAt = noSourceFailedAt(t);
    return !!failedAt && now - failedAt >= NO_SOURCE_GRACE_MS;
  }
  let noSourceAutoCleanRunning = false;
  async function autoCleanupNoSource(opts = {}) {
    const dryRun = opts.dryRun !== false;
    const now = Number(opts.now || Date.now());
    const limit = Math.max(1, Number(opts.limit || NO_SOURCE_AUTO_CLEAN_LIMIT));
    if (noSourceAutoCleanRunning)
      return { ok: true, skipped: 'running', dryRun, matched: 0, eligible: 0, deleted: 0 };
    noSourceAutoCleanRunning = true;
    try {
      const tasks = await taskStore.listByStatuses(['failed'], 1000).catch(() => []);
      const dead = tasks.filter(isNoSourceDead);
      const eligible = dead.filter(t => isNoSourceAutoClean(t, now));
      const sample = eligible.slice(0, 10).map(t => ({ id: t.id, name: t.name,
        failures: Number(autoRetryOf(t)?.failures || 0),
        failedAt: noSourceFailedAt(t) ? new Date(noSourceFailedAt(t)).toISOString() : null }));
      let deleted = 0; const skipped = [];
      if (!dryRun) {
        for (const it of eligible.slice(0, limit)) {
          const cur = await taskStore.getLight(it.id).catch(() => null);
          if (!cur || !isNoSourceAutoClean(cur, now)) { skipped.push(it.id); continue; }
          const r = await deleteTask(it.id).catch(e => ({ ok: false, error: e.message }));
          if (r.ok) { deleted++; await clearDedupeHistoryFor(cur).catch(() => {}); }
          else skipped.push(it.id);
          await new Promise(r2 => setTimeout(r2, 30)); // 主控低频
        }
      }
      const trace = { at: new Date(now).toISOString(), dryRun,
        mode: NO_SOURCE_AUTO_CLEAN_MODE, matched: dead.length,
        eligible: eligible.length, waitingGrace: dead.length - eligible.length,
        deleted, skipped: skipped.length, capped: eligible.length > limit,
        sample };
      state.lastNoSourceAutoClean = trace; // health 留痕（内存态，重启清零）
      console.log(`没源自动清${dryRun ? '(dry-run只记不删)' : ''}: 没源死源 ${trace.matched}，`
        + `过宽限 ${trace.eligible}，宽限内 ${trace.waitingGrace}，已删 ${deleted}`
        + (sample.length ? `，样例 ${sample.map(s => s.name).join(' / ').slice(0, 160)}` : ''));
      return { ok: true, ...trace };
    } finally { noSourceAutoCleanRunning = false; }
  }
  // 测源线执行层（用户 2026-12-31）：探源结果落账。测通扔下载线优先，
  // 5分钟内3次失败零进度删清历史，有进度/分片/分享绝不碰。
  // 探源动作本身由测源 worker 调用本函数汇报；默认未启用探源 worker 时不跑。

  // 测源专线执行器（idx-ts-probe，8081）：永不停连续测排队零进度地址，
  // 只探源不下载不转存；测通立刻扔下载线待源优先，接着测下一条。
  let probeLineRunning=0, probeLineTimer=null, probeLineStartedAt=0;
  // 测源计数不清零（用户2027-01-01）：已测/测通/没源/删除是累计数，
  // 执行线重启后从账本心跳（app_workers.traffic_json.probe）恢复最大值，
  // 不从0重数；两条执行线谁接替都取历史最大，只增不减。
  let probeCounts=null;
  async function loadProbeCounts(){
    if(probeCounts) return probeCounts;
    const base={verified:18,failed:226,deleted:0,probed:250}; // 2027-01-01 16:53用户截图实数作地板，清零前已测250/测通18/没源226，恢复只增不减
    try{ const prisma=getPrisma();
      if(prisma){ const rows=await prisma.$queryRawUnsafe(
        `SELECT traffic_json FROM app_workers WHERE worker_id IN ('vela-hk','idx-ts-probe')`).catch(()=>[]);
        for(const r of rows||[]){ try{ const pr=JSON.parse(r.traffic_json||'{}').probe||{};
          for(const k of Object.keys(base)) base[k]=Math.max(base[k],Number(pr[k])||0); }catch{} } }
    }catch{}
    const prev=state.sourceProbeLine||{};
    for(const k of Object.keys(base)) base[k]=Math.max(base[k],Number(prev[k])||0);
    probeCounts=base; return probeCounts;
  } const PROBE_PARALLEL=3; let probeCandCache={at:0,tasks:[]};
  const probeWithTimeout=(p,ms,fb)=>Promise.race([Promise.resolve(p).catch(()=>fb),new Promise(r=>setTimeout(()=>r(fb),ms))]);
  async function probeOneSource(task,onSpeed,slot=0){ let speedKbs=0; const setSpeed=v=>{speedKbs=Math.max(speedKbs,Math.round(Number(v)||0)); try{onSpeed&&onSpeed(speedKbs)}catch{}}; const done=(ok)=>({ok:!!ok,speedKbs});
    const link=String(task.link||'');
    try{
      if(task.kind==='http'||/^https?:/i.test(link)){
        const t0=Date.now();
        const r=await fetch(fetchUrl(link),{headers:{Range:'bytes=0-1048575'},signal:AbortSignal.timeout(60000),redirect:'follow'});
        if(!r.ok&&r.status!==206) return done(false);
        let got=0; const reader=r.body&&r.body.getReader?r.body.getReader():null;
        if(reader){ while(got<1048576){ const {done:rd,value}=await reader.read(); if(rd)break;
          got+=value?value.length:0; setSpeed(got/1024/Math.max(0.1,(Date.now()-t0)/1000)); }
          try{await reader.cancel()}catch{} }
        else { const buf=Buffer.from(await r.arrayBuffer().catch(()=>new ArrayBuffer(0))); got=buf.length;
          setSpeed(got/1024/Math.max(0.1,(Date.now()-t0)/1000)); }
        return done(got>0); // 真拿到字节+真实速度才算测通
      }
      if(task.kind==='video'){
        const cmd=await ensureYtDlp().catch(()=>null); if(!cmd) return done(false);
        return done(await new Promise(resolve=>{
          const c=spawn(cmd.bin,[...cmd.prefix,'-J','--skip-download',link],{stdio:['ignore','pipe','pipe']});
          let out=''; const to=setTimeout(()=>{try{c.kill('SIGTERM')}catch{} resolve(false)},60000);
          c.stdout.on('data',d=>{out+=d; if(out.length>200000){clearTimeout(to);try{c.kill('SIGTERM')}catch{} resolve(true)}});
          c.on('error',()=>{clearTimeout(to);resolve(false)});
          c.on('close',code=>{clearTimeout(to);resolve(code===0&&out.trim().startsWith('{'))});
        }));
      }
      if(task.kind==='ed2k'){
        if(!link) return done(false); // 空地址不测（列表投影带hash时link为空，须先取全行）
        if(!await ensureAmule().catch(()=>false)) return done(false);
        await njCmd(['--remote','add',link],20000).catch(()=>{});
        for(let i=0;i<7;i++){ await new Promise(r=>setTimeout(r,5000)); // 电驴35秒没源跳下一条，不耗满60秒
          const d=await njCmd(['--remote','downloads'],10000).catch(()=>({out:''}));
          // 只认本任务段落：有源正在发送或真实速度>0才测通（旧版全表任意
          // downloading 就判通，测速0白色卡2片，2027-01-01 修）
          const v=sourceProbeLine.ed2kProbeVerdict(d.out,task.hash,task.name);
          if(v.speedKbs>0) setSpeed(v.speedKbs);
          if(v.ok) return done(true); }
        return done(false);
      }
      // magnet/torrent/ftp：aria2 只探源，拿到字节/peers供数即停删残留
      if(!hasBin('aria2c')) return done(false);
      const dir=path.join(DATA_DIR,'source-probe',task.id); fs.mkdirSync(dir,{recursive:true});
      const input=task.kind==='torrent'&&link.startsWith('torrent-file:')
        ? (()=>{const f=path.join(dir,'probe.torrent');fs.writeFileSync(f,Buffer.from(link.slice(13),'base64'));return f})() : sanitizeMagnetForWorker(link,WORKER_ID);
      return done(await new Promise(resolve=>{
        // 测源磁力参数与正常下载线完全同口径（2027-01-01 深查：旧版缺 tracker
        // 筛选/DHT入口/peer-id/加密设置，下载线能找到源、测源却0速测不通）
        const args=['--dir='+dir,'--seed-time=0','--file-allocation=none','--summary-interval=2',
          '--console-log-level=notice','--bt-tracker='+btTrackersFor(WORKER_ID).join(','),
          '--bt-exclude-tracker='+aria2ExcludeTrackersFor(WORKER_ID),'--bt-max-peers=200',
          '--listen-port='+(6893+slot*2),'--dht-listen-port='+(6894+slot*2),'--enable-dht=true','--enable-dht6=true','--enable-peer-exchange=true',
          '--dht-entry-point=router.bittorrent.com:6881','--dht-entry-point=dht.transmissionbt.com:6881',
          '--dht-entry-point=router.utorrent.com:6881','--dht-entry-point=dht.aelitis.com:6881',
          '--dht-entry-point=router.bitcomet.com:6881','--bt-request-peer-speed-limit=500K',
          '--bt-tracker-interval=120','--bt-require-crypto=false','--bt-min-crypto-level=plain',
          '--peer-id-prefix=-qB4550-','--peer-agent=qBittorrent/4.5.5',
          '--bt-tracker-connect-timeout=10','--bt-tracker-timeout=10',
          '--max-download-limit=1M','--max-overall-upload-limit=2M',input];
        const c=spawn(binPath('aria2c'),args,{stdio:['ignore','pipe','pipe']}); const probeT0=Date.now();
        let done=false, fastFail=null; const finish=v=>{if(done)return;done=true;clearTimeout(to);clearTimeout(fastFail);try{c.kill('SIGTERM')}catch{}
          setTimeout(()=>fs.rmSync(dir,{recursive:true,force:true}),500);resolve(v)};
        const to=setTimeout(()=>finish(false),60000);
        let probeCn=0, probeGotKib=0;
        fastFail=setTimeout(()=>{ if(probeGotKib<=0&&probeCn<=0) finish(false); },25000); // 25秒无peer无字节=死源，快速跳下一条不耗满60秒
        const on=d=>{const t=String(d);
          const m=t.match(/\[#[^\]]*?([\d.]+)\s*([KMG]i?B)\//i);
          const cn=t.match(/\bCN:(\d+)/); if(cn) probeCn=Number(cn[1]); const dl=t.match(/\bDL:([\d.]+)\s*([KMG]i?B)/i);
          if(dl) setSpeed(Number(dl[1])*({B:1/1024,KB:1,MB:1024,GB:1048576,KIB:1,MIB:1024,GIB:1048576}[dl[2].toUpperCase()]||1));
          // 真测：实际下载速度>0或已下字节>0才算测通（速度就是有效证明，用户2027-01-01）；
          // 只连上peer/拿到元数据不算，继续测到60秒上限，面板实时显示当前地址+KB/s。
          const dlKbs=dl?Number(dl[1])*({B:1/1024,KB:1,MB:1024,GB:1048576,KIB:1,MIB:1024,GIB:1048576}[dl[2].toUpperCase()]||1):0;
          const gotKib=m?Number(m[1])*({B:1/1024,KB:1,MB:1024,GB:1048576,KIB:1,MIB:1024,GIB:1048576}[m[2].toUpperCase()]||1):0;
          if(gotKib>0){probeGotKib=gotKib; setSpeed(gotKib/Math.max(1,(Date.now()-probeT0)/1000));} // 已下字节/秒=真实速度
          if(dlKbs>=64||gotKib>=1024) finish(true);}; // 白色门槛：测速≥64KB/s或已下1MB才扔，15KB/s弱源不算测通（用户2027-01-01下载太慢）
        c.stdout.on('data',on); c.stderr.on('data',on);
        c.on('error',()=>finish(false)); c.on('close',code=>finish(code===0));
      }));
    }catch{ return done(false); }
  }
  async function probeLineTick(){
    if(!sourceProbeLine.isProbeExecutor(WORKER_ID)) return;
    // 测源看门狗：单轮超100秒视为卡死（账本查询无超时曾让测源永久没反应），
    // 强制放行下一轮，锁靠 probingAt 75秒过期防双测
    if(probeLineRunning>=PROBE_PARALLEL) return; // 3条并行测源，快的先扔白色
    // 香港线 P2P 正常主测；IDX 测源线只在香港线心跳过期时接替，防 IDX 误判没源删好地址
    if(WORKER_ID===sourceProbeLine.PROBE_WORKER && await workerFresh('vela-hk').catch(()=>null)) return;
    const probeSlot=probeLineRunning; probeLineRunning++; probeLineStartedAt=Date.now();
    try{
      while(true){ // 永不停：测完一条立刻下一条，无候选等5秒再扫
        let tasks;
        if(Date.now()-probeCandCache.at<15000&&probeCandCache.tasks.length) tasks=probeCandCache.tasks; // 并行3条共享候选缓存，少查账本
        else { tasks=[...(await probeWithTimeout(taskStore.listByStatuses(['queued'],400),8000,[])),...(await probeWithTimeout(taskStore.listByStatuses(['failed'],400),8000,[]))];
          probeCandCache={at:Date.now(),tasks}; } // 没新地址从紫色队尾/红色失败拿重测
        const cands=tasks.filter(t=>sourceProbeLine.isProbeCandidate(t)&&(probeSlot>0||sourceProbeLine.probeTier(t)===0)) // 0号槽专等新地址，电报一扔第一时间测源
          .sort((a,b)=>{const ta=sourceProbeLine.probeTier(a),tb=sourceProbeLine.probeTier(b);
            if(ta!==tb) return ta-tb; // 新地址先测，已放行轮测随后，永不停测下一条
            if(ta>=1) return (Number(sourceProbeLine.probeStateOf(a)?.lastAt)||0)-(Number(sourceProbeLine.probeStateOf(b)?.lastAt)||0); // 轮测/红色最久没测的先
            const za=sourceProbeLine.zeroProgress(a)?0:1,zb=sourceProbeLine.zeroProgress(b)?0:1;
            return za-zb||(za?new Date(a.createdAt)-new Date(b.createdAt):new Date(b.createdAt)-new Date(a.createdAt));});
        let cand=null;
        for(const c of cands){ // 抢测源锁：同一条只许一条执行线测
          const claim=await probeWithTimeout(transitionNotifyState(c,st=>{ const sp=st.sourceProbeLine||{};
            if(Date.now()-(Number(sp.probingAt)||0)<75000&&sp.probingBy&&sp.probingBy!==WORKER_ID&&(sp.phase==='probing'||sp.reprobing)) return 'skip';
            // 轮测已放行地址时保持已放行状态，下载线照常接，不因轮测被堵
            st.sourceProbeLine=sp.phase==='probe-exhausted'
              ? {...sp,phase:'probe-exhausted',reprobing:true,probingBy:WORKER_ID,probingAt:Date.now()}
              : {...sp,phase:'probing',probingBy:WORKER_ID,probingAt:Date.now()}; }),8000,null);
          if(claim&&claim.ok){ cand=c; break; } }
        const prev=state.sourceProbeLine||{}; const counts=await loadProbeCounts(); // 共享累计对象，3槽并行一起加，重启从账本恢复
        if(!cand){ state.sourceProbeLine={worker:WORKER_ID,executor:WORKER_ID,label:'🛰️测源专线',idle:true,speedKbs:0,...counts,queue:sourceProbeLine.probeSkipCounts(tasks),last:prev.last||null,at:Date.now()}; await workerHeartbeat().catch(()=>{}); break; }
        // 列表投影带 hash 时 link 为空（TASK_LIST_COLS 防长串），测源必须取全行真地址，
        // 否则磁力/电驴测的是空地址、假测通测速0（2027-01-01 白色卡2片根因）
        { const full=await probeWithTimeout(taskStore.get(cand.id),8000,null);
          if(full&&full.link) cand={...cand,...full};
          else if(cand.kind==='magnet-bt'&&cand.hash) cand={...cand,link:'magnet:?xt=urn:btih:'+cand.hash}; }
        state.sourceProbeLine={worker:WORKER_ID,executor:WORKER_ID,label:'🛰️测源专线',idle:false,speedKbs:0,taskId:cand.id,name:String(cand.name||'').slice(0,80),kind:cand.kind,attempts:Math.min(3,(sourceProbeLine.probeStateOf(cand)?.attempts||0)+1),cycle:(sourceProbeLine.probeStateOf(cand)?.cycles||0)+(sourceProbeLine.probeTier(cand)>=1?1:0),from:cand.status==='failed'?'红色重测':sourceProbeLine.probeTier(cand)===1?'紫色轮测':'新地址',...counts,last:prev.last||null,startedAt:Date.now(),at:Date.now()};
        await workerHeartbeat().catch(()=>{});
        await taskStore.update(cand.id,{error:'🛰️测源专线实时测源中…（只测源不下载，测通扔下载线优先）'}).catch(()=>{});
        let lastBeat=0;
        const beatTimer=setInterval(()=>{ if(state.sourceProbeLine) state.sourceProbeLine.at=Date.now();
          workerHeartbeat().catch(()=>{}); },3000); beatTimer.unref?.();
        const pr=await probeWithTimeout(probeOneSource(cand,kbs=>{ if(state.sourceProbeLine) state.sourceProbeLine.speedKbs=kbs;
          if(Date.now()-lastBeat>2000){ lastBeat=Date.now(); workerHeartbeat().catch(()=>{}); } },probeSlot),75000,{ok:false,speedKbs:0})
          .finally(()=>clearInterval(beatTimer));
        const ok=pr&&pr.ok, speedKbs=(pr&&pr.speedKbs)||0;
        const r=await applyProbeResult(cand,ok,Date.now(),speedKbs);
        counts.probed++; if(r.action==='verified')counts.verified++; else if(r.action==='delete')counts.deleted++; else if(r.action==='retry'||r.action==='exhausted')counts.failed++;
        state.sourceProbeLine={worker:WORKER_ID,executor:WORKER_ID,label:'🛰️测源专线',idle:false,speedKbs,...counts,last:{name:String(cand.name||'').slice(0,80),ok,action:r.action,speedKbs,at:Date.now()},at:Date.now()};
        await workerHeartbeat().catch(()=>{});
        console.log('测源专线',cand.name,ok?'测通→待源优先等候':'没找到源',r.action);
        await new Promise(res=>setTimeout(res,300));
      }
    }catch(e){ console.error('测源专线 tick:',e.message); }
    finally{ probeLineRunning=Math.max(0,probeLineRunning-1); }
  }

  async function applyProbeResult(task, ok, now = Date.now(), speedKbs = 0) {
    const cur = await taskStore.getLight(task.id).catch(() => null) || task;
    if (cur.status && !['queued','failed'].includes(cur.status)) return { action: 'skip', reason: '已被下载线接走，轮测不打扰' };
    const r = sourceProbeLine.recordProbeResult(cur, ok, now, speedKbs);
    if (r.action === 'skip') return r;
    await transitionNotifyState(cur, st => { st.sourceProbeLine = r.state; }).catch(() => {});
    if (r.action === 'verified') {
      let assignedWorker = await assignWorker(cur.kind, cur.link).catch(() => WORKER_ID);
      // 白色快源香港先下（用户2027-01-01改：IDX接白色0速），3分钟没接IDX再接
      if (p2pEligible(cur.kind) && await workerFresh('vela-hk').catch(() => null)) assignedWorker = 'vela-hk';
      await setAutoRetry(cur, { failures: 0, phase: 'priority-queued',
        failedAt: null, retryAt: null, queuedAt: now, lastError: '' }).catch(() => {});
      await taskStore.update(cur.id, { status: 'queued', assignedWorker, workerId: null,
        speedKbs: 0, error: '🚀测源通过 · 待源优先等候中（测速 '+(Math.round(speedKbs)||0)+' KB/s，下载线满排最前，空槽优先下）' }).catch(() => {});
      await clearLease(cur.id).catch(() => {});
      setTimeout(() => scheduleQueue().catch(() => {}), 300);
    } else if (r.action === 'delete') { // 5分钟3次无效零进度：删清历史不死循环（用户定死）
      await deleteTask(cur.id).catch(() => {});
      await clearDedupeHistoryFor(cur).catch(() => {});
    } else if (r.action === 'exhausted') { // 有进度绝不删：3次没源放行；红色重测没通保持红色不复活
      if (cur.status === 'failed') {
        await taskStore.update(cur.id, { status: 'failed', workerId: null, speedKbs: 0,
          error: '🛰️测源红色重测没找到源 · 保持红色，稍后再轮测（不删）' }).catch(() => {});
      } else {
        await taskStore.update(cur.id, { status: 'queued', workerId: null, speedKbs: 0,
          error: '🛰️测源3次没找到源 · 放行下载线自己找源（自动删已搁置，不删）' }).catch(() => {});
        setTimeout(() => scheduleQueue().catch(() => {}), 300);
      }
      await clearLease(cur.id).catch(() => {});
    } else {
      await taskStore.update(cur.id, { status: 'queued', workerId: null, speedKbs: 0,
        error: `🛰️测源专线测源中：第 ${r.state.attempts}/3 次没找到源，先测下一条` }).catch(() => {});
      await clearLease(cur.id).catch(() => {});
    }
    return r;
  }
  // 只有删除才移除任务记录和本地残留；已转存到电报的分片/已生成分享不删
  async function deleteTask(id) {
    const t = await taskStore.getLight(id).catch(() => null); // 按id查，老任务不在list(50)里也不能看不见
    if (!t) return { ok: false, error: '任务不存在' };
    if (mine(t)) await stopTask(t);
    fs.rmSync(path.join(INCOMING, id), { recursive: true, force: true });
    await taskStore.remove(id);
    releaseTask(id);
    return { ok: true };
  }

  return { parseLink, parseTorrent, createTask, createTasks, extractDownloadLinks, createTorrentTask,
    listTasks: async () => { const ts = await taskStore.listForPanel(500, 300); // 非done500+done300分开取名额：排队再多也不挤出已完成（2026-12-23 修只显示43）
      for (const t of ts) if (['downloading', 'uploading'].includes(t.status)) {
        t.speedKbs = calibratedSpeedKbs(t); t.speedCalibrated = true; }
      state.taskDiag = ts.filter(t => t.mode === 'stream').map(t => {
        const cs = parseJsonSafe(t.chunksJson, []);
        return { status: t.status, size: t.size, uploadedBytes: t.uploadedBytes,
          chunkCount: t.chunkCount, chunksSum: cs.reduce((a, c) => a + (Number(c.size) || 0), 0),
          lastChunkSize: cs.length ? Number(cs[cs.length - 1].size) || null : null };
      });
      return ts; },
    cancelTask, retryTask, pauseTask, pauseAll, resumeAll, deleteTask, init, cfClaim, cfChunk, cfFinish, cfFail, cfHeartbeat,
    cleanupTrackerFragments, isTrackerFragment, listFailedCleanup, cleanupFailedTasks, requeueFailedTasks, requeueRescueTasks, classifyFailedCleanup,
    isNoSourceDead, isNoSourceAutoClean, autoCleanupNoSource, applyProbeResult, probeLineTick, probeOneSource,
    taskCounts: () => taskStore.counts(),
    workerTrafficRows, probeStatus,
    dedupeLog: limit => listDedupeLog(limit),
    dedupeCount: () => dedupeCount(),
    totalSpeed: () => taskStore.totalSpeed(),
    health: () => ({ workerId: WORKER_ID, workerMode: WORKER_MODE, downloadWorkerRoute: routeOf(), ed2k: !!njBin(), ed2kRunning: state.amuleRunning, aria2: hasBin('aria2c'), ytdlp: !!ytdlpCmd(), ytdlpImpersonate: !!(ytdlpCmd() && ytdlpCmd().impersonate),
      lineProxy: !!(deps.getLineProxy && deps.getLineProxy() && deps.getLineProxy().secret), error: state.error || undefined,
      streaming: [...running.values()].filter(h => h && h.stream).length,
      active: activeTasks.size, cap: MAX_CONCURRENT, maxConcurrent: MAX_CONCURRENT,
      workerCaps: WORKER_CAPS, autoWorkers: AUTO_WORKERS, cfWorker: CF_WORKER, cfCap: WORKER_CAPS[CF_WORKER], cfLastSeenAgoS: cfLastSeenAt ? Math.round((Date.now() - cfLastSeenAt) / 1000) : null, vpsFilmWorker: VPS_FILM, vpsFilmCap: WORKER_CAPS[VPS_FILM], vpsFilmLastSeenAgoS: vpsFilmLastSeenAt ? Math.round((Date.now() - vpsFilmLastSeenAt) / 1000) : null, ukSfoWorker: UK_SFO, ukSfoCap: WORKER_CAPS[UK_SFO], ukSfoLastSeenAgoS: ukSfoLastSeenAt ? Math.round((Date.now() - ukSfoLastSeenAt) / 1000) : null, velaWorker: VELA_HK, velaCap: WORKER_CAPS[VELA_HK], velaLastSeenAgoS: velaLastSeenAt ? Math.round((Date.now() - velaLastSeenAt) / 1000) : null, ukSfoDailyCapBytes: UK_SFO_DAILY_CAP_BYTES, ukSfoClaimBytes: UK_SFO_CLAIM_BYTES, ukSfoStopBytes: UK_SFO_STOP_BYTES, ukSfoTrafficCapped: ukSfoTrafficState().capped, ukSfoTodayBytes: ukSfoTrafficState().todayBytes, totalCap: AUTO_WORKERS.reduce((a, id) => a + (WORKER_CAPS[id] || 0), 0) + WORKER_CAPS[UK_SFO] + WORKER_CAPS[VPS_FILM] + WORKER_CAPS[CF_WORKER],
      activeStream: activeStreamTasks.size, maxStreamConcurrent: MAX_STREAM_CONCURRENT,
      streamStoreMB: Math.round([...EvictStore.byTask.values()].reduce((a, x) => a + (x.bytes || 0), 0) / 1048576),
      streamStores: EvictStore.byTask.size, rssMB: Math.round(process.memoryUsage().rss / 1048576),
      streamPeers: state.streamPeers || 0, streamDownloadedMB: state.streamDownloadedMB || 0,
      streamSpeedKBs: state.streamSpeedKBs || 0, streamStage: state.streamStage || '', streamPieceLen: state.streamPieceLen || 0,
      streamTasks: state.taskDiag || [], dedupedDone: state.dedupedDone || 0, lastDedupe: state.lastDedupe || null, lastPausedAutoQueue: state.lastPausedAutoQueue || null, lastRestartRecovery: state.lastRestartRecovery || null,
      notifyBacklog: state.notifyBacklog || { pending: 0, oldestMin: 0, lastSweepAt: null, lastSent: 0 }, historyAudit: state.historyAudit || null,
      // 本机实际在干的任务（不露文件名/地址）：kind/状态/进度/已转存/年龄，看得出谁在偷懒
      activeDetails: [...activeTasks].map(id => { const t = activeTaskInfo.get(id) || {};
        const h = running.get(id);
        return { kind: t.kind || '?', status: t.status || '?', size: t.size || null,
          progress: Math.round(t.progress || 0), uploadedBytes: t.uploadedBytes || 0,
          engine: h ? (h.stream ? 'stream' : 'aria2/fetch') : (t.kind === 'ed2k' ? 'ed2k' : 'probing'),
          claimedAgoS: t.claimedAt ? Math.round((Date.now() - t.claimedAt) / 1000) : null,
          probeElapsedS: t.probeElapsedS ?? null, speedKbs: t.speedKbs || 0,
          btDiag: (h && h.btDiag) || null, btTrackers: BT_TRACKERS.length,
          dhtNodes: (() => { try { return sharedBtClient && sharedBtClient.dht ? sharedBtClient.dht.nodes.length : null; } catch { return null; } })(),
          ageMin: t.createdAt ? Math.round((Date.now() - new Date(t.createdAt)) / 60000) : null }; }),
      lastScheduleAgoS: state.lastScheduleAt ? Math.round((Date.now() - state.lastScheduleAt) / 1000) : null, maxMB: MAX_MB, maxLabel: MAX_LABEL, bigExclusiveGB: 5,
      lastNoSourceAutoClean: state.lastNoSourceAutoClean || null, sourceProbeLine: state.sourceProbeLine || null,
      disk: diskInfo(DATA_DIR), tmpDisk: diskInfo('/tmp'), lastCleanup: state.lastCleanup || null }),
    _test: { btTrackersFor, sanitizeMagnetForWorker, sanitizeTorrentBuffer, aria2ExcludeTrackersFor, isDeadTracker, DEAD_TRACKER_HOSTS, makeStallTracker, spaceError, dirDiskBytes, parseAria2Summary, isFilePhase, aria2ErrorZh,
      shouldStream, aria2KeepDownloadOf, BT_PORT, ARIA2_PORT, ChunkUploader, repairGap, reloadPersistedChunks, shardLock, EvictStore, taskStore, runHttpStream, runBtStream, startStream,
      enqueueTask, scheduleQueue, releaseTask, activeTasks, activeTaskInfo, reconcileActiveTasks, running, MAX_CONCURRENT, MAX_STREAM_CONCURRENT, startStream,
      notifyDoneOnce, resendLostDoneNotifications, ensureAutoRepair, verifyShareChunks, saveStreamState, taskCounts: () => taskStore.counts(), parsePartMet, ed2kTransferPrefix, isEd2kStream,
      smallStateOf, backfillStateSmall, taskKey, sameTaskKey, normalizeBtih, btihBase32, findDuplicateKeeper, dedupeDoneDuplicates, noteDedupe, listDedupeLog, dedupeCount, findHistoricalDuplicate, auditHistoricalDuplicates, normalizeHistoryName, historyFileKey, overMax, MAX_LABEL, isBigTask, BIG_BYTES, runVideo, ensureYtDlp, ytdlpCmd,
      cleanupStale, assignWorker, onlineWorkers, ukSfoTrafficState, ukSfoCapWatchdog, UK_SFO_DAILY_CAP_BYTES, UK_SFO_CLAIM_BYTES, UK_SFO_STOP_BYTES, cfClaim, cfChunk, cfFinish, cfFail, cfEligible, CF_WORKER, p2pEligible, VPS_FILM, UK_SFO, workerLoads, rebalanceQueuedAssignments, AUTO_WORKERS, WORKER_CAPS, WORKER_NAMES, recoverAria2Exit13, mine, WORKER_ID, WORKER_MODE, makeStallTracker, STALL_DETECT_MS, FORCE_RETRY_MS, requeueStalled, cooldownUntil,
      classifyFailedCleanup, isNoSourceDead, isNoSourceAutoClean, autoCleanupNoSource, NO_SOURCE_GRACE_MS, NO_SOURCE_AUTO_CLEAN_MODE, isRescueTask, isRescuableError, isSharePageBadError, listFailedCleanup, cleanupFailedTasks, requeueFailedTasks, requeueRescueTasks, failTask, isEngineDestroyedError, isTelegramRateLimit, destroyBtClient, uploadLocalFile, resolveTaskSharePage, resolveShareCached, sharePageOf, probeWatch, probeWatchdogTick, registerProbeWatch, poll, promoteDueAutoRetries, promotePausedTasks, pausedAutoQueueOf, recoverRestartTasks, restartPriorityOf, queueRankOf, queueTimeOf, queueDemotionOf, setQueueDemotion, sourceProbeOf, setSourceProbe, autoRetryOf, isHardFailure, isLegacySpaceOrExit1, setAutoRetry, AUTO_RETRY_DELAY_MS, SOURCE_PROBE_MS, parseSpeedKBs, calibratedSpeedKbs, BT_TRACKERS, btAnnounceOpts, ensureBtClient, getBtClient } };
};
