'use strict';
/* HEVC 软解接入离线回归（2027-01-02）：
 * 1) 渐进 MP4（moov 在尾）probe 走 Range，不整片下载；
 * 2) transmux init/segment 结构 + hevc.js 自带 FMP4Demuxer 能吃、样本数对齐；
 * 3) 有 ffmpeg+libx265 时真造 HEVC+AAC 渐进片，转 fMP4 后真解码数帧；
 * 4) 播放页懒加载触发点 + vendor 注册 + pickQuality HEVC MP4 原画开播。 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const vendorDir = path.join(__dirname, '../src/vendor/hevc');
for (const f of ['hevc-soft.js', 'hevc-core.iife.js', 'hevc-decode.js',
  'transcode-worker.js', 'hevc-decode.wasm.b64', 'hevcjs-LICENSE.txt'])
  assert(fs.existsSync(path.join(vendorDir, f)), 'vendor missing: ' + f);
const wasm = Buffer.from(fs.readFileSync(path.join(vendorDir, 'hevc-decode.wasm.b64'), 'utf8'), 'base64');
assert.strictEqual(wasm.subarray(0, 4).toString('latin1'), '\0asm', 'wasm magic');
assert(fs.readFileSync(path.join(vendorDir, 'hevcjs-LICENSE.txt'), 'utf8').includes('MIT License'));

const H = require('../src/vendor/hevc/hevc-soft');
const automation = require('../src/automation');
assert.strictEqual(automation.pickQuality({ ext: 'mp4', codec: 'hevc', fileName: 'a.x265.mp4' }), '', 'HEVC MP4 原画开播等软解');
assert.strictEqual(automation.pickQuality({ ext: 'mkv', codec: 'hevc', fileName: 'a.x265.mkv' }), '1080', 'HEVC MKV 仍兼容档');
assert.strictEqual(automation.pickQuality({ ext: 'mp4', codec: 'hevc', fileName: 'a.10bit.x265.mp4' }), '1080', '10bit 仍兼容档');
assert.strictEqual(automation.pickQuality({ ext: 'mp4', codec: 'h264', fileName: 'a.mp4' }), '');

const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
for (const k of ['tryHevcSoft', "tryHevcSoft('decode'", "tryHevcSoft('all-lines-code4'",
  "tryHevcSoft('manual-locked'", "tryHevcSoft('incompatible'", 'hevcSoftBtn', 'HEVC软解原画',
  '/vendor/hevc/hevc-soft.js', '/vendor/hevc/hevc-core.iife.js', '/vendor/hevc/hevc-decode.wasm',
  '/vendor/hevc/transcode-worker.js', 'installMSEIntercept', "softState='failed'",
  '软解转码缓冲不算线路卡顿', '切线：软解在新线重启保进度'])
  assert(src.includes(k), 'server glue missing: ' + k);
// 正常路径不预加载 hevc 资产：watch 页 HTML 里不能有 hevc script 标签
assert(!/<script src="\/vendor\/hevc\//.test(src), 'hevc must lazy-load only');

function hasFfmpeg() {
  try {
    const out = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    return /libx265/.test(out);
  } catch { return false; }
}

async function main() {
  if (!hasFfmpeg()) { console.log('HEVC_SOFT_TEST_SKIP_NO_FFMPEG'); return; }
  const dir = fs.mkdtempSync('/tmp/hevc-soft-test-');
  const prog = path.join(dir, 'prog.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=9',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=9',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '60',
    '-c:a', 'aac', '-shortest', prog]);
  const buf = fs.readFileSync(prog);
  // moov 在尾（渐进默认），probe 必须 Range 跳过 mdat
  let rangeBytes = 0, rangeReqs = 0;
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200); return res.end(buf); }
    const a = Number(m[1]), b = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
    rangeReqs++; rangeBytes += b - a + 1;
    res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${buf.length}`, 'Content-Length': b - a + 1 });
    res.end(buf.subarray(a, b + 1));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/p/TEST`;
  const info = await H.probe(url);
  srv.close();
  assert.strictEqual(info.video.codecType, 'hev1');
  assert(/^hvc1\.1\.6\.L\d+\.90$/.test(info.video.codecString), info.video.codecString);
  assert.strictEqual(info.audio.codecString, 'mp4a.40.2');
  assert(Math.abs(info.durationSec - 9) < 0.2, 'duration ' + info.durationSec);
  assert.strictEqual(info.video.samples.count, 270);
  assert(rangeBytes < buf.length, 'probe must not download whole file: ' + rangeBytes + '/' + buf.length);

  const segs = H._planSegments(info.video, info.audio, 4);
  assert(segs.length >= 2, 'segments ' + segs.length);
  assert.strictEqual(segs[0].vFrom, 0);
  assert.strictEqual(segs[segs.length - 1].vTo, 270);
  for (const seg of segs) assert(info.video.samples.sync[seg.vFrom], 'segment starts at keyframe');

  // hevc.js 自带 demuxer 吃我们的 init+segments，样本数/时间戳对齐
  global.window = globalThis;
  require('../src/vendor/hevc/hevc-core.iife.js');
  const demuxer = new globalThis.HevcJS.FMP4Demuxer();
  demuxer.parseInit(H._buildInit(info.video));
  assert.strictEqual(demuxer.videoTrack.width, 640);
  assert.strictEqual(demuxer.videoTrack.timescale, info.video.timescale);
  let drained = 0;
  segs.forEach((seg, si) => {
    const bytes = [];
    for (let i = seg.vFrom; i < seg.vTo; i++)
      bytes.push(buf.subarray(info.video.samples.offset[i], info.video.samples.offset[i] + info.video.samples.size[i]));
    const samples = demuxer.parseSegment(H._buildSegment(info.video, seg.vFrom, seg.vTo, si + 1, bytes));
    assert(samples.length === seg.vTo - seg.vFrom, 'segment sample count');
    assert(samples[0].isKeyframe, 'segment first sample keyframe');
    drained += samples.length;
  });
  assert.strictEqual(drained, 270);

  // 真解码：init+segments 拼 fMP4，ffmpeg 解出全部帧
  for (const [kind, track] of [['v', info.video], ['a', info.audio]]) {
    const parts = [Buffer.from(H._buildInit(track))];
    segs.forEach((seg, si) => {
      const [f, t] = kind === 'v' ? [seg.vFrom, seg.vTo] : [seg.aFrom, seg.aTo];
      if (t <= f) return;
      const bytes = [];
      for (let i = f; i < t; i++) bytes.push(buf.subarray(track.samples.offset[i], track.samples.offset[i] + track.samples.size[i]));
      parts.push(Buffer.from(H._buildSegment(track, f, t, si + 1, bytes)));
    });
    const out = path.join(dir, kind + '.fmp4');
    fs.writeFileSync(out, Buffer.concat(parts));
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries',
      'stream=codec_name', '-show_entries', 'format=duration', '-of', 'csv', out], { encoding: 'utf8' });
    assert(probe.includes(kind === 'v' ? 'hevc' : 'aac'), probe);
    if (kind === 'v') {
      const dec = spawnSync('ffmpeg', ['-v', 'info', '-i', out, '-f', 'null', '-'],
        { encoding: 'utf8' }).stderr;
      assert(/frame=\s*270/.test(dec), 'decoded frames: ' + dec.slice(-200));
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('HEVC_SOFT_TEST_PASS');
}
main().catch(e => { console.error(e); process.exit(1); });
