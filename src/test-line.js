'use strict';
/* 测试线（用户 2026-12-22 定）：面板只放一个地址，美国 VPS 线专测
 * 磁力/电驴/种子/直链找源与速度。平时不下载、不入正常队列、不转存；
 * 限量测速：下满 200MB 或累计跑满 5 分钟自动停并删残留。
 * 状态单槽存账本 app_config(test_line)，面板写指令、vps-us 轮询执行；
 * 测好点「转入正常队列」才走正常离线队列。 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const LIMIT_BYTES = 200 * 1024 * 1024;
const LIMIT_MS = 5 * 60 * 1000;
const KEY = 'test_line';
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
  : st.status === 'done-limit' ? (st.downloaded > 0 ? '✅ 能下：已达限量自动停，可转正常队列' : '⚠️ 没下到数据')
  : st.status === 'done' ? '✅ 能下完（限量内完成），可转正常队列'
  : st.peakKBs >= 1024 ? '✅ 速度好，可转正常队列'
  : st.peakKBs > 0 ? '🟡 能下但慢'
  : st.peers > 0 ? '🟡 连上源但还没供数'
  : '🔎 还没找到源';

function createTestLine(deps) {
  const { DATA_DIR, workerId, parseLink } = deps;
  const getPrisma = deps.getPrisma;
  const EXECUTOR = 'vps-us';
  const isExecutor = workerId === EXECUTOR;
  const DIR = path.join(DATA_DIR, 'test-line');
  let mem = null; // 无账本时内存兜底（本地演示）
  let child = null, childId = null, startedAt = 0, tickTimer = null, njProc = null;
  let lastWriteAt = 0;

  async function read() {
    const prisma = getPrisma && getPrisma();
    if (!prisma) return mem;
    const rows = await prisma.$queryRawUnsafe('SELECT value FROM app_config WHERE key=$1', KEY).catch(() => null);
    if (!rows) return mem;
    if (!rows.length) return null;
    try { return JSON.parse(rows[0].value); } catch { return null; }
  }
  async function write(st) {
    mem = st;
    const prisma = getPrisma && getPrisma();
    if (!prisma) return;
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)').catch(() => {});
    if (!st) await prisma.$executeRawUnsafe('DELETE FROM app_config WHERE key=$1', KEY).catch(() => {});
    else await prisma.$executeRawUnsafe(
      'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      KEY, JSON.stringify(st)).catch(() => {});
  }
  const pub = st => st ? { ...st, limitMB: 200, limitMin: 5, executor: EXECUTOR,
    elapsedS: Math.round(((st.elapsedMs || 0) + (st.status === 'running' && st.runStartedAt ? Date.now() - st.runStartedAt : 0)) / 1000),
    verdict: verdictOf(st) } : null;

  async function start(rawLink) {
    const link = String(rawLink || '').trim();
    if (!link) throw new Error('先把要测的地址粘贴到测试线框里');
    const parsed = parseLink(link); // 磁力/电驴/直链/迅雷等，视频页也认（测解析找源走 aria2 直链会失败如实报）
    if (parsed.kind === 'video') throw new Error('测试线专测磁力/电驴/种子/直链，视频网站播放页请直接扔正常队列解析');
    const cur = await read();
    if (cur && ['running', 'queued'].includes(cur.status))
      throw new Error('测试线正忙（一次只测一个地址），先暂停或删除当前测试');
    const st = { id: crypto.randomUUID(), link: parsed.url, kind: parsed.kind,
      name: parsed.name || '测试地址', size: parsed.size || null, hash: parsed.hash || '',
      status: 'queued', desired: 'running', downloaded: 0, total: parsed.size || 0,
      peers: 0, speedKBs: 0, peakKBs: 0, elapsedMs: 0, runStartedAt: null,
      error: '', createdAt: Date.now(), updatedAt: Date.now(), executorSeenAt: null };
    await write(st);
    return pub(st);
  }
  async function act(action) {
    const st = await read();
    if (!st) throw new Error('测试线现在没有地址');
    if (action === 'delete') { await write(null); return null; }
    if (action === 'pause') {
      if (!['running', 'queued'].includes(st.status)) throw new Error('现在不在测试中');
      st.desired = 'paused'; st.status = 'paused'; st.speedKBs = 0;
      if (st.runStartedAt) { st.elapsedMs += Date.now() - st.runStartedAt; st.runStartedAt = null; }
    } else if (action === 'resume') {
      if (!['paused', 'failed', 'done-limit', 'done'].includes(st.status)) throw new Error('现在不能继续');
      if (st.downloaded >= LIMIT_BYTES || st.elapsedMs >= LIMIT_MS)
        throw new Error('已达限量（200MB/5分钟），删掉重测或转入正常队列');
      st.desired = 'running'; st.status = 'queued'; st.error = '';
    } else throw new Error('不认识的操作');
    st.updatedAt = Date.now();
    await write(st);
    return pub(st);
  }
  async function clear() { await write(null); }

  // ---------- 执行端（只 vps-us） ----------
  const njBin = () => [path.join(DATA_DIR, 'njmule', 'njmule'), '/usr/bin/njmule', '/usr/local/bin/njmule']
    .find(f => fs.existsSync(f)) || null;
  function stopChild() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (child) { try { child.kill('SIGTERM'); } catch {} child = null; }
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
    if (!cur || cur.id !== st.id) return; // 已被删/换地址
    cur.status = status; cur.desired = status === 'paused' ? 'paused' : 'stopped';
    cur.speedKBs = 0; cur.error = error || '';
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
    child = spawn('aria2c', args, { stdio: ['ignore', 'pipe', 'pipe'] });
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

  // 电驴：独立 njMule profile（不碰正常队列的 profile/任务），
  // remote add 后轮询 downloads 输出解析速度/源数，残留按实际占用块计。
  function runEd2k(st) {
    const bin = njBin();
    if (!bin) { finish(st, 'failed', '美国线电驴引擎还没装好，等正常电驴任务装完再测').catch(() => {}); return; }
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
      st.status = 'running'; st.runStartedAt = Date.now(); st.executorSeenAt = Date.now();
      st.updatedAt = Date.now(); await write(st);
      if (st.kind === 'ed2k') runEd2k(st); else runAria2(st);
      // 限量看门狗：每秒查累计时间/已下量，任一到顶立刻停删残留
      tickTimer = setInterval(async () => {
        const elapsed = (st.elapsedMs || 0) + (Date.now() - startedAt);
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
          const why = (st.downloaded || 0) >= LIMIT_BYTES ? '已下满 200MB 限量自动停，残留已删'
            : '已跑满 5 分钟限量自动停，残留已删';
          const keep = { ...st }; delete keep._njCmd;
          stopChild();
          fs.rmSync(path.join(DIR, st.id), { recursive: true, force: true });
          const cur = await read().catch(() => null);
          if (cur && cur.id === st.id && cur.desired === 'running') {
            Object.assign(cur, { status: 'done-limit', desired: 'stopped', speedKBs: 0,
              downloaded: keep.downloaded, peers: keep.peers, peakKBs: keep.peakKBs,
              total: keep.total, elapsedMs: elapsed, runStartedAt: null,
              error: why, updatedAt: Date.now() });
            await write(cur);
          }
          return;
        }
        if (Date.now() - lastWriteAt >= 3000) {
          lastWriteAt = Date.now();
          const cur = await read().catch(() => null);
          if (cur && cur.id === st.id && cur.desired === 'running') {
            Object.assign(cur, { status: 'running', downloaded: st.downloaded, total: st.total,
              peers: st.peers, speedKBs: st.speedKBs, peakKBs: st.peakKBs,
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
  return { start, act, clear, read: async () => pub(await read()), init,
    health: () => ({ executor: EXECUTOR, here: isExecutor, running: !!childId }),
    _test: { parseAria2Line, verdictOf, LIMIT_BYTES, LIMIT_MS } };
}
module.exports = { createTestLine, parseAria2Line, verdictOf, LIMIT_BYTES, LIMIT_MS };
