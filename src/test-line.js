'use strict';
/* 测试线（用户 2026-12-22 定）：面板只放一个地址，Unikraft 测试线专测
 * 磁力/电驴/种子/直链找源与速度。平时不下载、不入正常队列、不转存；
 * 限量测速：下满 50MB 或累计跑满 5 分钟自动停并删残留（用户：50够了）。
 * 三条可切换路线：旧金山 sfo / 新加坡 sin / 华盛顿 was，面板选哪条
 * 哪条领取、没选的不领；切换保留地址、计数清零在新路线重测。
 * 状态单槽存账本 app_config(test_line)，选择存 test_line_route，
 * 面板写指令、对应路线执行端轮询执行；
 * 测好点「转入正常队列」才走正常离线队列。 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const videoSite = require('./video-site');

const LIMIT_BYTES = 50 * 1024 * 1024;
const LIMIT_MS = 5 * 60 * 1000;
const KEY = 'test_line';
const ROUTE_KEY = 'test_line_route';
const ROUTES = [
  { id: 'sfo', label: '旧金山', executor: 'uk-test' },
  { id: 'sin', label: '新加坡', executor: 'uk-test-sin' },
  { id: 'was', label: '华盛顿', executor: 'uk-test-was' },
];
const routeOf = id => ROUTES.find(r => r.id === id) || ROUTES[0];
const TRACKERS = [
  'https://tracker.opentrackr.org:443/announce', 'https://tracker.zhuqiy.com:443/announce',
  'https://tracker.foreverpirates.co:443/announce', 'http://tracker.renfei.net:8080/announce',
  'https://tracker.7471.top:443/announce',
  'udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce', 'udp://exodus.desync.com:6969/announce',
  'udp://tracker.dler.org:6969/announce', 'udp://open.demonii.com:1337/announce',
  'udp://tracker.leechers-paradise.org:6969/announce', 'udp://coppersurfer.tk:6969/announce',
  'udp://tracker.zer0day.to:1337/announce', 'udp://public.popcorn-tracker.org:6969/announce',
  'udp://explodie.org:6969/announce',
].join(',');

const unitBytes = (v, u) => Number(v) * ({ B: 1, KB: 1e3, KIB: 1024, MB: 1e6, MIB: 1048576, GB: 1e9, GIB: 1073741824 }[String(u).toUpperCase()] || 1);
// aria2 汇总行: [#hash 已下/总量(百分比) CN:源数 DL:速度 UL:..]
function parseAria2Line(s) {
  const out = {};
  const m = String(s).match(/\[#[^\]]*?([\d.]+)\s*([KMG]i?B)\/([\d.]+)\s*([KMG]i?B)/i);
  if (m) { out.downloaded = Math.round(unitBytes(m[1], m[2])); out.total = Math.round(unitBytes(m[3], m[4])); }
  const cn = String(s).match(/\bCN:(\d+)/); if (cn) out.peers = Number(cn[1]);
  const dl = String(s).match(/\bDL:([\d.]+)\s*([KMG]i?B)/i);
  if (dl) out.speedKBs = Math.round(unitBytes(dl[1], dl[2]) / 1024);
  return out;
}
const verdictOf = st => !st ? ''
  : st.status === 'failed' && st.kind === 'video' && !(st.parse && st.parse.ok) ? '❌ 解析没通（看错误原因）'
  : st.status === 'done-limit' ? (st.downloaded > 0 ? '✅ 能下：已达限量自动停，可转正常队列' : '⚠️ 没下到数据')
  : st.status === 'done' ? '✅ 能下完（限量内完成），可转正常队列'
  : st.peakKBs >= 1024 ? '✅ 速度好，可转正常队列'
  : st.peakKBs > 0 ? '🟡 能下但慢'
  : st.kind === 'video' && st.parse && st.parse.ok ? '✅ 解析通了，下载测速中'
  : st.kind === 'video' ? '🔎 解析中（只公开、无 DRM、无需登录）'
  : st.peers > 0 ? '🟡 连上源但还没供数'
  : '🔎 还没找到源';
// yt-dlp 进度速度串 "1.23MiB/s" -> KB/s
function parseSpeedKBs(s) {
  const m = String(s || '').match(/([\d.]+)\s*([KMG]i?B)\/s/i);
  return m ? Math.round(unitBytes(m[1], m[2]) / 1024) : 0;
}

function createTestLine(deps) {
  const { DATA_DIR, workerId, parseLink } = deps;
  const getPrisma = deps.getPrisma;
  const EXECUTOR = process.env.TEST_LINE_EXECUTOR || 'uk-test';
  const myRoute = ROUTES.find(r => r.executor === workerId) || null;
  const isExecutor = !!myRoute || workerId === EXECUTOR;
  const DIR = path.join(DATA_DIR, 'test-line');
  let mem = null; // 无账本时内存兜底（本地演示）
  let memRoute = 'sfo', routeCache = 'sfo', routeCacheAt = 0;
  let child = null, childId = null, startedAt = 0, tickTimer = null, njProc = null;
  let lastWriteAt = 0;
  let cache = null, cacheAt = 0; // health 用：最近一次已知状态（脱敏后暴露）
  const setCache = st => { cache = st ? { ...st } : null; delete cache?._njCmd; cacheAt = Date.now(); };

  async function read() {
    const prisma = getPrisma && getPrisma();
    if (!prisma) { setCache(mem); return mem; }
    const rows = await prisma.$queryRawUnsafe('SELECT value FROM app_config WHERE key=$1', KEY).catch(() => null);
    if (!rows) return mem;
    if (!rows.length) { setCache(null); return null; }
    try { const st = JSON.parse(rows[0].value); setCache(st); return st; } catch { return null; }
  }
  async function write(st) {
    mem = st; setCache(st);
    const prisma = getPrisma && getPrisma();
    if (!prisma) return;
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)').catch(() => {});
    if (!st) await prisma.$executeRawUnsafe('DELETE FROM app_config WHERE key=$1', KEY).catch(() => {});
    else await prisma.$executeRawUnsafe(
      'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      KEY, JSON.stringify(st)).catch(() => {});
  }
  async function readRoute() {
    if (Date.now() - routeCacheAt < 3000) return routeCache;
    const prisma = getPrisma && getPrisma();
    if (!prisma) { routeCache = memRoute; routeCacheAt = Date.now(); return routeCache; }
    const rows = await prisma.$queryRawUnsafe('SELECT value FROM app_config WHERE key=$1', ROUTE_KEY).catch(() => null);
    routeCache = routeOf(rows && rows.length ? rows[0].value : memRoute).id;
    routeCacheAt = Date.now();
    return routeCache;
  }
  async function writeRoute(id) {
    memRoute = routeOf(id).id; routeCache = memRoute; routeCacheAt = Date.now();
    const prisma = getPrisma && getPrisma();
    if (!prisma) return memRoute;
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)').catch(() => {});
    await prisma.$executeRawUnsafe(
      'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      ROUTE_KEY, memRoute).catch(() => {});
    return memRoute;
  }
  const pub = st => st ? { ...st, limitMB: 50, limitMin: 5,
    route: routeOf(st.route).id, routeLabel: routeOf(st.route).label,
    executor: routeOf(st.route).executor, routes: ROUTES,
    elapsedS: Math.round(((st.elapsedMs || 0) + (st.status === 'running' && st.runStartedAt ? Date.now() - st.runStartedAt : 0)) / 1000),
    verdict: verdictOf(st) }
    : { status: 'idle', route: routeCache, routeLabel: routeOf(routeCache).label,
        executor: routeOf(routeCache).executor, routes: ROUTES, limitMB: 50, limitMin: 5 };

  async function start(rawLink, routeId) {
    const link = String(rawLink || '').trim();
    if (!link) throw new Error('先把要测的地址粘贴到测试线框里');
    const parsed = parseLink(link); // 磁力/电驴/直链/迅雷/视频播放页解析都测（用户 2026-12-22：解析也加入测试）
    const cur = await read();
    if (cur && ['running', 'queued'].includes(cur.status))
      throw new Error('测试线正忙（一次只测一个地址），先暂停或删除当前测试');
    const route = routeOf(routeId || await readRoute());
    await writeRoute(route.id);
    const st = { id: crypto.randomUUID(), link: parsed.url, kind: parsed.kind,
      route: route.id, executor: route.executor,
      name: parsed.name || '测试地址', size: parsed.size || null, hash: parsed.hash || '',
      status: 'queued', desired: 'running', downloaded: 0, total: parsed.size || 0,
      peers: 0, speedKBs: 0, peakKBs: 0, elapsedMs: 0, runStartedAt: null,
      parse: parsed.kind === 'video'
        ? { ok: false, site: videoSite.sourceOf(parsed.url).label, icon: videoSite.sourceOf(parsed.url).icon }
        : null,
      error: '', createdAt: Date.now(), updatedAt: Date.now(), executorSeenAt: null };
    await write(st);
    return pub(st);
  }
  async function act(action, arg) {
    if (action === 'route') {
      const route = routeOf(arg);
      await writeRoute(route.id);
      const cur = await read();
      if (!cur) return pub(null);
      if (routeOf(cur.route).id === route.id) return pub(cur);
      // 切换路线：地址保留，计数清零，新路线重新测；旧路线见 desired 变更即停
      Object.assign(cur, { route: route.id, executor: route.executor,
        status: 'queued', desired: 'running', downloaded: 0, peers: 0,
        speedKBs: 0, peakKBs: 0, elapsedMs: 0, runStartedAt: null,
        executorSeenAt: null, updatedAt: Date.now(),
        error: '已切换到' + route.label + '路线，重新测（地址保留、计数清零）' });
      if (cur.parse) cur.parse = { ok: false, site: cur.parse.site, icon: cur.parse.icon };
      await write(cur);
      return pub(cur);
    }
    const st = await read();
    if (!st) throw new Error('测试线现在没有地址');
    if (action === 'delete') { await write(null); return pub(null); }
    if (action === 'pause') {
      if (!['running', 'queued'].includes(st.status)) throw new Error('现在不在测试中');
      st.desired = 'paused'; st.status = 'paused'; st.speedKBs = 0;
      if (st.runStartedAt) { st.elapsedMs += Date.now() - st.runStartedAt; st.runStartedAt = null; }
    } else if (action === 'resume') {
      if (!['paused', 'failed', 'done-limit', 'done'].includes(st.status)) throw new Error('现在不能继续');
      if (st.downloaded >= LIMIT_BYTES || st.elapsedMs >= LIMIT_MS)
        throw new Error('已达限量（50MB/5分钟），删掉重测、换路线重测或转入正常队列');
      st.desired = 'running'; st.status = 'queued'; st.error = '';
    } else throw new Error('不认识的操作');
    st.updatedAt = Date.now();
    await write(st);
    return pub(st);
  }
  async function clear() { await write(null); }

  // ---------- 执行端（三条 Unikraft 测试路线，只领选中自己那条） ----------
  const njBin = () => [path.join(DATA_DIR, 'njmule', 'njmule'), '/usr/bin/njmule', '/usr/local/bin/njmule']
    .find(f => fs.existsSync(f)) || null;
  // Unikraft bootstrap 的 PATH 可能不含 /usr/bin：spawn 裸名会 ENOENT，
  // 明明 health 查到引擎已装。统一解析绝对路径再 spawn。
  const binPath = name => ['/usr/bin/', '/usr/local/bin/', '/bin/',
    ...(process.env.PATH || '').split(':').filter(Boolean).map(x => x.replace(/\/?$/, '/'))]
    .map(d => d + name).find(f => fs.existsSync(f)) || null;
  function stopChild() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (child) {
      // yt-dlp 可能带 ffmpeg 子进程：整组杀；aria2 单进程直接杀
      try { if (child._group) process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); } catch {}
      child = null;
    }
    if (njProc) { try { njProc.kill('SIGTERM'); } catch {} njProc = null; }
    childId = null;
  }
  const dirBytes = d => { let n = 0; const walk = x => { for (const e of fs.readdirSync(x, { withFileTypes: true })) {
    const p = path.join(x, e.name);
    if (e.isDirectory()) walk(p);
    else if (!e.name.endsWith('.aria2') && !e.name.endsWith('.part.met')) {
      try { const s = fs.statSync(p); n += (s.blocks || 0) * 512 || 0; } catch {} } } };
    try { walk(d); } catch {} return n; };

  async function finish(st, status, error) {
    stopChild();
    const cur = await read();
    if (!cur || cur.id !== st.id || routeOf(cur.route).executor !== workerId) return; // 已被删/换地址/切路线
    cur.status = status; cur.desired = status === 'paused' ? 'paused' : 'stopped';
    cur.speedKBs = 0; cur.error = error || '';
    // 执行端本地进度/解析结果合并回账本（防写回竞态丢 parse/峰值）
    for (const k of ['name', 'total', 'downloaded', 'peers', 'peakKBs', 'parse'])
      if (st[k] != null && st[k] !== 0) cur[k] = st[k];
    if (cur.runStartedAt) { cur.elapsedMs += Date.now() - cur.runStartedAt; cur.runStartedAt = null; }
    cur.updatedAt = Date.now();
    // 限量/完成/失败都删残留（暂停保留残留供继续，仍受限量约束）
    if (status !== 'paused') fs.rmSync(path.join(DIR, cur.id), { recursive: true, force: true });
    await write(cur);
  }

  function runAria2(st) {
    const dir = path.join(DIR, st.id);
    fs.mkdirSync(dir, { recursive: true });
    const args = ['--dir=' + dir, '--seed-time=0', '--continue=true', '--allow-overwrite=true',
      '--auto-file-renaming=false', '--follow-torrent=true', '--file-allocation=none',
      '--summary-interval=2', '--console-log-level=notice', '--bt-stop-timeout=0',
      '--bt-tracker=' + TRACKERS, '--bt-load-saved-metadata=true',
      '--listen-port=6883', '--dht-listen-port=6884',
      '--enable-dht=true', '--enable-peer-exchange=true',
      '--dht-entry-point=router.bittorrent.com:6881', '--dht-entry-point=dht.transmissionbt.com:6881',
      '--dht-entry-point=router.utorrent.com:6881', '--dht-entry-point=dht.aelitis.com:6881',
      '--bt-max-peers=200', '--bt-request-peer-speed-limit=500K', '--bt-tracker-interval=120',
      '--max-overall-upload-limit=2M', '--bt-require-crypto=false', '--bt-min-crypto-level=plain',
      '--peer-id-prefix=-qB4550-', '--peer-agent=qBittorrent/4.5.5',
      '--bt-tracker-connect-timeout=10', '--bt-tracker-timeout=10',
      '--max-download-limit=0', st.link];
    let tail = '';
    child = spawn(binPath('aria2c') || 'aria2c', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    childId = st.id; startedAt = Date.now();
    const on = d => {
      const s = String(d); tail = (tail + s).slice(-2000);
      const p = parseAria2Line(s);
      if (p.downloaded != null) st.downloaded = Math.max(st.downloaded || 0, p.downloaded);
      if (p.total) st.total = p.total;
      if (p.peers != null) st.peers = p.peers;
      if (p.speedKBs != null) { st.speedKBs = p.speedKBs; st.peakKBs = Math.max(st.peakKBs || 0, p.speedKBs); }
    };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('error', e => finish(st, 'failed', 'aria2 启动失败：' + e.message).catch(() => {}));
    child.on('exit', code => {
      if (childId !== st.id) return;
      if (code === 0) finish(st, 'done', '').catch(() => {});
      else if (!tickTimer) return; // 已被限量/暂停停掉
      else finish(st, 'failed', '引擎退出码 ' + code + (tail ? '：' + tail.trim().slice(-160) : '')).catch(() => {});
    });
  }

  // 视频解析：yt-dlp 先解析元数据把关（公开无 DRM，拒绝口径同正常队列），
  // 解析结果（站点/标题/清晰度/估算大小）写回状态，再限量下载测速；
  // 暂停保留 .part 断点，继续时重新解析后 --continue 续下。
  const hasBin = b => !!binPath(b);
  function ytdlpCmd() {
    const bin = path.join(DATA_DIR, 'yt-dlp_linux');
    if (fs.existsSync(bin)) return { bin, prefix: [], impersonate: true };
    if (binPath('yt-dlp')) return { bin: binPath('yt-dlp'), prefix: [], impersonate: false };
    const zip = path.join(DATA_DIR, 'yt-dlp');
    if (fs.existsSync(zip) && binPath('python3')) return { bin: binPath('python3'), prefix: [zip], impersonate: false };
    return null;
  }
  function spawnYt(cmd, args, onLine) {
    return new Promise(resolve => {
      const c = spawn(cmd.bin, [...cmd.prefix, ...args],
        { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      c._group = true; child = c;
      let out = '', err = '', buf = '';
      c.stdout.on('data', d => { if (out.length < 16 * 1024 * 1024) out += d; });
      c.stderr.on('data', d => {
        err = (err + d).slice(-100000);
        if (onLine) {
          buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
          for (const l of lines) if (l.trim()) onLine(l.trim());
        }
      });
      c.on('error', e => resolve({ code: -1, out, err: String(e.message || e) }));
      c.on('close', code => resolve({ code, out, err }));
    });
  }
  async function persistLive(st) {
    const cur = await read().catch(() => null);
    if (!cur || cur.id !== st.id || cur.desired !== 'running' || routeOf(cur.route).executor !== workerId) return false;
    Object.assign(cur, { status: 'running', name: st.name, total: st.total,
      downloaded: st.downloaded, peers: st.peers, speedKBs: st.speedKBs,
      peakKBs: st.peakKBs, parse: st.parse, executorSeenAt: Date.now(), updatedAt: Date.now() });
    await write(cur);
    return true;
  }
  async function runVideo(st) {
    const cmd = ytdlpCmd();
    if (!cmd) return finish(st, 'failed', '测试线解析引擎 yt-dlp 还没装好，等正常解析任务装完再测');
    const dir = path.join(DIR, st.id);
    fs.mkdirSync(dir, { recursive: true });
    childId = st.id; startedAt = Date.now();
    const src = videoSite.sourceOf(st.link);
    // 1) 解析：换公开策略重试（口径同 offline.runVideo，不带账号/cookies）
    const attempts = videoSite.probeAttempts(st.link, { impersonate: !!cmd.impersonate });
    let meta = null, win = null, lastErr = '';
    for (const att of attempts) {
      if (childId !== st.id) return;
      st.error = '解析中（' + att.label + '，只公开、无 DRM、无需登录）…';
      setCache(st); persistLive(st).catch(() => {});
      const probe = await spawnYt(cmd,
        ['-J', '--skip-download', '-f', videoSite.formatSelector({ hasFfmpeg: hasBin('ffmpeg') }),
          ...videoSite.baseArgs(att.url, { nodePath: process.execPath, extra: att.extra })]);
      if (childId !== st.id) return;
      if (probe.code === 0) {
        try { meta = JSON.parse(probe.out); } catch { meta = null; }
        if (meta) { win = { url: att.url, extra: att.extra, label: att.label }; break; }
        lastErr = '视频网站解析结果读不懂，换单个视频地址再试';
        continue;
      }
      lastErr = videoSite.mapYtDlpError(probe.err);
      if (!videoSite.isRetryableProbeError(probe.err)) break;
    }
    if (!meta || !win) return finish(st, 'failed', lastErr || '视频解析失败，稍后重试');
    if (meta._type === 'playlist' && Array.isArray(meta.entries) && meta.entries[0]) meta = meta.entries[0];
    try { videoSite.assertPublicMeta(meta); }
    catch (e) { return finish(st, 'failed', e.message); }
    const est = videoSite.estimateSize(meta);
    const heights = (meta.requested_formats || []).map(f => Number(f && f.height) || 0);
    st.name = videoSite.videoFileName(meta);
    if (est) st.total = est;
    st.parse = { ok: true, site: src.label, icon: src.icon, attempt: win.label,
      title: String(meta.title || '').slice(0, 120),
      durationS: Math.round(Number(meta.duration) || 0) || null,
      height: Math.max(0, ...heights, Number(meta.height) || 0) || null,
      ext: String(meta.ext || 'mp4'), estBytes: est || null, at: Date.now() };
    st.error = '';
    setCache(st); await persistLive(st).catch(() => {});
    if (childId !== st.id) return;
    // 2) 限量下载测速：单文件格式（免合并），断点 .part 保留供暂停续下
    const args = ['-f', videoSite.formatSelector({ single: true }), '--continue', '--newline',
      '--progress-template', 'download:%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
      '-o', path.join(dir, '%(title).80B.%(ext)s'),
      ...videoSite.baseArgs(win.url, { nodePath: process.execPath, extra: win.extra })];
    const dl = await spawnYt(cmd, args, l => {
      const pr = videoSite.parseProgressLine(l);
      if (!pr) return;
      st.speedKBs = parseSpeedKBs(pr.speed);
      st.peakKBs = Math.max(st.peakKBs || 0, st.speedKBs);
      st.peers = 1; // 解析线无源数概念，1=已连上站点供数
    });
    if (childId !== st.id) return;
    if (dl.code === 0) return finish(st, 'done', '');
    if (!tickTimer) return; // 已被限量/暂停停掉
    return finish(st, 'failed', videoSite.mapYtDlpError(dl.err));
  }

  // 电驴：独立 njMule profile（不碰正常队列的 profile/任务），
  // remote add 后轮询 downloads 输出解析速度/源数，残留按实际占用块计。
  function runEd2k(st) {
    const bin = njBin();
    if (!bin) { finish(st, 'failed', '测试线电驴引擎还没装好，等正常电驴任务装完再测').catch(() => {}); return; }
    const dir = path.join(DIR, st.id);
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(path.join(profile, 'incoming'), { recursive: true });
    childId = st.id; startedAt = Date.now();
    const cmd = (args, timeout = 20000) => new Promise(r =>
      execFile(bin, ['--config-dir', profile, ...args], { timeout },
        (e, so, se) => r({ ok: !e, out: String(so || '') + String(se || '') })));
    (async () => {
      const pwFile = path.join(dir, 'pw');
      fs.writeFileSync(pwFile, crypto.randomBytes(12).toString('hex'), { mode: 0o600 });
      await cmd(['--webui-password-file', pwFile, '--webui-api'], 30000);
      const met = path.join(DATA_DIR, 'offline', 'server.met');
      const args = ['--config-dir', profile];
      if (fs.existsSync(met)) args.push('--add-servers', met);
      njProc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      njProc.on('exit', () => { njProc = null; });
      for (let i = 0; i < 30 && childId === st.id; i++) {
        await new Promise(r => setTimeout(r, 2000));
        const s = await cmd(['--remote', 'status'], 10000);
        if (s.ok && !/failed|refused|error/i.test(s.out)) break;
        if (i === 29) return finish(st, 'failed', '电驴引擎 remote 连不上');
      }
      if (childId !== st.id) return;
      cmd(['--remote', 'connect']).catch(() => {});
      cmd(['--remote', 'kad', 'connect']).catch(() => {});
      const add = await cmd(['--remote', 'add', st.link]);
      if (!add.ok) return finish(st, 'failed', '电驴加任务失败：' + add.out.trim().slice(-160));
      st._njCmd = cmd;
    })().catch(e => finish(st, 'failed', '电驴测试失败：' + e.message).catch(() => {}));
  }

  async function tick() {
    const st = await read().catch(() => null);
    if (!st) { if (childId) stopChild(); return; }
    // 只领自己路线的测试：面板没选这条就不领；切走立刻停并删本机残留
    if (routeOf(st.route).executor !== workerId) {
      if (childId) { stopChild(); fs.rmSync(path.join(DIR, st.id), { recursive: true, force: true }); }
      return;
    }
    if (st.desired !== 'running') {
      if (childId === st.id) {
        const keep = st.status === 'paused';
        stopChild();
        if (!keep) fs.rmSync(path.join(DIR, st.id), { recursive: true, force: true });
      }
      return;
    }
    if (childId && childId !== st.id) stopChild();
    if (!childId) {
      if (st.downloaded >= LIMIT_BYTES || st.elapsedMs >= LIMIT_MS) return finish(st, 'done-limit', '已达限量自动停');
      // 实例重启后引擎要重装（aria2 在 rootfs）：没装好先等，别领取后秒失败
      const engineReady = st.kind === 'ed2k' ? !!njBin()
        : st.kind === 'video' ? !!ytdlpCmd() : !!binPath('aria2c');
      if (!engineReady) {
        const msg = '测试引擎安装中，装好自动开始';
        if (st.error !== msg || Date.now() - (st.updatedAt || 0) > 15000) {
          st.status = 'queued'; st.error = msg;
          st.executorSeenAt = Date.now(); st.updatedAt = Date.now();
          await write(st);
        } else setCache(st);
        return;
      }
      st.status = 'running'; st.runStartedAt = Date.now(); st.executorSeenAt = Date.now();
      st.updatedAt = Date.now(); await write(st);
      if (st.kind === 'ed2k') runEd2k(st);
      else if (st.kind === 'video') runVideo(st).catch(e => finish(st, 'failed', '解析测试失败：' + e.message).catch(() => {}));
      else runAria2(st);
      // 限量看门狗：每秒查累计时间/已下量，任一到顶立刻停删残留
      tickTimer = setInterval(async () => {
        const elapsed = (st.elapsedMs || 0) + (Date.now() - startedAt);
        if (st.kind === 'video')
          st.downloaded = Math.max(st.downloaded || 0, dirBytes(path.join(DIR, st.id)));
        setCache(st); // health 实时状态（执行端本机）
        if (st.kind === 'ed2k') {
          st.downloaded = Math.max(st.downloaded || 0, dirBytes(path.join(DIR, st.id)));
          if (st._njCmd) {
            const show = await st._njCmd(['--remote', 'downloads'], 10000).catch(() => null);
            const txt = show ? show.out : '';
            const sp = txt.match(/([\d.]+)\s*([KMG]i?B)\/s/i);
            if (sp) { st.speedKBs = Math.round(unitBytes(sp[1], sp[2]) / 1024);
              st.peakKBs = Math.max(st.peakKBs || 0, st.speedKBs); }
            const src = txt.match(/sources?[:\s]+(\d+)/i) || txt.match(/(\d+)\s*sources?/i);
            if (src) st.peers = Number(src[1]);
          }
        }
        if (elapsed >= LIMIT_MS || (st.downloaded || 0) >= LIMIT_BYTES) {
          const why = (st.downloaded || 0) >= LIMIT_BYTES ? '已下满 50MB 限量自动停，残留已删'
            : '已跑满 5 分钟限量自动停，残留已删';
          const keep = { ...st }; delete keep._njCmd;
          stopChild();
          fs.rmSync(path.join(DIR, st.id), { recursive: true, force: true });
          const cur = await read().catch(() => null);
          if (cur && cur.id === st.id && cur.desired === 'running' && routeOf(cur.route).executor === workerId) {
            Object.assign(cur, { status: 'done-limit', desired: 'stopped', speedKBs: 0,
              downloaded: keep.downloaded, peers: keep.peers, peakKBs: keep.peakKBs,
              total: keep.total, name: keep.name, parse: keep.parse,
              elapsedMs: elapsed, runStartedAt: null,
              error: why, updatedAt: Date.now() });
            await write(cur);
          }
          return;
        }
        if (Date.now() - lastWriteAt >= 3000) {
          lastWriteAt = Date.now();
          const cur = await read().catch(() => null);
          if (cur && cur.id === st.id && cur.desired === 'running' && routeOf(cur.route).executor === workerId) {
            Object.assign(cur, { status: 'running', downloaded: st.downloaded, total: st.total,
              peers: st.peers, speedKBs: st.speedKBs, peakKBs: st.peakKBs,
              name: st.name, parse: st.parse,
              executorSeenAt: Date.now(), updatedAt: Date.now() });
            await write(cur);
          }
        }
      }, 1000);
      tickTimer.unref?.();
    }
  }
  function init() {
    if (!isExecutor) return;
    setInterval(() => tick().catch(e => console.error('test-line tick:', e.message)), 5000).unref?.();
    setTimeout(() => tick().catch(() => {}), 3000).unref?.();
  }
  // health 脱敏状态：不暴露地址/标题，只报状态/速度/源数/解析摘要，
  // 方便远程判断测试线到底领没领、卡在哪一步（用户 2026-12-22 报不通时无从查）
  const healthState = st => !st ? null : {
    status: st.status, kind: st.kind, desired: st.desired,
    route: routeOf(st.route).id, routeLabel: routeOf(st.route).label,
    peers: st.peers || 0, speedKBs: st.speedKBs || 0, peakKBs: st.peakKBs || 0,
    downloadedMB: Math.round((st.downloaded || 0) / 104857.6) / 10,
    totalMB: st.total ? Math.round(st.total / 104857.6) / 10 : null,
    elapsedS: Math.round(((st.elapsedMs || 0) +
      (st.status === 'running' && st.runStartedAt ? Date.now() - st.runStartedAt : 0)) / 1000),
    verdict: verdictOf(st),
    error: st.error ? String(st.error).slice(0, 160) : '',
    executorSeenAgoS: st.executorSeenAt ? Math.round((Date.now() - st.executorSeenAt) / 1000) : null,
    updatedAgoS: st.updatedAt ? Math.round((Date.now() - st.updatedAt) / 1000) : null,
    parse: st.parse ? { ok: !!st.parse.ok, site: st.parse.site || null,
      attempt: st.parse.attempt || null, height: st.parse.height || null,
      ext: st.parse.ext || null, durationS: st.parse.durationS || null,
      estMB: st.parse.estBytes ? Math.round(st.parse.estBytes / 104857.6) / 10 : null } : null,
  };
  const health = () => ({ executor: myRoute ? myRoute.executor : routeOf(cache && cache.route || routeCache).executor,
    here: isExecutor, myRoute: myRoute ? myRoute.id : null, running: !!childId,
    route: cache ? routeOf(cache.route).id : routeCache,
    routes: ROUTES.map(r => r.id), limitMB: 50, limitMin: 5, state: healthState(cache) });
  async function healthAsync() {
    // 主控不在执行端：缓存超 10 秒就读一趟账本单槽（health 低频，防主控负载）
    if (Date.now() - cacheAt > 10000) { await read().catch(() => null); await readRoute().catch(() => null); }
    return health();
  }
  return { start, act, clear,
    read: async () => { const st = await read(); if (!st) await readRoute().catch(() => null); return pub(st); },
    init, health, healthAsync,
    _test: { parseAria2Line, parseSpeedKBs, verdictOf, healthState, LIMIT_BYTES, LIMIT_MS } };
}
module.exports = { createTestLine, parseAria2Line, parseSpeedKBs, verdictOf, LIMIT_BYTES, LIMIT_MS, ROUTES };
