// 全球视频网站解析测试：分类（YouTube/TikTok/X/B站/优酷等）、直链不误判、
// DRM/付费/私密/直播拒绝、报错翻译、画质选择、去重 hash、
// runVideo 全流程（假 yt-dlp：解析->下载->分片转存->完成通知）
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vs = require('../src/video-site');

// ---- 分类 ----
for (const u of [
  'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
  'https://youtu.be/aqz-KE-bpKQ?si=xyz',
  'https://www.youtube.com/shorts/abc123',
  'https://www.tiktok.com/@user/video/1234567890',
  'https://vm.tiktok.com/ZMabc123/',
  'https://vt.tiktok.com/ZSxyz/',
  'https://x.com/user/status/1234567890',
  'https://www.instagram.com/reel/Cabc123/',
  'https://www.instagram.com/p/Cabc123/',
  'https://twitter.com/user/status/1234567890',
  'https://www.bilibili.com/video/BV1xx411c7mD',
  'https://b23.tv/abc123',
  'https://v.youku.com/v_show/id_X123.html',
  'https://www.iqiyi.com/v_19rr.html',
  'https://www.ixigua.com/123456',
  'https://vimeo.com/123456',
  'https://www.dailymotion.com/video/x123',
  'https://www.nicovideo.jp/watch/sm123',
  'https://example.com/watch?v=1',
  'https://cdn.example.com/live/stream.m3u8',
]) assert.ok(vs.classifyVideoUrl(u).isVideoPage, '应识别为视频页: ' + u);
for (const u of [
  'https://example.com/movie.mp4',
  'https://example.com/file.zip',
  'https://example.com/index.html',
  'ftp://example.com/video.mp4',
]) assert.ok(!vs.classifyVideoUrl(u).isVideoPage, '不应误判为视频页: ' + u);

// ---- 来源区分显示 ----
assert.strictEqual(vs.sourceOf('https://youtu.be/x').label, 'YouTube');
assert.strictEqual(vs.sourceOf('https://vm.tiktok.com/a').label, 'TikTok');
assert.strictEqual(vs.sourceOf('https://www.instagram.com/reel/1').label, 'Instagram');
assert.strictEqual(vs.sourceOf('https://x.com/u/status/1').label, 'X');
assert.strictEqual(vs.sourceOf('https://www.bilibili.com/video/BV1').label, 'B站');
assert.strictEqual(vs.sourceOf('https://v.youku.com/v_show/id_1.html').label, '优酷');

// ---- 去重 hash：分享参数不同、youtu.be 与 youtube.com 同一视频 ----
assert.strictEqual(
  vs.videoHash('https://youtu.be/aqz-KE-bpKQ?si=aaa'),
  vs.videoHash('https://www.youtube.com/watch?v=aqz-KE-bpKQ&utm_source=share'));
assert.notStrictEqual(
  vs.videoHash('https://www.youtube.com/watch?v=aaa'),
  vs.videoHash('https://www.youtube.com/watch?v=bbb'));

// ---- DRM/付费/私密/登录/直播拒绝 ----
const refuseCases = [
  [{ availability: 'private' }, '私密'],
  [{ availability: 'premium_only' }, '付费'],
  [{ availability: 'subscriber_only' }, '付费'],
  [{ availability: 'needs_auth' }, '登录'],
  [{ is_live: true }, '直播'],
  [{ requested_formats: [{ has_drm: true }] }, 'DRM'],
  [{ formats: [{ has_drm: true }, { has_drm: true }] }, 'DRM'],
];
for (const [meta, kw] of refuseCases)
  assert.throws(() => vs.assertPublicMeta(meta), new RegExp(kw), '应拒绝: ' + JSON.stringify(meta));
assert.doesNotThrow(() => vs.assertPublicMeta(
  { availability: 'public', formats: [{ has_drm: false }, { has_drm: true }] }),
  '有公开格式时不误拒');

// ---- 报错翻译 ----
assert.ok(vs.mapYtDlpError('ERROR: This video is DRM protected').includes('DRM'));
assert.ok(vs.mapYtDlpError('ERROR: Join this channel to get access to members-only content').includes('付费'));
assert.ok(vs.mapYtDlpError('ERROR: Sign in to confirm your age').includes('登录') ||
  vs.mapYtDlpError('ERROR: Sign in to confirm your age').includes('年龄'));
assert.ok(vs.mapYtDlpError('ERROR: Unsupported URL: https://x/').includes('解析不了'));
// 机房 IP 机器人拦截 / 西瓜匿名 cookie：说清真实原因，不误报成视频要登录
assert.ok(vs.mapYtDlpError("ERROR: Sign in to confirm you're not a bot").includes('机器人'));
assert.ok(vs.mapYtDlpError('ERROR: [Ixigua] 123: Cookies (not necessarily logged in) are needed').includes('海外'));
assert.ok(vs.mapYtDlpError('ERROR: Requested format is not available').includes('故事板'));
assert.ok(vs.isRetryableProbeError("Sign in to confirm you're not a bot"));
assert.ok(!vs.isRetryableProbeError('This video is DRM protected'));
assert.ok(!vs.isRetryableProbeError('members-only content'));
// 地址规范化 + 多策略尝试
assert.strictEqual(vs.normalizeVideoUrl('https://www.youtube.com/shorts/abc123XYZ'), 'https://www.youtube.com/watch?v=abc123XYZ');
assert.strictEqual(vs.normalizeVideoUrl('https://www.ixigua.com/7377697832482013734'),
  'https://www.iesdouyin.com/share/video/7377697832482013734/');
const ytAtt = vs.probeAttempts('https://www.youtube.com/watch?v=x', { impersonate: true });
assert.ok(ytAtt.length >= 4 && ytAtt.some(a => a.extra.join(' ').includes('android_vr')), 'YouTube 应换公开客户端重试');
assert.ok(ytAtt.some(a => a.extra.includes('--impersonate')), '应有浏览器指纹尝试');
const cnAtt = vs.probeAttempts('https://www.ixigua.com/7377697832482013734', { impersonate: true });
assert.ok(cnAtt.some(a => a.anonCookie), '西瓜应有匿名会话尝试');
// 线路出口解析：YouTube/TikTok 线路尝试排在客户端/指纹前面，其他站排后面
const lp = { secret: 's3cret', hosts: [{ name: '新加坡', host: 'sin.example.app' }, { name: '法兰克福', host: 'fra.example.app' }] };
const ytLine = vs.probeAttempts('https://www.youtube.com/watch?v=x', { impersonate: true, lineProxy: lp });
assert.ok(ytLine[1].label.includes('新加坡') && ytLine[1].extra.join(' ').includes('--proxy https://tgfs:s3cret@sin.example.app:8443'),
  'YouTube 应紧跟默认走线路出口');
assert.ok(ytLine.findIndex(a => a.label.includes('法兰克福')) < ytLine.findIndex(a => a.extra.join(' ').includes('android_vr')),
  '线路尝试应在公开客户端前面');
const ttLine = vs.probeAttempts('https://www.tiktok.com/@u/video/123', { impersonate: true, lineProxy: lp });
assert.ok(ttLine[1].label.includes('线路解析'), 'TikTok 应紧跟默认走线路出口');
const xLine = vs.probeAttempts('https://x.com/u/status/1', { impersonate: true, lineProxy: lp });
assert.ok(xLine[xLine.length - 1].label.includes('线路解析'), 'X 本机能通，线路尝试排最后');
assert.ok(!vs.probeAttempts('https://www.youtube.com/watch?v=x', {}).some(a => a.extra.includes('--proxy')),
  '没配线路密钥不走线路');
assert.ok(vs.baseArgs('https://x/', { nodePath: '/usr/bin/node' }).join(' ').includes('--js-runtimes node:/usr/bin/node'),
  '应启用 node JS 运行时');

// ---- 画质/大小/文件名/进度 ----
assert.ok(vs.formatSelector({ hasFfmpeg: true }).includes('height<=1080'), '优选 HD ≤1080');
assert.ok(!vs.formatSelector({ hasFfmpeg: true }).includes('height<=720'), '不擅自降 720');
assert.strictEqual(vs.estimateSize({ requested_formats: [{ filesize: 100 }, { filesize_approx: 50 }] }), 150);
assert.strictEqual(vs.videoFileName({ title: '测试/视频:标题', ext: 'mp4' }), '测试 视频 标题.mp4');
assert.deepStrictEqual(vs.parseProgressLine('download: 42.5%|1.20MiB/s|00:31'),
  { percent: 42.5, speed: '1.20MiB/s', eta: '00:31' });

// ---- runVideo 全流程（假 yt-dlp） ----
const ROOT = '/tmp/tgfs-video-test';
fs.rmSync(ROOT, { recursive: true, force: true });
const BIN = path.join(ROOT, 'bin');
fs.mkdirSync(BIN, { recursive: true });
fs.writeFileSync(path.join(BIN, 'yt-dlp'), `#!/bin/bash
# 假 yt-dlp：-J 输出元数据（URL 含 drm 时给 DRM 元数据），下载时写成品文件
for a in "$@"; do case "$a" in *drm*) DRM=1;; esac; done
prev=""; OUT=""
for a in "$@"; do if [ "$prev" = "-o" ]; then OUT="$a"; fi; prev="$a"; done
if [[ " $* " == *" -J "* ]]; then
  if [ -n "$DRM" ]; then echo '{"title":"付费片","duration":600,"availability":"premium_only","formats":[{"has_drm":true}]}';
  else echo '{"title":"公开测试视频","duration":120,"availability":"public","ext":"mp4","requested_formats":[{"filesize":1048576,"has_drm":false}]}'; fi
  exit 0
fi
echo "download: 50.0%|2.00MiB/s|00:10" >&2
FILE=$(echo "$OUT" | sed 's/%(title).120B/公开测试视频/; s/%(ext)s/mp4/')
head -c 1048576 /dev/zero > "$FILE"
echo "download:100.0%|2.00MiB/s|00:00" >&2
exit 0
`, { mode: 0o755 });
process.env.PATH = BIN + ':' + process.env.PATH;

const createOffline = require('../src/offline');
let shares = 0, notices = [];
const offline = createOffline({
  DATA_DIR: path.join(ROOT, 'data'), MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => (Number(n) / 1048576).toFixed(1) + 'MB', cleanShareName: n => n,
  saveShare: async ({ file, chunks }) => { shares++;
    return { shortCode: 'VID' + shares, fileName: file.fileName, sizeBytes: file.sizeBytes }; },
  sendChunkToTelegram: async buf => ({ fileId: 'f' + Math.random(), chatId: '-1', messageId: 1, size: buf.length }),
  notifyStorageAddress: async () => {},
  tgSend: async (id, text) => { notices.push(text); return { ok: true }; },
  downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => '999',
  getPrisma: () => null, ready: () => ({ ok: true }),
});
const waitFor = async (fn, ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const r = await fn(); if (r) return r;
    await new Promise(r2 => setTimeout(r2, 200)); }
  throw new Error('waitFor timeout');
};
(async () => {
  // parseLink 分流
  assert.strictEqual(offline.parseLink('https://www.tiktok.com/@u/video/1').kind, 'video');
  assert.strictEqual(offline.parseLink('https://x.com/u/status/1').kind, 'video');
  assert.strictEqual(offline.parseLink('https://example.com/a.mp4').kind, 'http');
  assert.strictEqual(offline.parseLink('看看这个视频 https://vm.tiktok.com/ZMabc/ 好看').kind, 'video', '分享文案提取链接');

  // 公开视频：排队 -> 解析 -> 下载 -> 转存 -> done + 通知
  const r1 = await offline.createTask('https://www.youtube.com/watch?v=public1', null, '999');
  const done = await waitFor(async () => {
    const t = (await offline.listTasks()).find(x => x.id === r1.task.id);
    return t && t.status === 'done' ? t : (t && t.status === 'failed' ? (() => { throw new Error('不应失败: ' + t.error); })() : null);
  });
  assert.ok(done.shareCode, '完成应有分享码');
  assert.ok(done.name.includes('公开测试视频'), '文件名应是标题: ' + done.name);
  assert.ok(notices.some(n => n.includes('离线下载完成') && n.includes('来源') && n.includes('YouTube')), '完成通知应带来源: ' + notices.join('|'));

  // 同一视频换分享链接：已完成去重，不重复下
  const rDup = await offline.createTask('https://youtu.be/public1?si=zzz', null, '999');
  assert.ok(rDup.alreadyDone, '同视频应识别已完成');

  // DRM/付费：明确拒绝，任务 failed 且原因写清
  const r2 = await offline.createTask('https://www.youtube.com/watch?v=drm1', null, '999');
  const failed = await waitFor(async () => {
    const t = (await offline.listTasks()).find(x => x.id === r2.task.id);
    return t && t.status === 'failed' ? t : null;
  });
  assert.ok(/付费|DRM/.test(failed.error), '拒绝原因应写清: ' + failed.error);

  console.log('VIDEO_SITE_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
