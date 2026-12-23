'use strict';
/** 在线播放分辨率档位：原画不转码，后台排队生成 720p/480p。
 *  输入走本机 /p/:code 播放直链（支持 Range，ffmpeg 能定位 moov，不用把源文件下到卷上；
 *  卷只有 1GB，730MB 源文件落盘必爆）。输出 fragmented MP4 管道流，满 4MB 一片
 *  直接转存电报频道，不落盘。empty_moov 在文件头，相当于 faststart，首帧快；
 *  关键帧间隔固定 60 帧 + frag 4 秒，拖进度定位准、不卡帧。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const QUALITIES = [1080, 720, 480]; // 1080 = 解码兼容档（上限1080p，H.264+AAC）；720/480 分辨率档
// 码率上限按档位封顶：720p 2.5Mbps / 480p 1.2Mbps，手机流量和弱网都流畅，
// CRF 保画质、maxrate 防码率尖峰把播放缓冲冲卡。
const PRESETS = {
  1080: { crf: 20, maxrate: '6000k', bufsize: '12000k', audio: '160k' },
  720: { crf: 22, maxrate: '2500k', bufsize: '5000k', audio: '128k' },
  480: { crf: 23, maxrate: '1200k', bufsize: '2400k', audio: '96k' },
};
const FFMPEG_URL = 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz';

function parseProbe(text) {
  const s = String(text || '');
  const dur = s.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  const vid = s.match(/Video:[^\n]*?(\d{2,5})x(\d{2,5})/);
  const vcodec = (s.match(/Video:\s*([a-z0-9_]+)/i) || [])[1]?.toLowerCase() || '';
  const acodec = (s.match(/Audio:\s*([a-z0-9_]+)/i) || [])[1]?.toLowerCase() || '';
  const ach = (s.match(/Audio:[^\n]*?,\s*(\d+(?:\.\d+)?)\s*(?:Hz|kHz)[^\n]*?,\s*([^,\n]+)/i) || [])[2]?.trim().toLowerCase() || '';
  const achannels = ach === 'mono' ? 1 : ach === 'stereo' ? 2
    : ach ? (parseInt(ach, 10) || 0) + (ach.includes('.1') ? 1 : 0) : 0;
  const pixFmt = (s.match(/Video:[^\n]*?,\s*([a-z0-9_]+)(?:\([^)]*\))?,\s*\d{2,5}x\d{2,5}/i) || [])[1]?.toLowerCase() || '';
  const container = (s.match(/Input #0,\s*([^,]+),/) || [])[1]?.toLowerCase() || '';
  // 浏览器普遍能播：H.264 8bit yuv420p + AAC/MP3/无音轨 + MP4/MOV 容器。
  // HEVC/AV1/VP9/DTS/AC3/EAC3/10bit/MKV 等任一命中就要兼容档。
  const reasons = [];
  if (vcodec && vcodec !== 'h264') reasons.push('视频编码 ' + vcodec);
  if (pixFmt && pixFmt !== 'yuv420p') reasons.push('像素格式 ' + pixFmt);
  if (acodec && !['aac', 'mp3'].includes(acodec)) reasons.push('音频编码 ' + acodec);
  // 5.1 AAC：Chrome 能下混，Firefox 报 file is corrupt、Edge 显示 0:00 播不了，
  // 必须生成双声道兼容档，不能再判原画已兼容。
  if (achannels > 2) reasons.push('音频声道 ' + ach);
  if (container && !/(mp4|mov|m4a)/.test(container)) reasons.push('容器 ' + container);
  return {
    durationS: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0,
    width: vid ? Number(vid[1]) : 0,
    height: vid ? Number(vid[2]) : 0,
    vcodec, acodec, achannels, pixFmt, container,
    compatible: reasons.length === 0,
    incompatReasons: reasons,
  };
}
function parseProgressTime(text) {
  const all = [...String(text || '').matchAll(/time=(\d+):(\d+):([\d.]+)/g)];
  if (!all.length) return 0;
  const m = all[all.length - 1];
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
function ffmpegArgs(inputUrl, quality) {
  const p = PRESETS[quality];
  return ['-hide_banner', '-loglevel', 'info', '-nostdin',
    // 2160p HEVC 解码默认多线程帧池吃几百 MB，1GB 实例+流式下载必 OOM（2026-12-20 scz 失败）：
    // 输入解码也单线程；输入走本机 /p/ 分片拼装，断流自动重连、读卡 60 秒报错不无限挂
    '-threads', '1', '-filter_threads', '1',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    '-rw_timeout', '60000000',
    '-i', inputUrl,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    '-vf', `scale=w=-2:h='min(${quality},ih)':flags=bilinear`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-x264-params', 'threads=1:lookahead-threads=1:sliced-threads=0:ref=1:bframes=0:rc-lookahead=0', '-profile:v', 'high', '-level', '4.1',
    '-pix_fmt', 'yuv420p', '-crf', String(p.crf),
    '-maxrate', p.maxrate, '-bufsize', p.bufsize,
    '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', // 固定关键帧：拖进度/切档位定位准
    '-threads', '1', // 1GB/1vCPU 实例：单线程+nice，不和下载抢爆
    // 响度：去掉 dynaudnorm 动态增益——它按窗口实时拉音量，正是忽大忽小的来源。
    // 改固定轻压缩（2:1 慢攻慢放）+ 固定 makeup 抬小声音 + limiter 防爆，
    // 全程增益基本恒定，对白/音效比例保持原片。
    // 音画同步：aresample async 吸收源音频时间戳漂移/起始偏移，first_pts=0 对齐起点，
    // avoid_negative_ts 把 AAC priming 负时间戳归零，防口型对不上。
    '-af', 'aresample=async=1000:first_pts=0,acompressor=threshold=0.14:ratio=2:attack=25:release=400:makeup=1.35,alimiter=limit=0.92:attack=5:release=100,aresample=48000',
    '-c:a', 'aac', '-b:a', p.audio, '-ac', '2', '-ar', '48000',
    '-fps_mode', 'cfr', '-avoid_negative_ts', 'make_zero',
    '-max_muxing_queue_size', '1024',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration', '4000000', '-min_frag_duration', '2000000',
    '-f', 'mp4', 'pipe:1'];
}

const { createShardLock } = require('./shard-lock');
module.exports = function createTranscode(deps) {
  const { DATA_DIR, CHUNK_BYTES, sendChunkToTelegram, getPrisma, listShares, mediaKind } = deps;
  // 转码分片单 owner：同一档位只能一条线转/补，另一线跳过等顺序接管
  const shardLock = deps.shardLock || createShardLock({ getPrisma, ownerId: deps.workerId || 'was' });
  const inputUrlFor = deps.inputUrlFor; // row -> 本机播放直链
  const isDownloadBusy = deps.isDownloadBusy || (() => 0); // () -> 正在下载的任务数
  const BIN_DIR = path.join(DATA_DIR, 'ffmpeg');
  const BIN = path.join(BIN_DIR, 'ffmpeg');
  const memVariants = new Map(); // 无 Prisma 时的兜底（本地测试）
  // 用户 2026-12-20 明确决定：先把转码停了，恢复等用户再说。
  // 转码与流式下载+播放同挤 1vCPU/1GB 华盛顿，实例约每 100 秒被挤死重启，
  // 外部线路全部回源失败。默认暂停（不删已生成档位、不清队列状态）。
  // 2026-12-20 晚曾把转码搬到 IDX idx 线慢慢转；2026-12-23 用户拍板
  // 「先把转码挪走，不管转码了」：idx 线监控老超时（下载cap3+转码+xray 太重），
  // 转码执行端先停、待定新家，不塞给其他下载线。代码层硬停：TRANSCODE_WORKER
  // 单独不再启用（idx 运行中的 shell 已 export 它，光改启动脚本不生效）；
  // 将来新家显式设 TRANSCODE_ENABLED=1 才启用，且 idx 永不做执行端。
  const WORKER_ID = deps.workerId || 'was';
  const TRANSCODE_WORKER = String(process.env.TRANSCODE_WORKER || '');
  const IS_TC_WORKER = process.env.TRANSCODE_ENABLED === '1' && WORKER_ID !== 'idx';
  const PAUSED = !IS_TC_WORKER;
  const queue = []; // {code, quality}
  const queuedKeys = new Set();
  let running = null; // {code, quality, progress, startedAt}
  let lastWaitReason = ''; // pump 等待原因（health 可见，防转码饿死没人知道）
  let lastFailure = null; // 最近失败原因（health 可见，不用猜 ffmpeg 为什么死）
  let installing = null;
  let pumpTimer = null;

  const hasBin = name => ['/usr/bin/', '/usr/local/bin/', '/bin/'].some(p => fs.existsSync(p + name));
  const ffmpegBin = () => fs.existsSync(BIN) ? BIN : hasBin('ffmpeg') ? 'ffmpeg' : null;
  const keyOf = (code, q) => code + ':' + q;

  // ---------- 存储：Prisma file_variants 表，重启不丢 ----------
  const variantCache = new Map(); // code -> {at,rows} 只缓存已完成版本（chunks 大）
  const vstore = {
    async get(code, quality, opts) {
      const rows = await this.list(code, opts);
      return rows.find(v => v.quality === Number(quality)) || null;
    },
    // withChunks=false 时不拉 chunks_json（账本流量大头）：入队判断/状态查询走轻量版，
    // 只有播放取分片、重转失败恢复旧档时才拉全量。轻量结果不进全量缓存。
    async list(code, { withChunks = true } = {}) {
      const hit = variantCache.get(code);
      if (hit && Date.now() - hit.at < 300000) return hit.rows;
      const prisma = getPrisma();
      let rows;
      if (prisma) {
        const cols = withChunks
          ? 'id,share_code,quality,status,progress,size,chunks_json,error,attempts,updated_at'
          : "id,share_code,quality,status,progress,size,'' AS chunks_json,error,attempts,updated_at";
        const raw = await prisma.$queryRawUnsafe(
          `SELECT ${cols} FROM file_variants WHERE share_code=$1 ORDER BY quality DESC`, code).catch(() => []);
        rows = raw.map(mapRow);
      } else rows = [...memVariants.values()].filter(v => v.shareCode === code);
      if (withChunks && rows.length && rows.every(v => v.status === 'done'))
        variantCache.set(code, { at: Date.now(), rows });
      return rows;
    },
    async upsert(v) {
      variantCache.delete(v.shareCode);
      const prisma = getPrisma();
      if (prisma) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO file_variants (id,share_code,quality,status,progress,size,chunks_json,error,attempts,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
           ON CONFLICT (share_code,quality) DO UPDATE SET status=$4,progress=$5,size=$6,chunks_json=$7,error=$8,attempts=$9,updated_at=NOW()`,
          v.id || crypto.randomUUID(), v.shareCode, v.quality, v.status, v.progress || 0,
          v.size != null ? BigInt(Math.round(v.size)) : null, v.chunksJson || '', v.error || '', v.attempts || 0);
      } else memVariants.set(keyOf(v.shareCode, v.quality), { ...v });
      return v;
    },
  };
  function mapRow(r) {
    return { id: r.id, shareCode: r.share_code, quality: Number(r.quality), status: r.status,
      progress: Number(r.progress || 0), size: r.size != null ? Number(r.size) : null,
      chunksJson: r.chunks_json || '', error: r.error || '', attempts: Number(r.attempts || 0),
      updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : 0 };
  }

  // ---------- ffmpeg 静态包：存持久卷（约 80MB），不走 apt 一堆依赖挤内存 ----------
  async function ensureFfmpeg() {
    if (ffmpegBin()) return ffmpegBin();
    if (installing) return installing;
    installing = (async () => {
      try {
        const st = fs.statfsSync(DATA_DIR);
        const freeMB = st.bavail * st.bsize / 1048576;
        if (freeMB < 220) throw new Error(`持久卷只剩 ${Math.round(freeMB)}MB，装不下 ffmpeg，转码跳过`);
        fs.mkdirSync(BIN_DIR, { recursive: true });
        const tarPath = path.join(BIN_DIR, 'ffmpeg.tar.xz');
        console.log('下载 ffmpeg 静态包…');
        const r = await fetch(FFMPEG_URL, { signal: AbortSignal.timeout(300000) });
        if (!r.ok) throw new Error('ffmpeg 下载失败 HTTP ' + r.status);
        fs.writeFileSync(tarPath, Buffer.from(await r.arrayBuffer()));
        await new Promise((resolve, reject) => execFile('tar',
          ['-xJf', tarPath, '-C', BIN_DIR, '--strip-components=1', '--wildcards', '*/ffmpeg'],
          { timeout: 180000 }, e => e ? reject(e) : resolve()));
        fs.rmSync(tarPath, { force: true });
        if (fs.existsSync(BIN)) fs.chmodSync(BIN, 0o755);
        console.log('ffmpeg 就绪:', ffmpegBin());
        return ffmpegBin();
      } catch (e) {
        console.error('ffmpeg 安装失败:', e.message);
        return null;
      } finally { installing = null; }
    })();
    return installing;
  }

  function probe(bin, inputUrl) {
    return new Promise(resolve => {
      execFile(bin, ['-hide_banner', '-rw_timeout', '30000000', '-i', inputUrl], { timeout: 45000 },
        (e, stdout, stderr) => resolve(parseProbe(String(stderr || '') + String(stdout || ''))));
    });
  }

  async function enqueueShare(row, { force = false, priority = false } = {}) {
    if (!row || mediaKind(row.fileName, row.mimeType) !== 'video') return [];
    if (PAUSED) return vstore.list(row.shortCode, { withChunks: false }).catch(() => []); // 停转码：只读状态，不入队不写库
    const out = [];
    for (const q of QUALITIES) {
      const exist = await vstore.get(row.shortCode, q, { withChunks: false }).catch(() => null);
      // 旧版把 5.1 AAC 误判已兼容并 skipped：兼容档旧 skipped 重新探测一次，
      // 新版 skipped 带 compat-v2 标记才长期跳过。
      if (exist && exist.status === 'skipped'
        && !(q === 1080 && !String(exist.error || '').startsWith('compat-v2'))) { out.push(exist); continue; }
      if (exist && exist.status === 'done' && exist.error === 'audio-v2') { out.push(exist); continue; }
      if (exist && exist.status === 'done' && (exist.attempts || 0) < 8) {
        // 旧档位是 dynaudnorm 动态响度版：后台重转稳定版，旧档位保留可播直到新版完成
        if (!queuedKeys.has(keyOf(row.shortCode, q)) && !(running && running.code === row.shortCode && running.quality === q)) {
          const job = { code: row.shortCode, quality: q, row, regenerate: true };
          if (priority) queue.unshift(job); else queue.push(job);
          queuedKeys.add(keyOf(row.shortCode, q));
        }
        out.push(exist); continue;
      }
      // 失败满 3 次不再无脑重排；但有人打开播放页等（priority）且距上次失败超 5 分钟，
      // 允许再试——旧版 attempts>=3 后永远不入队，页面却说已重新排队（2026-12-20 scz）
      // 正在转/已排队：绝不覆盖状态（影视站 15 秒轮询曾把 running 覆盖成 queued 并重复入队）
      if (exist && (exist.status === 'running' || exist.status === 'queued')) {
        if (exist.status === 'queued' && !queuedKeys.has(keyOf(row.shortCode, q))
          && !(running && running.code === row.shortCode && running.quality === q)) {
          if (priority) queue.unshift({ code: row.shortCode, quality: q, row });
          else queue.push({ code: row.shortCode, quality: q, row });
          queuedKeys.add(keyOf(row.shortCode, q));
        } else if (priority && exist.status === 'queued') {
          const i = queue.findIndex(j => j.code === row.shortCode && j.quality === q);
          if (i > 0) queue.unshift(queue.splice(i, 1)[0]);
        }
        out.push(exist); continue;
      }
      if (exist && exist.status === 'failed' && (exist.attempts || 0) >= 3 && !force
        && !(priority && Date.now() - (exist.updatedAt || 0) > 5 * 60000)) { out.push(exist); continue; }
      const v = exist || { shareCode: row.shortCode, quality: q, attempts: 0 };
      v.status = 'queued'; v.error = ''; v.progress = exist?.progress || 0;
      await vstore.upsert(v).catch(() => {});
      if (!(running && running.code === row.shortCode && running.quality === q)) {
        if (queuedKeys.has(keyOf(row.shortCode, q))) {
          // 已排队时用户打开分享页也要插队（旧版 priority 被忽略，兼容档一直等）
          if (priority) {
            const i = queue.findIndex(j => j.code === row.shortCode && j.quality === q);
            if (i > 0) queue.unshift(queue.splice(i, 1)[0]);
          }
        } else {
          if (priority) queue.unshift({ code: row.shortCode, quality: q, row });
          else queue.push({ code: row.shortCode, quality: q, row });
          queuedKeys.add(keyOf(row.shortCode, q));
        }
      }
      out.push(v);
    }
    schedulePump(1000);
    return out;
  }

  function schedulePump(delay = 5000) {
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => { pumpTimer = null; pump().catch(e => console.error('transcode pump:', e.message)); }, delay);
    if (pumpTimer.unref) pumpTimer.unref();
  }

  async function pump() {
    if (PAUSED) { lastWaitReason = 'no-executor'; return; }
    if (running || !queue.length) return;
    // 流式下载(WebTorrent)+转码同跑实测把 1GB 实例挤爆重启（2026-12-16）：
    // 有流式下载时转码排队等待，下载结束自动开始；普通下载时单线程 nice 可共存
    const busy = isDownloadBusy();
    const streaming = typeof busy === 'object' ? (busy.streaming || 0) : 0;
    const active = typeof busy === 'object' ? (busy.active || 0) : busy;
    // 1080 兼容档 > 720 > 480：播不了时先有能播的档。旧版只挑 1080，
    // 1080 失败后队头 480 被 download-busy 挡死，720 兜底也转不出来（2026-12-20 scz）
    const eligible = j => !j.lockSkipUntil || j.lockSkipUntil < Date.now();
    let ci = queue.findIndex(j => j.quality === 1080 && eligible(j));
    if (ci < 0) ci = queue.findIndex(j => j.quality === 720 && eligible(j));
    if (ci < 0) ci = queue.findIndex(eligible);
    if (ci < 0) { lastWaitReason = 'shard-lock-held-by-other-line'; schedulePump(30000); return; }
    const nextQuality = ci >= 0 ? queue[ci].quality : queue[0].quality;
    const rssMB = process.memoryUsage().rss / 1048576;
    // 华盛顿流式下载长期占 1 条（排队几十个），streaming>0 就无限等则永远转不出来。
    // ffmpeg 已全单线程+nice19+ultrafast，RSS 低时允许任一档与 1 条流式共存（一次只转一档）
    const coexist = streaming <= 1 && active <= 1 && rssMB < 450;
    // IDX 转码线配置高：允许与下载共存起转，下载满载时 runJob 里 SIGSTOP 暂停 ffmpeg 让路
    if (!IS_TC_WORKER && (streaming > 0 || active >= 2) && !coexist) {
      lastWaitReason = `download-busy streaming=${streaming} active=${active} rss=${Math.round(rssMB)}MB next=${nextQuality}`;
      schedulePump(30000); return;
    }
    if (rssMB > (IS_TC_WORKER ? 1200 : 620)) { lastWaitReason = 'rss-high'; schedulePump(30000); return; }
    lastWaitReason = '';
    const job = ci > 0 ? queue.splice(ci, 1)[0] : queue.shift();
    queuedKeys.delete(keyOf(job.code, job.quality));
    running = { code: job.code, quality: job.quality, progress: 0, startedAt: Date.now(), phase: 'probe', outputBytes: 0 };
    try {
      // 已转好的识别跳过（另一线刚补完同一档位就不重复转）
      const exist = await vstore.get(job.code, job.quality, { withChunks: false }).catch(() => null);
      if (!job.regenerate && exist?.status === 'done') {
        console.log('转码跳过：这一档已补好，不重复转', job.code, job.quality);
      } else {
        const r = await shardLock.withLock(`transcode:${job.code}:${job.quality}`,
          5 * 60 * 1000, () => runJob(job));
        if (r.skipped) {
          console.log('转码跳过：另一条线正在补同一档位，等顺序接管', job.code, job.quality);
          if (!queuedKeys.has(keyOf(job.code, job.quality))) {
            queue.push(job); queuedKeys.add(keyOf(job.code, job.quality));
          }
          job.lockSkipUntil = Date.now() + 60000;
          lastWaitReason = 'shard-lock-held-by-other-line';
          schedulePump(2000); // 先让后面的档位跑，不队头饿死
        }
      }
    } catch (e) { console.error('transcode job:', e.message); }
    finally { running = null; schedulePump(2000); }
  }

  async function runJob({ code, quality, row, regenerate = false }) {
    const exist = await vstore.get(code, quality).catch(() => null);
    const attempts = (exist?.attempts || 0) + 1;
    let bin = await ensureFfmpeg();
    if (!bin) { await new Promise(r => setTimeout(r, 15000)); bin = await ensureFfmpeg(); }
    if (!bin) {
      await vstore.upsert({ shareCode: code, quality, status: 'queued', progress: 0,
        error: 'ffmpeg 正在安装，装好自动开始', attempts: attempts - 1 }).catch(() => {});
      if (!queuedKeys.has(keyOf(code, quality))) {
        queue.push({ code, quality, row, regenerate }); queuedKeys.add(keyOf(code, quality));
      }
      schedulePump(60000);
      return;
    }
    const inputUrl = inputUrlFor(row);
    const info = await probe(bin, inputUrl);
    if (quality === 1080) {
      // 兼容档：原画已是 H.264+AAC 且不超 1080p 就不用转；否则生成上限 1080p 兼容版
      if (info.compatible && info.height && info.height <= 1080) {
        await vstore.upsert({ shareCode: code, quality, status: 'skipped', progress: 100,
          error: 'compat-v2:原画已兼容（H.264+双声道AAC），不用兼容档', attempts: 0 }).catch(() => {});
        return;
      }
      console.log(`兼容档需要生成 ${code}:`, info.incompatReasons.join('、') || ('原画 ' + info.height + 'p 超 1080'));
    } else if (info.height && info.height <= quality) {
      await vstore.upsert({ shareCode: code, quality, status: 'skipped', progress: 100,
        error: `原画只有 ${info.height}p，不用生成 ${quality}p`, attempts: 0 }).catch(() => {});
      return;
    }
    if (!regenerate) await vstore.upsert({ shareCode: code, quality, status: 'running', progress: 0, error: '', attempts }).catch(() => {});
    if (running) running.phase = 'transcoding';
    console.log(`转码开始 ${code} ${quality}p 原画 ${info.width}x${info.height} 时长 ${Math.round(info.durationS)}s`);
    const base = String(row.fileName || 'video').replace(/\.[a-z0-9]+$/i, '');
    const outName = quality === 1080 ? `${base}_兼容档.mp4` : `${base}_${quality}p.mp4`;
    const chunks = [];
    let totalOut = 0;
    const child = spawn(hasBin('nice') ? 'nice' : bin,
      hasBin('nice') ? ['-n', '19', bin, ...ffmpegArgs(inputUrl, quality)] : ffmpegArgs(inputUrl, quality),
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';
    let lastProgressAt = 0;
    let lastOutputAt = Date.now();
    child.stderr.on('data', d => {
      lastOutputAt = Date.now();
      stderrTail = (stderrTail + d.toString()).slice(-4000);
      const t = parseProgressTime(stderrTail);
      if (info.durationS > 0 && t > 0) {
        running.progress = Math.min(99, Math.round(t / info.durationS * 100));
        if (Date.now() - lastProgressAt > 30000) {
          lastProgressAt = Date.now();
          if (!regenerate) vstore.upsert({ shareCode: code, quality, status: 'running', progress: running.progress, attempts }).catch(() => {});
        }
      }
    });
    // 输出满 4MB 一片就转存频道，上传时暂停读管道背压，内存里最多囤一片多
    let pending = [];
    let pendingBytes = 0;
    let uploadError = null;
    const flush = async (force) => {
      while (pendingBytes >= CHUNK_BYTES || (force && pendingBytes > 0)) {
        const take = Math.min(CHUNK_BYTES, pendingBytes);
        const parts = [];
        let need = take;
        while (need > 0) {
          const head = pending[0];
          if (head.length <= need) { parts.push(head); pending.shift(); need -= head.length; }
          else { parts.push(head.subarray(0, need)); pending[0] = head.subarray(need); need = 0; }
        }
        pendingBytes -= take;
        const buf = Buffer.concat(parts, take);
        let lastErr = null;
        for (let a = 0; a < 4; a++) {
          try { chunks.push(await sendChunkToTelegram(buf, outName, 'video/mp4')); lastErr = null; break; }
          catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 3000 * (a + 1))); }
        }
        if (lastErr) throw lastErr;
        totalOut += take;
      }
    };
    let exitSignal = null;
    // 下载优先（IDX 转码线）：本线下载满载时 SIGSTOP 暂停 ffmpeg，空出名额再 SIGCONT，
    // 不抢下载带宽/CPU；单任务低优先级慢慢转。nice 进程 exec 成 ffmpeg，同 pid 可停。
    let pausedForDownload = false;
    const dlTimer = IS_TC_WORKER ? setInterval(() => {
      try {
        const busy = isDownloadBusy();
        const active = typeof busy === 'object' ? (busy.active || 0) : busy;
        const cap = typeof busy === 'object' ? (busy.cap || busy.maxConcurrent || 2) : 2;
        if (!pausedForDownload && active >= cap) {
          pausedForDownload = true; if (running) running.pausedForDownload = true;
          child.kill('SIGSTOP'); console.log(`转码暂停让下载 ${code} ${quality}p active=${active}/${cap}`);
        } else if (pausedForDownload && active < cap) {
          pausedForDownload = false; if (running) running.pausedForDownload = false;
          lastOutputAt = Date.now(); child.kill('SIGCONT');
          console.log(`转码恢复 ${code} ${quality}p active=${active}/${cap}`);
        }
        if (pausedForDownload) lastOutputAt = Date.now(); // 暂停期间不算卡死
      } catch {}
    }, 10000) : null;
    if (dlTimer?.unref) dlTimer.unref();
    const stallTimer = setInterval(() => {
      // 输入分片拼装卡死/ffmpeg 挂起：180 秒无输出无进度就杀掉报错，不占队列无限挂
      if (!pausedForDownload && Date.now() - lastOutputAt > 180000 && !uploadError) {
        uploadError = new Error('转码卡住 180 秒无输出（输入分片拼装或解码挂起），已终止');
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 15000);
    if (stallTimer.unref) stallTimer.unref();
    const exitCode = await new Promise(resolve => {
      let flushing = Promise.resolve();
      child.stdout.on('data', d => {
        lastOutputAt = Date.now();
        if (running) running.outputBytes = (running.outputBytes || 0) + d.length;
        pending.push(Buffer.from(d)); pendingBytes += d.length;
        if (pendingBytes >= CHUNK_BYTES && !uploadError) {
          child.stdout.pause();
          flushing = flushing.then(() => flush(false))
            .catch(e => { uploadError = e; child.kill('SIGKILL'); })
            .finally(() => { if (!child.killed) child.stdout.resume(); });
        }
      });
      child.on('error', e => { uploadError = uploadError || e; resolve(-1); });
      child.on('close', async (code2, signal) => {
        exitSignal = signal || null;
        clearInterval(stallTimer); if (dlTimer) clearInterval(dlTimer);
        await flushing.catch(() => {});
        if (!uploadError && code2 === 0) {
          try { await flush(true); } catch (e) { uploadError = e; }
        }
        resolve(code2);
      });
    });
    if (uploadError || exitCode !== 0 || !chunks.length || totalOut < 1024) {
      const msg = uploadError ? uploadError.message
        : `转码失败（ffmpeg 退出码 ${exitCode}${exitSignal ? ' 信号 ' + exitSignal + (exitSignal === 'SIGKILL' ? ' 疑似内存不足被杀' : '') : ''}）`
          + (stderrTail ? '：' + stderrTail.slice(-300).replace(/\s+/g, ' ') : '');
      lastFailure = { code, quality, attempts, exitCode, signal: exitSignal,
        progress: running?.progress || 0, error: msg.slice(0, 400), at: new Date().toISOString() };
      console.error(`转码失败 ${code} ${quality}p:`, msg);
      if (regenerate && exist && exist.status === 'done') {
        // 重转失败不丢旧档位：恢复旧记录，下次打开分享页再试
        await vstore.upsert({ ...exist, attempts }).catch(() => {});
      } else {
        await vstore.upsert({ shareCode: code, quality, status: 'failed', progress: running?.progress || 0,
          error: msg.slice(0, 300), attempts }).catch(() => {});
      }
      return;
    }
    await vstore.upsert({ shareCode: code, quality, status: 'done', progress: 100,
      size: totalOut, chunksJson: JSON.stringify(chunks), error: 'audio-v2', attempts }).catch(() => {});
    console.log(`转码完成 ${code} ${quality}p ${Math.round(totalOut / 1048576)}MB ${chunks.length} 片`);
  }

  async function variantsFor(row) {
    const list = await vstore.list(row.shortCode, { withChunks: false }).catch(() => []);
    const byQ = new Map(list.map(v => [v.quality, v]));
    return QUALITIES.map(q => byQ.get(q) || { shareCode: row.shortCode, quality: q, status: 'none', progress: 0 });
  }

  async function scanRecent(limit) {
    // 转码线自己扫账本入队：华盛顿暂停时打开分享页不写队列，靠这里发现待转档位。
    // 已 done/skipped/failed满3次的 enqueueShare 内部跳过，重复扫不重复转（单owner锁再兜底）。
    const rows = await listShares(limit).catch(() => []);
    for (const row of rows.filter(r => mediaKind(r.fileName, r.mimeType) === 'video'
      && Number(r.sizeBytes || 0) >= 5 * 1048576))
      await enqueueShare(row).catch(() => {});
  }
  async function init() {
    if (PAUSED) { lastWaitReason = 'no-executor'; console.log('转码暂无执行端（2026-12-23 已从 idx 挪走待定新家，本线=' + WORKER_ID + ' 不领转码）'); return; }
    // 重启恢复：只有转码线自己把 running 档位重新排队（华盛顿重启不能把 IDX 正在转的打回队列）
    const prisma = getPrisma();
    if (prisma) {
      await prisma.$executeRawUnsafe(
        "UPDATE file_variants SET status='queued', progress=0 WHERE status='running'").catch(() => {});
    }
    console.log('转码在本线启用 worker=' + WORKER_ID + '（单任务/下载优先/慢慢转）');
    // 补生成已有视频：最近的视频分享入队，逐个慢慢转；之后每 5 分钟扫一轮发现新片
    setTimeout(() => scanRecent(IS_TC_WORKER ? 60 : 20).catch(e => console.error('transcode init scan:', e.message)),
      IS_TC_WORKER ? 30000 : 45000).unref?.();
    if (IS_TC_WORKER) setInterval(() => scanRecent(60).catch(() => {}), 5 * 60000).unref?.();
    schedulePump(IS_TC_WORKER ? 35000 : 60000); // 面板和下载先稳定，再开始吃 CPU
    setInterval(() => { if (queue.length && !running) schedulePump(1000); }, 20000).unref?.();
  }

  return {
    QUALITIES, enqueueShare, variantsFor, init,
    getVariant: (code, q) => vstore.get(code, q),
    health: () => ({ ffmpeg: !!ffmpegBin(), paused: PAUSED, worker: WORKER_ID, transcodeWorker: TRANSCODE_WORKER || null, enabledHere: !PAUSED,
      executor: PAUSED ? null : WORKER_ID,
      note: PAUSED ? '转码暂无执行端（2026-12-23 已从 idx 挪走，待定新家；已有档位照常播，原画不受影响）' : '',
      queued: queue.length,
      waitReason: PAUSED ? 'no-executor' : (running ? '' : lastWaitReason),
      queueQualities: queue.map(j => j.quality), lastFailure,
      nextQuality: queue.length ? (queue.some(j => j.quality === 1080) ? 1080
        : queue.some(j => j.quality === 720) ? 720 : queue[0].quality) : null,
      running: running ? { code: running.code, quality: running.quality, progress: running.progress,
        phase: running.phase || '', pausedForDownload: !!running.pausedForDownload, outputMB: Math.round((running.outputBytes || 0) / 1048576 * 10) / 10,
        runningS: Math.round((Date.now() - running.startedAt) / 1000) } : null }),
    _test: { parseProbe, parseProgressTime, ffmpegArgs, vstore, queue },
  };
};
module.exports.QUALITIES = QUALITIES;
module.exports.parseProbe = parseProbe;
module.exports.parseProgressTime = parseProgressTime;
module.exports.ffmpegArgs = ffmpegArgs;
