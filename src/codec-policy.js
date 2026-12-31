'use strict';
/**
 * 播放编码策略（离线逻辑，未部署）
 * 背景：多条播放线同集一样报错 = 编码浏览器解不了且无兼容档，
 * 不是线路/组装问题。换线没用，不要乱切线掩盖编码问题。
 * 主机禁播不变：本逻辑只决定提示与档位，不在本机播放。
 *
 * 1) 入库探测：ffprobe 真实编码，不靠扩展名。
 *    输入 ffprobe -show_streams -of json 的 streams 数组。
 *    输出 {container, videoCodec, audioCodec, browserPlayable, needsCompat, reason}
 *    浏览器可播基线：MP4 容器 + H.264(avc1) 视频 + AAC 音频（原画有声音基线）。
 *    HEVC(hvc1/hev1)、AV1(部分浏览器)、VP9/WebM、AC3/EAC3/DTS 音频、
 *    MKV/TS/AVI 容器等 -> needsCompat=true（按集判定，不一刀切）。
 * 2) 解码错误处置 decideOnDecodeError(ctx)：
 *    ctx: {hasCompat, userLockedLine, currentTier:'original'|'compat', errorKind}
 *    - 有兼容档且当前原画档 -> 自动切兼容档（旧行为保留）
 *    - 无兼容档 -> 提示无兼容档，建议 KMPlayer 打开；不切线
 *    - 用户手动锁定线路 -> 永不自动切走锁定线，只推荐切兼容/KMPlayer
 *    - 已在兼容档仍解码错 -> 提示 KMPlayer，不切线、不循环切档
 *    - 网络/组装类错误（非解码）-> 不走本策略，交原有切线逻辑
 *    - MEDIA_ERR_SRC_NOT_SUPPORTED（code 4）不算解码错（2026-12-31 误判修复）：
 *      源 403/404、跳转/CORS/组装线连不上同样触发 code 4，先同线重试→换线，
 *      全部线路都 code 4 后才由播放页按编码问题提示；只有 code 3
 *      （MEDIA_ERR_DECODE）才直接走本策略分流。
 */
const BROWSER_VIDEO = new Set(['h264']);
const BROWSER_AUDIO = new Set(['aac', 'mp3']);
const BROWSER_CONTAINERS = new Set(['mp4', 'mov', 'm4v']);

function probeClassify(ffprobe) {
  const streams = (ffprobe && ffprobe.streams) || [];
  const fmt = ((ffprobe && ffprobe.format && ffprobe.format.format_name) || '').toLowerCase();
  const v = streams.find(s => s.codec_type === 'video');
  const a = streams.find(s => s.codec_type === 'audio');
  const videoCodec = v ? String(v.codec_name || '').toLowerCase() : null;
  const audioCodec = a ? String(a.codec_name || '').toLowerCase() : null;
  const container = fmt.split(',')[0] || null;

  const reasons = [];
  if (!v) reasons.push('no-video-stream');
  else if (!BROWSER_VIDEO.has(videoCodec)) reasons.push('video-codec:' + videoCodec);
  if (a && !BROWSER_AUDIO.has(audioCodec)) reasons.push('audio-codec:' + audioCodec);
  if (container && !BROWSER_CONTAINERS.has(container)) reasons.push('container:' + container);

  const browserPlayable = reasons.length === 0;
  return {
    container, videoCodec, audioCodec,
    hasAudio: !!a,
    browserPlayable,
    needsCompat: !browserPlayable,
    reason: browserPlayable ? 'mp4-h264-aac-baseline' : reasons.join(','),
  };
}

// 只认真解码错（code 3）；code 4 / src_not_supported 是线路类，先重试换线
const DECODE_ERRORS = new Set(['decode', 'codec', 'media_err_decode']);

function decideOnDecodeError(ctx) {
  const c = ctx || {};
  if (!DECODE_ERRORS.has(String(c.errorKind || 'decode').toLowerCase())) {
    return { action: 'delegate-line-failover', switchLine: null, message: null, reason: 'not-decode-error' };
  }
  if (c.currentTier === 'compat') {
    return { action: 'prompt-kmplayer', switchLine: false, switchTier: false,
      message: '兼容档仍无法解码，请用 KMPlayer 打开', reason: 'compat-still-fails' };
  }
  if (c.hasCompat) {
    return { action: 'switch-to-compat', switchLine: false, switchTier: 'compat',
      message: c.userLockedLine ? '当前线路不变，已切兼容档' : '已自动切兼容档',
      reason: c.userLockedLine ? 'locked-line-keep' : 'has-compat' };
  }
  return { action: 'prompt-no-compat', switchLine: false, switchTier: false,
    message: '本集编码浏览器无法解码，且无兼容档，请用 KMPlayer 打开（换线路也一样）',
    reason: 'no-compat' };
}

module.exports = { probeClassify, decideOnDecodeError };
