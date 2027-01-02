'use strict';
/* 个人影视站（独立部署版）
 * 分工：本服务只做门面——读账本（Aiven Postgres）出海报墙、Video.js 播放页、自己密码锁。
 * 文件本体在电报频道分片，拼装播放仍由华盛顿源站 /p/ 完成（或配置的外部线路域名 /p/）。
 * 华盛顿源站被噶时：本服务海报墙/片库仍在（账本在 Aiven），但点播会失败，
 * 直到把拼装程序在另一台拉起来——完整接管是第二步，见 README。
 * 环境变量见 README / .env.example，真实值绝不写进代码或仓库。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile } = require('child_process');
const movieSite = require('./movie-site');
const automation = require('./automation');
const LOGO_MAIN = require('./logo');
const { fsCss, fsBarHtml, fsScript } = require('./fullscreen');
const { fxCss, fxBarHtml, fxScript } = require('./effects');
const { tvPage } = require('./tv-page');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR0 = process.env.DATA_DIR || '/tmp/movie-site-data';
// /setup 配置：环境变量优先，其次持久卷 movie-site-config.json（用户在 /setup 填一次）
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR0, 'movie-site-config.json'), 'utf8')); } catch {}
const cfg = k => process.env[k] || fileCfg[k] || '';
const SITE_PASSWORD = cfg('SITE_PASSWORD');
const SESSION_SECRET = cfg('SESSION_SECRET') || SITE_PASSWORD;
// 连接串容错：去引号/空白，只截取 postgres:// 开头到空白或中文标点为止（防粘贴带尾巴）
const DATABASE_URL = (() => { const raw = cfg('DATABASE_URL').trim().replace(/^["']|["']$/g, ''); const m = raw.match(/postgres(?:ql)?:\/\/[^\s"'，。；、）】]+/); return m ? m[0] : raw.replace(/\s+/g, ''); })();
const DB_HOST_KIND = /aivencloud\.com[:/]/.test(DATABASE_URL) ? 'aiven' : /supabase\.(co|com)[:/]/.test(DATABASE_URL) ? 'supabase' : /@db\.prisma\.io[:/]/.test(DATABASE_URL) ? 'prisma-direct' : (DATABASE_URL ? 'other-host' : 'empty');
const SOURCE_BASE = (cfg('SOURCE_BASE')).replace(/\/+$/, '');
const DATA_DIR = DATA_DIR0;
const DEMO_DATA = process.env.DEMO_DATA === '1';
const STANDBY_FILM = process.env.STANDBY_FILM === '1';
const BRAND = STANDBY_FILM ? Buffer.from('eGxra3Nzc3MueXM=', 'base64').toString() : '极速影音中心'; // 备用站品牌 xlkkssss.ys（编码存防脱敏误伤），主站不变
const LOGO = STANDBY_FILM ? require('./logo-standby') : LOGO_MAIN;
const BRAND_SUB = STANDBY_FILM ? '高清播放 · 电视直播' : '离线下载 · 高清播放 · 电视直播'; // 备用影视站只读模式：不存海报分片/不自定义海报/不电视中继/刷新只清缓存，防双写与流量 // 仅本地验证用假数据，线上绝不开
const TMDB_API_KEY = cfg('TMDB_API_KEY'); // 用户提供，走 env，绝不写进代码
const SCAN_INTERVAL_MS = Math.max(STANDBY_FILM ? 3600 : 60, Number(process.env.SCAN_INTERVAL_MIN || (STANDBY_FILM ? 60 : 10)) * 60) * 1000; // 主控低频：即时触发为主，10分钟兜底扫描+指纹跳过
const tmdb = automation.createTmdbClient({ apiKey: TMDB_API_KEY });
let autoState = automation.loadState(DATA_DIR);
let scanning = null;
async function runScan(rows) {
  if (scanning) return scanning;
  scanning = (async () => {
    try {
      const r = await automation.scanOnce(rows, { dataDir: DATA_DIR, tmdb, state: autoState });
      autoState = r.state;
      queueAllPosterShards(); // 海报异步转存电报分片，不阻塞扫描/页面
      if (r.stats.processed) console.log('automation scan', JSON.stringify(r.stats));
      return r.stats;
    } catch (e) { console.log('automation scan failed', String(e.message || e).slice(0, 120)); }
    finally { scanning = null; }
  })();
  return scanning;
}

// 播放线路：PLAY_LINES='[{"name":"华盛顿","base":"https://源站域名"},{"name":"Pxxl线路","base":"https://线路域名"}]'
// 不配置则只有 SOURCE_BASE 一条。线路域名不硬编码进仓库，部署时 env 注入。
// 线路国旗/国家/城市：env 可带 cc/country/city/note；已知线路按源站标注兜底，
// 其余（VPS/IDX 等）由 /api/line-geo 域名→IP→真实地理查询补齐，查不到显示 🌐 不编造。
const KNOWN_LINE_GEO = [
  [/华盛顿/, { cc: 'us', country: '美国', city: '华盛顿' }],
  [/旧金山/, { cc: 'us', country: '美国', city: '旧金山' }],
  [/新加坡/, { cc: 'sg', country: '新加坡', city: '新加坡' }],
  [/达拉斯/, { cc: 'us', country: '美国', city: '达拉斯' }],
  [/法兰克福/, { cc: 'de', country: '德国', city: '法兰克福' }],
  [/Deplexo/i, { cc: 'de', country: '德国', city: '' }],
  [/serv00/i, { cc: 'pl', country: '波兰', city: '' }],
  [/Cloudflare/i, { cc: 'us', country: '美国', city: '纽华克', note: 'Cloudflare anycast 入口' }],
  [/Pxxl/i, { cc: 'us', country: '美国', city: '', note: 'Cloudflare anycast 入口' }],
];
function lineGeoDefaults(name) {
  for (const [re, g] of KNOWN_LINE_GEO) if (re.test(name)) return g;
  return {};
}
// 已剔除线路（2026-12-19 ProductEcho 工作区被停用，用户要求剔除）：
// PLAY_LINES 环境变量里就算还留着也不显示，重启/热更新不会复活。
const isRetiredPlayLine = x => /productecho/i.test(String(x?.name || '') + ' ' + String(x?.base || ''));
// 备用站线路自动对接：从主控 /api/play-lines-shared 拉本机+外部线路（REFRESH_KEY 鉴权），
// 缓存内存+持久卷，10 分钟刷新；不用在备用站重复填 PLAY_LINES。播放流量走外部线路。
let sharedLines = [];
try { sharedLines = JSON.parse(fs.readFileSync(path.join(DATA_DIR0, 'play-lines-cache.json'), 'utf8')) || []; } catch {}
let sharedLinesAt = 0;
async function refreshSharedLines() {
  if (!SOURCE_BASE || !cfg('REFRESH_KEY')) return;
  if (Date.now() - sharedLinesAt < (sharedLines.length ? 10 * 60000 : 30000)) return;
  sharedLinesAt = Date.now();
  try {
    const r = await fetch(SOURCE_BASE + '/api/play-lines-shared',
      { headers: { 'x-refresh-key': cfg('REFRESH_KEY') }, signal: AbortSignal.timeout(20000) });
    const j = r.ok ? await r.json().catch(() => null) : null;
    if (j?.ok && Array.isArray(j.lines) && j.lines.length) {
      sharedLines = j.lines;
      try { fs.mkdirSync(DATA_DIR0, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR0, 'play-lines-cache.json'), JSON.stringify(sharedLines)); } catch {}
    }
  } catch {}
}
function normalizeLines(arr) {
  return (Array.isArray(arr) ? arr : []).filter(x => x && x.name && /^https:\/\//.test(x.base || '') && !isRetiredPlayLine(x))
    .map(x => {
      const name = String(x.name).slice(0, 24);
      const d = lineGeoDefaults(name);
      const cc = /^[a-z]{2}$/i.test(String(x.cc || '')) ? String(x.cc).toLowerCase() : (d.cc || '');
      return { name, base: String(x.base).replace(/\/+$/, ''),
        // Railway 组装线只认主控签名跳转，播放器直连 /p/ 必 403：
        // 标 asm 后 srcUrl 走主控 ?asmLine= 签名跳该线（字节仍走荷兰）
        asm: /railway\.app/i.test(String(x.base || '')) ? 'railway-nl' : (x.asm || ''), cc,
        country: String(x.country || d.country || '').slice(0, 30),
        city: String(x.city || d.city || '').slice(0, 30),
        note: String(x.note || d.note || '').slice(0, 60) };
    });
}
// 影视站主机播放限制（用户 2026-12-24 定死）：主站/备用站主机绝对不播放，
// 只接外部线路。本机/源站线路直接剔除，手动/自动都选不到，没外部线就空着不回退。
const isLocalPlayLine = x => /本机|华盛顿源站/.test(String(x?.name || ''))
  || (!!SOURCE_BASE && String(x?.base || '').replace(/\/+$/, '') === String(SOURCE_BASE).replace(/\/+$/, ''));
// 主站合并 shared（主控最新线路）与 cfg PLAY_LINES（旧配置）：按 base 去重，
// shared 优先（名字以主控为准，改名自动跟上），cfg 独有的保留在后面。
// 旧逻辑 cfg 非空就只返回 cfg，主控新增的线路（如 Abasthan/nexaclouds）被盖住不显示。
function mergePlayLines(shared, cfgLines) {
  const seen = new Set(), out = [];
  for (const l of [...shared, ...cfgLines]) {
    const key = String(l.base || '').replace(/\/+$/, '');
    if (!key || seen.has(key)) continue;
    seen.add(key); out.push(l);
  }
  return out;
}
function playLines() {
  refreshSharedLines().catch(() => {});
  const shared = normalizeLines(sharedLines).filter(x => !isLocalPlayLine(x));
  if (STANDBY_FILM) return shared; // 备用站只认 shared
  let cfgLines = [];
  try { cfgLines = normalizeLines(JSON.parse(cfg('PLAY_LINES') || '[]')).filter(x => !isLocalPlayLine(x)); } catch {}
  return mergePlayLines(shared, cfgLines); // 都没有就空着，绝不回退本机/SOURCE_BASE 播放
}
// 线路 IP/地理实测（移植源站）：域名→IP→国家/城市，缓存 6 小时，失败 10 分钟重试
const dnsPromises = require('dns').promises;
const lineIpCache = new Map(), lineGeoCache = new Map();
async function lineIp(host) {
  const c = lineIpCache.get(host);
  if (c && Date.now() - c.at < 600000) return c.ip;
  const ip = await dnsPromises.lookup(host).then(r => r.address).catch(() => '');
  lineIpCache.set(host, { ip, at: Date.now() });
  return ip;
}
function parseLineGeo(j) {
  if (!j) return null;
  const cc = String(j.countryCode || j.country_code || '').toLowerCase();
  if (!/^[a-z]{2}$/.test(cc)) return null;
  return { cc, country: String(j.country || '').trim(), city: String(j.city || '').trim() };
}
async function fetchJsonTimeout(url, ms = 2500) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); return r.ok ? await r.json().catch(() => null) : null; }
  catch { return null; }
}
async function lineGeo(ip) {
  if (!ip || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return null;
  const c = lineGeoCache.get(ip);
  if (c && Date.now() - c.at < (c.geo ? 6 * 3600000 : 600000)) return c.geo;
  let geo = parseLineGeo(await fetchJsonTimeout('http://ip-api.com/json/' + encodeURIComponent(ip) + '?fields=status,country,countryCode,city&lang=zh-CN'));
  if (!geo) geo = parseLineGeo(await fetchJsonTimeout('https://ipwho.is/' + encodeURIComponent(ip)));
  lineGeoCache.set(ip, { geo, at: Date.now() });
  return geo;
}
async function lineGeoInfo() {
  return Promise.all(playLines().map(async l => {
    let host = ''; try { host = new URL(l.base).hostname; } catch {}
    const ip = host ? await lineIp(host).catch(() => '') : '';
    if (l.cc) return { name: l.name, ip, cc: l.cc, country: l.country, city: l.city, note: l.note || '' }; // 已标注真实位置不拿边缘 IP 覆盖
    const geo = ip ? await lineGeo(ip).catch(() => null) : null;
    return geo ? { name: l.name, ip, cc: geo.cc, country: geo.country, city: geo.city, note: '' }
               : { name: l.name, ip, cc: '', country: '', city: '', note: '' };
  }));
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function mediaKind(fileName, mime) {
  const ext = String(fileName || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  if (['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ts'].includes(ext) || String(mime || '').startsWith('video/')) return 'video';
  if (['mp3', 'flac', 'aac', 'ogg', 'wav', 'm4a'].includes(ext) || String(mime || '').startsWith('audio/')) return 'audio';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext) || String(mime || '').startsWith('image/')) return 'image';
  return 'file';
}
function fmtSize(n) {
  n = Number(n || 0);
  if (!n) return '';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.ceil(n / 1024) + ' KB';
}

// ---------- 数据：账本（Postgres 直连，只读；现 Aiven） ----------
// db-ssl-helper:start
function dbPoolConfig(url) {
  // Aiven 证书链自签：必须 ssl + rejectUnauthorized:false。
  // 连接串里的 sslmode 会被 pg 解析并覆盖 ssl 选项（require 按验全链处理），
  // 所以剥掉 sslmode/sslcert/sslkey/sslrootcert，统一由这里决定。
  let needSsl = /aivencloud\.com|db\.prisma\.io|supabase\.(co|com)/i.test(url);
  let connectionString = url;
  try {
    const u = new URL(url);
    const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
    if (mode && mode !== 'disable') needSsl = true;
    if (mode === 'disable' && !/aivencloud\.com/i.test(u.hostname)) needSsl = false;
    for (const k of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert']) u.searchParams.delete(k);
    connectionString = u.toString();
  } catch { if (/sslmode=(?!disable)/i.test(url)) needSsl = true; }
  return { connectionString, ssl: needSsl ? { rejectUnauthorized: false } : undefined };
}
// db-ssl-helper:end
let pool = null;
function getPool() {
  if (!DATABASE_URL) return null;
  if (!pool) {
    const { Pool } = require('pg');
    pool = new Pool({ ...dbPoolConfig(DATABASE_URL), max: 1, connectionTimeoutMillis: 10000, idleTimeoutMillis: 5000 }); // 2027-01-02 收紧连接池让槽给组装线（Aiven 20 槽）
    pool.on('error', () => {});
  }
  return pool;
}
const DEMO_ITEMS = [
  { shortCode: 'DEMO1', fileName: '演示电影.2024.1080p.WEB-DL.mkv', mimeType: 'video/x-matroska', sizeBytes: 3435973836, createdAt: new Date(), expiresAt: null },
  { shortCode: 'DEMO2', fileName: '演示剧集.S01E02.720p.mp4', mimeType: 'video/mp4', sizeBytes: 838860800, createdAt: new Date(Date.now() - 864e5), expiresAt: null },
  { shortCode: 'DEMO3', fileName: '演示音乐.flac', mimeType: 'audio/flac', sizeBytes: 31457280, createdAt: new Date(Date.now() - 1728e5), expiresAt: null },
];
let cache = { at: 0, rows: null, err: '' };
let dbDiag = { rows: null, errKind: '', at: 0 };
function dbErrKind(e) {
  const m = String((e && e.message) || e || '');
  if (/prisma\+postgres|Accelerate/i.test(DATABASE_URL)) return 'accelerate-string';
  if (/password authentication|authentication failed/i.test(m)) return 'auth-failed';
  if (/does not exist|relation .*FileShare/i.test(m)) return 'table-missing';
  if (/SSL|ssl|certificate|self-signed/i.test(m)) return 'ssl';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) return 'dns';
  if (/timeout|ETIMEDOUT/i.test(m)) return 'timeout';
  if (/ECONNREFUSED/i.test(m)) return 'refused';
  if (/invalid|parse|connection string/i.test(m)) return 'bad-url';
  return 'other';
}
async function listRows() {
  if (DEMO_DATA) return { rows: DEMO_ITEMS, err: '演示数据（DEMO_DATA=1，仅本地验证）' };
  if (!DATABASE_URL) return { rows: [], err: '还没配置 DATABASE_URL，片库读不到账本。在 /setup 里填账本连接串（Aiven 的 postgres://…aivencloud.com…）。' };
  if (cache.rows && cache.rows.length && Date.now() - cache.at < 300000) return cache; // 5分钟缓存；空/失败只缓存15秒防片库假空5分钟
  if (!cache.rows?.length && Date.now() - cache.at < 15000 && cache.at) return cache;
  // 优先主控共享接口读片库，不直连账本占 Aiven 槽（2027-01-02 两站抢槽失败）
  if (SOURCE_BASE && cfg('REFRESH_KEY')) {
    try {
      const r = await fetch(SOURCE_BASE + '/api/film-rows-shared', { headers: { 'x-refresh-key': cfg('REFRESH_KEY') }, signal: AbortSignal.timeout(20000) });
      const j = r.ok ? await r.json().catch(() => null) : null;
      if (j?.ok && Array.isArray(j.rows)) {
        for (const ps of (j.posterShards || [])) posterShards.set(ps.key, { fileId: ps.fileId, chatId: ps.chatId, messageId: ps.messageId, backup: ps.backup || null, size: Number(ps.sizeBytes || 0) });
        posterShardTableReady = true; posterShardErr = '';
        cache = { at: Date.now(), rows: j.rows, err: '' };
        dbDiag = { rows: j.rows.length, errKind: '', at: Date.now() };
        return cache;
      }
    } catch {}
  }
  try {
    // 用户定：无限制，不设 LIMIT，全部 FileShare 行都取（字段轻量+5分钟缓存）
    const { rows } = await getPool().query(
      'SELECT "shortCode","fileName","mimeType","sizeBytes","createdAt","expiresAt","telegramFileUniqueId","downloadWorker" FROM "FileShare" ORDER BY "createdAt" DESC');
    cache = { at: Date.now(), rows, err: '' };
    dbDiag = { rows: rows.length, errKind: '', at: Date.now() };
  } catch (e) {
    dbDiag = { rows: null, errKind: dbErrKind(e), at: Date.now() };
    console.log('ledger query failed kind=' + dbDiag.errKind);
    cache = { at: Date.now(), rows: cache.rows || [], err: '账本连接失败（' + dbDiag.errKind + '）：请核对 /setup 的 DATABASE_URL 是账本直连串（现 Aiven：postgres://…aivencloud.com…），不要 prisma+postgres:// 开头那条。' };
  }
  return cache;
}
function toItems(rows) {
  return automation.enrichItems(rows, autoState, { mediaKind, fmtSize });
}
let worksCache = { at: 0, key: '', data: null };
async function worksAndItems() {
  const { rows, err } = await listRows();
  runScan(rows); // 后台采集识别，不阻塞页面；新片下次刷新带上海报简介
  const key = rows.length + ':' + (rows[0] && rows[0].shortCode || '') + ':' + Object.keys(autoState.entries).length + ':' + Object.values(autoState.entries).filter(e => e && e.matched).length;
  if (worksCache.data && worksCache.key === key && Date.now() - worksCache.at < 15000) return worksCache.data;
  const items = toItems(rows);
  // 自定义海报版本号：换图后 URL 变化，绕开手机浏览器旧占位图缓存（v=2 曾缓存7天）
  await ensurePosterShardTable().catch(() => {});
  for (const i of items) {
    const rec = posterShards.get('custom:' + i.code);
    if (rec) i.posterVer = 'c' + crypto.createHash('sha256').update(String(rec.fileId)).digest('hex').slice(0, 10);
  }
  const works = automation.groupWorks(items);
  const data = { rows, err, items, works };
  worksCache = { at: Date.now(), key, data };
  return data;
}

// ---------- 密码锁 ----------
function sign(v) { return crypto.createHmac('sha256', SESSION_SECRET || 'unset').update(v).digest('hex'); }
function sessionCookie() {
  const exp = Date.now() + 30 * 864e5;
  return `ms_session=${exp}.${sign(String(exp))}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax`;
}
function isAuthed(req) {
  if (!SITE_PASSWORD) return false;
  const m = String(req.headers.cookie || '').match(/ms_session=(\d+)\.([a-f0-9]+)/);
  if (!m || Number(m[1]) < Date.now()) return false;
  const want = sign(m[1]);
  return m[2].length === want.length && crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(want));
}
const loginFails = new Map(); // ip -> {n, until}
function loginLocked(ip) { const x = loginFails.get(ip); return x && x.until > Date.now(); }
function loginFail(ip) {
  const x = loginFails.get(ip) || { n: 0, until: 0 };
  x.n++; if (x.n >= 10) { x.until = Date.now() + 600000; x.n = 0; }
  loginFails.set(ip, x);
}

// ---------- 封面抽帧：ffmpeg 从源站 /p/ 抽，懒生成一次一张，失败占位 ----------
const POSTER_DIR = path.join(DATA_DIR, 'posters');
const posterQueue = []; const posterQueued = new Set(); let posterRunning = false;
function posterPaths(code) {
  const safe = String(code).replace(/[^A-Za-z0-9_-]/g, '');
  return { jpg: path.join(POSTER_DIR, safe + '.jpg'), fail: path.join(POSTER_DIR, safe + '.fail') };
}
function extractPoster(code) {
  return new Promise(resolve => {
    if (!SOURCE_BASE) return resolve(false);
    const bin = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(x => fs.existsSync(x));
    if (!bin) return resolve(false); // 镜像里装了 ffmpeg；没有就占位，不报错
    const { jpg, fail } = posterPaths(code);
    const tmp = jpg + '.tmp.jpg';
    const run = seek => execFile(bin,
      ['-nostdin', '-loglevel', 'error', '-ss', String(seek), '-i', `${SOURCE_BASE}/p/${code}`,
       '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-y', tmp],
      { timeout: 45000 }, err => {
        let ok = false;
        try { ok = !err && fs.statSync(tmp).size > 2048; } catch {}
        if (ok) { try { fs.renameSync(tmp, jpg); fs.unlinkSync(fail); } catch {} return resolve(true); }
        try { fs.unlinkSync(tmp); } catch {}
        if (seek > 5) return run(5);
        try { fs.mkdirSync(POSTER_DIR, { recursive: true }); fs.writeFileSync(fail, String(Date.now())); } catch {}
        resolve(false);
      });
    try { fs.mkdirSync(POSTER_DIR, { recursive: true }); } catch {}
    run(90);
  });
}
function queuePoster(code) {
  const { jpg, fail } = posterPaths(code);
  if (fs.existsSync(jpg) || posterQueued.has(code)) return;
  try { if (Date.now() - fs.statSync(fail).mtimeMs < 86400000) return; } catch {}
  posterQueued.add(code); posterQueue.push(code);
  if (posterRunning) return;
  posterRunning = true;
  (async () => {
    while (posterQueue.length) {
      const c = posterQueue.shift();
      await extractPoster(c).catch(() => false);
      posterQueued.delete(c);
    }
    posterRunning = false;
  })();
}

// ---------- 页面 ----------
function shell(title, body) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" type="image/webp" href="${LOGO}"><title>${esc(title)} · ${BRAND}</title>
<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#eaf2ff;min-height:100vh;background:radial-gradient(1000px 560px at 85% -10%,rgba(29,78,137,.9),transparent 60%),linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
a{color:#7cc4ff;text-decoration:none}.wrap{max-width:520px;margin:0 auto;padding:calc(48px + env(safe-area-inset-top)) calc(18px + env(safe-area-inset-right)) calc(48px + env(safe-area-inset-bottom)) calc(18px + env(safe-area-inset-left))}
.brand{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:800;color:#fff}
.brand img{width:32px;height:32px;border-radius:8px}.brand small{display:block;font-size:11px;font-weight:500;color:#9db8d6;letter-spacing:.14em}
.card{margin-top:26px;padding:26px;border-radius:18px;border:1px solid rgba(140,190,255,.28);background:rgba(255,255,255,.05);backdrop-filter:blur(12px)}
input{width:100%;padding:13px 15px;border-radius:12px;border:1px solid rgba(140,190,255,.35);background:rgba(2,12,27,.55);color:#fff;font-size:16px;outline:none}
button{width:100%;margin-top:14px;padding:13px;border:0;border-radius:999px;background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;font-size:16px;font-weight:700;cursor:pointer}
small{color:#9db8d6;line-height:1.7}#out{color:#fda4af;min-height:1.4em}.card.portrait{border:2px solid #d9b45c;background:#07271b}.card.portrait .ph{height:auto;aspect-ratio:3/4}.card.portrait .ph img{width:100%;height:100%;object-fit:cover;object-position:center 22%}</style></head>
<body><div class="wrap"><div class="brand"><img src="${LOGO}" alt=""><span>${BRAND}<small>${BRAND_SUB}</small></span></div>${body}</div></body></html>`;
}
function loginPage(next, err) {
  return shell('登录', `<div class="card"><p><small>欢迎使用，请登陆您的密码</small></p>
<form id="f"><input type="password" name="password" placeholder="站点密码" required autocomplete="current-password" autofocus>
<button>进入影视站</button></form><p id="out">${esc(err || '')}</p></div>
<script>const next=${JSON.stringify(next)};
f.onsubmit=async e=>{e.preventDefault();out.textContent='验证中…';
const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:f.password.value,next})});
const j=await r.json().catch(()=>({}));
if(r.ok&&j.ok)location.href=j.next||'/';else out.textContent=j.error||'密码不对';};</script>`);
}


// ---------- 海报分片：TMDB 海报/背景转存电报频道（像文件分片一样持久备份） ----------
// 本地 tmdb-images 是热缓存（首屏快）；分片是持久备份防卷丢失。影视站不存机器人 token：
// 经源站 /api/poster-store 代转存（x-refresh-key 校验），源站发主频道+镜像备份频道；
// file_id 等位置记账本表 MoviePosterShard（卷丢了映射还在），
// 本地缓存 miss 时经源站 /api/poster-file 取回并回填热缓存。异步队列单并发+间隔，
// 失败不影响显示（本地缓存/TMDB 直下照常），不拖首屏。
const posterShards = new Map(); // key(size+tmdbPath) -> {fileId,chatId,messageId,backup,size}
const posterShardQueue = []; const posterShardQueued = new Set();
let posterShardRunning = false, posterShardTableReady = false, posterShardErr = '';
const posterShardFailAt = new Map(); // 失败冷却 30 分钟，防每分钟扫描反复锤源站
const posterShardKey = (size, tmdbPath) => size + tmdbPath;
// 海报分片单 owner（用户重要指令）：主/备影视站同一海报只能一站补，
// 另一站查账本已补好就识别跳过；锁在账本 shard_locks，失败过期顺序接管。
const posterOwner = 'movie:' + process.pid + ':' + crypto.randomBytes(4).toString('hex');
async function claimPosterLock(key) {
  const pool = getPool(); if (!pool) return true;
  await pool.query(`CREATE TABLE IF NOT EXISTS shard_locks (
    lock_key TEXT PRIMARY KEY, owner TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`).catch(() => {});
  const { rows } = await pool.query(
    `INSERT INTO shard_locks (lock_key, owner, expires_at, updated_at)
     VALUES ($1,$2, now() + INTERVAL '3 minutes', now())
     ON CONFLICT (lock_key) DO UPDATE SET owner=EXCLUDED.owner,
       expires_at=EXCLUDED.expires_at, updated_at=now()
       WHERE shard_locks.expires_at < now()
     RETURNING owner`, ['poster:' + key, posterOwner]).catch(() => ({ rows: [] }));
  return rows.length && rows[0].owner === posterOwner;
}
async function releasePosterLock(key) {
  const pool = getPool(); if (!pool) return;
  await pool.query('DELETE FROM shard_locks WHERE lock_key=$1 AND owner=$2',
    ['poster:' + key, posterOwner]).catch(() => {});
}
async function ensurePosterShardTable() {
  if (posterShardTableReady || !getPool()) return posterShardTableReady;
  if (SOURCE_BASE && cfg('REFRESH_KEY')) { await listRows().catch(() => null); return posterShardTableReady; } // 共享接口已带海报分片，不直连占槽
  try {
    await getPool().query(`CREATE TABLE IF NOT EXISTS "MoviePosterShard" (
      "key" TEXT PRIMARY KEY, "fileId" TEXT NOT NULL, "chatId" TEXT, "messageId" BIGINT,
      "backup" JSONB, "sizeBytes" BIGINT, "updatedAt" TIMESTAMPTZ DEFAULT now())`);
    // 用户定：无限制，不设 LIMIT，全部 FileShare 行都取（字段轻量+5分钟缓存）
    const { rows } = await getPool().query('SELECT "key","fileId","chatId","messageId","backup","sizeBytes" FROM "MoviePosterShard"');
    for (const r of rows) posterShards.set(r.key, { fileId: r.fileId, chatId: r.chatId,
      messageId: r.messageId ? Number(r.messageId) : null, backup: r.backup || null, size: Number(r.sizeBytes || 0) });
    posterShardTableReady = true; posterShardErr = '';
    console.log('poster shards loaded', posterShards.size);
  } catch (e) { posterShardErr = String(e.message || e).slice(0, 120); console.log('poster shard table failed', posterShardErr); }
  return posterShardTableReady;
}
function queuePosterShard(size, tmdbPath) {
  if (STANDBY_FILM) return; // 备用站只读已有分片，不跟主站抢转存
  if (!SOURCE_BASE || !cfg('REFRESH_KEY') || !tmdbPath) return;
  const key = posterShardKey(size, tmdbPath);
  if (posterShards.has(key) || posterShardQueued.has(key)) return;
  if (Date.now() - (posterShardFailAt.get(key) || 0) < 1800000) return;
  posterShardQueued.add(key); posterShardQueue.push({ size, tmdbPath, key });
  if (posterShardRunning) return;
  posterShardRunning = true;
  (async () => {
    try {
      if (!await ensurePosterShardTable()) return;
      while (posterShardQueue.length) {
        const job = posterShardQueue.shift();
        posterShardQueued.delete(job.key);
        if (posterShards.has(job.key)) continue;
        // 补前查账本：另一站已补好的识别采用并跳过，不重复补
        const fresh = await getPool().query(
          'SELECT "key","fileId","chatId","messageId","backup","sizeBytes" FROM "MoviePosterShard" WHERE "key"=$1',
          [job.key]).catch(() => ({ rows: [] }));
        if (fresh.rows.length) {
          const r0 = fresh.rows[0];
          posterShards.set(job.key, { fileId: r0.fileId, chatId: r0.chatId,
            messageId: r0.messageId ? Number(r0.messageId) : null, backup: r0.backup || null,
            size: Number(r0.sizeBytes || 0) });
          continue;
        }
        if (!await claimPosterLock(job.key)) {
          console.log('海报分片跳过：另一站正在补同一张，本站不重复补', job.key);
          continue;
        }
        try {
          const r = await fetch(SOURCE_BASE + '/api/poster-store', { method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-refresh-key': cfg('REFRESH_KEY') },
            body: JSON.stringify({ url: 'https://image.tmdb.org/t/p/' + job.size + job.tmdbPath }),
            signal: AbortSignal.timeout(60000) });
          const j = await r.json().catch(() => null);
          if (!r.ok || !j?.ok || !j.fileId) throw new Error((j && j.error) || ('poster-store ' + r.status));
          const rec = { fileId: j.fileId, chatId: j.chatId || null, messageId: j.messageId || null,
            backup: j.backup || null, size: j.size || 0 };
          await getPool().query(`INSERT INTO "MoviePosterShard" ("key","fileId","chatId","messageId","backup","sizeBytes")
            VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT ("key") DO UPDATE SET
            "fileId"=EXCLUDED."fileId","chatId"=EXCLUDED."chatId","messageId"=EXCLUDED."messageId",
            "backup"=EXCLUDED."backup","sizeBytes"=EXCLUDED."sizeBytes","updatedAt"=now()`,
            [job.key, rec.fileId, rec.chatId, rec.messageId, rec.backup ? JSON.stringify(rec.backup) : null, rec.size]);
          posterShards.set(job.key, rec); posterShardErr = '';
          console.log('poster shard stored', job.key, 'total', posterShards.size);
        } catch (e) { posterShardFailAt.set(job.key, Date.now());
          posterShardErr = String(e.message || e).slice(0, 160);
          console.log('poster shard failed', job.key, posterShardErr); }
        await releasePosterLock(job.key); // 补完/失败都释放，另一站可顺序接管
        await new Promise(r2 => setTimeout(r2, 900)); // 间隔防电报限流
      }
    } finally { posterShardRunning = false; }
  })().catch(() => { posterShardRunning = false; });
}
// 扫描后把已匹配海报/背景排队转存（去重靠 posterShards/Queued，不阻塞页面）
function queueAllPosterShards() {
  for (const e of Object.values(autoState.entries)) {
    if (!e || !e.matched || !e.meta) continue;
    if (e.meta.posterPath) { queuePosterShard('w500', e.meta.posterPath); queuePosterShard('w780', e.meta.posterPath); } // 卡片实际显示 w500，海报一律进频道分片（主+备份），本地只是热缓存
    if (e.meta.backdropPath) queuePosterShard('w1280', e.meta.backdropPath);
  }
}
// 本地热缓存 miss 时凭分片记录从源站取回（卷丢失恢复），成功回填热缓存
async function restorePosterShard(size, tmdbPath) {
  const key = posterShardKey(size, tmdbPath);
  if (!posterShards.has(key)) await ensurePosterShardTable();
  const rec = posterShards.get(key);
  if (!rec || !SOURCE_BASE || !cfg('REFRESH_KEY')) return null;
  const qs = new URLSearchParams({ fileId: rec.fileId, chatId: rec.chatId || '',
    messageId: rec.messageId ? String(rec.messageId) : '',
    backup: rec.backup ? JSON.stringify(rec.backup) : '' });
  const r = await fetch(SOURCE_BASE + '/api/poster-file?' + qs,
    { headers: { 'x-refresh-key': cfg('REFRESH_KEY') }, signal: AbortSignal.timeout(30000) }).catch(() => null);
  if (!r || !r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 1024) return null;
  try {
    const dest = automation.cachedImagePath(DATA_DIR, tmdbPath, size);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest + '.tmp', buf); fs.renameSync(dest + '.tmp', dest);
  } catch {}
  return buf;
}

function watchPage(item) {
  const lines = playLines();
  const linesJson = JSON.stringify(lines).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" type="image/webp" href="${LOGO}"><title>${esc(item.title)} · ${BRAND}</title>
<link href="/vendor/video-js.min.css" rel="stylesheet">${lines.map(l=>`<link rel="dns-prefetch" href="${esc(l.base)}">`).join('')}
<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#eaf2ff;min-height:100vh;background:radial-gradient(1000px 560px at 85% -10%,rgba(29,78,137,.9),transparent 60%),linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
a{color:#7cc4ff;text-decoration:none}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:14px;padding:calc(10px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) 10px calc(20px + env(safe-area-inset-left));background:rgba(6,18,36,.78);border-bottom:1px solid rgba(140,190,255,.22);backdrop-filter:blur(14px)}
.brand{display:flex;align-items:center;gap:9px;color:#fff;font-size:18px;font-weight:800}
.brand img{width:30px;height:30px;border-radius:8px}
.wrap{max-width:1180px;margin:0 auto;padding:16px calc(14px + env(safe-area-inset-right)) calc(48px + env(safe-area-inset-bottom)) calc(14px + env(safe-area-inset-left))}
h1{font-size:24px;margin:14px 2px 4px}.meta{color:#9db8d6;font-size:13.5px;margin:0 2px 14px}
.vwrap{position:relative;border-radius:16px;overflow:hidden;border:1px solid rgba(140,190,255,.3);box-shadow:0 18px 44px rgba(0,0,0,.45);background:#000;aspect-ratio:16/9;min-height:180px}
.vwrap .video-js{position:absolute;inset:0;width:100%;height:100%;padding-top:0!important}
.video-js .vjs-big-play-button{background:rgba(2,132,199,.85);border-color:rgba(186,230,253,.6);border-radius:999px;width:76px;height:76px;line-height:76px;margin:-38px 0 0 -38px}
.video-js .vjs-control-bar{background:linear-gradient(0deg,rgba(3,10,24,.92),transparent)}
.video-js .vjs-play-progress,.video-js .vjs-volume-level{background:#38bdf8}
/* 快进进度条加大触摸区（用户 2026-12-19：点了没反应，默认太细点不中） */
.video-js .vjs-progress-control{height:2.4em;touch-action:none}
.video-js .vjs-progress-holder{height:.65em;border-radius:999px}
.video-js .vjs-play-progress:before{font-size:1.15em;top:-.32em}
.seekbtn{padding:8px 14px;border-radius:999px;border:1px solid rgba(125,211,252,.55);background:linear-gradient(92deg,#0a1f44,#123a7a);color:#eaf2ff;font-size:14px;font-weight:700;cursor:pointer}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:16px 0}
.bar .lab{color:#9db8d6;font-size:13px;margin-right:2px}
.chip{padding:8px 15px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(2,20,45,.42);color:#dbeafe;font-size:14px;cursor:pointer}
.chip.on{background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;font-weight:700;border-color:rgba(186,230,253,.85);box-shadow:0 0 14px rgba(56,189,248,.75),inset 0 1px 0 rgba(255,255,255,.55);animation:chipglow 1.5s ease-in-out infinite}
@keyframes chipglow{0%,100%{filter:brightness(1)}50%{filter:brightness(1.28) saturate(1.25)}}
.chip.bad{opacity:.42;filter:grayscale(1);border-style:dashed;border-color:rgba(148,163,184,.55);box-shadow:none;animation:none}
.chip.bad .latms{color:#fca5a5;font-weight:800}
.chip.probing{opacity:.72;cursor:wait}
.chip.qbad{opacity:.45;filter:grayscale(.8);border-style:dashed;box-shadow:none;animation:none;cursor:not-allowed}
.chip.hostban{color:#fff;background:#dc2626;border-color:#fca5a5;font-weight:900}.hostban-msg{color:#f87171;font-weight:900}
#linetoast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%) translateY(14px);z-index:9999;max-width:88vw;padding:11px 18px;border-radius:999px;background:rgba(8,26,56,.96);border:1px solid rgba(125,211,252,.7);color:#eaf2ff;font-size:14px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,.55);opacity:0;pointer-events:none;transition:opacity .25s ease,transform .25s ease;text-align:center}
#linetoast.show{opacity:1;transform:translateX(-50%) translateY(0)}
#lineBar{overflow:hidden!important}
.line-scroll{display:flex;flex-wrap:nowrap;overflow-x:auto;gap:8px;align-items:center;scrollbar-width:none;position:relative;z-index:2;padding:2px}
.line-scroll::-webkit-scrollbar{display:none}
.region-panel{position:relative;overflow:hidden;border:1px solid rgba(125,211,252,.8)!important;border-radius:14px;padding:10px 12px;margin:16px 0;background:linear-gradient(115deg,rgba(2,32,71,.96),rgba(8,74,140,.86) 38%,rgba(14,116,144,.8) 68%,rgba(30,27,120,.92))!important;box-shadow:0 0 0 1px rgba(56,189,248,.45),0 12px 34px rgba(2,132,199,.55),inset 0 1px 0 rgba(186,230,253,.65);animation:regionborder 1.8s ease-in-out infinite;animation-play-state:running!important}
.region-panel::before{content:"";position:absolute;inset:-30% -70%;z-index:0;pointer-events:none;background:repeating-linear-gradient(115deg,transparent 0 9px,rgba(125,211,252,.55) 9px 12px,rgba(255,255,255,.5) 12px 13.5px,rgba(192,132,252,.5) 13.5px 16.5px,transparent 16.5px 28px);mix-blend-mode:screen;will-change:transform,opacity;animation:regionstripes 1.7s linear infinite;animation-play-state:running!important}
.region-panel::after{content:"";position:absolute;inset:-60% -25%;z-index:1;pointer-events:none;background:radial-gradient(45% 65% at 18% 0%,rgba(56,189,248,.85),transparent 70%),radial-gradient(42% 60% at 85% 100%,rgba(192,132,252,.8),transparent 70%);filter:blur(7px);mix-blend-mode:screen;will-change:transform,opacity;animation:regionaurora 1.5s ease-in-out infinite alternate;animation-play-state:running!important}
.region-panel>*{position:relative;z-index:2}
@keyframes regionstripes{0%{transform:translate3d(-54px,0,0);opacity:.45;filter:brightness(.85)}50%{opacity:1;filter:brightness(1.45)}100%{transform:translate3d(54px,0,0);opacity:.45;filter:brightness(.85)}}
@keyframes regionaurora{from{opacity:.3;transform:translate3d(-4%,0,0) scale(1)}to{opacity:1;transform:translate3d(4%,0,0) scale(1.1)}}
@keyframes regionborder{0%,100%{box-shadow:0 0 0 1px rgba(56,189,248,.35),0 10px 28px rgba(2,132,199,.42),inset 0 1px 0 rgba(186,230,253,.5)}50%{box-shadow:0 0 0 1px rgba(125,211,252,.85),0 12px 40px rgba(14,165,233,.75),0 0 24px rgba(139,92,246,.45),inset 0 1px 0 rgba(255,255,255,.8)}}
/* 线路栏波浪闪烁照旧版常开：不被系统减弱动态关掉，用户明确要动态闪烁 */
#lineBar .chip,#linenow{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px}
.flagimg{width:20px;height:14px;object-fit:cover;border-radius:3px;vertical-align:-2px}
.latdot{width:12px;height:12px;border-radius:50%;background:#94a3b8;box-shadow:0 0 10px #94a3b8;display:inline-block;flex:0 0 auto;animation:latpulse 1.2s ease-in-out infinite}
@keyframes latpulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.35);opacity:.65}}
.latms{font-size:13px;font-weight:700;opacity:1;display:inline-block;min-width:52px;text-align:left}
#linenow{padding:8px 13px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(255,255,255,.05);color:#dbeafe;font-size:13.5px}
.btn{padding:9px 17px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(255,255,255,.06);color:#eaf2ff;font-size:14px;display:inline-flex}
#latbadge{display:inline-flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;font-size:14px;font-weight:800;color:#fff;background:linear-gradient(92deg,#0a1f44,#123a7a);border:1px solid rgba(125,211,252,.55);box-shadow:0 6px 20px rgba(2,32,71,.55);flex:0 0 auto}
#latbadge .latdot{width:15px;height:15px;background:#00e5ff;border:2px solid #fff;box-shadow:0 0 0 2px #0a1f44,0 0 16px #00e5ff}
#latbadge small{font-weight:600;opacity:.85;font-size:11.5px}
/* 播放器下方功能折叠（用户 2026-12-18 23:16）：线路/画质/画面/音画/外部播放
   收进一个折叠面板，默认收起、播放时自动隐藏不挡画面，暂停/点按画面/点按钮展开；
   折叠开关与延迟徽章常驻可见，全部功能入口一键可达，不藏死。 */
.func-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:16px 0 0}
.func-toggle{display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;border:1px solid rgba(125,211,252,.65);background:linear-gradient(92deg,rgba(2,32,71,.92),rgba(8,74,140,.88));color:#eaf2ff;font-size:15px;font-weight:700;cursor:pointer;box-shadow:0 8px 24px rgba(2,132,199,.35)}
.func-toggle #funcState{font-size:12.5px;font-weight:500;color:#9db8d6}
.func-toggle #funcChevron{display:inline-block;transition:transform .25s ease}
.func-toggle[aria-expanded="true"] #funcChevron{transform:rotate(180deg)}
.func-panel{display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;transition:grid-template-rows .32s ease,opacity .25s ease,visibility 0s linear .32s}
.func-panel.open{grid-template-rows:1fr;opacity:1;visibility:visible;transition:grid-template-rows .32s ease,opacity .25s ease}
.func-inner{min-height:0;overflow:hidden}
.func-inner>.bar:first-child{margin-top:14px}
@media(orientation:landscape) and (max-height:620px){
body{overflow-x:hidden}
.topbar{padding-top:calc(5px + env(safe-area-inset-top));padding-bottom:5px}
.wrap{max-width:none;padding:0 0 calc(36px + env(safe-area-inset-bottom))}
.vwrap{border-radius:0;border-left:0;border-right:0;border-top:0;overflow:visible;position:relative;left:calc(-1*env(safe-area-inset-left,0px));width:calc(100dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));aspect-ratio:auto;height:100vh;height:100dvh}
.topbar{display:none}
.vwrap .video-js{width:100%;height:100vh;height:100dvh}
h1,.meta,.bar,.func-head,.func-panel{margin-left:calc(14px + env(safe-area-inset-left));margin-right:calc(14px + env(safe-area-inset-right))}
}
${fsCss}
${fxCss}
@media(max-width:560px){.wrap{padding:8px 0 40px}.vwrap{border-radius:0;border-left:0;border-right:0}h1,.meta,.bar,.func-head,.func-panel{margin-left:12px;margin-right:12px}}
/* 竖屏正常播放时自动隐藏全部字样（用户 2026-12-19）：标题/信息/功能/延迟/顶栏全收，
   只留画面；暂停自动回来。横屏与全屏不受影响。 */
h1,.meta,.func-head,.func-panel,.topbar{transition:opacity .45s ease}
@media(orientation:portrait){
body.is-playing.allow-hide:not(.show-ui) h1,body.is-playing.allow-hide:not(.show-ui) .meta,body.is-playing.allow-hide:not(.show-ui) .func-head,body.is-playing.allow-hide:not(.show-ui) .func-panel,body.is-playing.allow-hide:not(.show-ui) .topbar{opacity:0;visibility:hidden;pointer-events:none}
}</style></head>
<body>
<header class="topbar"><a class="brand" href="/"><img src="${LOGO}" alt=""><span>${BRAND}</span></a>
<a href="/" style="margin-left:auto">🎬 影视站</a><a href="/logout">退出</a></header>
<main class="wrap">
<div class="vwrap fs-fill" id="vwrap"><video id="player" class="video-js vjs-default-skin vjs-big-play-centered" controls playsinline crossorigin="anonymous" preload="auto" poster="/backdrop/${esc(item.code)}?v=2">${lines.length ? `<source src="${esc(lines[0].base)}/p/${esc(item.code)}${item.autoQuality ? '?q=' + esc(item.autoQuality) : ''}" type="video/mp4">` : ''}</video><div id="playStatus" role="status" style="display:none;position:absolute;inset:auto 12px 52px 12px;z-index:30;padding:12px 16px;border-radius:14px;background:rgba(8,26,56,.94);border:1px solid rgba(125,211,252,.7);color:#eaf2ff;font-size:15px;font-weight:700;text-align:center;line-height:1.6"></div></div>
<h1>${esc(item.displayTitle || item.title)}${item.episodeLabel ? ' · ' + esc(item.episodeLabel) : ''}</h1>
<p class="meta">${[item.year, item.quality, item.sizeLabel, item.fileName].filter(Boolean).map(esc).join(' · ')}</p>
<div class="func-head">
<button type="button" class="func-toggle" id="funcToggle" aria-expanded="false" aria-controls="funcPanel" title="展开/折叠播放功能：线路、画质、画面、音画、外部播放；播放时自动隐藏，暂停或点按画面显示">⚙️ 播放功能<span id="funcState">已折叠 · 线路/画质/画面/音画</span><span id="funcChevron">▾</span></button>
<button type="button" class="seekbtn" id="seekBack" title="后退10秒">⏪ 10秒</button><button type="button" class="seekbtn" id="seekFwd" title="快进10秒">10秒 ⏩</button><span id="latbadge"><span class="latdot"></span><span id="latbadgeTxt">延迟测速中…</span><small>自动监测</small></span>
</div>
<div class="func-panel" id="funcPanel" aria-hidden="true"><div class="func-inner">
<div class="bar region-panel" id="lineBar" data-wave="v4-fine"><div class="line-scroll" id="lineScroll"><span class="lab">线路</span><span id="linenow">当前线路：测速中…</span></div></div>
<div class="bar" id="qBar"><span class="lab">画质</span></div>
${fsBarHtml}
${fxBarHtml}
<div class="bar">
<a class="btn" id="kmBtn" href="#">KMPlayer 打开</a>
<a class="btn" id="vlcBtn" href="#">VLC 打开</a>
<button class="btn" id="copyBtn" type="button">复制播放地址</button>
</div>
</div></div>
${item.meta && item.meta.overview ? `<p class="meta" style="line-height:1.75;font-size:14.5px;color:#dbeafe">${esc(item.meta.overview)}</p>` : ''}
${item.meta && item.meta.cast && item.meta.cast.length ? `<p class="meta">主演：${esc(item.meta.cast.join(' / '))}</p>` : ''}
<p class="meta">播放源由源站从电报分片拼装；线路自动选最快（手动选过则按你的），切线路/画质保持进度。倍速、画中画、全屏在播放器控制条里。</p>
</main>
<script src="/vendor/video.min.js"></script>
<script>
var CODE=${JSON.stringify(item.code)}, LINES=${linesJson}, AUTO_QUALITY=${JSON.stringify(item.autoQuality || '')}, SOURCE_BASE=${JSON.stringify(SOURCE_BASE)};
var MEDIA_INFO=${JSON.stringify({sizeBytes:item.sizeBytes||0,ext:item.ext||'',codec:item.codec||'',fileName:item.fileName||''}).replace(/</g,'\\u003c')};
var lineIdx=0; try{var saved=localStorage.getItem('movie-line'); LINES.forEach(function(l,i){if(l.name===saved)lineIdx=i;});}catch(e){}
// 画质按本片自动选开播，不跨片继承保存值（2026-12-20 回归：MKV 手动选过兼容档后，
// 正常 MP4 也跟着跳兼容版）。正常 MP4 原画开播；MKV/HEVC 兼容档开播。页内手动切换仍有效。
var quality=AUTO_QUALITY;
var INCOMPATIBLE=AUTO_QUALITY==='1080';
var player=videojs('player',{controls:true,poster:${JSON.stringify('/backdrop/'+item.code+'?v=2')},playbackRates:[0.5,0.75,1,1.25,1.5,2],fluid:false,inactivityTimeout:4000,html5:{nativeControlsForTouch:false}});
try{player.el().querySelector('.vjs-tech').controls=false;}catch(e){} // Video.js 接管后关原生控件防重叠；初始化失败时原生兜底仍可见可播
player.on('playing',function(){document.body.classList.add('is-playing');});
// 快进/后退按钮+双击画面左右快进（进度条太细点不中时的可靠入口）
function seekBy(d){try{var t=Math.max(0,(player.currentTime()||0)+d);var dur=player.duration();if(dur&&isFinite(dur))t=Math.min(t,Math.max(0,dur-1));player.currentTime(t);player.play().catch(function(){});}catch(e){}}
document.getElementById('seekBack').addEventListener('click',function(){seekBy(-10);});
document.getElementById('seekFwd').addEventListener('click',function(){seekBy(10);});
var lastTapSeek=0;
document.getElementById('vwrap').addEventListener('pointerdown',function(e){
  if(e.target.closest&&e.target.closest('button,.vjs-control-bar'))return;
  var now=Date.now();
  if(now-lastTapSeek<350){var r=e.currentTarget.getBoundingClientRect();
    seekBy(e.clientX<r.left+r.width/2?-10:10);lastTapSeek=0;}
  else lastTapSeek=now;
},{passive:true});
player.on('pause',function(){document.body.classList.remove('is-playing');});
function isHostLine(l){return !l||/本机|华盛顿源站/.test(l.name||'');}
function showHostBan(){var ln=document.getElementById('linenow');if(ln)ln.innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路</span>';showLineToast('⛔ 禁止主机播放，只接外部线路');try{player.pause();}catch(e){}}
function srcUrl(){if(isHostLine(LINES[lineIdx]))return '';var l=LINES[lineIdx];
  if(l.asm&&SOURCE_BASE)return SOURCE_BASE+'/p/'+CODE+'?asmLine='+encodeURIComponent(l.asm)+(quality?'&q='+quality:'');
  return l.base+'/p/'+CODE+(quality?'?q='+quality:'');}
var switchingUntil=0;
// 切线/切画质保进度（2026-12-20 用户报切外部线路重新播放）：
// 出错后 currentTime 可能被浏览器清零，切前现取会拿到0从头播。
// 持续记最后真实进度+播放意图，切后 loadedmetadata/canplay 双重 seek 回去。
var lastPlayTime=0, intendPlaying=false;
player.on('timeupdate',function(){var t=player.currentTime()||0;if(t>0)lastPlayTime=t;});
player.on('playing',function(){intendPlaying=true;});
player.on('pause',function(){if(Date.now()>switchingUntil&&!player.ended())intendPlaying=false;});
function applySrc(keepTime){
  if(typeof softState!=='undefined'&&(softState==='on'||softState==='loading')){
    if(quality!==''){stopHevcSoft();} // 切兼容/720/480：停软解走正常源
    else{ // 切线：软解在新线重启保进度，不回原生 src（原生解不了 HEVC）
      var _st=lastPlayTime,_u=srcUrl();
      stopHevcSoft();
      document.getElementById('kmBtn').href='intent://'+_u.replace(/^https?:\\/\\//,'')+'#Intent;scheme=https;package=com.kmplayer;type=video/*;end';
      document.getElementById('vlcBtn').href='vlc://'+_u;
      if(!tryHevcSoft('line-switch',function(){applySrc(true);},_st))applySrc(true);
      pingLine(); return;
    }
  }
  var cur=player.currentTime()||0;
  var t=keepTime?(cur>1?cur:lastPlayTime):0;
  var wasPlaying=!player.paused()||intendPlaying;
  if(keepTime)switchingUntil=Date.now()+8000; // 切线重载期不计卡顿，防连环误切
  var url=srcUrl();
  player.src({src:url,type:'video/mp4'});
  var restored=false;
  function restore(){
    if(restored)return;
    try{
      if(t>1&&Math.abs((player.currentTime()||0)-t)>1)player.currentTime(t);
      if(wasPlaying||keepTime)player.play().catch(function(){});
      if(t<=1||Math.abs((player.currentTime()||0)-t)<=2)restored=true;
    }catch(e){}
  }
  player.one('loadedmetadata',restore);
  player.one('canplay',restore);
  setTimeout(restore,4000);
  document.getElementById('kmBtn').href='intent://'+url.replace(/^https?:\\/\\//,'')+'#Intent;scheme=https;package=com.kmplayer;type=video/*;end';
  document.getElementById('vlcBtn').href='vlc://'+url;
  pingLine();
}
var pingCache={};
function setLatBadgeStatus(msg){
  var lbt=document.getElementById('latbadgeTxt');
  if(lbt)lbt.textContent=msg;
}
function pingLine(){
  var name=LINES[lineIdx].name, seq=++pingLine.seq;
  var hit=pingCache[name];
  if(hit&&Date.now()-hit.at<15000){renderLineBar();return;}
  setLatBadgeStatus(name+' 测速中…'); // 切线立即显示测速中，不留旧线延迟（徽章竞态修复）
  phonePing(LINES[lineIdx],8000).then(function(ms){
    if(seq!==pingLine.seq)return;
    if(ms!=null)noteLineOk(LINES[lineIdx],ms); else noteLineFail(LINES[lineIdx]);
  });
}
pingLine.seq=0;
var lineBar=document.getElementById('lineScroll');
// 线路栏整套（移植源站）：国旗图片版（emoji 国旗手机不显示）+ 国家/城市/IP + 延迟点/ms 实测
// 延迟点（用户定）：<=400 绿 / 401-800 橙 / 801-1500 红（>1500 同红）/ 灰未测；记住选择、切线保进度画质（applySrc keepTime）
function escH(t){return String(t==null?'':t).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function flagHtml(l){return l.cc?'<img class="flagimg" src="https://flagcdn.com/w40/'+l.cc+'.png" alt="">':'<span>🌐</span>';}
function latColor(ms){return ms==null?'#94a3b8':ms<=400?'#22c55e':ms<=800?'#f97316':'#ef4444';}
function lineMs(l){var h=pingCache[l.name];if(!h||Date.now()-h.at>600000)return null;return h.ms;} // 保留上次已知延迟10分钟，一轮测不到不立刻变灰
function lineBad(l){var h=pingCache[l.name];return !!(h&&h.bad&&Date.now()-h.at<120000);}

// 手动点线先探活（用户 2026-12-19）：失效线（如 IDX 掉线）不切过去再跳回、不打断播放；
// 当场置灰标「失效」并提示留在当前线路，2 分钟后自动重新测，恢复后可点（IDX 只标记不唤醒）。
var probingLine='', badRetestTimers={}, manualLockAt=0, lineErrorCount=0;
function showLineToast(msg){
  var t=document.getElementById('linetoast');
  if(!t){t=document.createElement('div');t.id='linetoast';t.setAttribute('role','status');document.body.appendChild(t);}
  t.textContent=msg; t.classList.add('show');
  clearTimeout(showLineToast.timer);
  showLineToast.timer=setTimeout(function(){t.classList.remove('show');},3600);
}
function lineProbeUrl(l){return {url:l.base+'/p/'+CODE+(quality?'?q='+quality:''),range:true};}
var lineFails={};
function noteLineOk(l,ms){lineFails[l.name]=0;var old=pingCache[l.name];
  pingCache[l.name]={ms:(ms!=null?ms:(old?old.ms:null)),at:Date.now()};renderLineBar();}
function noteLineFail(l){ // 宽容判定（2026-12-19 IDX误判）：一次失败不标失效、不清延迟，连续3次才标
  lineFails[l.name]=(lineFails[l.name]||0)+1;
  if(lineFails[l.name]>=3){markLineBad(l);return;}
  var old=pingCache[l.name];
  if(old&&old.ms!=null)pingCache[l.name]={ms:old.ms,at:Date.now()};
  renderLineBar();}
function phonePingOnce(l,timeoutMs){
  return new Promise(function(resolve){
    var t0=performance.now(),done=false;
    var ctl=(typeof AbortController!=='undefined')?new AbortController():null;
    var timer=setTimeout(function(){finish(null);if(ctl)try{ctl.abort();}catch(e){}},timeoutMs||4000);
    function finish(ms){if(done)return;done=true;clearTimeout(timer);resolve(ms);}
    try{var opt={cache:'no-store',mode:'no-cors'};if(ctl)opt.signal=ctl.signal;
      fetch(l.base+'/ping?r='+Date.now()+'-'+Math.random(),opt).then(function(){finish(Math.round(performance.now()-t0));})
      .catch(function(){finish(null);});
    }catch(e){finish(null);}
  });}
function phonePing(l,timeoutMs){ // 精准延迟：预热建连（TLS/DNS不计，慢线冷启动给足8秒）后连测2次取较小值
  var warmTimeout=Math.max(timeoutMs||8000,8000);
  return phonePingOnce(l,warmTimeout).then(function(warm){
    if(warm==null)return phonePingOnce(l,warmTimeout).then(function(w2){return w2==null?null:phonePingSamples(l);});
    return phonePingSamples(l);
  });
}
function phonePingSamples(l){
  var samples=[];
  function next(n){
    if(n>=2)return samples.length?Math.min.apply(null,samples):null;
    return phonePingOnce(l,6000).then(function(ms){
      if(ms!=null)samples.push(ms);
      return new Promise(function(res){setTimeout(res,60);}).then(function(){return next(n+1);});
    });
  }
  return next(0);
}
function serverProbe(l,path,timeoutMs){ // 真实路径探活走本站服务端（无CORS问题，能看状态码分辨503网关页）
  return new Promise(function(resolve){
    var t0=performance.now(),done=false;
    var ctl=(typeof AbortController!=='undefined')?new AbortController():null;
    var timer=setTimeout(function(){finish(false);if(ctl)try{ctl.abort();}catch(e){}},timeoutMs||6000);
    function finish(ok){if(done)return;done=true;clearTimeout(timer);
      resolve({ok:ok,ms:ok?Math.round(performance.now()-t0):null});}
    try{var opt={cache:'no-store'};if(ctl)opt.signal=ctl.signal;
      fetch('/api/line-probe?name='+encodeURIComponent(l.name)+'&path='+encodeURIComponent(path),opt)
      .then(function(r){return r.json();}).then(function(j){finish(!!(j&&j.ok));})
      .catch(function(){finish(false);});
    }catch(e){finish(false);}
  });}
function probeLineOnce(l,timeoutMs){
  var p=lineProbeUrl(l);
  return serverProbe(l,p.url.slice(l.base.length),timeoutMs||6000);
}
function probeLineRetry(l){ // 探活失败先重试一次，连续两次失败才算失效
  return probeLineOnce(l,6000).then(function(r){
    if(r.ok)return r;
    return new Promise(function(res){setTimeout(res,800);}).then(function(){return probeLineOnce(l,6000);});
  });}
function markLineBad(l){
  var old=pingCache[l.name];
  pingCache[l.name]={ms:(old?old.ms:null),bad:true,at:Date.now()};
  scheduleBadRetest(l); renderLineBar();
}
function scheduleBadRetest(l){
  if(!l||badRetestTimers[l.name])return;
  badRetestTimers[l.name]=setTimeout(function(){
    delete badRetestTimers[l.name];
    if(document.hidden){scheduleBadRetest(l);return;}
    probeLineRetry(l).then(function(r){
      if(r.ok){noteLineOk(l,null);showLineToast(l.name+'已恢复，可切换');}
      else markLineBad(l);
    });
  },120000);
}
function manualSwitchLine(i,doSwitch){
  var l=LINES[i]; if(isHostLine(l)){showHostBan();return;} if(i===lineIdx)return;
  // 用户手动选线优先（2026-12-19）：立即切换并锁定，探活只做后台提示，
  // 不阻塞、不跳回、不被自动选线/卡顿自救抢走（真失败多次才自救）。
  manualLine=true; manualLockAt=Date.now(); lastSwitchAt=Date.now();
  stallCount=0; lineErrorCount=0; triedLines={};
  try{localStorage.setItem('movie-line',l.name);localStorage.setItem('movie-line-manual','1');}catch(e){}
  doSwitch(i,l); renderLineBar();
  showLineToast('已切换到 '+l.name);
  probeLineRetry(l).then(function(r){
    if(r.ok){noteLineOk(l,null);return;}
    return phonePing(l,8000).then(function(ms){
      if(ms!=null)noteLineOk(l,ms);
      else showLineToast(l.name+' 探活未通过，已按你的选择保留');
    });
  });
}

function lineLabel(l){return [l.country,l.city].filter(Boolean).join(' · ')+(l.country||l.city?' · ':'')+l.name+(l.ip?' · '+l.ip:'');}
var renderLineBarTimer=null;
function renderLineBar(){
  if(renderLineBarTimer)return;
  renderLineBarTimer=setTimeout(function(){renderLineBarTimer=null;renderLineBarNow();},250);
}
function renderLineBarNow(){
  var keepScroll=lineBar.scrollLeft;
  var _oldChips=lineBar.querySelectorAll('.chip:not(.hostban)');
  LINES.forEach(function(l,i){
    var ms=lineMs(l), col=latColor(ms);
    var b=_oldChips[i]||document.createElement('button');b.className='chip'+(i===lineIdx?' on':'')+(lineBad(l)?' bad':'')+(probingLine===l.name?' probing':'');
    b.setAttribute('aria-pressed',i===lineIdx?'true':'false');
    b.title=lineLabel(l)+(l.note?'（'+l.note+'）':'');
    b.innerHTML=(i===lineIdx?'✓ ':'')+flagHtml(l)+escH(l.name)
      +'<span class="latdot" style="background:'+col+';box-shadow:0 0 8px '+col+'"></span>'
      +'<span class="latms">'+(probingLine===l.name?'探活中…':lineBad(l)?'失效':ms==null?'-- ms':ms+' ms')+'</span>';
    b.onclick=function(){ manualSwitchLine(i,function(idx,line){ lineIdx=idx;
      try{localStorage.setItem('movie-line',line.name);localStorage.setItem('movie-line-manual','1');}catch(e){}
      renderLineBar(); applySrc(true); }); };
    lineBar.appendChild(b);
  });
  var _ban=lineBar.querySelector('.chip.hostban')||document.createElement('button');
  _ban.className='chip hostban';_ban.type='button';_ban.textContent='主机播放';
  _ban.onclick=function(){showHostBan();};lineBar.appendChild(_ban);
  lineBar.scrollLeft=keepScroll;
  var ln=document.getElementById('linenow'), cur=LINES[lineIdx];
  if(!cur){if(ln)ln.innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路（无外部线路）</span>';return;}
  var cms=lineMs(cur), ccol=latColor(cms);
  if(ln)ln.innerHTML='当前线路：'+flagHtml(cur)+escH(lineLabel(cur))
    +' <span class="latdot" style="background:'+ccol+';box-shadow:0 0 8px '+ccol+'"></span> '
    +(cms==null?'测速中…':cms+' ms');
  var lb=document.getElementById('latbadge'), lbt=document.getElementById('latbadgeTxt');
  if(lb&&lbt){lbt.textContent=cur.name+' '+(cms==null?'测速中…':cms+' ms');
    var ld=lb.querySelector('.latdot'); if(ld){ld.style.background=ccol;ld.style.boxShadow='0 0 0 2px #0a1f44,0 0 16px '+ccol;}}
}
renderLineBar();
// 国家/城市/IP 后台补齐（不挡播放）：服务端域名→IP→真实地理，回来刷新国旗栏
fetch('/api/line-geo',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
  if(!j||!j.lines)return;
  j.lines.forEach(function(g){LINES.forEach(function(l){if(l.name===g.name){
    if(g.ip)l.ip=g.ip; if(g.cc&&!l.cc)l.cc=g.cc;
    if(g.country&&!l.country)l.country=g.country; if(g.city&&!l.city)l.city=g.city;
    if(g.note&&!l.note)l.note=g.note; }});});
  renderLineBar();
}).catch(function(){});
var lineScores={}, triedLines={}, lastSwitchAt=0;
function prewarmLine(i){ // 切线预热：提前建连下一条候选线
  if(i<0||!LINES[i])return;
  try{fetch(LINES[i].base+'/ping',{cache:'no-store',mode:'no-cors'}).catch(function(){});}catch(e){}
}
function switchLine(i,msg,force){
  if(i<0||i===lineIdx||i>=LINES.length)return false;
  if(manualLine)return false; // 手动绝对锁定：自动逻辑永不覆盖，只有用户再点才换
  triedLines[lineIdx]=true; lineIdx=i; lastSwitchAt=Date.now();
  renderLineBar();
  setLatBadgeStatus(msg+' '+LINES[i].name+'（进度保留）');
  prewarmLine(bestUntriedLine());
  applySrc(true); return true;
}
var lineCapLevel={};
fetch('/api/line-traffic',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
  (j&&j.lineStatus||[]).forEach(function(l){lineCapLevel[l.name]=l;});
  var cur=lineCapLevel[LINES[lineIdx]&&LINES[lineIdx].name];
  if(cur&&cur.level==='over')showLineToast(LINES[lineIdx].name+' 今日流量已达上限 '+cur.dailyPct+'%，自动选线将避开'+(manualLine?'（手动锁定，按你的选择继续）':''));
  else if(cur&&cur.level==='warn')showLineToast(LINES[lineIdx].name+' 今日流量已用 '+cur.dailyPct+'%，接近上限');
  // 流量上限只影响自动选线候选，不打断正在播的当前线（防开播即被切走的不稳定）
}).catch(function(){});
function lineOverCap(i){var l=lineCapLevel[LINES[i]&&LINES[i].name];return !!(l&&l.level==='over');}
function bestUntriedLine(){
  var cand=[];
  for(var i=0;i<LINES.length;i++){
    if(i===lineIdx||triedLines[i]||lineBad(LINES[i])||lineOverCap(i))continue;
    var ms=lineScores[i];
    if(ms==null&&pingCache[LINES[i].name])ms=pingCache[LINES[i].name].ms;
    cand.push({i:i,ms:(ms==null?9000+((i-lineIdx+LINES.length)%LINES.length):ms)});
  }
  cand.sort(function(a,b){return a.ms-b.ms;});
  return cand.length?cand[0].i:-1;
}
try{ ${fsScript} }catch(e){ if(window.console)console.error('fullscreen extras failed',e); } // 全屏增强失败不能拖死播放器本体
try{ ${fxScript} }catch(e){ if(window.console)console.error('effects extras failed',e); } // 音画效果失败不能拖死播放器本体
// 卡顿自救：先自动切到测速最快的未试线路保进度，再重连，最后才降画质（不擅自降到720以下）
var stallCount=0,lastStallAt=0;
player.on('waiting',function(){
  if(typeof softState!=='undefined'&&(softState==='on'||softState==='loading'))return; // 软解转码缓冲不算线路卡顿
  var now=Date.now();
  if(now<switchingUntil||now-lastStallAt<8000)return;
  var vv=player.el().querySelector('video');
  if(vv&&vv.readyState>=3)return; // 还能播的 waiting 是假卡顿，不计数
  lastStallAt=now; stallCount++;
  // 迟滞（2026-12-20 不稳定回归）：切线冷却 30 秒、卡顿 3 次才切，防来回跳
  if(stallCount===3){
    if(now-lastSwitchAt>30000&&switchLine(bestUntriedLine(),'缓冲慢，自动切到'))return;
    setLatBadgeStatus('缓冲慢，自动重连线路…');applySrc(true);return;
  }
  if(manualLine&&stallCount>=10){showLineToast('当前线路较慢，已按你的选择锁定不自动切换');stallCount=0;return;}
  if(stallCount>=9&&now-lastSwitchAt>60000){
    var order=['','1080','720'],idx=order.indexOf(quality);
    // 只降到已生成可播档，未生成档绝不自动切（转码暂停时切过去只会404闪跳）
    while(idx>=0&&idx<order.length-1&&!variantDone(order[idx+1]))idx++;
    if(idx>=0&&idx<order.length-1){quality=order[idx+1];stallCount=0;
      markQualityChips();
      setLatBadgeStatus('网络慢，自动切到'+({'1080':'兼容档','720':'720p'})[quality]+'保流畅');
      applySrc(true);}
  }
});
var stallResetTimer=null;
player.on('playing',function(){if(stallResetTimer)return;stallResetTimer=setTimeout(function(){stallResetTimer=null;stallCount=0;},8000);});
var qBar=document.getElementById('qBar');
// 画质档位可用性（2026-12-20 480闪跳修复）：转码暂停/未生成档切过去 /p/?q= 回404，
// 旧版当线路出错连环重连闪跳。未生成档禁用标注、点了只提示不切源；
// 已生成档正常切换保进度；出错兜底自动回原画。
var variantState={}, variantKnown=false;
function variantDone(q){return q===''||(variantState[q]&&variantState[q].status==='done');}
function variantLabel(q){
  var n={'1080':'兼容档','720':'720p','480':'480p'}[q]||q;
  var v=variantState[q];
  if(!variantKnown)return n;
  if(!v)return n+'（未生成）';
  if(v.status==='done')return n;
  if(v.status==='skipped')return q==='1080'?n+'（原画已兼容）':n+'（原画更低）';
  if(v.status==='running')return n+' 生成中 '+Math.round(v.progress||0)+'%';
  return n+'（未生成）';
}
function refreshQualityChips(){
  qBar.querySelectorAll('.chip').forEach(function(c){
    if(c.id==='hevcSoftBtn')return;
    var q=c.dataset.q||'';
    c.textContent=q?variantLabel(q):'原画';
    var bad=q&&variantKnown&&!variantDone(q);
    c.classList.toggle('qbad',!!bad);
    c.setAttribute('aria-disabled',bad?'true':'false');
    c.title=bad?variantLabel(q)+'，暂不可播，继续播原画':'';
  });
  markQualityChips();
}
function loadVariants(cb){
  fetch('/api/variants/'+encodeURIComponent(CODE),{cache:'no-store'})
    .then(function(r){return r.json();})
    .then(function(j){
      variantState={};
      (j&&j.variants||[]).forEach(function(v){variantState[String(v.quality)]=v;});
      variantKnown=true; refreshQualityChips();
      if(cb)cb(j);
    }).catch(function(){ if(cb)cb(null); });
}
[['','原画'],['1080','兼容档'],['720','720p'],['480','480p']].forEach(function(pair){
  var b=document.createElement('button');b.className='chip'+(pair[0]===quality?' on':'');b.textContent=pair[1];b.dataset.q=pair[0];
  b.onclick=function(){
    if(pair[0]===quality)return;
    if(pair[0]&&variantKnown&&!variantDone(pair[0])){
      showLineToast(variantLabel(pair[0])+'，暂不可播，继续播'+(quality?variantLabel(quality):'原画'));
      refreshQualityChips(); return; // 不切源、不闪跳、不报错循环
    }
    quality=pair[0]; try{localStorage.setItem('movie-quality',quality);}catch(e){}
    markQualityChips();
    if(quality!=='1080')setPlayStatus(''); // 原画/其他档播放时不盖兼容版横幅
    if(quality==='1080'){try{player.muted(false);if(player.volume()===0)player.volume(1);}catch(e){}} // 兼容档 AAC 双声道，防误静音
    applySrc(true); };
  qBar.appendChild(b);
});
var softBtn=document.createElement('button');
softBtn.className='chip'; softBtn.id='hevcSoftBtn'; softBtn.dataset.q='soft';
softBtn.textContent='HEVC软解原画';
softBtn.title='HEVC 原画浏览器解不了时懒加载 hevc.js 软解（原画画质，正常 H.264 不加载）';
softBtn.onclick=function(){
  if(softState==='on'||softState==='loading'){showLineToast('HEVC 软解已启用');return;}
  softState='off'; quality=''; markQualityChips(); setPlayStatus('');
  if(/h264|avc/i.test(MEDIA_INFO.codec||'')){showLineToast('这集是 H.264 原画，不用软解');return;}
  if(!tryHevcSoft('manual',function(e){showLineToast(e&&/非 HEVC/.test(e.message||'')?'这集不是 HEVC，原画继续播':'软解不可用（线路不支持 Range），继续原画');applySrc(true);}))
    showLineToast('此浏览器不支持软解（需 MediaSource + WebCodecs）');
};
qBar.appendChild(softBtn);
loadVariants(function(){
  // 开播档若是未生成的720/480（不该发生）自动回原画；兼容档未生成走原有等待逻辑
  if((quality==='720'||quality==='480')&&!variantDone(quality)){
    quality=''; markQualityChips(); showLineToast('该画质未生成，已回原画播放'); applySrc(true);
  }
});
document.getElementById('copyBtn').onclick=function(){
  var url=srcUrl(), btn=this;
  (navigator.clipboard?navigator.clipboard.writeText(url):Promise.reject())
    .then(function(){btn.textContent='已复制 ✓';})
    .catch(function(){prompt('复制播放地址',url);});
  setTimeout(function(){btn.textContent='复制播放地址';},2000);
};
// 记忆播放（断点续播）：与海报墙共用 watch-progress，按 shareCode 存；
// 每5秒/暂停/离开保存，播完清记录。
function loadProg(){ try{return JSON.parse(localStorage.getItem('watch-progress')||'{}');}catch(e){return{};} }
function saveProg(){ try{
  var t=player.currentTime()||0,d=player.duration()||0;
  if(!(d>0)||t<5)return;
  var p=loadProg();
  if(player.ended()||d-t<=30)delete p[CODE];
  else p[CODE]={t:t,d:d,at:Date.now()};
  localStorage.setItem('watch-progress',JSON.stringify(p));
}catch(e){} }
function clearProg(){ try{var p=loadProg();delete p[CODE];
  localStorage.setItem('watch-progress',JSON.stringify(p));}catch(e){} }
var lastProgSave=0;
player.on('timeupdate',function(){ var n=Date.now(); if(n-lastProgSave<5000)return; lastProgSave=n; saveProg(); });
player.on('pause',saveProg); player.on('ended',clearProg);
window.addEventListener('pagehide',saveProg);
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')saveProg();});
function fmtProg(s){s=Math.floor(s);var h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;
  return (h?h+':':'')+String(m).padStart(2,'0')+':'+String(x).padStart(2,'0');}
function showResumeToast(t){
  var d=document.createElement('div');d.setAttribute('role','status');
  d.style.cssText='position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:9999;max-width:88vw;padding:11px 18px;border-radius:999px;background:rgba(8,26,56,.96);border:1px solid rgba(125,211,252,.7);color:#eaf2ff;font-size:14px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,.55);text-align:center';
  d.textContent='已恢复到 '+fmtProg(t)+' ';
  var b=document.createElement('button');b.type='button';b.textContent='从头播';
  b.style.cssText='margin-left:8px;padding:4px 12px;border-radius:999px;border:1px solid rgba(125,211,252,.7);background:transparent;color:#7dd3fc;font-weight:700;cursor:pointer';
  b.onclick=function(){clearProg();try{player.currentTime(0);}catch(e){}d.remove();};
  d.appendChild(b);document.body.appendChild(d);
  setTimeout(function(){d.remove();},6000);
}
// 自动选线：没手动选过就真实 ping 全部线路选最快；掉线（播放错误）自动切下一条
var manualLine=false; try{manualLine=localStorage.getItem('movie-line-manual')==='1';}catch(e){}
var pingAllRunning=false;
function pingAll(cb){
  // 限并发3条测（顺序测13条要近1分钟，测完前面的已过期变灰）；手机no-cors测真实延迟，
  // 服务端探/ping状态码分辨502；手机测不到但服务端通=线活着，保留旧延迟不计数失败；
  // 连续3次才标失效（双探针都失败），不清延迟。
  if(pingAllRunning){if(cb)cb(LINES.map(function(l){return {name:l.name,ms:lineMs(l)};}));return;}
  var results=LINES.map(function(l){return {name:l.name,ms:null};}), done=0, next=0;
  if(!LINES.length)return cb&&cb(results);
  pingAllRunning=true;
  function one(){
    if(next>=LINES.length)return;
    var i=next++, l=LINES[i];
    function fin(){ if(++done===LINES.length){pingAllRunning=false;if(cb)cb(results);} else one(); }
    phonePing(l,8000).then(function(ms){
      if(ms==null){
        serverProbe(l,'/ping',9000).then(function(r){
          if(r.ok){results[i].ms=lineMs(l);noteLineOk(l,null);}
          else noteLineFail(l);
          fin();});
        return;
      }
      serverProbe(l,'/ping',9000).then(function(r){
        if(r.ok){results[i].ms=ms;lineScores[i]=ms;noteLineOk(l,ms);fin();return;}
        setTimeout(function(){serverProbe(l,'/ping',9000).then(function(r2){
          if(r2.ok){results[i].ms=ms;lineScores[i]=ms;noteLineOk(l,ms);}
          else noteLineFail(l);
          fin();});},600);
      });
    });
  }
  one();one(); // 限并发2：探针全回源华盛顿，播放优先不抢源站
}
// 兼容版状态：MKV/HEVC 原画手机浏览器解不了，兼容档没生成好时 /p/?q=1080 回 404，
// 旧版把这种错误当线路掉线连环切线/重连，画面一直闪（2026-12-20）。
// 现在：先查转码状态，没好就停下显示进度、15 秒轮询，好了自动播；错误重试有上限。
var variantPollTimer=null, playErrCount=0, lastErrCode=0;
function setPlayStatus(msg){
  var el=document.getElementById('playStatus'); if(!el)return;
  el.textContent=msg||''; el.style.display=msg?'block':'none';
}
function markQualityChips(){
  qBar.querySelectorAll('.chip').forEach(function(c){
    c.classList.toggle('on',(c.dataset.q||'')===quality);});
}
function variantStatusText(v){
  if(!v)return '兼容版还没开始生成，正在排队…';
  if(v.status==='running')return '兼容版生成中 '+Math.round(v.progress||0)+'%，好了自动播放，不用刷新';
  if(v.status==='queued')return '兼容版排队生成中，好了自动播放，不用刷新';
  if(v.status==='failed')return '兼容版生成失败，5 分钟后自动重试，好了自动播放';
  return '兼容版准备中（'+v.status+'），好了自动播放，不用刷新';
}
function pollVariant(){
  if(variantPollTimer)return;
  var tick=function(){
    if(quality!=='1080'){variantPollTimer=null;setPlayStatus('');return;}
    fetch('/api/variants/'+encodeURIComponent(CODE),{cache:'no-store'})
      .then(function(r){return r.json();})
      .then(function(j){
        variantState={};(j&&j.variants||[]).forEach(function(x){variantState[String(x.quality)]=x;});variantKnown=true;refreshQualityChips();
        var v=j&&j.variants&&j.variants.filter(function(x){return x.quality===1080;})[0];
        if(v&&v.status==='done'){variantPollTimer=null;setPlayStatus('');playErrCount=0;applySrc(true);return;}
        var fb=j&&j.variants&&j.variants.filter(function(x){return (x.quality===720||x.quality===480)&&x.status==='done';})[0];
        if(fb&&quality==='1080'){variantPollTimer=null;quality=String(fb.quality);markQualityChips();setPlayStatus('');playErrCount=0;showLineToast('兼容档生成中，先播 '+fb.quality+'p');applySrc(true);return;}
        if(v&&v.status==='skipped'){variantPollTimer=null;quality='';markQualityChips();setPlayStatus('');applySrc(true);return;}
        if(quality==='1080')setPlayStatus(variantStatusText(v));else setPlayStatus('');
        variantPollTimer=setTimeout(tick,15000);
      })
      .catch(function(){variantPollTimer=setTimeout(tick,15000);});
  };
  tick();
}
player.on('playing',function(){playErrCount=0;lineErrorCount=0;lastErrCode=0;setPlayStatus('');});
// 原画有画面没声音（AC3/DTS/EAC3 浏览器不支持，如 02 Episode 2）才切兼容档。
// 2026-12-20 回归修复：正常 MP4（H.264+AAC，AUTO_QUALITY=''）绝不跑无声检测、
// 绝不自动跳兼容版——audioTracks 为空/音频字节为 0 在部分浏览器缓冲期是假阳性。
// 只对已知不兼容容器/编码（INCOMPATIBLE）且用户手动切回原画时检测，且要两次
// 间隔确认、多条件同时成立才切；拿不准只提示手动切，不误跳。
var audioCheckDone=false;
player.on('playing',function(){
  if(audioCheckDone||quality!==''||!INCOMPATIBLE)return; audioCheckDone=true;
  var strikes=0;
  function probe(){
    if(quality!==''||player.paused())return;
    var v=player.el().querySelector('video'); if(!v)return;
    if(v.muted||v.volume===0)return; // 用户自己静音不算无声
    if(v.readyState<3||v.currentTime<6)return; // 还在缓冲/刚起播，证据不足
    var hasTrackApi=!!v.audioTracks, noTrack=hasTrackApi&&v.audioTracks.length===0;
    var hasByteApi=('webkitAudioDecodedByteCount' in v);
    var noBytes=hasByteApi&&v.webkitAudioDecodedByteCount===0;
    var silent=(hasTrackApi&&hasByteApi)?(noTrack&&noBytes)
      :(hasTrackApi?noTrack:(hasByteApi&&v.currentTime>12&&noBytes));
    if(!silent){strikes=0;return;}
    strikes++;
    if(strikes>=2){
      quality='1080'; markQualityChips();
      try{player.muted(false);if(player.volume()===0)player.volume(1);}catch(e){}
      showLineToast('原画音频浏览器不支持，自动切兼容档（有声音）');
      applySrc(true);
    }else setTimeout(probe,6000); // 第二次确认，防单次假阳性
  }
  setTimeout(probe,6000);
});

// HEVC 软解（2027-01-02，手机 60.8fps 已验证）：解码错 code3 或全线
// code4 后才懒加载 hevc.js（正常 H.264 零加载）。渐进 MP4 由
// /vendor/hevc/hevc-soft.js 客户端 transmux 成 fMP4 分段流式喂 MSE
// （Range 拉样本、不整片下载），视频走 Worker 软解转 H.264、AAC 原生
// 双 SourceBuffer。软解失败只回退原有分流一次（兼容档/换线/KMPlayer），
// softState='failed' 后不再重试，防循环。主机禁播不变：只拉外部线路 /p/。
var softState='off', softCtl=null;
function loadScriptOnce(src,globalName){
  if(globalName&&window[globalName])return Promise.resolve();
  return new Promise(function(res,rej){
    var el=document.createElement('script'); el.src=src;
    el.onload=function(){res();};
    el.onerror=function(){rej(new Error('加载失败 '+src));};
    document.head.appendChild(el);
  });
}
function stopHevcSoft(){
  if(softCtl){try{softCtl.stop();}catch(e){} softCtl=null;}
  if(softState!=='failed')softState='off';
  var b=document.getElementById('hevcSoftBtn'); if(b)b.classList.remove('on');
}
function softFail(e,fallback){
  if(softState!=='loading'&&softState!=='on')return; // 用户已切走，不干扰
  stopHevcSoft(); softState='failed';
  if(window.console)console.warn('hevc soft failed:',e&&e.message);
  setPlayStatus('');
  if(fallback)fallback(e);
}
function tryHevcSoft(reason,fallback,startAt){
  if(softState==='on'||softState==='loading')return true;
  if(softState==='failed'||quality!=='')return false;
  if(typeof MediaSource==='undefined'||typeof VideoEncoder==='undefined')return false;
  if(!LINES[lineIdx]||isHostLine(LINES[lineIdx]))return false;
  softState='loading';
  var url=srcUrl();
  var startTime=(startAt!=null?startAt:lastPlayTime)||0;
  setPlayStatus('原画编码浏览器解不了，正在启用 HEVC 软解（原画）…');
  loadScriptOnce('/vendor/hevc/hevc-soft.js?v=2','HevcSoft')
    .then(function(){return window.HevcSoft.probe(url);})
    .then(function(info){
      if(!info.video||(info.video.codecType!=='hvc1'&&info.video.codecType!=='hev1'))
        throw new Error('非 HEVC 视频轨，不走软解');
      return loadScriptOnce('/vendor/hevc/hevc-core.iife.js?v=1','HevcJS')
        .then(function(){return loadScriptOnce('/vendor/hevc/hevc-decode.js?v=1');})
        .then(function(){return info;});
    })
    .then(function(info){
      if(softState!=='loading')return null; // 加载期用户切了画质
      window.HevcJS.installMSEIntercept({
        workerUrl:location.origin+'/vendor/hevc/transcode-worker.js?v=1',
        wasmUrl:location.origin+'/vendor/hevc/hevc-decode.js?v=1',
        wasmBinaryUrl:location.origin+'/vendor/hevc/hevc-decode.wasm?v=1',
        logLevel:'warn'});
      var v=player.el().querySelector('video');
      try{player.error(null);}catch(e){}
      return window.HevcSoft.start({video:v,info:info,startTime:startTime,
        onStatus:function(m){setPlayStatus(m);},
        onFail:function(e){softFail(e,fallback);}});
    })
    .then(function(ctl){
      if(!ctl)return;
      if(softState!=='loading'){try{ctl.stop();}catch(e){} return;}
      softCtl=ctl; softState='on'; playErrCount=0; lineErrorCount=0;
      var b=document.getElementById('hevcSoftBtn'); if(b)b.classList.add('on');
      setPlayStatus('');
      showLineToast('已启用 HEVC 软解，原画播放'+(ctl.hasAudio?'':'（音频编码不支持可能无声，可切兼容档）'));
      var p=player.play(); if(p&&p.catch)p.catch(function(){});
      pingLine();
    })
    .catch(function(e){softFail(e,fallback);});
  return true;
}
player.on('error',function(){
  lineErrorCount++; playErrCount++;
  var me=player.error&&player.error(); lastErrCode=me?me.code:0;
  // 只有 code 3（MEDIA_ERR_DECODE）是真解码错，走编码分流；code 4
  // （SRC_NOT_SUPPORTED）在源 403/404、跳转/CORS/组装线连不上时同样触发，
  // 是线路问题：落到下面 handleLineError 同线重试→换线，全部线路都
  // code 4 后才按编码问题提示（2026-12-31 误判修复，勿把 code 4 加回来）。
  var decodeErr=me&&me.code===3;
  if(softState==='on'||softState==='loading'){
    // 软解管线自身报错：停软解、标记 failed，下面原有分流兜底一次不循环
    stopHevcSoft(); softState='failed';
    setPlayStatus('HEVC 软解失败，改走兼容档/换线…');
  }
  if(decodeErr&&quality==='1080'){setPlayStatus('兼容档仍无法解码，请用 KMPlayer 打开（换线路也一样）');return;}
  if(decodeErr&&quality===''){
    // 编码分流（2026-12-30）：mp4 内实际 HEVC/EAC3 等解码错，换线没用。
    // 2027-01-02 起先 HEVC 软解原画，软解不可用/失败才回原分流：
    // 有兼容档切兼容档（锁定线不变），无兼容档换线/KMPlayer。
    var codecFallback=function(){
      fetch('/api/variants/'+encodeURIComponent(CODE),{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
        var v=j&&j.variants&&j.variants.filter(function(x){return x.quality===1080;})[0];
        if(v&&v.status==='done'){quality='1080';markQualityChips();showLineToast('原画编码浏览器解不了，已切兼容档（线路不变）');applySrc(true);}
        else if(v&&v.status==='skipped'){handleLineError();}
        else { setPlayStatus('分片异常或编码不支持，正在自动换线重试…'); handleLineError(); }
      }).catch(function(){setPlayStatus('分片异常，正在自动换线重试…');handleLineError();});
    };
    if(!tryHevcSoft('decode',codecFallback))codecFallback();
    return;
  }
  if(quality===''&&INCOMPATIBLE){ // 不兼容原画解不了：先软解原画，失败自动切兼容档，不切线乱闪
    var incompatFallback=function(){
      quality='1080'; markQualityChips();
      showLineToast('原画浏览器不支持，自动切兼容档');
      applySrc(true);
    };
    if(!tryHevcSoft('incompatible',incompatFallback))incompatFallback();
    return;
  }
  if(quality===''){handleLineError();return;} // 非解码错是线路问题，换线/重连，不跳兼容版
  if(quality==='1080'){
    // 先分清是兼容版没生成好（404）还是线路问题：查状态，没好就停下等，不重试闪
    fetch('/api/variants/'+encodeURIComponent(CODE),{cache:'no-store'})
      .then(function(r){return r.json();})
      .then(function(j){
        var v=j&&j.variants&&j.variants.filter(function(x){return x.quality===1080;})[0];
        if(v&&v.status==='skipped'){quality='';markQualityChips();applySrc(true);return;}
        if(!v||v.status!=='done'){setPlayStatus(variantStatusText(v));pollVariant();return;}
        handleLineError();
      })
      .catch(function(){handleLineError();});
    return;
  }
  if(quality==='720'||quality==='480'){
    // 未生成档出错：查状态确认后自动回原画，不当线路问题连环切线闪跳
    loadVariants(function(){
      if(!variantDone(quality)){
        var bad=variantLabel(quality); quality=''; playErrCount=0; lineErrorCount=0;
        markQualityChips(); setPlayStatus('');
        showLineToast(bad+'，已自动回原画播放'); applySrc(true); return;
      }
      handleLineError();
    });
    return;
  }
  handleLineError();
});
function showManualLineError(){
  // 手动锁定出错：明确提示+一键切到推荐线，不擅自抢锁定，也不无限自动重连死循环
  var el=document.getElementById('playStatus'); if(!el)return;
  var best=bestUntriedLine();
  el.style.display='block'; el.innerHTML='';
  var msg=document.createElement('div');
  msg.textContent=LINES[lineIdx].name+' 出错，已停止自动重连（你手动锁定的线路不会被自动换走）。';
  el.appendChild(msg);
  if(best>=0){
    var btn=document.createElement('button'); btn.type='button';
    btn.textContent='一键切到 '+LINES[best].name;
    btn.style.cssText='margin-top:10px;padding:10px 18px;border-radius:999px;border:1px solid #7dd3fc;background:#0ea5e9;color:#fff;font-size:15px;font-weight:700';
    btn.onclick=function(){ playErrCount=0; lineErrorCount=0; setPlayStatus('');
      manualSwitchLine(best,function(idx){ lineIdx=idx; renderLineBar(); applySrc(true); }); };
    el.appendChild(btn);
  }
}
function promptCodecAfterAllLines(){
  // code 4 已同线重试+换遍线路仍失败，才按编码问题收尾（真 HEVC 等）：
  // 有兼容档切兼容档，无兼容档提示 KMPlayer；手动锁定不走这里（不抢锁定）。
  if(lastErrCode!==4||quality!=='')return false;
  var allLinesFallback=function(){
  fetch('/api/variants/'+encodeURIComponent(CODE),{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
    var v=j&&j.variants&&j.variants.filter(function(x){return x.quality===1080;})[0];
    if(v&&v.status==='done'){quality='1080';markQualityChips();showLineToast('原画编码浏览器解不了，已切兼容档（线路不变）');applySrc(true);}
    else if(v&&v.status==='skipped')setPlayStatus('全部线路都出错，已停止自动重试。可以手动换线，或稍后再点播放。');
    else { setPlayStatus('分片异常或编码不支持，正在自动换线重试…'); handleLineError(); }
  }).catch(function(){setPlayStatus('全部线路都出错，已停止自动重试。可以手动换线，或稍后再点播放。');});
  };
  if(!tryHevcSoft('all-lines-code4',allLinesFallback))allLinesFallback();
  return true;
}
function handleLineError(){
  if(manualLine){ // 手动绝对锁定：只原线重连一次，仍出错先在锁定线试软解，失败停下给一键切线
    if(lineErrorCount>=2){
      if(!tryHevcSoft('manual-locked',showManualLineError))showManualLineError();
      return;
    }
    setLatBadgeStatus('当前线路出错，自动重连（已锁定不切换）…');
    setTimeout(function(){applySrc(true);},3000);return;}
  if(playErrCount>4){ // 有上限：不再无限闪烁重试
    if(promptCodecAfterAllLines())return;
    setPlayStatus('播放多次出错，已停止自动重试。可以换一条线路，或稍后再点播放。');
    return;
  }
  if(lineErrorCount===1&&lastErrCode!==4){setLatBadgeStatus('线路抖动，同线重试…');setTimeout(function(){applySrc(true);},800);return;} // code4=源404/503线路问题，立即换线不重试坏线
  if(!switchLine(bestUntriedLine(),'线路掉线，自动切到',true)){
    if(promptCodecAfterAllLines())return;
    setPlayStatus('全部线路都出错，已停止自动重试。可以手动换线，或稍后再点播放。');
  }
}
// 兼容档开播前先查一次：没生成好直接显示状态等，不等浏览器报错闪一轮
if(quality==='1080'){
  fetch('/api/variants/'+encodeURIComponent(CODE),{cache:'no-store'})
    .then(function(r){return r.json();})
    .then(function(j){
      var v=j&&j.variants&&j.variants.filter(function(x){return x.quality===1080;})[0];
      if(v&&v.status==='skipped'){quality='';markQualityChips();applySrc(false);return;}
      if(!v||v.status!=='done'){setPlayStatus(variantStatusText(v));pollVariant();}
    }).catch(function(){});
}
// 先播不等测速；<source> 已指向当前线路+画质时不重设 src，避免首屏加载两次卡顿
if(lineIdx!==0||quality!==AUTO_QUALITY)applySrc(false);
else{var u0=srcUrl();
  document.getElementById('kmBtn').href='intent://'+u0.replace(/^https?:\\/\\//,'')+'#Intent;scheme=https;package=com.kmplayer;type=video/*;end';
  document.getElementById('vlcBtn').href='vlc://'+u0; pingLine();}
try{var _l=LINES[lineIdx];if(_l&&_l.base){var _pc=document.createElement('link');_pc.rel='preconnect';_pc.href=_l.base;_pc.crossOrigin='anonymous';document.head.appendChild(_pc);fetch(_l.base+'/p/'+CODE+(quality?'?q='+quality:''),{headers:{Range:'bytes=0-1023'},cache:'no-store'}).then(function(r){try{r.body&&r.body.cancel();}catch(e){}}).catch(function(){});}}catch(e){}
var autoPingStarted=false;
function startAutoPing(){
  if(autoPingStarted||LINES.length<2)return; // 手动选线也测速存分，卡顿自救要用；只是不自动切
  autoPingStarted=true;
  pingAll(function(results){
  var best=lineIdx,bestMs=Infinity;
  results.forEach(function(r,i){ if(r.ms!==null&&r.ms<bestMs&&!lineOverCap(i)){bestMs=r.ms;best=i;} });
  // 迟滞：已顺畅开播就不中途切线；只有当前线测不到/很慢且候选快一倍以上才切
  var cur=results[lineIdx]&&results[lineIdx].ms;
  if(!manualLine&&best!==lineIdx&&player.currentTime()<15&&bestMs<800
    &&(lineBad(LINES[lineIdx])||(cur!==null&&cur>800&&bestMs<cur*0.5))){
    switchLine(best,'自动选最快线路');
  }
  });
}
player.one('playing',function(){setTimeout(startAutoPing,20000);}); // 播放优先：缓冲站稳20秒再测速，探针不抢源站首字节
setTimeout(startAutoPing,25000); // 没自动播放也测，但先让播放通道走稳
setInterval(function(){if(document.hidden)return;pingLine();},120000); // 延迟自动监测（主控低频）：当前线路120秒刷新
setInterval(function(){if(document.hidden)return;pingAll(function(){});},600000); // 主控低频：全线路延迟10分钟刷新（限并发2，保留上次已知值不变灰）
// 播放器下方功能折叠+自动隐藏（用户 2026-12-18 23:16）：默认收起（记住手动展开），
// 播放中无操作自动收起不挡画面，暂停/结束/点按画面自动展开；正在面板里操作
// （点按/聚焦/拖滑杆）时不收，操作完再等一会儿收。开关与延迟徽章常驻可见。
var funcToggle=document.getElementById('funcToggle'),
    funcPanel=document.getElementById('funcPanel'),
    funcState=document.getElementById('funcState'),
    funcHideTimer=null, funcHasPlayed=false, funcManual=false;
function funcOpen(){return funcPanel&&funcPanel.classList.contains('open');}
function setFunc(open,manual){
  if(!funcPanel||!funcToggle)return;
  funcPanel.classList.toggle('open',open);
  funcPanel.setAttribute('aria-hidden',open?'false':'true');
  funcToggle.setAttribute('aria-expanded',open?'true':'false');
  if(funcState)funcState.textContent=open?'已展开 · 播放时自动隐藏':'已折叠 · 线路/画质/画面/音画';
  if(manual){funcManual=true;
    try{localStorage.setItem('movie-func-open',open?'1':'0');}catch(e){}}
}
function cancelFuncHide(){if(funcHideTimer){clearTimeout(funcHideTimer);funcHideTimer=null;}}
function scheduleFuncHide(delay){
  cancelFuncHide();
  // 用户 2026-12-19 01:47：没按「播放功能」折叠前，下面功能不许自动隐藏，还要操作；
  // 按了折叠后才 15 秒把所有字样隐藏起来。
  if(!document.body.classList.contains('allow-hide'))return;
  if(player.paused()||player.ended())return;
  funcHideTimer=setTimeout(function(){
    funcHideTimer=null;
    if(player.paused()||player.ended())return;
    if(funcPanel&&funcPanel.contains(document.activeElement)
      &&document.activeElement.tagName==='INPUT'){scheduleFuncHide(8000);return;} // 拖音量滑杆时不收
    setFunc(false,false);
  },delay||2500);
}
if(funcToggle)funcToggle.addEventListener('click',function(){
  var open=!funcOpen(); setFunc(open,true);
  document.body.classList.toggle('allow-hide',!open);
  if(!open)showUi(); else document.body.classList.add('show-ui');
  if(open)scheduleFuncHide(8000); else cancelFuncHide();
});
try{if(localStorage.getItem('movie-func-open')==='1')setFunc(true,false);}catch(e){}
player.on('playing',function(){funcHasPlayed=true;scheduleFuncHide(2500);});
player.on('pause',function(){cancelFuncHide();if(funcHasPlayed)setFunc(true,false);});
player.on('ended',function(){cancelFuncHide();setFunc(true,false);});
// 点按画面立刻显示全部字样+控制条（用户 2026-12-19：不用先暂停，点屏幕就出来，
// 暂停按钮不用去角落找）；播放中 8 秒无操作再自动隐藏（用户：隐藏太快，来不及操作）。
var showUiTimer=null;
function showUi(){
  document.body.classList.add('show-ui');
  try{player.userActive(true);}catch(e){}
  if(showUiTimer)clearTimeout(showUiTimer);
  showUiTimer=setTimeout(function(){showUiTimer=null;
    if(!player.paused()&&!player.ended())document.body.classList.remove('show-ui');},15000);
}
document.getElementById('vwrap').addEventListener('pointerdown',function(){
  showUi(); setFunc(true,false); scheduleFuncHide(15000);
},{passive:true});
if(funcPanel)['pointerdown','focusin','input'].forEach(function(ev){
  funcPanel.addEventListener(ev,showUi,{passive:true});
});
// 面板内操作续命：点按钮/聚焦/拖滑杆后 8 秒无操作且在播放才收
if(funcPanel)['pointerdown','focusin','input'].forEach(function(ev){
  funcPanel.addEventListener(ev,function(){scheduleFuncHide(8000);},{passive:true});
});
var startAt=0; var m=location.hash.match(/t=(\\d+)/); if(m)startAt=Number(m[1]);
if(!startAt){ var p=loadProg()[CODE];
  if(p&&p.t>10&&p.d>0&&p.d-p.t>30)startAt=p.t; }
if(startAt>10)player.one('loadedmetadata',function(){player.currentTime(startAt);showResumeToast(startAt);});
</script></body></html>`;
}

// 新版电视台频道：经源站共享密钥只读接口取频道+代理令牌（令牌 12 小时，
// 实时同步（2026-12-19：缓存只防抖 10 秒，打开/刷新立刻拉最新）；接口没通时账本 tv_channels 兜底出列表（无令牌则只能直连）。
let tvCache = { at: 0, data: null };
let tvDiag = { tokenOk: null, err: '', at: 0 };
// 新增 CCTV 16 台直拉（2026-12-19 用户：只直拉新增 CCTV，其他不全量拉）：
// 官方 CDN 直连源内置合并，不依赖源站频道同步/密钥；preferDirect 已含 myalicdn，
// 默认手机直连。源站列表将来若含同名/同址台则以源站为准不重复。
const CCTV_LOGO = 'https://upload.wikimedia.org/wikipedia/commons/d/d3/CCTVNewLogo.svg';
const CCTV_BUILTIN = [
  ['CCTV-1 综合（1080p）', 'https://ldncctvwbcdali.v.myalicdn.com/ldncctvwbcd/cdrmldcctv1_1/index.m3u8', 'https://upload.wikimedia.org/wikipedia/commons/f/f6/CCTV-1_Logo.svg'],
  ['CCTV-2 财经（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv2_1/index.m3u8'],
  ['CCTV-3 综艺（720p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv3_1/index.m3u8'],
  ['CCTV-4 中文国际（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv4_1/index.m3u8'],
  ['CCTV-6 电影（720p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv6_1/index.m3u8'],
  ['CCTV-7 国防军事（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv7_1/index.m3u8'],
  ['CCTV-8 电视剧（720p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv8_1/index.m3u8'],
  ['CCTV-9 纪录（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv9_1/index.m3u8'],
  ['CCTV-10 科教（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv10_1/index.m3u8'],
  ['CCTV-11 戏曲（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv11_1/index.m3u8'],
  ['CCTV-12 社会与法（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv12_1/index.m3u8'],
  ['CCTV-13 新闻（1080p）', 'https://ldncctvwbcdali.v.myalicdn.com/ldncctvwbcd/cdrmldcctv13_1/index.m3u8', 'https://upload.wikimedia.org/wikipedia/commons/0/06/CCTV-13_Logo.svg'],
  ['CCTV-14 少儿（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv14_1/index.m3u8'],
  ['CCTV-15 音乐（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv15_1/index.m3u8'],
  ['CCTV-17 农业农村（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv17_1/index.m3u8'],
  ['CCTV-4K 超高清（1080p）', 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv4k_1/index.m3u8'],
].map(([name, url, logo], i) => ({ id: 'cctv-builtin-' + (i + 1), name, url,
  logo: logo || CCTV_LOGO, group: '华语频道', favorite: false }));
// 湖北荆门新闻综合（2026-12-20 用户要钟祥/荆门台）：荆门广电官方 stream.jmtv.com.cn
// 实测 200、ts 可下、1920x1080（路径虽 sd 实为高清）；钟祥综合 cjyun 源 403 防盗链未加死源。
const LOCAL_BUILTIN = [
  { id: 'jingmen-xwzh', name: '荆门新闻综合（1080p）',
    url: 'https://stream.jmtv.com.cn/xwzh/sd/live.m3u8', logo: '',
    group: '湖北地方', favorite: false },
];
// 日本/韩国频道（2026-12-23 用户要加日韩台，优选 HD 实测能看）：
// 只加官方/授权公开源，2026-12-23 逐条实测 m3u8 200+分片可下+分辨率：
// NHK World-Japan 1080p（nhkworld.jp 官方 smarttv 源）、NHK World Premium 720p、
// Weathernews 720p（官方 Akamai 源）、QVC Japan 1080p（官方 CDN）、
// Shop Channel 720p（shopch.jp 官方）、GSTV 720p、Arirang TV 1080p（韩国国际放送
// 官方 Akamai 源）。KBS News 24 720p 走 KBS 官方接口动态取签名地址（见下）。
// 没加：KBS1/KBS2 官方源地区限制 403、KBS World 官方只有 480p、EBS 只有 400p、
// 日テレNEWS24 官方源连接被断（地区限制）、YTN/연합뉴스TV 只有官方 YouTube 直播。
const JP_FLAG = 'https://flagcdn.com/w160/jp.png';
const KR_FLAG = 'https://flagcdn.com/w160/kr.png';
const JPKR_BUILTIN = [
  { id: 'jp-nhk-world', name: 'NHK World-Japan（1080p）',
    url: 'https://masterpl.hls.nhkworld.jp/hls/w/live/smarttv.m3u8',
    logo: JP_FLAG, group: '日本频道', favorite: false },
  { id: 'jp-nhk-premium', name: 'NHK World Premium（720p）',
    url: 'https://media-tyo.hls.nhkworld.jp/hls/wp/live/master.m3u8',
    logo: JP_FLAG, group: '日本频道', favorite: false },
  { id: 'jp-weathernews', name: 'Weathernews 天气（720p）',
    url: 'https://rch01e-alive-hls.akamaized.net/38fb45b25cdb05a1/out/v1/4e907bfabc684a1dae10df8431a84d21/index.m3u8',
    logo: JP_FLAG, group: '日本频道', favorite: false },
  { id: 'jp-qvc', name: 'QVC Japan（1080p）',
    url: 'https://d1flvb4iqlercm.cloudfront.net/live/live_1080p_2nd.m3u8',
    logo: JP_FLAG, group: '日本频道', favorite: false },
  { id: 'jp-shopch', name: 'Shop Channel（720p）',
    url: 'https://stream3.shopch.jp/HLS/master.m3u8',
    logo: JP_FLAG, group: '日本频道', favorite: false },
  { id: 'jp-gstv', name: 'GSTV（720p）',
    url: 'https://japaneast.av.mk.io/mediakindcdn-mediakind/ca01a143-f823-4432-b670-c22ff9643ce4/index.qfm/manifest(format=m3u8-cmaf)',
    logo: JP_FLAG, group: '日本频道', favorite: false },
  { id: 'kr-arirang', name: 'Arirang TV（1080p）',
    url: 'https://amdlive-ch01-ctnd-com.akamaized.net/arirang_1ch/smil:arirang_1ch.smil/playlist.m3u8',
    logo: KR_FLAG, group: '韩国频道', favorite: false },
];
// KBS 官方接口动态签名地址（约 2 天过期，不能写死）：服务端 10 分钟缓存刷新，
// 取不到就不出这个台，不出死链接。2026-12-23 实测 News24 720p 分片+密钥可下。
let kbsCache = { at: 0, channels: [] };
async function kbsChannels() {
  if (Date.now() - kbsCache.at < 10 * 60 * 1000) return kbsCache.channels;
  const out = [];
  try {
    const r = await fetch('https://mn.kbs.co.kr/api/getNewsLiveStreamUrl?channel=news24',
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
    const j = r.ok ? await r.json().catch(() => null) : null;
    const u = j && j.data && j.data.streamUrl;
    if (u && /^https:\/\//.test(u)) out.push({ id: 'kr-kbs-news24',
      name: 'KBS News 24（720p）', url: u, logo: KR_FLAG,
      group: '韩国频道', favorite: false });
  } catch {}
  kbsCache = { at: Date.now(), channels: out.length ? out : kbsCache.channels };
  return kbsCache.channels;
}
async function mergeCctv(channels) {
  const seen = new Set(channels.flatMap(c => [c.name, c.url]));
  const extra = [...CCTV_BUILTIN, ...LOCAL_BUILTIN, ...JPKR_BUILTIN,
    ...(await kbsChannels().catch(() => []))];
  return [...channels, ...extra.filter(c => !seen.has(c.name) && !seen.has(c.url))];
}
async function tvData(force) {
  // 有令牌缓存 30 秒防抖；没令牌的兜底只缓存 5 秒，避免令牌空窗被放大
  // （令牌为空时外部线路 /tv/proxy 必 401，电视台拉不到流，2026-12-19 IDX 实测）。
  const ttl = tvCache.data && tvCache.data.proxyToken ? 30000 : 5000;
  if (!force && tvCache.data && Date.now() - tvCache.at < ttl) return tvCache.data;
  let data = null, tvCachedToken = '';
  if (SOURCE_BASE && cfg('REFRESH_KEY')) {
    for (let attempt = 0; attempt < 4 && !data; attempt++) {
      try {
        const r = await fetch(SOURCE_BASE + '/api/tv/channels-shared',
          { headers: { 'x-refresh-key': cfg('REFRESH_KEY') }, signal: AbortSignal.timeout(25000) });
        const j = r.ok ? await r.json().catch(() => null) : null;
        if (j && j.ok && Array.isArray(j.channels))
          data = { channels: j.channels, proxyToken: j.proxyToken || '', error: '', syncedAt: Date.now() };
        else tvDiag = { tokenOk: false, err: 'channels-shared HTTP ' + r.status, at: Date.now() };
      } catch (e) { tvDiag = { tokenOk: false, err: String(e.message || e).slice(0, 80), at: Date.now() }; }
      if (!data && attempt < 3) await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); // 主控重启空窗多试一次
    }
  }
  if (data && data.proxyToken) { try { fs.mkdirSync(DATA_DIR0, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR0, 'tv-token-cache.json'), JSON.stringify({ proxyToken: data.proxyToken, at: Date.now() })); } catch {} }
  if (!data) { try { const c = JSON.parse(fs.readFileSync(path.join(DATA_DIR0, 'tv-token-cache.json'), 'utf8')); const exp = Number(String(c.proxyToken || '').split('.')[0]); if (exp > Date.now() + 60000) tvCachedToken = c.proxyToken; } catch {} }
  if (!data && DATABASE_URL) {
    try {
      // 用户定：无限制，不设 LIMIT，全部 FileShare 行都取（字段轻量+5分钟缓存）
    const { rows } = await getPool().query(
        'SELECT id,name,url,logo,group_name,favorite FROM tv_channels ORDER BY favorite DESC, group_name, sort, created_at');
      data = { channels: rows.map(r => ({ id: r.id, name: r.name, url: r.url, logo: r.logo || '',
        group: r.group_name || '未分组', favorite: !!r.favorite })), proxyToken: tvCachedToken,
        error: tvCachedToken ? '' : '源站频道接口没通，先用账本列表；代理令牌没拿到，默认直连，代理可能要先登录旧版电视台。', syncedAt: Date.now() };
    } catch {}
  }
  if (!data) data = { channels: [], proxyToken: '',
    error: '频道没取到：确认源站地址和即时触发密钥已填（/setup），或稍后刷新。', syncedAt: 0 };
  data.channels = await mergeCctv(data.channels);
  if (data && data.proxyToken) tvDiag = { tokenOk: true, err: '', at: Date.now(), src: tvCachedToken && data.proxyToken===tvCachedToken ? 'cache' : 'shared' };
  tvCache = { at: Date.now(), data };
  return data;
}
// 电视台禁本机（用户 2026-12-24 定死）：主站/备用站主机绝不中继/直拉直播流，浏览器直拉所选外部线路 /tv/proxy 或手机直连；中继接口一律红色禁止。
function disguisePage() {
  const LANGS = {"en": {"label": "English", "kicker": "DIGNITY · CARE · SAFETY", "title": "Protect the<br>Vulnerable", "sub": "Children & Elders · Say No to Violence", "lead": "Every child deserves a safe childhood, and every elder a life of dignity. Violence has no place in our homes, schools or streets — kindness is the strength that holds a community together.", "c1t": "Protect Children", "c1": "Guard their innocence, listen to their voices, and keep every child safe from harm, neglect and fear.", "c2t": "Care for Elders", "c2": "Honour those who raised us. Patience, respect and companionship are the least we owe our elders.", "c3t": "Say No to Violence", "c3": "Reject violence in every form. Choose dialogue over anger, and compassion over cruelty.", "quote": "“A society is judged by how it treats its children and its elders.”", "foot": "Guardians of Dignity Initiative", "unK": "UNITED NATIONS · INTERNATIONAL INSTRUMENTS", "unT": "Grounded in United Nations Instruments", "unLead": "Our commitment echoes principles affirmed by the United Nations to protect children, older persons and women from violence and neglect.", "u1s": "Universal Declaration of Human Rights (1948), Article 25", "u1": "Motherhood and childhood are entitled to special care and assistance; all children shall enjoy the same social protection.", "u2s": "Convention on the Rights of the Child (1989), Article 19", "u2": "States shall protect the child from all forms of physical or mental violence, injury, abuse, neglect and exploitation.", "u3s": "United Nations Principles for Older Persons (1991)", "u3": "Older persons should be able to live in dignity and security, free of exploitation and physical or mental abuse.", "u4s": "Declaration on the Elimination of Violence against Women (1993)", "u4": "Violence against women is a violation of human rights; states should condemn it and pursue its elimination.", "unNote": "Summaries of public United Nations instruments, cited for reference."}, "de": {"label": "Deutsch", "kicker": "WÜRDE · FÜRSORGE · SICHERHEIT", "title": "Schützt die<br>Schwächsten", "sub": "Kinder & Ältere · Nein zur Gewalt", "lead": "Jedes Kind verdient eine sichere Kindheit und jeder ältere Mensch ein Leben in Würde. Gewalt hat keinen Platz in unseren Häusern, Schulen oder Straßen.", "c1t": "Kinder schützen", "c1": "Bewahren wir ihre Unschuld, hören wir ihre Stimmen und schützen wir jedes Kind vor Schaden und Angst.", "c2t": "Ältere achten", "c2": "Ehren wir jene, die uns großgezogen haben — mit Geduld, Respekt und Nähe.", "c3t": "Nein zur Gewalt", "c3": "Lehnen wir Gewalt in jeder Form ab. Wählen wir Dialog statt Wut und Mitgefühl statt Grausamkeit.", "quote": "„Eine Gesellschaft wird daran gemessen, wie sie Kinder und Ältere behandelt.“", "foot": "Initiative Würde bewahren", "unK": "VEREINTE NATIONEN · INTERNATIONALE INSTRUMENTE", "unT": "Verankert in Instrumenten der Vereinten Nationen", "unLead": "Unser Anliegen spiegelt Prinzipien der Vereinten Nationen zum Schutz von Kindern, älteren Menschen und Frauen vor Gewalt und Vernachlässigung.", "u1s": "Allgemeine Erklärung der Menschenrechte (1948), Artikel 25", "u1": "Mutterschaft und Kindheit haben Anspruch auf besondere Fürsorge und Unterstützung; alle Kinder genießen denselben sozialen Schutz.", "u2s": "Übereinkommen über die Rechte des Kindes (1989), Artikel 19", "u2": "Die Vertragsstaaten schützen das Kind vor jeder Form körperlicher oder geistiger Gewalt, Verletzung, Misshandlung, Vernachlässigung und Ausbeutung.", "u3s": "Grundsätze der Vereinten Nationen für ältere Menschen (1991)", "u3": "Ältere Menschen sollen in Würde und Sicherheit leben können, frei von Ausbeutung sowie körperlichem oder seelischem Missbrauch.", "u4s": "Erklärung zur Beseitigung der Gewalt gegen Frauen (1993)", "u4": "Gewalt gegen Frauen ist eine Menschenrechtsverletzung; Staaten sollen sie verurteilen und ihre Beseitigung anstreben.", "unNote": "Zusammenfassungen öffentlicher Instrumente der Vereinten Nationen, zur Orientierung zitiert."}, "fr": {"label": "Français", "kicker": "DIGNITÉ · SOIN · SÉCURITÉ", "title": "Protégeons les<br>plus fragiles", "sub": "Enfants & Aînés · Non à la violence", "lead": "Chaque enfant mérite une enfance en sécurité, chaque aîné une vie digne. La violence n'a pas sa place dans nos foyers, nos écoles ni nos rues.", "c1t": "Protéger les enfants", "c1": "Préservons leur innocence, écoutons leurs voix et protégeons chaque enfant du mal et de la peur.", "c2t": "Veiller sur les aînés", "c2": "Honorons ceux qui nous ont élevés : patience, respect et présence leur sont dus.", "c3t": "Non à la violence", "c3": "Refusons la violence sous toutes ses formes. Choisissons le dialogue et la compassion.", "quote": "« On juge une société à la manière dont elle traite ses enfants et ses aînés. »", "foot": "Initiative Dignité pour Tous", "unK": "NATIONS UNIES · INSTRUMENTS INTERNATIONAUX", "unT": "Fondé sur les instruments des Nations Unies", "unLead": "Notre engagement reflète les principes affirmés par les Nations Unies pour protéger les enfants, les personnes âgées et les femmes contre la violence et la négligence.", "u1s": "Déclaration universelle des droits de l'homme (1948), article 25", "u1": "La maternité et l'enfance ont droit à une aide et à une assistance spéciales ; tous les enfants jouissent de la même protection sociale.", "u2s": "Convention relative aux droits de l'enfant (1989), article 19", "u2": "Les États protègent l'enfant contre toute forme de violence physique ou mentale, de blessure, d'abus, de négligence et d'exploitation.", "u3s": "Principes des Nations Unies pour les personnes âgées (1991)", "u3": "Les personnes âgées doivent pouvoir vivre dans la dignité et la sécurité, à l'abri de l'exploitation et des abus physiques ou mentaux.", "u4s": "Déclaration sur l'élimination de la violence à l'égard des femmes (1993)", "u4": "La violence à l'égard des femmes est une violation des droits humains ; les États doivent la condamner et œuvrer à son élimination.", "unNote": "Résumés d'instruments publics des Nations Unies, cités à titre de référence."}, "ru": {"label": "Русский", "kicker": "ДОСТОИНСТВО · ЗАБОТА · БЕЗОПАСНОСТЬ", "title": "Защитим<br>слабых", "sub": "Дети и пожилые · Нет насилию", "lead": "Каждый ребёнок заслуживает безопасного детства, а каждый пожилой человек — достойной жизни. Насилию нет места в наших домах, школах и на улицах.", "c1t": "Защищать детей", "c1": "Берегите их невинность, слушайте их голоса и защищайте каждого ребёнка от вреда и страха.", "c2t": "Заботиться о пожилых", "c2": "Чтите тех, кто нас вырастил: терпение, уважение и внимание — наш долг.", "c3t": "Нет насилию", "c3": "Отвергайте насилие в любой форме. Выбирайте диалог вместо гнева и сострадание вместо жестокости.", "quote": "«Общество судят по тому, как оно относится к детям и пожилым.»", "foot": "Инициатива «Достоинство для всех»", "unK": "ОРГАНИЗАЦИЯ ОБЪЕДИНЁННЫХ НАЦИЙ · МЕЖДУНАРОДНЫЕ ДОКУМЕНТЫ", "unT": "Основано на документах Организации Объединённых Наций", "unLead": "Наша позиция созвучна принципам Организации Объединённых Наций о защите детей, пожилых людей и женщин от насилия и пренебрежения.", "u1s": "Всеобщая декларация прав человека (1948), статья 25", "u1": "Материнство и младенчество дают право на особое попечение и помощь; все дети пользуются одинаковой социальной защитой.", "u2s": "Конвенция о правах ребёнка (1989), статья 19", "u2": "Государства защищают ребёнка от всех форм физического или психологического насилия, оскорбления, злоупотребления, пренебрежения и эксплуатации.", "u3s": "Принципы Организации Объединённых Наций в отношении пожилых людей (1991)", "u3": "Пожилые люди должны иметь возможность жить в достоинстве и безопасности, не подвергаясь эксплуатации и физическому или психологическому насилию.", "u4s": "Декларация об искоренении насилия в отношении женщин (1993)", "u4": "Насилие в отношении женщин является нарушением прав человека; государства должны осуждать его и добиваться его искоренения.", "unNote": "Краткое изложение публичных документов Организации Объединённых Наций, приведённое для справки."}, "it": {"label": "Italiano", "kicker": "DIGNITÀ · CURA · SICUREZZA", "title": "Proteggiamo i<br>più fragili", "sub": "Bambini & Anziani · No alla violenza", "lead": "Ogni bambino merita un'infanzia sicura e ogni anziano una vita dignitosa. La violenza non ha posto nelle nostre case, scuole o strade.", "c1t": "Proteggere i bambini", "c1": "Custodiamo la loro innocenza, ascoltiamo le loro voci e proteggiamo ogni bambino da danni e paura.", "c2t": "Prendersi cura degli anziani", "c2": "Onoriamo chi ci ha cresciuti: pazienza, rispetto e vicinanza sono il minimo che dobbiamo loro.", "c3t": "No alla violenza", "c3": "Rifiutiamo la violenza in ogni forma. Scegliamo il dialogo e la compassione.", "quote": "«Una società si giudica da come tratta i suoi bambini e i suoi anziani.»", "foot": "Iniziativa Dignità per Tutti", "unK": "NAZIONI UNITE · STRUMENTI INTERNAZIONALI", "unT": "Fondato sugli strumenti delle Nazioni Unite", "unLead": "Il nostro impegno rispecchia i principi affermati dalle Nazioni Unite per proteggere bambini, anziani e donne da violenza e abbandono.", "u1s": "Dichiarazione universale dei diritti umani (1948), articolo 25", "u1": "La maternità e l'infanzia hanno diritto a speciali cure e assistenza; tutti i bambini godono della stessa protezione sociale.", "u2s": "Convenzione sui diritti dell'infanzia (1989), articolo 19", "u2": "Gli Stati proteggono il bambino da ogni forma di violenza fisica o mentale, lesione, abuso, abbandono e sfruttamento.", "u3s": "Principi delle Nazioni Unite per le persone anziane (1991)", "u3": "Le persone anziane devono poter vivere con dignità e sicurezza, libere da sfruttamento e abusi fisici o mentali.", "u4s": "Dichiarazione sull'eliminazione della violenza contro le donne (1993)", "u4": "La violenza contro le donne è una violazione dei diritti umani; gli Stati devono condannarla e perseguirne l'eliminazione.", "unNote": "Sintesi di strumenti pubblici delle Nazioni Unite, citati come riferimento."}, "tr": {"label": "Türkçe", "kicker": "ONUR · ŞEFKAT · GÜVENLİK", "title": "Savunmasızları<br>Koruyalım", "sub": "Çocuklar & Yaşlılar · Şiddete Hayır", "lead": "Her çocuk güvenli bir çocukluğu, her yaşlı onurlu bir yaşamı hak eder. Şiddetin evlerimizde, okullarımızda ve sokaklarımızda yeri yoktur.", "c1t": "Çocukları Koruyun", "c1": "Masumiyetlerini koruyun, seslerini dinleyin ve her çocuğu zarardan ve korkudan uzak tutun.", "c2t": "Yaşlılara Sahip Çıkın", "c2": "Bizi büyütenlere saygı gösterin: sabır, hürmet ve yakınlık onlara borcumuzdur.", "c3t": "Şiddete Hayır", "c3": "Şiddetin her türlüsünü reddedin. Öfke yerine diyaloğu, zulüm yerine merhameti seçin.", "quote": "“Bir toplum, çocuklarına ve yaşlılarına nasıl davrandığıyla yargılanır.”", "foot": "Onur İçin El Ele Girişimi", "unK": "BİRLEŞMİŞ MİLLETLER · ULUSLARARASI BELGELER", "unT": "Birleşmiş Milletler Belgelerine Dayanır", "unLead": "Bu duruşumuz, çocukları, yaşlıları ve kadınları şiddet ve ihmalden korumaya yönelik Birleşmiş Milletler ilkelerini yansıtır.", "u1s": "İnsan Hakları Evrensel Bildirgesi (1948), Madde 25", "u1": "Annelik ve çocukluk özel bakım ve yardım görme hakkına sahiptir; bütün çocuklar aynı sosyal korumadan yararlanır.", "u2s": "Çocuk Haklarına Dair Sözleşme (1989), Madde 19", "u2": "Devletler çocuğu her türlü fiziksel veya zihinsel şiddet, yaralama, istismar, ihmal ve sömürüden korur.", "u3s": "Birleşmiş Milletler Yaşlılar İlkeleri (1991)", "u3": "Yaşlılar, sömürüden ve fiziksel ya da zihinsel istismardan uzak, onur ve güvenlik içinde yaşayabilmelidir.", "u4s": "Kadınlara Yönelik Şiddetin Ortadan Kaldırılması Bildirgesi (1993)", "u4": "Kadınlara yönelik şiddet bir insan hakları ihlalidir; devletler bunu kınamalı ve ortadan kaldırılmasını sağlamalıdır.", "unNote": "Kamuya açık Birleşmiş Milletler belgelerinin özetleridir, bilgi amacıyla aktarılmıştır."}, "zh": {"label": "中文", "kicker": "尊严 · 关爱 · 安全", "title": "守护<br>弱者", "sub": "保护儿童 · 关爱老人 · 反对暴力", "lead": "每个孩子都应拥有安全的童年，每位老人都应享有有尊严的晚年。暴力在家庭、校园与街头都没有容身之地，善意才是维系社会的力量。", "c1t": "保护儿童", "c1": "守护他们的天真，倾听他们的声音，让每个孩子远离伤害、忽视与恐惧。", "c2t": "关爱老人", "c2": "敬重养育我们的人。耐心、尊重与陪伴，是我们欠老人的最起码的回报。", "c3t": "反对暴力", "c3": "拒绝一切形式的暴力。以对话代替愤怒，以同情代替残忍。", "quote": "“一个社会如何对待儿童与老人，决定了它的文明高度。”", "foot": "尊严守护倡议", "unK": "联合国 · 国际文书", "unT": "源于联合国文书的共同承诺", "unLead": "我们的倡议呼应联合国保护儿童、老人与妇女免于暴力和忽视的原则。", "u1s": "《世界人权宣言》（1948年）第二十五条", "u1": "母亲和儿童有权享受特别照顾和协助；一切儿童，无论婚生或非婚生，都应享受同样的社会保护。", "u2s": "《儿童权利公约》（1989年）第十九条", "u2": "缔约国应采取一切适当的立法、行政、社会和教育措施，保护儿童免受一切形式的身心摧残、伤害或凌辱、忽视或照料不周、虐待或剥削。", "u3s": "《联合国老年人原则》（1991年）", "u3": "老年人应能有尊严、安全地生活，不受剥削和身心虐待。", "u4s": "《消除对妇女的暴力行为宣言》（1993年）", "u4": "对妇女的暴力行为侵犯人权，各国应予以谴责，并致力于消除一切形式的此类暴力。", "unNote": "以上为联合国公开文书条文要旨摘录，仅供参考。"}};
  const pills = Object.keys(LANGS).map(k =>
    `<button class="pill" data-lang="${k}" onclick="setLang('${k}')">${LANGS[k].label}</button>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Protect Children &amp; Elders — Say No to Violence</title><meta name="robots" content="noindex,nofollow">
<meta name="theme-color" content="#03130c"><meta name="color-scheme" content="dark">
<link rel="preconnect" href="https://images.unsplash.com"><link rel="preload" as="image" fetchpriority="high" href="https://images.unsplash.com/photo-1511895426328-dc8714191300?w=1200&q=70&auto=format&fit=crop">
<style>
*{box-sizing:border-box}
html{background:#03130c;color-scheme:dark;overscroll-behavior-y:none}
body{margin:0;font-family:Georgia,'Times New Roman',serif;color:#f3ead8;min-height:100vh;background:#03130c;overscroll-behavior-y:none;-webkit-tap-highlight-color:transparent}
main{max-width:1120px;margin:0 auto;padding:26px 20px 10px;text-align:center;background:#03130c}
.hero{position:relative;border-radius:26px;overflow:hidden;padding:56px 28px 46px;margin-bottom:8px;background:#06231a;border:1px solid #6b571f}
.hero .heroimg{z-index:0;position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center 38%;background:#06231a}
.hero .herovid{z-index:1;position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center 38%}
.hero .doves{position:absolute!important;inset:0;z-index:6!important;overflow:hidden;pointer-events:none}
.hero .doves i{position:absolute;left:0;display:block;will-change:transform;animation:fly 9s linear infinite!important;opacity:1;filter:drop-shadow(0 3px 8px rgba(0,0,0,.55))}
.hero .doves i:nth-child(1){top:7%;animation-delay:-1s!important}
.hero .doves i:nth-child(2){top:16%;animation-delay:-4s!important}
.hero .doves i:nth-child(3){top:3%;animation-delay:-7s!important}
.hero .doves svg{display:block;width:88px;height:55px;animation:bob .9s ease-in-out infinite alternate!important}
.hero .doves i:nth-child(2) svg{width:64px;height:40px}
.hero .doves i:nth-child(3) svg{width:50px;height:31px}
.hero .doves .wing{transform-origin:32px 21px;animation:flap .45s ease-in-out infinite alternate!important}
@keyframes fly{0%{transform:translateX(-110px)}100%{transform:translateX(calc(100vw + 40px))}}
@keyframes bob{from{margin-top:0}to{margin-top:-12px}}
@keyframes flap{from{transform:rotate(-16deg)}to{transform:rotate(20deg)}}
.hero::before{content:'';position:absolute;inset:0;z-index:2;background:rgba(3,19,12,.42)}
.hero>*{position:relative;z-index:3}
.card .ph{height:190px;margin:-26px -24px 20px;background:#0a3527;position:relative;overflow:hidden}
.card .ph img{width:100%;height:100%;display:block;object-fit:cover;background:#0a3527}
.card{overflow:hidden}
.pills{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:44px}
.pill{font-family:inherit;font-size:13px;letter-spacing:.04em;color:#e8dcc0;background:#0a2e21;
border:1px solid #6b571f;border-radius:999px;padding:7px 16px;cursor:pointer}
.pill.on{background:#d9b45c;color:#231a05;border-color:transparent;font-weight:bold}
.kicker{letter-spacing:.55em;font-size:12px;color:#cdb271;text-indent:.55em}
.dove{font-size:44px;margin:18px 0 2px}
h1{font-size:clamp(44px,9vw,84px);line-height:1.08;margin:8px 0 14px;font-weight:600;color:#e6c56a}
.rule{display:flex;align-items:center;gap:16px;max-width:560px;margin:20px auto}.rule i{flex:1;height:1px;background:#6b571f}
.rule b{color:#d9b45c;font-size:12px}
.sub{font-size:clamp(17px,3.4vw,23px);letter-spacing:.28em;text-indent:.28em;color:#f0e4c8}
.lead{max-width:760px;margin:26px auto 8px;line-height:1.95;font-size:16px;color:#e8dcc0}
.dots{display:flex;gap:16px;justify-content:center;margin:26px 0 6px}.dots i{width:11px;height:11px;border-radius:50%;display:block}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:18px;margin:30px 0;text-align:left}
.card{background:#07271b;border:1px solid #54451c;
border-radius:18px;padding:26px 24px}
.card .no{font-size:12px;letter-spacing:.35em;color:#cdb271}.card .ic{font-size:30px;margin:14px 0 10px}
.card h2{margin:0 0 10px;font-size:21px;color:#f5e9cd;font-weight:600}
.card p{margin:0;line-height:1.85;font-size:14.5px;color:#ddd0b2}
.quote{font-size:clamp(19px,3.6vw,26px);line-height:1.7;color:#f5e9cd;margin:38px auto 6px;max-width:820px}
.qk{letter-spacing:.5em;text-indent:.5em;font-size:11px;color:#cdb271;margin-bottom:30px}
.wave{display:block;width:100%;height:70px;margin-top:10px;background:#06231a}
footer{font-size:14px;color:#cbbd9c;padding:6px 24px 96px;text-align:center;background:#04180f}
footer a{color:#e8dcc0;text-decoration:underline;text-underline-offset:3px}
.un{margin:46px auto 8px;max-width:980px;text-align:left;background:#07271b;border:1px solid #6b571f;border-radius:22px;padding:38px 34px}
.un .kicker{text-align:center}.un h2{text-align:center;font-size:clamp(24px,4.5vw,34px);margin:14px 0 10px;color:#f5e9cd;font-weight:600}
.un .unlead{text-align:center;max-width:760px;margin:0 auto 26px;line-height:1.9;font-size:15px;color:#e0d3b4}
.ungrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
.uncard{background:#04180f;border:1px solid #54451c;border-left:3px solid #d9b45c;border-radius:14px;padding:20px 22px}
.uncard .src{font-size:12.5px;letter-spacing:.06em;color:#e6c56a;margin-bottom:10px;line-height:1.6}
.uncard p{margin:0;line-height:1.9;font-size:14.5px;color:#e8dcc0}
.un .unnote{text-align:center;font-size:12px;color:#9a8f74;margin:24px 0 0;letter-spacing:.04em}
.unemblem{display:flex;justify-content:center;margin-bottom:16px}
.unemblem svg{width:132px;height:96px}
.uncard .uic{width:34px;height:34px;margin-bottom:12px;color:#e6c56a}
.uncard .uic svg{width:100%;height:100%}
.soundbtn{position:fixed;left:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:50;background:rgba(8,26,56,.72);color:#eaf2ff;border:1px solid rgba(125,211,252,.6);font-weight:700;padding:11px 18px;border-radius:999px;cursor:pointer}
.members-entry{position:fixed;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:50;
display:inline-flex;align-items:center;gap:6px;padding:12px 20px;border-radius:999px;
background:#d9b45c;color:#231a05;
font-size:15px;font-weight:700;letter-spacing:.06em;text-decoration:none;
border:1px solid #f7e7b8}
</style></head><body><main>
<nav class="pills">${pills}</nav>
<section class="hero"><img class="heroimg" src="https://images.unsplash.com/photo-1511895426328-dc8714191300?w=1200&q=70&auto=format&fit=crop" width="1200" height="800" decoding="async" fetchpriority="high" alt=""><video class="herovid" autoplay muted loop playsinline preload="auto" onerror="this.remove()" src="https://videos.pexels.com/video-files/8817060/8817060-hd_1280_720_25fps.mp4"></video><div class="doves" aria-hidden="true"><i><svg width="58" height="38" viewBox="0 0 64 40" aria-hidden="true"><path d="M3 25 L17 20 L15 29 Z" fill="#f7f3e8"/><ellipse cx="34" cy="23" rx="16" ry="7" transform="rotate(-8 34 23)" fill="#ffffff"/><circle cx="49" cy="17" r="5" fill="#ffffff"/><path d="M53 16 L61 18 L53 20 Z" fill="#d9a441"/><path class="wing" d="M31 21 Q23 3 7 1 Q17 13 24 23 Q28 25 31 21Z" fill="#ffffff" opacity=".94"/><circle cx="50.5" cy="16" r="1" fill="#234"/></svg></i><i><svg width="58" height="38" viewBox="0 0 64 40" aria-hidden="true"><path d="M3 25 L17 20 L15 29 Z" fill="#f7f3e8"/><ellipse cx="34" cy="23" rx="16" ry="7" transform="rotate(-8 34 23)" fill="#ffffff"/><circle cx="49" cy="17" r="5" fill="#ffffff"/><path d="M53 16 L61 18 L53 20 Z" fill="#d9a441"/><path class="wing" d="M31 21 Q23 3 7 1 Q17 13 24 23 Q28 25 31 21Z" fill="#ffffff" opacity=".94"/><circle cx="50.5" cy="16" r="1" fill="#234"/></svg></i><i><svg width="58" height="38" viewBox="0 0 64 40" aria-hidden="true"><path d="M3 25 L17 20 L15 29 Z" fill="#f7f3e8"/><ellipse cx="34" cy="23" rx="16" ry="7" transform="rotate(-8 34 23)" fill="#ffffff"/><circle cx="49" cy="17" r="5" fill="#ffffff"/><path d="M53 16 L61 18 L53 20 Z" fill="#d9a441"/><path class="wing" d="M31 21 Q23 3 7 1 Q17 13 24 23 Q28 25 31 21Z" fill="#ffffff" opacity=".94"/><circle cx="50.5" cy="16" r="1" fill="#234"/></svg></i></div><div class="kicker" data-i="kicker"></div><div class="dove">🕊️</div>
<h1 data-i="title"></h1>
<div class="rule"><i></i><b>◆</b><i></i></div>
<div class="sub" data-i="sub"></div>
<p class="lead" data-i="lead"></p>
<div class="dots"><i style="background:#ff4d4d;color:#ff4d4d"></i><i style="background:#ff9f2e;color:#ff9f2e"></i><i style="background:#2ee66b;color:#2ee66b"></i><i style="background:#b45cff;color:#b45cff"></i></div></section>
<section class="cards">
<div class="card portrait"><div class="ph"><img src="data:image/jpeg;base64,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" width="720" height="960" loading="eager" decoding="async" alt="A child who deserves a safe childhood"></div><div class="no">01</div><h2 data-i="c1t"></h2><p data-i="c1"></p></div>
<div class="card"><div class="ph"><img src="https://images.unsplash.com/photo-1566616213894-2d4e1baee5d8?w=640&q=75&auto=format&fit=crop" width="640" height="420" loading="eager" decoding="async" alt=""></div><div class="no">02</div><h2 data-i="c2t"></h2><p data-i="c2"></p></div>
<div class="card"><div class="ph"><img src="https://images.unsplash.com/photo-1543342384-1f1350e27861?w=640&q=75&auto=format&fit=crop" width="640" height="420" loading="eager" decoding="async" alt=""></div><div class="no">03</div><h2 data-i="c3t"></h2><p data-i="c3"></p></div>
</section>
<div class="rule"><i></i><b>◆</b><i></i></div>
<p class="quote" data-i="quote"></p><div class="qk">DIGNITY · CARE · SAFETY</div>
<section class="un"><div class="unemblem"><svg viewBox="0 0 220 160" fill="none" stroke="#d9b45c" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
<circle cx="110" cy="78" r="46"/><ellipse cx="110" cy="78" rx="46" ry="17"/><ellipse cx="110" cy="78" rx="17" ry="46"/><line x1="64" y1="78" x2="156" y2="78"/><line x1="110" y1="32" x2="110" y2="124"/>
<path d="M52 132 C30 116 20 88 26 52"/><path d="M168 132 C190 116 200 88 194 52"/>
<g fill="#d9b45c" stroke="none">
<ellipse cx="30" cy="62" rx="10" ry="4.5" transform="rotate(-48 30 62)"/><ellipse cx="26" cy="82" rx="10" ry="4.5" transform="rotate(-24 26 82)"/><ellipse cx="30" cy="103" rx="10" ry="4.5" transform="rotate(4 30 103)"/><ellipse cx="40" cy="121" rx="10" ry="4.5" transform="rotate(30 40 121)"/>
<ellipse cx="190" cy="62" rx="10" ry="4.5" transform="rotate(48 190 62)"/><ellipse cx="194" cy="82" rx="10" ry="4.5" transform="rotate(24 194 82)"/><ellipse cx="190" cy="103" rx="10" ry="4.5" transform="rotate(-4 190 103)"/><ellipse cx="180" cy="121" rx="10" ry="4.5" transform="rotate(-30 180 121)"/>
</g>
<path d="M96 22 C104 12 118 12 124 20 C118 20 116 24 118 28 C110 30 100 28 96 22Z" fill="#f3ead8" stroke="none"/>
<circle cx="121" cy="19" r="1.8" fill="#06231a" stroke="none"/>
<path d="M124 20 L132 17 L125 24Z" fill="#e6c56a" stroke="none"/>
</svg></div><div class="kicker" data-i="unK"></div><h2 data-i="unT"></h2><p class="unlead" data-i="unLead"></p>
<div class="ungrid">
<div class="uncard"><div class="uic"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="24" cy="15" r="6"/><path d="M10 40 C12 30 36 30 38 40"/><path d="M24 27 C20 24 16 26 17 30 C18 33 22 34 24 31 C26 34 30 33 31 30 C32 26 28 24 24 27Z"/></svg></div><div class="src" data-i="u1s"></div><p data-i="u1"></p></div>
<div class="uncard"><div class="uic"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M24 5 L40 11 V23 C40 34 33 41 24 44 C15 41 8 34 8 23 V11Z"/><path d="M16 24 L22 30 L33 18"/></svg></div><div class="src" data-i="u2s"></div><p data-i="u2"></p></div>
<div class="uncard"><div class="uic"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="24" cy="13" r="5"/><path d="M24 19 V34"/><path d="M13 27 C17 32 31 32 35 27"/><path d="M15 43 C18 38 30 38 33 43"/></svg></div><div class="src" data-i="u3s"></div><p data-i="u3"></p></div>
<div class="uncard"><div class="uic"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10 30 C16 16 28 10 40 12 C34 16 33 20 35 24 C27 27 17 28 10 30Z"/><path d="M10 30 L6 40 L16 35"/><circle cx="35" cy="15" r="1.6" fill="currentColor"/></svg></div><div class="src" data-i="u4s"></div><p data-i="u4"></p></div>
</div><p class="unnote" data-i="unNote"></p></section>

</main>
<svg class="wave" viewBox="0 0 1440 90" preserveAspectRatio="none"><path d="M0,55 C240,95 480,15 720,50 C960,85 1200,20 1440,55 L1440,90 L0,90 Z" fill="#04180f"/></svg>
<footer><span data-i="foot"></span> · <a href="/login?next=/">Members</a></footer>
<button class="soundbtn" id="soundBtn" type="button">🔇 Sound</button><script>// Ambient sound: synthesized in-browser (soft water pad + gentle chimes), no audio file, no copyright.
// Autoplay policy: video stays muted-autoplay; sound starts only on user tap.
(function(){var ctx=null,on=false,nodes=[];
function start(){ctx=new (window.AudioContext||window.webkitAudioContext)();
var master=ctx.createGain();master.gain.value=0.0;master.connect(ctx.destination);
master.gain.linearRampToValueAtTime(0.35,ctx.currentTime+1.2);
// soft pad chord (C major add9) very low
[130.81,196.0,261.63,329.63,493.88].forEach(function(f,i){var o=ctx.createOscillator(),g=ctx.createGain();o.type='sine';o.frequency.value=f;g.gain.value=0.028/(i+1);var lfo=ctx.createOscillator(),lg=ctx.createGain();lfo.frequency.value=0.07+i*0.03;lg.gain.value=0.012;lfo.connect(lg);lg.connect(g.gain);o.connect(g);g.connect(master);o.start();lfo.start();nodes.push(o,lfo)});
// filtered noise = flowing water
var len=ctx.sampleRate*2,buf=ctx.createBuffer(1,len,ctx.sampleRate),d=buf.getChannelData(0),last=0;
for(var i=0;i<len;i++){var w=Math.random()*2-1;last=(last+0.02*w)/1.02;d[i]=last*3.2}
var src=ctx.createBufferSource();src.buffer=buf;src.loop=true;
var filt=ctx.createBiquadFilter();filt.type='lowpass';filt.frequency.value=520;
var ng=ctx.createGain();ng.gain.value=0.16;
var nlfo=ctx.createOscillator(),nlg=ctx.createGain();nlfo.frequency.value=0.13;nlg.gain.value=0.05;nlfo.connect(nlg);nlg.connect(ng.gain);
src.connect(filt);filt.connect(ng);ng.connect(master);src.start();nlfo.start();nodes.push(src,nlfo);
nodes.push(master);on=true}
function stop(){if(ctx){ctx.close();ctx=null}nodes=[];on=false}
var btn=document.getElementById('soundBtn');
btn.onclick=function(){if(on){stop();btn.textContent='🔇 Sound'}else{start();btn.textContent='🔊 Sound on'}};
})();
</script><a class="members-entry" href="/login?next=/" rel="nofollow">Members →</a>
<script>
var LANGS=${JSON.stringify(LANGS)};
function setLang(k){var d=LANGS[k]||LANGS.en;document.documentElement.lang=k;
document.querySelectorAll('[data-i]').forEach(function(el){el.innerHTML=d[el.getAttribute('data-i')]||'';});
document.querySelectorAll('.pill').forEach(function(b){b.classList.toggle('on',b.getAttribute('data-lang')===k);});
try{localStorage.setItem('dg-lang',k);}catch(e){}}
var init='en';try{init=localStorage.getItem('dg-lang')||((navigator.language||'en').slice(0,2));}catch(e){}
setLang(LANGS[init]?init:'en');
</script></body></html>`;
}
function setupPage() {
  const has = k => fileCfg[k] || process.env[k] ? '（已填，留空不改）' : '';
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${BRAND} 设置</title><style>body{margin:0;font-family:system-ui;background:linear-gradient(160deg,#0a1a3a,#123a7a);color:#eaf2ff;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
.card{background:rgba(10,25,55,.85);border:1px solid rgba(140,180,255,.35);border-radius:16px;padding:26px;max-width:520px;width:100%}
label{display:block;margin:14px 0 6px;font-size:14px;color:#bcd4ff}input,textarea{width:100%;box-sizing:border-box;padding:11px;border-radius:10px;border:1px solid rgba(140,180,255,.4);background:#081630;color:#fff}
button{margin-top:20px;width:100%;padding:13px;border:0;border-radius:10px;background:#2f7bff;color:#fff;font-size:16px}.err{color:#ffb3b3;min-height:20px}</style></head>
<body><div class="card"><h2>🎬 ${BRAND} 设置</h2><p>填一次存持久卷，保存后自动重启生效。</p>
<label>站点密码 ${has('SITE_PASSWORD')}</label><input id="SITE_PASSWORD" type="password" autocomplete="new-password">
<label>账本 DATABASE_URL 直连串（Aiven） ${has('DATABASE_URL')}</label><textarea id="DATABASE_URL" rows="3"></textarea>
<label>源站地址 SOURCE_BASE ${has('SOURCE_BASE')}</label><input id="SOURCE_BASE" placeholder="https://你的源站域名">
<label>TMDB API Key (v3 auth) ${has('TMDB_API_KEY')}</label><input id="TMDB_API_KEY" type="password">
<label>即时触发密钥 REFRESH_KEY（与源站 /setup 里的一致） ${has('REFRESH_KEY')}</label><input id="REFRESH_KEY" type="password">
<label>播放线路 PLAY_LINES（JSON 数组，可留空） ${has('PLAY_LINES')}</label><textarea id="PLAY_LINES" rows="3" placeholder='[{"name":"外部线路","base":"https://..."}]'></textarea>
<p class="err" id="err"></p><button onclick="save()">保存并重启</button></div>
<script>async function save(){var b={};['SITE_PASSWORD','DATABASE_URL','SOURCE_BASE','TMDB_API_KEY','PLAY_LINES','REFRESH_KEY'].forEach(function(k){b[k]=document.getElementById(k).value;});
var r=await fetch('/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});var j=await r.json();
if(j.ok){document.getElementById('err').textContent='已保存，正在重启，几秒后自动去登录…';setTimeout(function(){location.href='/login';},6000);}
else document.getElementById('err').textContent=j.error||'保存失败';}</script></body></html>`;
}
// ---------- HTTP ----------
const gzCache = new Map(); // 压缩结果缓存：大 JS/页面不再每次请求同步 gzip 卡住单线程（2026-12-19 首屏优化）
function send(req, res, status, type, body, extra) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const headers = Object.assign({ 'Content-Type': type }, extra || {});
  if (status === 200 && buf.length > 1024 && /text|javascript|json/.test(type)) {
    const etag = '"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '"';
    headers.ETag = etag; headers.Vary = 'Accept-Encoding';
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  }
  if (buf.length > 1024 && /gzip/.test(req.headers['accept-encoding'] || '') && /text|javascript|json/.test(type)) {
    const key = headers.ETag || String(buf.length);
    let gz = gzCache.get(key);
    if (!gz) { gz = zlib.gzipSync(buf, { level: 6 }); if (gzCache.size > 40) gzCache.clear(); gzCache.set(key, gz); }
    headers['Content-Encoding'] = 'gzip'; headers['Content-Length'] = gz.length;
    res.writeHead(status, headers); return res.end(gz);
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers); res.end(buf);
}
const vendorCache = {}; // vendor 文件启动后常驻内存，不再每请求读盘
function readBodyBig(req, max = 8 * 1024 * 1024) {
  return new Promise(resolve => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', () => resolve(''));
  });
}
function readBody(req) {
  return new Promise(resolve => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 65536) req.destroy(); });
    req.on('end', () => resolve(s)); req.on('error', () => resolve(''));
  });
}
const safeNext = n => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//')) ? n : '/';
const VENDOR = {
  '/vendor/video.min.js': ['node_modules/video.js/dist/video.min.js', 'text/javascript; charset=utf-8'],
  '/vendor/video-js.min.css': ['node_modules/video.js/dist/video-js.min.css', 'text/css; charset=utf-8'],
  // hevc.js 软解（MIT，见 hevcjs-LICENSE.txt）：解码错才懒加载，正常播放零加载。
  // 资产放 src/vendor 随热更新/ docker cp src 一起走；wasm 二进制以 .b64 文本
  // 存仓（GitHub snapshot 只收 UTF-8），出站时解码为 application/wasm。
  '/vendor/hevc/hevc-soft.js': ['src/vendor/hevc/hevc-soft.js', 'text/javascript; charset=utf-8'],
  '/vendor/hevc/hevc-core.iife.js': ['src/vendor/hevc/hevc-core.iife.js', 'text/javascript; charset=utf-8'],
  '/vendor/hevc/hevc-decode.js': ['src/vendor/hevc/hevc-decode.js', 'text/javascript; charset=utf-8'],
  '/vendor/hevc/transcode-worker.js': ['src/vendor/hevc/transcode-worker.js', 'text/javascript; charset=utf-8'],
  '/vendor/hevc/hevc-decode.wasm': ['src/vendor/hevc/hevc-decode.wasm.b64', 'application/wasm', 'base64'],
  '/vendor/hevc/hevcjs-LICENSE.txt': ['src/vendor/hevc/hevcjs-LICENSE.txt', 'text/plain; charset=utf-8'],
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/ping' || p === '/healthz') {
      return send(req, res, 200, 'application/json', JSON.stringify({
        ok: true, db: !!DATABASE_URL, dbHost: DB_HOST_KIND, dbRows: dbDiag.rows, dbErr: dbDiag.errKind || null, dbAt: dbDiag.at,
        source: !!SOURCE_BASE, lines: playLines().length, linesShared: normalizeLines(sharedLines).filter(x => !isLocalPlayLine(x)).length, demo: DEMO_DATA, standby: STANDBY_FILM, refreshConfigured: !!cfg('REFRESH_KEY'),
        tmdb: tmdb.enabled, tmdbErr: tmdb.lastError || autoState.tmdbErr || null, scanned: Object.keys(autoState.entries).length,
        matched: Object.values(autoState.entries).filter(e => e && e.matched).length, lastScanAt: autoState.lastScanAt || 0,
        tvTokenOk: tvDiag.tokenOk, tvErr: tvDiag.err || null, tvSrc: tvDiag.src || null, posterShards: posterShards.size, posterShardQueue: posterShardQueue.length, posterShardErr: posterShardErr || null,
        posterShardWanted: (() => { const want = new Set(); for (const e of Object.values(autoState.entries)) { if (!e || !e.matched || !e.meta) continue; if (e.meta.posterPath) { want.add('w500' + e.meta.posterPath); want.add('w780' + e.meta.posterPath); } if (e.meta.backdropPath) want.add('w1280' + e.meta.backdropPath); } return want.size; })(),
      }), { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    }
    if (p === '/api/refresh' && req.method === 'POST') {
      const want = cfg('REFRESH_KEY');
      const got = String(req.headers['x-refresh-key'] || '');
      if (!want || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))
        return send(req, res, 401, 'application/json', JSON.stringify({ ok: false, error: 'unauthorized' }));
      cache.at = 0;
      if (STANDBY_FILM) return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, standby: true }));
      const { rows } = await listRows();
      const stats = await runScan(rows); // 立即采集识别匹配，不等定时扫描
      return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, scanned: Object.keys(autoState.entries).length, stats: stats || null, lastScanAt: autoState.lastScanAt || 0 }));
    }
    if (p === '/api/hot-reload' && req.method === 'POST') {
      // 在线热更新（用户 2026-12-19：改 bug 不要重启实例）：只从固定 GitHub 仓库拉代码，
      // 解包覆盖 /tmp/app 后 exit 42，启动脚本原地拉起新版（几秒，实例不重启）。
      // 无参数、无任意 URL，拉不到/解包失败保持旧版继续跑。
      try {
        const r = await fetch('https://codeload.github.com/oeeesap/tg-file-share-prisma/tar.gz/refs/heads/main',
          { signal: AbortSignal.timeout(60000) });
        if (!r.ok) throw new Error('github ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        fs.writeFileSync('/tmp/hot.tgz', buf);
        const { execFileSync } = require('child_process');
        execFileSync('tar', ['-xzf', '/tmp/hot.tgz', '-C', '/tmp',
          'tg-file-share-prisma-main/movie-site'], { timeout: 30000 });
        execFileSync('cp', ['-r', '/tmp/tg-file-share-prisma-main/movie-site/src',
          '/tmp/tg-file-share-prisma-main/movie-site/scripts',
          '/tmp/tg-file-share-prisma-main/movie-site/package.json', '/tmp/app/'], { timeout: 30000 });
        send(req, res, 200, 'application/json', JSON.stringify({ ok: true, reloading: true }));
        setTimeout(() => process.exit(42), 300);
        return;
      } catch (e) {
        return send(req, res, 500, 'application/json', JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 120) }));
      }
    }
    if (VENDOR[p]) {
      const f = path.join(__dirname, '..', VENDOR[p][0]);
      if (!vendorCache[p]) {
        if (!fs.existsSync(f)) return send(req, res, 404, 'text/plain', 'vendor missing');
        vendorCache[p] = VENDOR[p][2] === 'base64'
          ? Buffer.from(fs.readFileSync(f, 'utf8'), 'base64') : fs.readFileSync(f);
      }
      return send(req, res, 200, VENDOR[p][1], vendorCache[p], { 'Cache-Control': 'public, max-age=604800, immutable' });
    }
    if (p === '/setup' && req.method === 'GET') {
      const configured = !!(SITE_PASSWORD && DATABASE_URL);
      if (configured && !isAuthed(req)) { res.writeHead(302, { Location: '/login?next=/setup' }); return res.end(); }
      return send(req, res, 200, 'text/html; charset=utf-8', setupPage());
    }
    if (p === '/setup' && req.method === 'POST') {
      const configured = !!(SITE_PASSWORD && DATABASE_URL);
      if (configured && !isAuthed(req)) return send(req, res, 401, 'application/json', JSON.stringify({ ok: false, error: '先登录再改配置' }));
      const j = JSON.parse(await readBody(req) || '{}');
      const next = Object.assign({}, fileCfg);
      for (const k of ['SITE_PASSWORD','DATABASE_URL','SOURCE_BASE','PLAY_LINES','TMDB_API_KEY','REFRESH_KEY']) {
        if (typeof j[k] === 'string' && j[k].trim()) next[k] = j[k].trim();
      }
      if (!next.SITE_PASSWORD || !next.DATABASE_URL) return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '站点密码和 DATABASE_URL 必填' }));
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'movie-site-config.json'), JSON.stringify(next), { mode: 0o600 });
      send(req, res, 200, 'application/json', JSON.stringify({ ok: true, restart: true }));
      setTimeout(() => process.exit(42), 300); // 启动脚本原地重启生效
      return;
    }
    if (p === '/login' && req.method === 'GET') {
      if (isAuthed(req)) { res.writeHead(302, { Location: safeNext(url.searchParams.get('next')) }); return res.end(); }
      const err = SITE_PASSWORD ? '' : '还没设置站点密码。先打开 /setup 填配置。';
      return send(req, res, 200, 'text/html; charset=utf-8', loginPage(safeNext(url.searchParams.get('next')), err));
    }
    if (p === '/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || '';
      if (!SITE_PASSWORD) return send(req, res, 503, 'application/json', JSON.stringify({ ok: false, error: '站点未设置密码' }));
      if (loginLocked(ip)) return send(req, res, 429, 'application/json', JSON.stringify({ ok: false, error: '错太多次，10 分钟后再试' }));
      const j = JSON.parse(await readBody(req) || '{}');
      const a = Buffer.from(String(j.password || '')), b = Buffer.from(SITE_PASSWORD);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        loginFails.delete(ip);
        return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, next: safeNext(j.next) }),
          { 'Set-Cookie': sessionCookie() });
      }
      loginFail(ip);
      return send(req, res, 401, 'application/json', JSON.stringify({ ok: false, error: '密码不对' }));
    }
    if (p === '/logout') {
      res.writeHead(302, { Location: '/login', 'Set-Cookie': 'ms_session=; HttpOnly; Path=/; Max-Age=0' });
      return res.end();
    }
    // 以下全部要登录：海报墙/封面/播放页不公开
    if (STANDBY_FILM && p === '/' && !isAuthed(req))
      return send(req, res, 200, 'text/html; charset=utf-8', disguisePage());
    if (!isAuthed(req)) {
      res.writeHead(302, { Location: '/login?next=' + encodeURIComponent(p + url.search) });
      return res.end();
    }
    if (p === '/tv') {
      const tv = await tvData().catch(() => ({ channels: [], proxyToken: '', error: '频道读取失败，稍后刷新。' }));
      return send(req, res, 200, 'text/html; charset=utf-8',
        tvPage({ brand: BRAND, channels: tv.channels, proxyToken: tv.proxyToken, lines: playLines(), logo: LOGO, error: tv.error, syncedAt: tv.syncedAt || 0, standby: STANDBY_FILM }),
        { 'Cache-Control': 'private, no-store, max-age=0, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
    }
    if (p === '/api/tv/channels') {
      const tv = await tvData(url.searchParams.get('force')==='1').catch(() => ({ channels: [], proxyToken: '', error: '频道读取失败', syncedAt: 0 }));
      return send(req, res, 200, 'application/json',
        JSON.stringify({ ok: !tv.error, channels: tv.channels, proxyToken: tv.proxyToken, error: tv.error, syncedAt: tv.syncedAt || 0 }),
        { 'Cache-Control': 'private, no-store' });
    }
    if (p === '/api/tv/favorite' && req.method === 'POST') {
      const j = JSON.parse(await readBody(req) || '{}');
      if (!j.id) return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '缺频道 id' }));
      // 内置 CCTV 直拉台不在源站账本，收藏本地生效即可，不走源站同步
      if (String(j.id).startsWith('cctv-builtin-'))
        return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, favorite: !!j.favorite }));
      try {
        const r = await fetch(SOURCE_BASE + '/api/tv/channels-shared/' + encodeURIComponent(j.id) + '/favorite',
          { method: 'POST', headers: { 'x-refresh-key': cfg('REFRESH_KEY'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ favorite: !!j.favorite }), signal: AbortSignal.timeout(8000) });
        const out = await r.json().catch(() => ({}));
        if (!r.ok || !out.ok) throw new Error(out.error || ('源站 HTTP ' + r.status));
        tvCache = { at: 0, data: null }; // 写回后下一次拉取必是最新
        return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, favorite: !!out.favorite }));
      } catch (e) {
        return send(req, res, 502, 'application/json', JSON.stringify({ ok: false, error: '收藏同步失败：' + String(e.message || e).slice(0, 100) }));
      }
    }
    if (p === '/api/tv/estimate' && req.method === 'POST') {
      // 电视估算心跳转发主控（2027-01-02）：只转小数字，流不经本站/主控
      const j = JSON.parse(await readBody(req) || '{}');
      if (!SOURCE_BASE) return send(req, res, 502, 'application/json', JSON.stringify({ ok: false }));
      try {
        const r = await fetch(SOURCE_BASE + '/api/tv/estimate-shared',
          { method: 'POST', headers: { 'x-refresh-key': cfg('REFRESH_KEY'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: j.sessionId, seq: j.seq, deltaSec: j.deltaSec,
              height: j.height, quality: String(j.quality || '').slice(0, 100),
              channelId: String(j.channelId || '').slice(0, 64) }),
            signal: AbortSignal.timeout(8000) });
        const out = await r.json().catch(() => ({}));
        return send(req, res, r.ok ? 200 : 502, 'application/json',
          JSON.stringify({ ok: !!out.ok, accepted: !!out.accepted }), { 'Cache-Control': 'private, no-store' });
      } catch (e) {
        return send(req, res, 502, 'application/json', JSON.stringify({ ok: false }));
      }
    }
    if (p === '/api/line-traffic') {
      try {
        const r = await fetch(SOURCE_BASE + '/api/line-traffic', { signal: AbortSignal.timeout(8000) });
        const j = await r.json().catch(() => null);
        return send(req, res, r.ok && j ? 200 : 502, 'application/json',
          JSON.stringify(j || { ok: false }), { 'Cache-Control': 'private, no-store' });
      } catch (e) {
        return send(req, res, 502, 'application/json', JSON.stringify({ ok: false }), { 'Cache-Control': 'private, no-store' });
      }
    }
    if (p.startsWith('/api/variants/')) {
      // 兼容版转码状态（播放页轮询用）：服务端代查源站，避开跨域；源站收到查询会优先排队转码
      const code = decodeURIComponent(p.slice('/api/variants/'.length));
      if (!/^[A-Za-z0-9_-]+$/.test(code) || !SOURCE_BASE)
        return send(req, res, 404, 'application/json', JSON.stringify({ ok: false, error: 'not found' }));
      try {
        const r = await fetch(SOURCE_BASE + '/api/variants/' + encodeURIComponent(code),
          { signal: AbortSignal.timeout(8000) });
        const j = await r.json().catch(() => null);
        return send(req, res, r.ok && j ? 200 : 502, 'application/json',
          JSON.stringify(j || { ok: false, error: '源站 HTTP ' + r.status }), { 'Cache-Control': 'private, no-store' });
      } catch (e) {
        return send(req, res, 502, 'application/json',
          JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 100) }), { 'Cache-Control': 'private, no-store' });
      }
    }
    if (p === '/api/line-geo') {
      const lines = await lineGeoInfo().catch(() => []);
      return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, lines }), { 'Cache-Control': 'private, no-store' });
    }
    if (p === '/api/tv/relay') return send(req, res, 403, 'application/json', JSON.stringify({ ok: false, error: '⛔ 禁止主机播放，只接外部线路' }));
    if (p === '/api/line-probe') {
      // 线路真实路径探活（2026-12-19 IDX误判）：外部线/ping不带CORS头，浏览器cors测速会被拦下
      // 误判失效（旧版no-cors才稳）；改服务端探活看状态码，503网关页与真通能分辨。只探已配置线路+白名单路径。
      const name = url.searchParams.get('name') || '';
      const line = playLines().find(l => l.name === name);
      if (!line) return send(req, res, 404, 'application/json', JSON.stringify({ ok: false, error: '未知线路' }));
      const pathParam = url.searchParams.get('path') || '/ping';
      let probePath = '', range = false;
      if (pathParam === '/ping') probePath = '/ping';
      else if (/^\/p\/[A-Za-z0-9_-]+(\?q=[A-Za-z0-9_-]+)?$/.test(pathParam)) { probePath = pathParam; range = true; }
      else if (pathParam.startsWith('/tv/proxy?')) {
        const inner = new URLSearchParams(pathParam.slice('/tv/proxy?'.length));
        const u = inner.get('u') || '', t = inner.get('t') || '';
        if (!/^https?:\/\//.test(u) || !/^[A-Za-z0-9._-]+$/.test(t))
          return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '探活路径不合法' }));
        probePath = '/tv/proxy?u=' + encodeURIComponent(u) + '&t=' + encodeURIComponent(t);
      } else return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '探活路径不合法' }));
      try {
        const r = await fetch(line.base + probePath, {
          headers: range ? { Range: 'bytes=0-1023' } : {},
          signal: AbortSignal.timeout(8000), redirect: 'follow',
        });
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        const ok = (r.status === 200 || r.status === 206) && !ct.includes('text/html')
          && (probePath === '/ping' || !ct.includes('application/json'));
        try { if (r.body) await r.body.cancel(); } catch {}
        return send(req, res, 200, 'application/json', JSON.stringify({ ok, status: r.status }),
          { 'Cache-Control': 'private, no-store' });
      } catch (e) {
        return send(req, res, 200, 'application/json',
          JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 80) }),
          { 'Cache-Control': 'private, no-store' });
      }
    }
    if (p === '/') {
      const cat = ['movie', 'series', 'library'].includes(url.searchParams.get('cat')) ? url.searchParams.get('cat') : 'home';
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
      const { err, items, works } = await worksAndItems();
      let shownWorks = works;
      if (q) shownWorks = movieSite.searchWorks(works, q);
      return send(req, res, 200, 'text/html; charset=utf-8',
        movieSite.renderCinemaPage({ brand: BRAND, brandSub: BRAND_SUB, items, works: shownWorks, heroWork: automation.pickHero(works), logo: LOGO, cat, q, sourceBase: SOURCE_BASE, notice: err }),
        { 'Cache-Control': 'private, no-cache' });
    }
    const posterM = p.match(/^\/(poster|backdrop)\/([A-Za-z0-9_-]+)$/);
    if (posterM) {
      const { rows } = await listRows();
      const row = rows.find(r => r.shortCode === posterM[2]);
      if (!row || mediaKind(row.fileName, row.mimeType) !== 'video') return send(req, res, 404, 'text/plain', 'not found');
      const entry = autoState.entries[row.shortCode];
      const meta = entry && entry.meta;
      // 自定义海报优先（用户上传，存电报频道+账本映射，本地热缓存）
      if (!posterShards.has('custom:' + row.shortCode)) await ensurePosterShardTable().catch(() => {});
      if (posterShards.has('custom:' + row.shortCode)) {
        const cf = path.join(POSTER_DIR, 'custom-' + row.shortCode + '.img');
        let buf = null;
        if (fs.existsSync(cf)) buf = fs.readFileSync(cf);
        else {
          const rec = posterShards.get('custom:' + row.shortCode);
          const qs = new URLSearchParams({ fileId: rec.fileId, chatId: rec.chatId || '',
            messageId: rec.messageId ? String(rec.messageId) : '',
            backup: rec.backup ? JSON.stringify(rec.backup) : '' });
          const rr = await fetch(SOURCE_BASE + '/api/poster-file?' + qs,
            { headers: { 'x-refresh-key': cfg('REFRESH_KEY') }, signal: AbortSignal.timeout(30000) }).catch(() => null);
          if (rr && rr.ok) { buf = Buffer.from(await rr.arrayBuffer());
            try { fs.mkdirSync(POSTER_DIR, { recursive: true }); fs.writeFileSync(cf, buf); } catch {} }
        }
        if (buf && buf.length > 100) {
          const ct = buf[0] === 0x89 ? 'image/png' : (buf.slice(0, 4).toString() === 'RIFF' ? 'image/webp' : 'image/jpeg');
          res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'private, max-age=300' });
          return res.end(buf);
        }
      }
      const tmdbPath = meta && (posterM[1] === 'backdrop' ? meta.backdropPath : meta.posterPath);
      if (tmdbPath) {
        const size = posterM[1] === 'backdrop' ? 'w1280' : (url.searchParams.get('s') === 'card' ? 'w500' : 'w780'); // 卡片 w500 够清晰又轻，详情/播放 w780 高清
        queuePosterShard(size, tmdbPath); // 异步转存分片，失败不影响显示
        const cached = automation.cachedImagePath(DATA_DIR, tmdbPath, size);
        if (fs.existsSync(cached)) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' });
          return fs.createReadStream(cached).pipe(res);
        }
        const restored = await restorePosterShard(size, tmdbPath).catch(() => null);
        if (restored) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' });
          return res.end(restored);
        }
        try { const f = await automation.cacheImage(DATA_DIR, tmdbPath, size); if (f && fs.existsSync(f)) { res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' }); return fs.createReadStream(f).pipe(res); } } catch {}
      }
      const { jpg } = posterPaths(row.shortCode);
      if (fs.existsSync(jpg)) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' });
        return fs.createReadStream(jpg).pipe(res);
      }
      queuePoster(row.shortCode);
      return send(req, res, 200, 'image/svg+xml', movieSite.placeholderSvg(automation.parseFileName(row.fileName).title, posterM[1]==='backdrop'),
        { 'Cache-Control': 'private, max-age=300' });
    }
    const detailM = p.match(/^\/detail\/([A-Za-z0-9_-]+)$/);
    if (detailM) {
      const { works } = await worksAndItems();
      const work = works.find(w => w.id === detailM[1] || (w.codes || []).includes(detailM[1]) || (w.primary && w.primary.code === detailM[1]));
      if (!work) return send(req, res, 404, 'text/html; charset=utf-8', shell('没找到', '<div class="card"><p>这部片不在片库里了。</p><p><a href="/">回影视站</a></p></div>'));
      return send(req, res, 200, 'text/html; charset=utf-8',
        movieSite.renderDetailPage({ brand: BRAND, work, logo: LOGO, sourceBase: SOURCE_BASE }),
        { 'Cache-Control': 'private, no-cache' });
    }
    if (p === '/custom-poster' && req.method === 'POST') {
      if (STANDBY_FILM) return send(req, res, 403, 'application/json', JSON.stringify({ ok: false, error: '备用站只读，自定义海报去主站' }));
      // 自定义海报：用户上传图片 → 经源站存电报双频道，账本 MoviePosterShard 记 custom:<code> 映射
      const j = JSON.parse(await readBodyBig(req) || '{}');
      const codes = Array.isArray(j.codes) ? j.codes.filter(c => /^[A-Za-z0-9_-]+$/.test(c)).slice(0, 100) : [];
      if (!codes.length) return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '缺片子' }));
      if (j.remove) {
        for (const c of codes) {
          posterShards.delete('custom:' + c);
          try { fs.unlinkSync(path.join(POSTER_DIR, 'custom-' + c + '.img')); } catch {}
          if (getPool()) await getPool().query('DELETE FROM "MoviePosterShard" WHERE "key"=$1', ['custom:' + c]).catch(() => {});
        }
        worksCache.at = 0;
        return send(req, res, 200, 'application/json', JSON.stringify({ ok: true, removed: true }));
      }
      const dataBase64 = String(j.dataBase64 || '').replace(/^data:image\/[a-z]+;base64,/, '');
      if (!dataBase64 || dataBase64.length > 6 * 1024 * 1024)
        return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '图片太大或为空（最大4MB）' }));
      if (!SOURCE_BASE || !cfg('REFRESH_KEY'))
        return send(req, res, 503, 'application/json', JSON.stringify({ ok: false, error: '源站未配置' }));
      const r = await fetch(SOURCE_BASE + '/api/poster-store', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-refresh-key': cfg('REFRESH_KEY') },
        body: JSON.stringify({ dataBase64 }), signal: AbortSignal.timeout(60000) });
      const out = await r.json().catch(() => null);
      if (!r.ok || !out?.ok || !out.fileId)
        return send(req, res, 502, 'application/json', JSON.stringify({ ok: false, error: (out && out.error) || ('源站 HTTP ' + r.status) }));
      const rec = { fileId: out.fileId, chatId: out.chatId || null, messageId: out.messageId || null,
        backup: out.backup || null, size: out.size || 0 };
      await ensurePosterShardTable();
      for (const c of codes) {
        posterShards.set('custom:' + c, rec);
        if (getPool()) await getPool().query(`INSERT INTO "MoviePosterShard" ("key","fileId","chatId","messageId","backup","sizeBytes")
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT ("key") DO UPDATE SET
          "fileId"=EXCLUDED."fileId","chatId"=EXCLUDED."chatId","messageId"=EXCLUDED."messageId",
          "backup"=EXCLUDED."backup","sizeBytes"=EXCLUDED."sizeBytes","updatedAt"=now()`,
          ['custom:' + c, rec.fileId, rec.chatId, rec.messageId, rec.backup ? JSON.stringify(rec.backup) : null, rec.size]).catch(() => {});
        try { fs.mkdirSync(POSTER_DIR, { recursive: true });
          fs.writeFileSync(path.join(POSTER_DIR, 'custom-' + c + '.img'), Buffer.from(dataBase64, 'base64')); } catch {}
      }
      worksCache.at = 0;
      return send(req, res, 200, 'application/json', JSON.stringify({ ok: true }));
    }
    if (p === '/fix' && req.method === 'POST') {
      if (STANDBY_FILM) return send(req, res, 403, 'application/json', JSON.stringify({ ok: false, error: '备用站只读' }));
      const j = JSON.parse(await readBody(req) || '{}');
      const codes = Array.isArray(j.codes) ? j.codes.filter(c => /^[A-Za-z0-9_-]+$/.test(c)).slice(0, 100) : [];
      const title = String(j.title || '').trim().slice(0, 80);
      if (!codes.length || !title) return send(req, res, 400, 'application/json', JSON.stringify({ ok: false, error: '片名不能为空' }));
      for (const c of codes) {
        autoState.overrides[c] = { title, rematch: true };
        if (autoState.entries[c]) autoState.entries[c].status = 'pending';
      }
      automation.saveState(DATA_DIR, autoState);
      const { rows } = await listRows();
      cache.at = 0;
      runScan(rows.filter(r => codes.includes(r.shortCode)));
      return send(req, res, 200, 'application/json', JSON.stringify({ ok: true }));
    }
    const watchM = p.match(/^\/watch\/([A-Za-z0-9_-]+)$/);
    if (watchM) {
      const { rows } = await listRows();
      const item = toItems(rows).find(i => i.code === watchM[1]);
      if (!item) return send(req, res, 404, 'text/html; charset=utf-8', shell('没找到', '<div class="card"><p>这部片不在账本里了。</p><p><a href="/">回影视站</a></p></div>'));
      if (!playLines().length) return send(req, res, 503, 'text/html; charset=utf-8',
        shell('未配置源站', '<div class="card"><p>还没配置 SOURCE_BASE / PLAY_LINES，播放源不知道去哪拿。部署时在环境变量里填源站地址。</p></div>'));
      return send(req, res, 200, 'text/html; charset=utf-8', watchPage(item), { 'Cache-Control': 'private, no-cache' });
    }
    return send(req, res, 404, 'text/plain', 'not found');
  } catch (e) {
    return send(req, res, 500, 'text/plain', 'server error');
  }
});
if (require.main === module) {
  server.listen(PORT, '0.0.0.0', async () => {
    console.log(`movie-site listening ${PORT} db=${!!DATABASE_URL} source=${!!SOURCE_BASE} demo=${DEMO_DATA} tmdb=${tmdb.enabled}`);
    refreshSharedLines().catch(() => {});
    setInterval(() => refreshSharedLines().catch(() => {}), 10 * 60000).unref();
    tvData(true).catch(() => {}); // 启动预热电视台频道+代理令牌，用户打开即有令牌可播
    setInterval(() => tvData(true).catch(() => {}), 10 * 60000).unref();
    ensurePosterShardTable().catch(() => {});
    const { rows } = await listRows();
    runScan(rows); // 启动先采集一轮（海报分片队列随扫描后异步转存）
    setInterval(async () => {
      // 增量检查：先查 count+max(createdAt) 指纹，没变不拉全表（流量优化）
      try {
        if (DATABASE_URL && cache.rows && !(SOURCE_BASE && cfg('REFRESH_KEY'))) {
          const { rows: fp } = await getPool().query('SELECT COUNT(*)::int AS n, MAX("createdAt") AS mx FROM "FileShare"');
          const cur = cache.rows.length + ':' + (cache.rows[0] ? new Date(cache.rows[0].createdAt).getTime() : 0);
          const next = fp[0].n + ':' + (fp[0].mx ? new Date(fp[0].mx).getTime() : 0);
          if (cur === next) { runScan(cache.rows); return; }
        }
      } catch {}
      cache.at = 0; const r = await listRows(); runScan(r.rows);
    }, SCAN_INTERVAL_MS).unref();
  });
}
module.exports = { server, playLines, mergePlayLines, normalizeLines, mediaKind, fmtSize, runScan, watchPage, tvData, getAutoState: () => autoState };
