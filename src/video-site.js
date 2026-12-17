'use strict';
/**
 * 全球视频网站解析（yt-dlp）：只支持公开、无 DRM、无需登录/付费的内容。
 * 不传 cookies、不带账号、不绕过付费墙/地区/年龄/会员限制；探到 DRM、
 * 私密、会员专享、需登录、直播，一律明确拒绝（见 assertPublicMeta /
 * mapYtDlpError），绝不换方法硬下。
 * 分类只决定走不走 yt-dlp：直链文件（.mp4/.zip 等）仍走原 aria2/流式，
 * 已知视频站域名或 /watch、/video/ 这类播放页地址走解析下载。
 */
const crypto = require('crypto');

// yt-dlp 支持的站点很多（1700+），这里列常见全球视频站域名后缀；
// 没列到的站，播放页路径特征（/watch、/video/ 等）也能识别。
const VIDEO_HOST_SUFFIXES = [
  // 全球
  'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'vimeo.com', 'dailymotion.com',
  'dai.ly', 'twitch.tv', 'tiktok.com', 'instagram.com', 'facebook.com', 'fb.watch',
  'twitter.com', 'x.com', 'reddit.com', 'streamable.com', 'soundcloud.com',
  'archive.org', 'wikimedia.org', 'wikipedia.org', 'ted.com', 'rumble.com',
  'odysee.com', 'bitchute.com', 'kick.com', 'mixcloud.com', 'bandcamp.com',
  'peertube.tv', 'loom.com', 'wistia.com', 'brightcove.com', 'jwplayer.com',
  // 中国
  'bilibili.com', 'b23.tv', 'youku.com', 'iqiyi.com', 'ixigua.com', 'acfun.cn',
  'mgtv.com', 'sohu.com', 'qq.com', '163.com', 'weibo.com', 'douyin.com',
  'kuaishou.com', 'huya.com', 'douyu.com', 'miaopai.com', 'pearvideo.com',
  'cctv.com', 'cntv.cn', '1905.com', 'pptv.com', 'le.com', 'tudou.com',
  // 日本/韩国/其他地区
  'nicovideo.jp', 'nico.ms', 'naver.com', 'kakao.com', 'afreecatv.com',
  'rutube.ru', 'vk.com', 'ok.ru', 'mail.ru', 'aparat.com', 'dailymotion.co.jp',
  'fc2.com', 'dmm.co.jp', 'abema.tv', 'tver.jp', 'gyao.yahoo.co.jp',
  // 欧美媒体（公开片段；付费/DRM 的会在解析阶段被拒）
  'bbc.co.uk', 'bbc.com', 'cnn.com', 'nbc.com', 'abc.com', 'cbs.com',
  'fox.com', 'pbs.org', 'arte.tv', 'france.tv', 'zdf.de', 'ardmediathek.de',
  'raiplay.it', 'rtve.es', 'vrt.be', 'nrk.no', 'svtplay.se', 'yle.fi',
  'cbc.ca', 'ctv.ca', 'abc.net.au', 'sbs.com.au', 'tvnz.co.nz',
  'hotstar.com', 'zee5.com', 'sonyliv.com', 'voot.com', 'mxplayer.in',
  'globo.com', 'uol.com.br', 'clarovideo.com', 'vix.com',
];
// 直链文件扩展名：走原直链下载，不进 yt-dlp（.m3u8/.mpd 是流清单，交给 yt-dlp）
const DIRECT_EXTS = new Set(('mp4 mkv avi mov webm flv wmv m4v mpg mpeg ts m2ts ' +
  'mp3 flac ogg wav m4a aac opus jpg jpeg png webp gif bmp svg pdf epub mobi ' +
  'zip rar 7z tar gz bz2 xz iso apk exe dmg bin txt doc docx xls xlsx ppt pptx').split(' '));

function hostMatches(host, suffix) {
  return host === suffix || host.endsWith('.' + suffix);
}

/** 判断 http(s) 地址是不是视频播放页（走 yt-dlp 解析），直链文件返回 false */
function classifyVideoUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return { isVideoPage: false }; }
  if (!/^https?:$/.test(u.protocol)) return { isVideoPage: false };
  const host = u.hostname.toLowerCase();
  const pathName = u.pathname.toLowerCase();
  const ext = (pathName.match(/\.([a-z0-9]{2,5})$/) || [])[1] || '';
  if (ext === 'm3u8' || ext === 'mpd') return { isVideoPage: true, host, site: host, stream: true };
  if (DIRECT_EXTS.has(ext)) return { isVideoPage: false, host };
  const known = VIDEO_HOST_SUFFIXES.find(s => hostMatches(host, s));
  if (known) return { isVideoPage: true, host, site: known };
  // 未知站点但像播放页：/watch、/video/xxx、/videos/、/embed/、/play/、/episode/
  if (/(^|\/)(watch|video|videos|embed|play|episode|shorts|reel|reels|clip|clips|v)(\/|$)/.test(pathName)
    && pathName.length > 1)
    return { isVideoPage: true, host, site: host };
  return { isVideoPage: false, host };
}


// 来源区分显示：站点 -> 友好名+图标（面板徽章/机器人消息/任务备注共用）
const SITE_LABELS = {
  'youtube.com': ['YouTube', '🔴'], 'youtu.be': ['YouTube', '🔴'],
  'tiktok.com': ['TikTok', '🎵'], 'instagram.com': ['Instagram', '📸'],
  'x.com': ['X', '𝕏'], 'twitter.com': ['X', '𝕏'],
  'bilibili.com': ['B站', '📺'], 'b23.tv': ['B站', '📺'],
  'youku.com': ['优酷', '🎬'], 'iqiyi.com': ['爱奇艺', '🥝'],
  'ixigua.com': ['西瓜视频', '🍉'], 'acfun.cn': ['AcFun', '🍌'],
  'mgtv.com': ['芒果TV', '🥭'], 'douyin.com': ['抖音', '🎶'],
  'kuaishou.com': ['快手', '⚡'], 'weibo.com': ['微博', '👁️'],
  'vimeo.com': ['Vimeo', '🎞️'], 'dailymotion.com': ['Dailymotion', '▶️'],
  'twitch.tv': ['Twitch', '🟣'], 'facebook.com': ['Facebook', '📘'],
  'fb.watch': ['Facebook', '📘'], 'reddit.com': ['Reddit', '🟠'],
  'nicovideo.jp': ['Niconico', '📺'], 'rutube.ru': ['Rutube', '🎥'],
  'vk.com': ['VK', '🔵'], 'archive.org': ['Archive', '🏛️'],
  'streamable.com': ['Streamable', '▶️'], 'rumble.com': ['Rumble', '▶️'],
  'odysee.com': ['Odysee', '▶️'], 'ted.com': ['TED', '🎤'],
  'soundcloud.com': ['SoundCloud', '☁️'], 'huya.com': ['虎牙', '🐯'],
  'douyu.com': ['斗鱼', '🐟'], 'cctv.com': ['央视', '📺'],
};
/** 视频地址的来源（区分显示用）：{site,label,icon}，未知站用域名 */
function sourceOf(raw) {
  const cls = classifyVideoUrl(raw);
  let host = cls.host || '';
  if (!host) { try { host = new URL(String(raw || '')).hostname.toLowerCase(); } catch {} }
  const key = cls.site && SITE_LABELS[cls.site] ? cls.site
    : Object.keys(SITE_LABELS).find(k => hostMatches(host, k));
  if (key) { const [label, icon] = SITE_LABELS[key]; return { site: key, label, icon }; }
  return { site: host || 'video', label: host || '视频网站', icon: '🎬' };
}

/** 去掉分享跟踪参数后算稳定 hash，同一视频不同分享链接去重 */
function canonicalVideoUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    u.hash = '';
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    for (const k of [...u.searchParams.keys()])
      if (/^(utm_|si$|feature$|spm$|share_|from$|ref$|igshid$|fbclid$|gclid$)/i.test(k))
        u.searchParams.delete(k);
    // YouTube 只留 v（播放列表参数不影响单个视频，且我们只下单个）
    if (hostMatches(u.hostname, 'youtube.com') && u.searchParams.get('v')) {
      const v = u.searchParams.get('v');
      u.search = ''; u.searchParams.set('v', v); u.pathname = '/watch';
    }
    if (u.hostname === 'youtu.be') {
      const id = u.pathname.replace(/^\//, '');
      return 'https://www.youtube.com/watch?v=' + id;
    }
    return u.toString();
  } catch { return String(raw || '').trim(); }
}
const videoHash = raw =>
  'video:' + crypto.createHash('sha256').update(canonicalVideoUrl(raw)).digest('hex').slice(0, 40);

const REFUSE = {
  drm: '这个视频带 DRM 版权保护，不能解析下载。只支持公开、无 DRM 的内容，不绕过版权保护',
  paid: '这个视频是付费/会员内容，不能解析下载。只支持公开免费内容，不绕过付费墙',
  login: '这个视频需要登录账号才能看，不能解析下载。只支持公开内容，不带账号、不传 cookies',
  private: '这个视频是私密/未公开的，不能解析下载。只支持公开内容',
  live: '这是直播流，不能离线下载（直播没有结束、文件无限大）。等它变成回放/录播再发地址',
  geo: '这个视频在当前服务器地区看不了（地区限制），不绕过地区限制，换公开能看的地址再试',
  age: '这个视频有年龄/登录验证限制，不能解析下载。只支持公开内容',
};

/** 解析元数据后把关：DRM/付费/私密/需登录/直播一律拒绝，抛中文原因 */
function assertPublicMeta(meta) {
  if (!meta || typeof meta !== 'object') throw new Error('视频网站没返回解析结果，地址可能不对或站点不支持');
  const avail = String(meta.availability || '').toLowerCase();
  if (avail === 'private') throw new Error(REFUSE.private);
  if (avail === 'premium_only' || avail === 'subscriber_only') throw new Error(REFUSE.paid);
  if (avail === 'needs_auth') throw new Error(REFUSE.login);
  if (meta.is_live || String(meta.live_status || '').toLowerCase() === 'is_live')
    throw new Error(REFUSE.live);
  const requested = Array.isArray(meta.requested_formats) ? meta.requested_formats : null;
  if (requested && requested.length && requested.some(f => f && f.has_drm))
    throw new Error(REFUSE.drm);
  const formats = Array.isArray(meta.formats) ? meta.formats : [];
  if (!requested && formats.length && formats.every(f => !f || f.has_drm))
    throw new Error(REFUSE.drm);
  if (meta._type === 'playlist' && !(meta.entries || []).length)
    throw new Error('这是播放列表/合集地址，里面没解析到单个视频。发单个视频的地址');
  return meta;
}

/** yt-dlp 报错翻译成人话；DRM/付费/登录类明确拒绝，不给绕过建议 */
function mapYtDlpError(stderr) {
  const s = String(stderr || '');
  const low = s.toLowerCase();
  if (/drm|widevine|fairplay|playready|license.*(protected|required)/.test(low)) return REFUSE.drm;
  if (/members[- ]only|premium|paid|purchase|rent|subscription|subscriber/.test(low)) return REFUSE.paid;
  if (/private video|this video is private|unlisted/.test(low)) return REFUSE.private;
  if (/sign in|log ?in|cookies|authentication|account.*required|please.*login/.test(low)) return REFUSE.login;
  if (/age|confirm your age|inappropriate for some users/.test(low)) return REFUSE.age;
  if (/not available in your country|geo|blocked it in your country|region/.test(low)) return REFUSE.geo;
  if (/live event|is live|livestream|live stream/.test(low)) return REFUSE.live;
  if (/unsupported url|no suitable extractor|unable to extract/.test(low))
    return '这个站点/地址解析不了（yt-dlp 不支持或页面结构变了）。换单个视频的播放页地址，或用直链/磁力';
  if (/video unavailable|removed|deleted|404|not found/.test(low))
    return '视频不存在或已下架，检查地址是否复制完整';
  if (/timed out|timeout|connection|network|temporary failure|eof occurred/.test(low))
    return '解析时网络超时，站点可能慢或服务器连不上，稍后重试';
  const tail = s.split('\n').filter(l => /error/i.test(l)).pop() || s.trim().split('\n').pop() || '';
  return '视频解析失败' + (tail ? '：' + tail.replace(/^ERROR:\s*/i, '').slice(0, 180) : '，稍后重试');
}

/**
 * 画质选择：优选 HD（≤1080p），不擅自降到 720 换流畅。
 * 有 ffmpeg 时音视频分离合并成 mp4；没有时退单文件最高画质。
 * single=true 是大文件边下边转存（stdout）用的单文件格式。
 */
function formatSelector({ hasFfmpeg = true, single = false } = {}) {
  if (single)
    return 'b[height<=1080][ext=mp4]/b[height<=1080]/b[ext=mp4]/b';
  if (!hasFfmpeg)
    return 'b[height<=1080][ext=mp4]/b[height<=1080]/b';
  return 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/' +
    'b[height<=1080][ext=mp4]/b[height<=1080]/bv*+ba/b';
}

/** 从元数据估算大小（requested_formats 求和优先），拿不到返回 null */
function estimateSize(meta) {
  const sum = arr => arr.reduce((a, f) =>
    a + (Number(f && (f.filesize || f.filesize_approx)) || 0), 0);
  if (Array.isArray(meta.requested_formats) && meta.requested_formats.length) {
    const n = sum(meta.requested_formats);
    if (n > 0) return n;
  }
  const direct = Number(meta.filesize || meta.filesize_approx) || 0;
  if (direct > 0) return direct;
  // 按时长×码率粗估（tbr 单位 Kbps）
  const tbr = Number(meta.tbr) || 0;
  const dur = Number(meta.duration) || 0;
  if (tbr > 0 && dur > 0) return Math.round(tbr * 1000 / 8 * dur);
  return null;
}

/** 标题 -> 安全文件名（保留中文，去路径/控制字符，限长） */
function videoFileName(meta, fallbackExt = 'mp4') {
  let title = String((meta && (meta.title || meta.fulltitle)) || 'video').trim();
  title = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title) title = 'video';
  if (title.length > 120) title = title.slice(0, 120).trim();
  let ext = String((meta && meta.ext) || fallbackExt).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!ext || ext.length > 5) ext = fallbackExt;
  return title.toLowerCase().endsWith('.' + ext) ? title : title + '.' + ext;
}

/** 解析 yt-dlp --progress-template 的一行：percent|speed|eta */
function parseProgressLine(line) {
  const m = String(line || '').match(/([\d.]+)%\|([^|]*)\|([^|]*)/);
  if (!m) return null;
  return { percent: Math.min(99, Number(m[1]) || 0),
    speed: m[2].trim(), eta: m[3].trim() };
}

/** yt-dlp 基础参数：单个视频、不带账号/cookies、不绕过任何限制 */
function baseArgs(url) {
  return ['--no-playlist', '--no-warnings', '--socket-timeout', '20',
    '--retries', '3', '--fragment-retries', '3',
    '--', String(url)];
}

module.exports = { classifyVideoUrl, canonicalVideoUrl, videoHash, sourceOf, assertPublicMeta,
  mapYtDlpError, formatSelector, estimateSize, videoFileName, parseProgressLine,
  baseArgs, REFUSE, VIDEO_HOST_SUFFIXES };
