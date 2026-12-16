'use strict';
/** 转码纯逻辑 + 本地小样片集成测（无 Prisma 内存兜底，分片捕获不发真电报）。 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const createTranscode = require('../src/transcode');
const { mediaKind } = require('../src/media');

assert.deepStrictEqual(createTranscode.QUALITIES, [1080, 720, 480]);
const probe = createTranscode.parseProbe('Input #0, mov,mp4,m4a,3gp,3g2,mj2, from x:\nDuration: 00:45:12.34, start: 0\nStream #0:0: Video: h264 (High), yuv420p, 1920x1080, 25 fps\nStream #0:1: Audio: aac, 48000 Hz, stereo');
assert.strictEqual(probe.compatible, true, JSON.stringify(probe));
const probeHevc = createTranscode.parseProbe('Input #0, matroska,webm, from x:\nDuration: 00:10:00.00, start: 0\nStream #0:0: Video: hevc (Main 10), yuv420p10le, 3840x2160, 25 fps\nStream #0:1: Audio: dts, 48000 Hz, 5.1');
assert.strictEqual(probeHevc.compatible, false);
assert.ok(probeHevc.incompatReasons.length >= 3, JSON.stringify(probeHevc));
const argsCompat = createTranscode.ffmpegArgs('http://x/p/abc', 1080).join(' ');
assert.ok(argsCompat.includes('min(1080,ih)') && argsCompat.includes('-maxrate 6000k'));
assert.strictEqual(probe.height, 1080);
assert.ok(Math.abs(probe.durationS - 2712.34) < 0.01);
assert.strictEqual(createTranscode.parseProgressTime('frame=1 time=00:01:30.50 bitrate=1'), 90.5);
const args720 = createTranscode.ffmpegArgs('http://x/p/abc', 720).join(' ');
assert.ok(args720.includes('min(720,ih)') && args720.includes('-maxrate 2500k') && args720.includes('-g 60'));
assert.ok(args720.includes('empty_moov') && args720.includes('libx264') && args720.includes('aac'));

(async () => {
  // 生成 6 秒 720p 样片，本地 Range 服务模拟 /p/:code
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tctest-'));
  const src = path.join(dir, 'src.mp4');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', src]);
  const size = fs.statSync(src).size;
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const s = m[1] ? +m[1] : 0, e = m[2] ? Math.min(+m[2], size - 1) : size - 1;
      res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': e - s + 1, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(src, { start: s, end: e }).pipe(res);
    } else { res.writeHead(200, { 'Content-Length': size }); fs.createReadStream(src).pipe(res); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const captured = [];
  const tc = createTranscode({
    DATA_DIR: dir, CHUNK_BYTES: 256 * 1024, mediaKind,
    getPrisma: () => null, listShares: async () => [],
    inputUrlFor: () => `http://127.0.0.1:${port}/p/TEST`,
    isDownloadBusy: () => 0,
    sendChunkToTelegram: async (buf, name) => {
      captured.push({ buf: Buffer.from(buf), name });
      return { fileId: 'f' + captured.length, chatId: '-1', messageId: captured.length, size: buf.length };
    },
  });
  const row = { shortCode: 'TEST', fileName: 'sample.mp4', mimeType: 'video/mp4', sizeBytes: BigInt(size) };
  await tc.enqueueShare(row);
  // 等两档都结束（720 应 skipped：原画就是 720；480 应 done）
  for (let i = 0; i < 120; i++) {
    const vs = await tc.variantsFor(row);
    if (vs.every(v => ['done', 'skipped', 'failed'].includes(v.status))) break;
    await new Promise(r => setTimeout(r, 1000));
  }
  const vs = await tc.variantsFor(row);
  const v720 = vs.find(v => v.quality === 720), v480 = vs.find(v => v.quality === 480);
  assert.strictEqual(v720.status, 'skipped', JSON.stringify(v720));
  assert.strictEqual(v480.status, 'done', JSON.stringify(v480));
  assert.ok(v480.size > 10000 && captured.length >= 1);
  assert.ok(captured.every(c => c.name === 'sample_480p.mp4'));
  const vCompat = vs.find(v => v.quality === 1080);
  assert.strictEqual(vCompat.status, 'skipped', JSON.stringify(vCompat)); // h264+aac 原画已兼容
  const out = Buffer.concat(captured.map(c => c.buf));
  assert.strictEqual(out.length, v480.size);
  const outPath = path.join(dir, 'out480.mp4');
  fs.writeFileSync(outPath, out);
  const probeOut = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height',
    '-of', 'csv=p=0', outPath]).toString();
  assert.ok(/h264,854,480/.test(probeOut), probeOut);
  srv.close();
  console.log('TRANSCODE_TEST_PASS', JSON.stringify(vs.map(v => [v.quality, v.status, v.size])));
})().catch(e => { console.error(e); process.exit(1); });
