'use strict';
const { probeClassify, decideOnDecodeError } = require('../src/codec-policy');
let pass = 0, fail = 0;
function eq(name, got, want) {
  if (got === want) { pass++; console.log('ok -', name); }
  else { fail++; console.log('FAIL -', name, 'got', got, 'want', want); }
}
const probe = (fmt, v, a) => ({ format: { format_name: fmt }, streams: [
  ...(v ? [{ codec_type: 'video', codec_name: v }] : []),
  ...(a ? [{ codec_type: 'audio', codec_name: a }] : []),
]});
// 基线：MP4+H264+AAC 可播、不需兼容档
eq('mp4 h264 aac playable', probeClassify(probe('mov,mp4,m4a', 'h264', 'aac')).browserPlayable, true);
eq('mp4 h264 aac no compat needed', probeClassify(probe('mp4', 'h264', 'aac')).needsCompat, false);
// HEVC 需兼容
eq('hevc needs compat', probeClassify(probe('mp4', 'hevc', 'aac')).needsCompat, true);
// MKV 容器需兼容（哪怕 h264）
eq('mkv needs compat', probeClassify(probe('matroska,webm', 'h264', 'aac')).needsCompat, true);
// AC3 音频需兼容
eq('ac3 audio needs compat', probeClassify(probe('mp4', 'h264', 'ac3')).needsCompat, true);
// 扩展名骗人：文件叫 mp4 但真实 hevc，按探测走
eq('probe not extension', probeClassify(probe('mp4', 'hevc', 'eac3')).reason.includes('hevc'), true);
// 无音频不误判
eq('no audio ok', probeClassify(probe('mp4', 'h264', null)).browserPlayable, true);
// 解码错+有兼容档 -> 自动切兼容，不切线
let d = decideOnDecodeError({ hasCompat: true, userLockedLine: false, currentTier: 'original', errorKind: 'decode' });
eq('has compat switch tier', d.action, 'switch-to-compat');
eq('has compat no line switch', d.switchLine, false);
// 解码错+无兼容档 -> 提示无兼容/KMPlayer，不切线
d = decideOnDecodeError({ hasCompat: false, userLockedLine: false, currentTier: 'original', errorKind: 'decode' });
eq('no compat prompt', d.action, 'prompt-no-compat');
eq('no compat no line switch', d.switchLine, false);
eq('no compat msg kmplayer', d.message.includes('KMPlayer'), true);
// 锁定线路+有兼容 -> 切档不切线
d = decideOnDecodeError({ hasCompat: true, userLockedLine: true, currentTier: 'original', errorKind: 'decode' });
eq('locked keep line', d.switchLine, false);
eq('locked switch compat', d.action, 'switch-to-compat');
// 锁定+无兼容 -> 只提示，不切走
d = decideOnDecodeError({ hasCompat: false, userLockedLine: true, currentTier: 'original', errorKind: 'decode' });
eq('locked no compat prompt only', d.action, 'prompt-no-compat');
eq('locked no compat keep line', d.switchLine, false);
// 已在兼容档仍错 -> KMPlayer，不循环
d = decideOnDecodeError({ hasCompat: true, userLockedLine: false, currentTier: 'compat', errorKind: 'decode' });
eq('compat fails kmplayer', d.action, 'prompt-kmplayer');
// 网络错误不走编码策略
d = decideOnDecodeError({ hasCompat: false, userLockedLine: false, currentTier: 'original', errorKind: 'network' });
eq('network delegate', d.action, 'delegate-line-failover');
// code 4（SRC_NOT_SUPPORTED）是线路问题，不走编码策略（2026-12-31 误判修复）
d = decideOnDecodeError({ hasCompat: false, userLockedLine: false, currentTier: 'original', errorKind: 'media_err_src_not_supported' });
eq('code4 delegate line failover', d.action, 'delegate-line-failover');
d = decideOnDecodeError({ hasCompat: true, userLockedLine: false, currentTier: 'original', errorKind: 'unsupported' });
eq('unsupported delegate line failover', d.action, 'delegate-line-failover');
// code 3（MEDIA_ERR_DECODE）才走编码分流
d = decideOnDecodeError({ hasCompat: false, userLockedLine: false, currentTier: 'original', errorKind: 'media_err_decode' });
eq('code3 codec prompt', d.action, 'prompt-no-compat');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
