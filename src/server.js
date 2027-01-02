'use strict';
/**
 * TG 文件分享 + Prisma
 * - 文件本体存 Telegram（频道/群/私聊），Prisma Postgres 只存分享记录
 * - 网页上传 -> sendDocument 到 TG_STORAGE_CHAT_ID -> 存 Prisma -> 返回分享链接
 * - 给机器人发文件 -> webhook 存 Prisma -> 回复分享链接
 * - /s/:code 分享页，/d/:code 代理下载（不暴露 bot token）
 * - 换 bot 后 file_id 失效时，用 chatId+messageId copyMessage 恢复（频道/群文件）
 */
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { MAX_RANGE_BYTES, contentTypeFor, mediaKind, parseRange, chunkSizes, planChunks, pipeSlice } = require('./media');
const { createTraffic, classifyRoute, aggregateTraffic, applyPlayFloor, dayKey: trafficDayKey } = require('./traffic');
const { createTvEstimateStore } = require('./tv-estimate');
const { decideChannelRole, removalAction, locationsFor, needsMirror, mirrorRecord, mergeMirrorChunks, isAddressTitle, queueLinkFromText, queueLinksFromText, shouldAdoptAddressChannel } = require('./dual');
const { createShardLock, singleFlight } = require('./shard-lock');
const { extractDownloadLinksDetailed } = require('./links');
const { bot2ChatId, isBot2ChatId, stripBot2ChatId, decideBot2Action, bot2Conflict } = require('./multibot');
const ledgerBackup = require('./backup');
const dbGuard = require('./db-guard');
const { createShadowLedger, encryptUrl: encryptLedgerUrl, decryptUrl: decryptLedgerUrl, countsDiff } = require('./shadow-ledger');
const panelLock = require('./panel-lock');
const { disguisePage } = require('./disguise');
const playAsm = require('./play-assembler');
const chunkRepair = require('./chunk-repair');
const videoSite = require('./video-site');
const lineProxyMod = require('./line-proxy');
const movieSite = require('./movie-site');
const { createTestLine } = require('./test-line');
const { verifyBootstrapToken } = require('./bootstrap-cfg');
const { createPairStore } = require('./pair-claim');

process.on('uncaughtException', e => console.error('uncaughtException(已拦截,不退出):', e && e.stack || e));
process.on('unhandledRejection', e => console.error('unhandledRejection(已拦截,不退出):', e && e.stack || e));
const PORT = Number(process.env.PORT || 3000);
// 配置：环境变量优先，其次 /setup 页面保存到持久卷的 config.json（不回显、不进仓库）
const DATA_DIR = process.env.DATA_DIR || '/data';
const CONFIG_PATH = path.join(DATA_DIR, 'tg-file-share-config.json');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
function saveCfg() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
// /setup 保存/账本切换后重启生效：部署脚本设 RESTART_ON_SETUP=1，退出 42 由保活拉起
function scheduleSetupRestart() {
  if (process.env.RESTART_ON_SETUP === '1') setTimeout(() => process.exit(42), 800);
}
const traffic = createTraffic({ dataDir: DATA_DIR, caps: {
  // 旧金山线本机日上限 5GB（2026-12-22 用户定，不压怕同账号主控实例被删）
  dailyBytes: Number(process.env.TRAFFIC_LINE_DAILY_GB || (process.env.WORKER_ID === 'uk-test' ? 5 : 20)) * 1e9,
  monthlyBytes: Number(process.env.TRAFFIC_LINE_MONTHLY_GB || 300) * 1e9,
  lineDailyBytes: { 'uk-test': 5e9 },
} });
traffic.sample();
setInterval(() => traffic.sample(), 120000).unref?.(); // 主控低频：流量采样2分钟（record落盘节流不变，计数不丢）
// 生产/影子防填错格：Aiven 平时只是影子账本。用户误把 Aiven URI 填进生产格时，
// 绝不能让它成为生产（空库会让任务/分享全消失）；除非已在 /setup 点「切Aiven为生产账本」
// （cfg.allowAivenProduction 持久化）或显式 ALLOW_AIVEN_PRODUCTION=1 表示正式迁移。
// 误填的 cfg 值直接清掉，生产继续用环境变量里的 Supabase。
const dbProviderOf = raw => {
  try { const h = new URL(String(raw || '')).hostname.toLowerCase();
    return h.includes('aivencloud.com') ? 'aiven' : h.includes('supabase') ? 'supabase'
      : h.includes('prisma.io') ? 'prisma' : h.includes('neon') ? 'neon' : h ? 'other' : 'none';
  } catch { return 'none'; }
};
// 下载线（WORKER_MODE=download-worker）是加入主控已切好的生产账本，不是把空影子切成生产，
// 直接放行填生产 Aiven 串，免得每条线都要先补 ALLOW_AIVEN_PRODUCTION env 才能填
// （2026-12-22 vps-us 接回时 env 没补，/setup 生产格把 Aiven 串拦下报错）。
// 主控/面板不在此列，误填影子串的拦截不变。
const aivenProductionAllowed = () => process.env.ALLOW_AIVEN_PRODUCTION === '1' || cfg.allowAivenProduction === true
  || process.env.WORKER_MODE === 'download-worker'
  || /^uk-test(-sin|-was)?$/.test(String(process.env.WORKER_ID || '')); // 测试线同下载线：加入主控生产账本，env 丢了也放行
// 影子转生产后 cfg 是准绳：启动脚本可能还导出旧环境变量，cfg 已切 Aiven 就以 cfg 为准，
// 免得切了却还连 Supabase 分叉；回滚后 cfg 是 Supabase、环境变量残留 Aiven 也以 cfg 为准。
if (cfg.databaseUrl && dbProviderOf(cfg.databaseUrl) === 'aiven' && aivenProductionAllowed())
  process.env.DATABASE_URL = cfg.databaseUrl;
else if (cfg.databaseUrl && dbProviderOf(cfg.databaseUrl) !== 'aiven' && dbProviderOf(process.env.DATABASE_URL) === 'aiven')
  process.env.DATABASE_URL = cfg.databaseUrl;
if (!aivenProductionAllowed() && (dbProviderOf(cfg.databaseUrl) === 'aiven' || dbProviderOf(process.env.DATABASE_URL) === 'aiven')) {
  // 启动脚本会先把 cfg.databaseUrl 导出成环境变量，只清 cfg 不够，必须连环境变量一起清，
  // 否则进程仍连 Aiven、与新加坡/VPS 的 Supabase 分叉（2026-12-20 实测）。
  console.error('检测到生产误切 Aiven 影子库，已清除生产配置；请在 /setup 重填 Supabase 生产连接串');
  delete cfg.databaseUrl; delete process.env.DATABASE_URL; try { saveCfg(); } catch {}
}
if (!process.env.DATABASE_URL && cfg.databaseUrl) process.env.DATABASE_URL = cfg.databaseUrl;
let BOT_TOKEN = process.env.BOT_TOKEN || cfg.botToken || '';
let STORAGE_CHAT_ID = process.env.TG_STORAGE_CHAT_ID || cfg.storageChatId || '';
// 分片存档与通知会话分开：分片可存频道（不刷私聊），完成消息只发用户私聊。
// 未建频道前存档=私聊，行为不变；机器人被加为频道管理员后自动切换存档到频道。
let OWNER_CHAT_ID = cfg.ownerChatId || (STORAGE_CHAT_ID && !String(STORAGE_CHAT_ID).startsWith('-') ? STORAGE_CHAT_ID : '');
let STORAGE_CHAT_TITLE = cfg.storageChatTitle || '';
let STORAGE_CHAT_TYPE = cfg.storageChatType || (STORAGE_CHAT_ID ? (String(STORAGE_CHAT_ID).startsWith('-') ? 'channel' : 'private') : '');
// 双频道备份：第二频道镜像主频道全部分片，防一个频道被封/删就全丢。
// 用户再建一个私密频道、把机器人加为管理员（给发消息权限），自动接为备份频道，
// 不用填 id；旧分片后台自动回填镜像。两个频道自动删除都要保持关闭。
let BACKUP_CHAT_ID = process.env.TG_BACKUP_CHAT_ID || cfg.backupChatId || '';
let BACKUP_CHAT_TITLE = cfg.backupChatTitle || '';
let BACKUP_CHAT_TYPE = cfg.backupChatType || (BACKUP_CHAT_ID ? 'channel' : '');
// 地址频道：只收完成通知的播放/下载/分享地址，不存分片、不镜像。
// 靠频道名识别（名字带「地址/链接」，如「℡xlkkcccc机器人-地址」）：
// 建私密频道起名带地址、把机器人加为管理员（给发消息权限），自动接通；
// 不占备份位、不抢主/备份频道。/setup 也可手动填 id 兜底。
let ADDRESS_CHAT_ID = process.env.TG_ADDRESS_CHAT_ID || cfg.addressChatId || '';
let ADDRESS_CHAT_TITLE = cfg.addressChatTitle || '';
let ADDRESS_CHAT_TYPE = cfg.addressChatType || (ADDRESS_CHAT_ID ? 'channel' : '');
const notifyChatId = () => OWNER_CHAT_ID || STORAGE_CHAT_ID || null;
const storageKind = () => !STORAGE_CHAT_ID ? 'none' : STORAGE_CHAT_TYPE === 'private' || !String(STORAGE_CHAT_ID).startsWith('-') ? 'private' : 'channel';
const storageLabel = () => storageKind() === 'channel'
  ? `频道${STORAGE_CHAT_TITLE ? '《' + STORAGE_CHAT_TITLE + '》' : ''}（id …${String(STORAGE_CHAT_ID).slice(-4)}）`
  : storageKind() === 'private' ? '机器人私聊' : '未设置';
const dualChannel = () => storageKind() === 'channel' && !!BACKUP_CHAT_ID && String(BACKUP_CHAT_ID) !== String(STORAGE_CHAT_ID);
const backupLabel = () => BACKUP_CHAT_ID
  ? `备份频道${BACKUP_CHAT_TITLE ? '《' + BACKUP_CHAT_TITLE + '》' : ''}（id …${String(BACKUP_CHAT_ID).slice(-4)}）` : '未接第二频道';
const addressChannel = () => !!ADDRESS_CHAT_ID
  && String(ADDRESS_CHAT_ID) !== String(STORAGE_CHAT_ID)
  && String(ADDRESS_CHAT_ID) !== String(BACKUP_CHAT_ID);
const addressLabel = () => addressChannel()
  ? `地址频道${ADDRESS_CHAT_TITLE ? '《' + ADDRESS_CHAT_TITLE + '》' : ''}（id …${String(ADDRESS_CHAT_ID).slice(-4)}）` : '未接地址频道';
function persistChatCfg() {
  cfg.storageChatId = STORAGE_CHAT_ID; cfg.ownerChatId = OWNER_CHAT_ID;
  cfg.storageChatTitle = STORAGE_CHAT_TITLE; cfg.storageChatType = STORAGE_CHAT_TYPE;
  cfg.backupChatId = BACKUP_CHAT_ID; cfg.backupChatTitle = BACKUP_CHAT_TITLE; cfg.backupChatType = BACKUP_CHAT_TYPE;
  cfg.addressChatId = ADDRESS_CHAT_ID; cfg.addressChatTitle = ADDRESS_CHAT_TITLE; cfg.addressChatType = ADDRESS_CHAT_TYPE;
  try { saveCfg(); } catch {}
  backupConfigToDb().catch(() => {});
}
let BASE_URL = (process.env.BASE_URL || cfg.baseUrl || '').replace(/\/$/, '');
let WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || cfg.webhookSecret || '';
// 第一层管理密码只存 scrypt 哈希（2026-12-23 用户批准）：旧明文启动时自动转哈希清明文；
// 哈希串作派生材料供 HMAC/备份/连接串加密，登录校验走 scrypt 比对。
const adminMigration = panelLock.migrateAdminPassword(cfg, process.env.ADMIN_PASSWORD || '');
let ADMIN_PASSWORD_HASH = adminMigration.hash;
const adminSet = () => panelLock.isAdminHash(ADMIN_PASSWORD_HASH);
const ADMIN_KEY = () => ADMIN_PASSWORD_HASH; // 派生材料（不是密码本身）
let adminMigratedPendingBackup = adminMigration.migrated;
// 换钥：旧明文/旧哈希加密的影子连接串、旧生产串，迁移/改密码/采纳账本哈希时重加密
function rekeyAdminMaterial(oldMaterial, newHash) {
  if (!oldMaterial || !newHash || oldMaterial === newHash) return;
  const re = enc => { try { return encryptLedgerUrl(decryptLedgerUrl(enc, oldMaterial), newHash); } catch { return enc; } };
  if (cfg.prevDatabaseUrlEnc) cfg.prevDatabaseUrlEnc = re(cfg.prevDatabaseUrlEnc);
  if (cfg.shadowDatabaseUrlEnc) cfg.shadowDatabaseUrlEnc = re(cfg.shadowDatabaseUrlEnc);
  if (Array.isArray(cfg.shadowSlots)) for (const x of cfg.shadowSlots) if (x.enc) x.enc = re(x.enc);
}
if (adminMigration.migrated) {
  if (adminMigration.oldPlain) rekeyAdminMaterial(adminMigration.oldPlain, ADMIN_PASSWORD_HASH);
  try { saveCfg(); } catch {}
  console.log('管理密码已迁移为哈希存储，明文已清除');
}
// 面板第二层密码哈希（用户在 /setup 自己设置，只存 scrypt 哈希不存明文；空=未启用第二层）
let PANEL_PASSWORD_HASH = panelLock.isPanelHash(cfg.panelPasswordHash) ? cfg.panelPasswordHash : '';
let BOT_USERNAME = cfg.botUsername || '';
// 第二入口机器人（如 @xlooop_bot）：只收下载地址/种子，完成回它私聊；
// 分片存档/镜像/取片仍归主机器人（file_id 按机器人隔离，不能混用）。
// 在 /setup 填它的 BOT_TOKEN 接入；注意每个机器人只能有一个 webhook，
// 绑到本服务 /webhook2 会顶掉它原来绑的服务（见 src/multibot.js）。
let BOT_TOKEN_2 = process.env.BOT_TOKEN_2 || cfg.botToken2 || '';
let BOT2_USERNAME = cfg.bot2Username || '';
let BOT2_OWNER_CHAT_ID = cfg.bot2OwnerChatId || ''; // xlooop 私聊 id，完成地址双发备份到这里
let WEBHOOK_SECRET_2 = process.env.WEBHOOK_SECRET_2 || cfg.webhookSecret2 || '';
// 旧金山旧域名已停用：旧实例只做 302 跳转到华盛顿新域名（保留 path+query），
// 这样电报里旧的 /s/、/d/ 链接自动变成新链接；旧实例不绑 webhook、不装离线引擎、不抢机器人。
const OLD_HOST = 'late-glitter-u7cam392.sfo.unikraft.app';
const NEW_HOST = 'restless-snowflake-j97asogl.was.unikraft.app';
// 对外链接域名（机器人/分享页发的播放下载分享链接统一用它）；webhook 也绑它（主控迁 IDX 后靠 yss Worker 转发，2026-12-21）
const normalizeLinkHost = v => String(v || '').trim().replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
// 对外域名（用户 2026-12-21 问域名被封能否替换）：账本只存短码，地址现拼；
// /setup 改这一格即全站分享/播放/下载显示自动换新域名，不用改账本、不用重启 IDX。
let LINK_HOST = normalizeLinkHost(cfg.linkHost || process.env.LINK_HOST || 'yss.xccde.nyc.mn'); // /setup 改过的域名优先于环境变量，重启不被压回去
const hostOf = req => String(req?.headers?.host || '').split(':')[0].toLowerCase();
const REDIRECT_ONLY = process.env.REDIRECT_ONLY === '1' || cfg.publicHost === OLD_HOST;
// 第二下载线（新加坡）：WORKER_MODE=download-worker 时只下载转存写账本，
// 不绑 webhook、不转码、不备份、不镜像、不开公开面板（华盛顿总控统一做）
const WORKER_MODE = process.env.WORKER_MODE === 'download-worker';
// 第二区域待命（STANDBY=1，用户 2026-12-19 区域切换防灾）：面板/播放/电视台照常，
// 但不绑 webhook、不领下载、不转码、不镜像、不备份、不发通知，切主时去掉 STANDBY 重启激活。
const STANDBY = process.env.STANDBY === '1';
const PASSIVE = WORKER_MODE || STANDBY;
const WORKER_ID = String(process.env.WORKER_ID || (WORKER_MODE ? 'sin' : 'was'));
// 播放组装线多线（2026-12-28 用户批准 was+sin+idx 三线分担，pilot 先行）：
// PLAY_ASSEMBLER_URLS 逗号多地址 / cfg.playAssemblerUrls，fallback 旧单
// PLAY_ASSEMBLER_URL / cfg.playAssemblerUrl；/p/ 按 code+q 哈希选健康线
// 签名跳转。主控每 60 秒探活各线 /ping（超时 5 秒、不阻塞请求），连续
// 2 次失败剔除、成功一次恢复；全挂回退本地组装（日志限频）。health 的
// playAssembler 字段看各线状态（只报地址/健康，不报密钥）。
const playAssemblerMode = () => String(process.env.PLAY_ASSEMBLER_MODE || cfg.playAssemblerMode || 'off').trim().toLowerCase();
const playAssemblerUrls = () => playAsm.parseAssemblerUrls(
  process.env.PLAY_ASSEMBLER_URLS, process.env.PLAY_ASSEMBLER_URL,
  cfg.playAssemblerUrls, cfg.playAssemblerUrl);
const isAssemblerWorker = () => playAsm.isAssemblerWorker({
  workerMode: WORKER_MODE, assemblerEnv: process.env.ASSEMBLER, workerId: WORKER_ID });
const playAsmLineState = new Map(); // url -> {url,healthy,fails,lastOkAt,lastError}
function playAsmLines(urls) { // 按当前地址表同步状态（新线默认健康等探活裁定，旧线清掉）
  const keep = new Set(urls);
  for (const url of [...playAsmLineState.keys()]) if (!keep.has(url)) playAsmLineState.delete(url);
  return urls.map(url => {
    if (!playAsmLineState.has(url))
      playAsmLineState.set(url, { url, healthy: true, fails: 0, lastOkAt: null, lastError: null });
    return playAsmLineState.get(url);
  });
}
let playAsmProbing = false, playAsmProbeTimer = null, playAsmAllDownLogAt = 0;
async function probePlayAssemblers() {
  if (WORKER_MODE || playAsmProbing || playAssemblerMode() === 'off') return;
  const lines = playAsmLines(playAssemblerUrls());
  if (!lines.length) return;
  playAsmProbing = true;
  try {
    await Promise.all(lines.map(async line => {
      try {
        const r = await fetch(line.url + '/asm-health', { signal: AbortSignal.timeout(6000), redirect: 'follow' });
        const body = await r.json().catch(() => null);
        const v = playAsm.assemblerProbeVerdict(r.status, body);
        if (!v.healthy) { const e = new Error(v.dbDown ? 'DB不通 HTTP ' + r.status : 'HTTP ' + r.status); e.dbDown = v.dbDown; throw e; }
        line.fails = 0; line.healthy = true;
        line.lastOkAt = new Date().toISOString(); line.lastError = null;
      } catch (e) {
        line.fails += 1;
        line.lastError = String(e && e.message || e).slice(0, 200);
        // DB 不通立即剔除不选（槽满时 ping 假活、/p/ 必 404）；网络抖动连续 2 次才剔
        if (e.dbDown || line.fails >= 2) line.healthy = false;
      }
    }));
  } finally { playAsmProbing = false; }
}
function ensurePlayAssemblerProbe() { // 仅主控、mode!=off 且有地址时启动；cfg 后改的下次请求/health 补启动
  if (WORKER_MODE || playAsmProbeTimer || playAssemblerMode() === 'off' || !playAssemblerUrls().length) return;
  probePlayAssemblers().catch(() => {});
  playAsmProbeTimer = setInterval(() => probePlayAssemblers().catch(() => {}), 60000);
  playAsmProbeTimer.unref?.();
}
const playAssemblerHealth = () => ({ mode: playAssemblerMode(),
  lines: playAsmLines(playAssemblerUrls()).map(l => ({ ...l })) });
ensurePlayAssemblerProbe();
// 轻主控伪装（用户 2026-12-22）：根路径绿色小站，面板第二页 /panel；其余实例首页不变。
const DISGUISE_HOME = WORKER_ID === 'panel' || process.env.DISGUISE_HOME === '1';
const HOME_PATH = DISGUISE_HOME ? '/panel' : '/';
// 补分片单 owner 锁（用户重要指令）：同一分片只能一条线补/镜像/转码，
// 另一线跳过或等失败后顺序接管，已补好的识别跳过不重复补。
const shardLock = createShardLock({ getPrisma: () => prisma, ownerId: WORKER_ID });
// 多区域播放线路：was 为源站，其余区域小实例只做反代（PROXY_TO 指回源站）。
// 区域域名可由环境变量 LINE_SFO/LINE_SIN/LINE_DAL/LINE_FRA 或 cfg.lineHosts 填，
// 没开通的区域域名为空，页面按钮显示待开通不可点，不留假线路。
const lineHost = (env, key, def) => String(process.env[env] || cfg.lineHosts?.[key] || def || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const BUILTIN_LINES = [
  { id: 'was', name: '华盛顿', cc: 'us', country: '美国', host: '' }, // 空=当前域名（yss/源站）
  { id: 'sfo', name: '旧金山', cc: 'us', country: '美国', host: lineHost('LINE_SFO', 'sfo', OLD_HOST) },
  { id: 'sin', name: '新加坡', cc: 'sg', country: '新加坡', host: lineHost('LINE_SIN', 'sin', 'cold-pond-77afu4zj.sin.unikraft.app') },
  { id: 'dal', name: '达拉斯', cc: 'us', country: '美国', host: lineHost('LINE_DAL', 'dal', 'patient-sea-mgufqx5p.dal.unikraft.app') },
  { id: 'fra', name: '法兰克福', cc: 'de', country: '德国', host: lineHost('LINE_FRA', 'fra', 'wandering-fog-6zg414bm.fra.unikraft.app') },
];
// 自定义外部线路：面板 /setup 填名称+反代域名，存 cfg.customLines（持久卷+Prisma 备份）。
// 外部节点须是 HTTP 反代（VPN 本身不行，要在节点上跑反代转发到源站，保留 Range）。
function normalizeCustomLine(name, rawHost) {
  const n = String(name || '').trim().slice(0, 20);
  if (!n) throw new Error('线路名称要填');
  let h = String(rawHost || '').trim();
  if (!h) throw new Error('反代域名要填，如 line.example.com');
  if (!/^https?:\/\//i.test(h)) h = 'https://' + h;
  let u; try { u = new URL(h); } catch { throw new Error('反代域名格式不对，如 line.example.com 或 https://line.example.com'); }
  if (u.protocol !== 'https:') throw new Error('外部线路要用 https 域名（播放器在 https 页面里，http 会被浏览器拦）');
  if (u.username || u.password) throw new Error('域名里不要带账号密码');
  if (u.search || u.hash) throw new Error('域名后面不要带 ?参数 或 #');
  const host = u.hostname.toLowerCase();
  if (!host.includes('.') && host !== 'localhost') throw new Error('反代域名格式不对，如 line.example.com');
  if (host === 'localhost' || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1')
    throw new Error('不能填内网/localhost 地址，要填外网能打开的反代域名');
  const pathPart = u.pathname.replace(/\/+$/, '');
  const full = host + (u.port ? ':' + u.port : '') + pathPart;
  return { name: n, host: full };
}
// 已剔除的外部线路（2026-12-18 法国VPS隧道已断；2026-12-19 ProductEcho 工作区被停用）：
// 名字进退役名单后，种子预置/账本备份合并都不会把它加回来，
// 面板各处也不再显示；只删面板线路，不动外部平台本身。
const RETIRED_CUSTOM_LINE_NAMES = new Set(['法国VPS', 'ProductEcho线路']);
const isRetiredLine = l => RETIRED_CUSTOM_LINE_NAMES.has(String(l?.name || '').trim())
  || /productecho/i.test(String(l?.name || '') + ' ' + String(l?.host || l?.base || ''));
function customLines() {
  const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
  return list.filter(l => l && l.id && l.name && l.host && !isRetiredLine(l))
    .map(l => ({ id: String(l.id), name: String(l.name),
      cc: /^[a-z]{2}$/.test(String(l.cc || '').toLowerCase()) ? String(l.cc).toLowerCase() : '',
      country: String(l.country || '外部线路').slice(0, 30), city: String(l.city || '').slice(0, 30),
      note: String(l.note || '').slice(0, 80), host: String(l.host), custom: true }));
}
// 部署时可用环境变量预置自定义线路（域名不写进公开仓库）：
// SEED_CUSTOM_LINE_NAME/HOST 一条，或 SEED_CUSTOM_LINES JSON 数组多条
// [{name,host,cc,country,city,note}]（隧道类线路 IP 是 Cloudflare 边缘地址，
// 自动识别会认错国家，可用 cc/country 标注真实节点位置）。
// 写入 cfg 后与手动添加的线路一样可删除，删除后记下 host，重启不再自动加回。
function seedCustomLineSpecs() {
  const specs = [];
  if (process.env.SEED_CUSTOM_LINE_NAME && process.env.SEED_CUSTOM_LINE_HOST)
    specs.push({ name: process.env.SEED_CUSTOM_LINE_NAME, host: process.env.SEED_CUSTOM_LINE_HOST });
  try {
    const arr = JSON.parse(process.env.SEED_CUSTOM_LINES || '[]');
    if (Array.isArray(arr)) for (const s of arr) if (s && s.name && s.host) specs.push(s);
  } catch {}
  return specs;
}
// 启动/配置合并后清掉退役线路：从 cfg 移除、host 记入已删种子名单
// （种子环境变量里就算还留着也不会复活），下载线路若正选它回落本机并持久化。
function purgeRetiredCustomLines() {
  const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
  const removed = list.filter(isRetiredLine);
  let changed = false;
  if (removed.length) {
    cfg.customLines = list.filter(l => !isRetiredLine(l));
    const deleted = Array.isArray(cfg.deletedSeedCustomLineHosts) ? cfg.deletedSeedCustomLineHosts : [];
    for (const l of removed)
      if (l.host && !deleted.some(h => String(h).toLowerCase() === String(l.host).toLowerCase()))
        deleted.push(String(l.host));
    cfg.deletedSeedCustomLineHosts = deleted;
    changed = true;
  }
  if (cfg.downloadLineId && removed.some(l => String(l.id) === String(cfg.downloadLineId))) {
    cfg.downloadLineId = 'local'; changed = true;
  }
  if (changed) { try { saveCfg(); } catch {} }
  return removed.length;
}
function ensureSeedCustomLine() {
  purgeRetiredCustomLines();
  let added = false;
  for (const spec of seedCustomLineSpecs()) {
    if (isRetiredLine(spec)) continue; // 退役线路种子里留着也不加回
    let seed; try { seed = normalizeCustomLine(spec.name, spec.host); } catch { continue; }
    const deleted = Array.isArray(cfg.deletedSeedCustomLineHosts) ? cfg.deletedSeedCustomLineHosts : [];
    if (deleted.some(h => String(h).toLowerCase() === seed.host.toLowerCase())) continue;
    const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
    const exist = list.find(l => String(l.host).toLowerCase() === seed.host.toLowerCase());
    if (exist) { // 已存在则补齐国旗/说明标注（不改名称域名）
      let changed = false;
      for (const k of ['cc', 'country', 'city', 'note'])
        if (spec[k] && exist[k] !== spec[k]) { exist[k] = String(spec[k]).slice(0, 80); changed = true; }
      if (changed) { try { saveCfg(); } catch {} added = true; }
      continue;
    }
    const extra = {};
    for (const k of ['cc', 'country', 'city', 'note']) if (spec[k]) extra[k] = String(spec[k]).slice(0, 80);
    cfg.customLines = [...list, { id: 'custom-seed-' + crypto.createHash('sha256').update(seed.host).digest('hex').slice(0, 8), ...seed, ...extra }];
    try { saveCfg(); } catch {}
    added = true;
  }
  return added;
}
ensureSeedCustomLine();
// 影视播放定死规矩（用户 2026-12-24）：主机绝对不播放，只接外部线路。
// 播放线路只剩自定义外部线路（现 8 条）；华盛顿本机/自带区域线不再进播放栏，
// 选不到、不回退。自带线仅保留给下载取源/视频解析出口（downloadLines），与播放无关。
const playLines = () => customLines();
// 国旗用图片（emoji 国旗用户手机不显示）；自定义线路按域名解析 IP 自动识别国家/城市，查不到才用 🌐 占位不编造
const flagImg = cc => cc
  ? `<img loading="lazy" decoding="async" src="https://flagcdn.com/w40/${cc}.png" alt="" style="width:20px;height:14px;object-fit:cover;border-radius:3px;vertical-align:-2px;margin-right:4px">`
  : '<span style="margin-right:4px">🌐</span>';
const dns = require('dns').promises;
const lineIpCache = new Map();
async function lineIp(host) {
  const h = (host || NEW_HOST).split('/')[0].split(':')[0];
  const c = lineIpCache.get(h);
  if (c && Date.now() - c.at < 600000) return c.ip;
  const ip = await dns.lookup(h).then(r => r.address).catch(() => '');
  lineIpCache.set(h, { ip, at: Date.now() });
  return ip;
}
// 自定义/VPS 线路自动识别：域名→IP→国家/城市（真实查询，缓存 6 小时，失败 10 分钟后重试）
const lineGeoCache = new Map();
function parseLineGeo(j) {
  if (!j) return null;
  const cc = String(j.countryCode || j.country_code || '').toLowerCase();
  if (!/^[a-z]{2}$/.test(cc)) return null;
  return { cc, country: String(j.country || '').trim(), city: String(j.city || '').trim() };
}
async function fetchJsonTimeout(url, ms = 2500) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { signal: ctl.signal }); return r.ok ? await r.json().catch(() => null) : null; }
  catch { return null; } finally { clearTimeout(t); }
}
async function lineGeo(ip) {
  if (!ip || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return null;
  const c = lineGeoCache.get(ip);
  if (c && Date.now() - c.at < (c.geo ? 6 * 3600000 : 600000)) return c.geo;
  // ip-api 中文国家/城市优先，ipwho.is 兜底；都查不到如实返回 null 显示 🌐
  let geo = parseLineGeo(await fetchJsonTimeout(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,countryCode,city&lang=zh-CN`));
  if (!geo) geo = parseLineGeo(await fetchJsonTimeout(`https://ipwho.is/${encodeURIComponent(ip)}`));
  lineGeoCache.set(ip, { geo, at: Date.now() });
  return geo;
}
// 线路探活：源站后台每 5 分钟探一次各线路 /ping（不挡页面渲染），
// 探不通的线路按钮标「⚠️连不上」——隧道类线路断了时一眼能看出，
// 不用切过去对着缓冲猜。探活结果只作提示，按钮仍可点（源站视角可能与手机不同）。
const lineHealthCache = new Map(); // host -> {ok, at}
let lineHealthRefreshing = false;
function refreshLineHealth() {
  if (lineHealthRefreshing) return;
  const hosts = playLines().filter(l => l.host).map(l => l.host);
  if (!hosts.some(h => Date.now() - (lineHealthCache.get(h)?.at || 0) > 300000)) return;
  lineHealthRefreshing = true;
  Promise.all(hosts.map(async h => {
    const t0 = Date.now();
    try {
      const r = await fetch(`https://${h}/ping?via=healthprobe&r=${t0}`,
        { signal: AbortSignal.timeout(4000), redirect: 'follow' });
      lineHealthCache.set(h, { ok: r.ok, at: Date.now() });
    } catch { lineHealthCache.set(h, { ok: false, at: Date.now() }); }
  })).finally(() => { lineHealthRefreshing = false; });
}
async function playLinesWithIp() {
  refreshLineHealth();
  return Promise.all(playLines().map(async l => {
    const health = l.host ? lineHealthCache.get(l.host)?.ok : true;
    const ip = l.host ? await lineIp(l.host) : '';
    if (!l.custom || !ip || l.cc) return { ...l, ip, health }; // 已标注真实位置的（如隧道线路）不拿边缘 IP 覆盖
    const geo = await lineGeo(ip).catch(() => null);
    return geo ? { ...l, ip, health, cc: geo.cc, country: geo.country || l.country, city: geo.city } : { ...l, ip, health };
  }));
}
// 下载线路选择：五条自带线路（华盛顿本机 + 旧金山/新加坡/达拉斯/法兰克福）
// + 自定义/VPS 线路，全部可切换（只对 http/https 直链和视频网站解析生效；
// 磁力/种子/电驴是 P2P 直连本机找源，线路不生效，面板上已注明）。选择存 cfg，重启不丢。
// 自带线路取源真从该线路出口走：dl-fetch 带线路密钥签名，线路实例验签后自己向源站取流
// （见 src/line-proxy.js 的 /dl-fetch），不是绕回华盛顿源站再取。
const downloadLines = () => [...BUILTIN_LINES.filter(l => l.host).map(l => ({ ...l, builtin: true })), ...customLines()];
function downloadLine() {
  const id = String(cfg.downloadLineId || 'local');
  if (id === 'local' || id === 'was') return null; // 华盛顿 = 本机直连
  return downloadLines().find(l => l.id === id) || null;
}
// 线路出口解析：源站机房 IP 被 YouTube/TikTok 当机器人拦时，yt-dlp 经自带线路
// （新加坡/法兰克福/达拉斯/旧金山）带鉴权转发换 IP 解析/下载公开视频。
// 密钥只放环境变量/cfg（部署时给源站和各线路实例设同一个 LINE_PROXY_SECRET），
// 不进仓库、不回显；没配密钥就不走线路，行为与旧版一致。
const LINE_PROXY_SECRET = String(process.env.LINE_PROXY_SECRET || cfg.lineProxySecret || '');
function getLineProxy() {
  if (!LINE_PROXY_SECRET) return null;
  let hosts = BUILTIN_LINES.filter(l => l.host).map(l => ({ id: l.id, name: l.name, host: l.host }));
  // 面板选了哪条自带下载线路，视频网站解析就先走哪条出口（选新加坡先新加坡），
  // 其余线路仍依次兜底；选本机/外部 VPS 时保持原顺序自动轮换。
  const sel = downloadLine();
  if (sel && sel.builtin) hosts = [...hosts.filter(h => h.id === sel.id), ...hosts.filter(h => h.id !== sel.id)];
  return hosts.length ? { secret: LINE_PROXY_SECRET, hosts } : null;
}
const dlFetchSig = (url, exp) => crypto.createHmac('sha256', ADMIN_KEY() || 'tgfs-dl')
  .update('dl-fetch:' + exp + ':' + url).digest('hex');
// 自带线路 dl-fetch 签名：用线路密钥签，线路实例（只有 LINE_PROXY_SECRET、
// 没有管理密码）也能验签并自己取源；公式与 src/line-proxy.js 保持一致。
const dlFetchLineSig = (url, exp) => LINE_PROXY_SECRET
  ? crypto.createHmac('sha256', LINE_PROXY_SECRET).update('dl-fetch:' + exp + ':' + url).digest('hex') : '';
// 直链取源地址：选了线路就改走 https://<线路域名>/dl-fetch?u=…（签名防被当开放代理偷流量，7 天有效）；
// 没选/本机/非 http 原样返回，现有下载不受影响。
function downloadFetchUrl(url) {
  const line = downloadLine();
  if (!line || !/^https?:\/\//i.test(String(url || ''))) return url;
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const u = Buffer.from(String(url)).toString('base64url');
  const sig = (line.builtin && LINE_PROXY_SECRET) ? dlFetchLineSig(String(url), exp) : dlFetchSig(String(url), exp);
  return `https://${line.host}/dl-fetch?u=${u}&exp=${exp}&sig=${sig}&via=${encodeURIComponent(line.id)}`; // via=线路标记，流量识别区分外部VPS/自带线路/当前服务器
}
const PROXY_TO = String(process.env.PROXY_TO || '').replace(/\/$/, '');
const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 0); // 文件大小上限 MB：默认 0=无限制（边下边转存+排队，大文件不占卷）；设 MAX_UPLOAD_MB>0 才限
const MAX_LABEL = MAX_MB > 0 ? (MAX_MB >= 1024 ? (MAX_MB / 1024) + 'GB' : MAX_MB + 'MB') : '无上限';
const CHUNK_MB = 4; // 每片 4MB：Unikraft 网关 openresty 请求体上限约 8MB，8MB 分片加 multipart 开销必 413（2026-12-16 实测 7.5MB 通、8MB 413）；4MB 手机也更稳，前端遇 413 还会自动对半切
const CHUNK_BYTES = CHUNK_MB * 1024 * 1024;

// ---------- 存储层：有 DATABASE_URL 用 Prisma，没有则内存（仅本地演示） ----------
// 注意：Prisma Console 默认展示的 prisma+postgres://accelerate… 是 Accelerate 连接串，
// 普通 PrismaClient 用不了（初始化直接抛错），且不能建表。本项目必须用直连串：
// postgres://用户:密码@db.prisma.io:5432/postgres?sslmode=require
// Aiven Free max_connections=20（还有 superuser 预留槽），而主控/IDX三线/影视磁力线/
// 影视站/三条测试线/待命主控会同时连同一账本：每实例都占 2 必然爆满
// （2026-12-22 华盛顿测试线保存时实测 Too many database connections）。
// 主控保留 2，下载/测试线默认只占 1（查询都是短查询，排队等 pool_timeout 即可）；
// DB_POOL_LIMIT 环境变量可覆盖，硬上限仍 2。直连 Aiven 也必须限，Prisma 默认池会把槽吃满。
const DB_POOL_LIMIT = Math.max(1, Math.min(3, Number(process.env.DB_POOL_LIMIT) || (WORKER_MODE ? 1 : 3))); // 2026-12-26 面板慢:主控2连接被后台定时查询+面板三查挤满,提3(Aiven上限20,各线1/影视1/备用2合计约12)
function normalizeDatabaseUrl(raw, limitOverride) {
  const limit = Math.max(1, Math.min(DB_POOL_LIMIT, Number(limitOverride) || DB_POOL_LIMIT));
  let u = String(raw || '').trim();
  u = u.replace(/^(DATABASE_URL|DIRECT_URL)\s*=\s*/i, '').trim();
  if ((u.startsWith('"') && u.endsWith('"')) || (u.startsWith("'") && u.endsWith("'"))) u = u.slice(1, -1).trim();
  // Supabase 连接池：6543 transaction 池必须 pgbouncer=true 禁预处理语句，
  // 否则 Prisma 报 42P05 prepared statement "s0" already exists（2026-12-21 新主控实测）。
  try {
    const url = new URL(u);
    if (!/^postgres(ql)?:$/i.test(url.protocol)) return u;
    const host = url.hostname.toLowerCase();
    const isPooler = host.includes('pooler.supabase.com') || host.includes('.pooler.') || url.port === '6543';
    if (isPooler && url.port === '6543' && !url.searchParams.has('pgbouncer'))
      url.searchParams.set('pgbouncer', 'true');
    const asked = Number(url.searchParams.get('connection_limit'));
    url.searchParams.set('connection_limit', String(asked > 0 ? Math.min(limit, asked) : limit));
    if (!url.searchParams.has('pool_timeout'))
      url.searchParams.set('pool_timeout', WORKER_ID === 'panel' || !WORKER_MODE ? '10' : '5'); // 2027-01-02 组装/下载线快失败释放槽，不排队占满 Aiven 20 槽 // 2026-12-25:30秒排队越堆越堵，10秒快失败靠缓存/重试
    // 2026-12-26 池堵死:慢查询占着连接不放,心跳/领任务全排队停摆。
    // socket_timeout 让卡死查询25秒自动断开释放池,connect_timeout防建连挂死。
    if (!url.searchParams.has('socket_timeout')) url.searchParams.set('socket_timeout', WORKER_MODE ? '15' : '25');
    if (!url.searchParams.has('connect_timeout')) url.searchParams.set('connect_timeout', '10');
    u = url.toString();
  } catch {}
  return u;
}
const isAccelerateUrl = u => /^prisma(\+postgres)?:\/\//i.test(u || '');
const sanitizeDbError = (msg, url) => String(msg || '')
  .split(url || '\0').join('[连接串]')
  .replace(/(postgres(ql)?|prisma(\+postgres)?):\/\/\S+/gi, '[连接串]')
  .slice(0, 300);
let prisma = null;
let prismaError = '';
if (process.env.DATABASE_URL) {
  const url = normalizeDatabaseUrl(process.env.DATABASE_URL);
  process.env.DATABASE_URL = url;
  if (isAccelerateUrl(url)) {
    prismaError = '填的是 prisma+postgres:// 开头的 Accelerate 连接串，本项目用不了。请在 Prisma Console 里复制 postgres://…@db.prisma.io:5432/…?sslmode=require 的直连串，重新填到 /setup。';
    console.error('Prisma 连接串类型不对:', prismaError);
  } else {
    try { prisma = new (require('@prisma/client').PrismaClient)(); }
    catch (e) { prismaError = sanitizeDbError(e.message, url); console.error('Prisma 初始化失败:', prismaError); }
  }
}
// 影视站即时匹配：文件一入库立刻触发独立影视站采集识别（不等定时扫描）。
// 地址/密钥在 /setup 填（cfg.movieSiteUrl / cfg.movieRefreshKey），失败不影响下载/通知，影视站 1 分钟扫描兜底。
let movieRefreshTimer = null;
const movieRefreshState = { configured: false, urlConfigured: false, keyConfigured: false, lastAt: null, lastStatus: null, lastError: null };
function movieRefreshConfig() {
  const base = String(process.env.MOVIE_SITE_URL || cfg.movieSiteUrl || '').replace(/\/+$/, '');
  const key = process.env.MOVIE_REFRESH_KEY || cfg.movieRefreshKey || '';
  movieRefreshState.urlConfigured = !!base;
  movieRefreshState.keyConfigured = !!key;
  movieRefreshState.configured = !!(base && key);
  return { base, key };
}
function triggerMovieRefresh() {
  const { base, key } = movieRefreshConfig();
  if (!base || !key) { movieRefreshState.lastError = !base ? '影视站地址未填' : '影视站密钥未填'; return; }
  if (movieRefreshTimer) return; // 合并短时间多次入库
  movieRefreshTimer = setTimeout(() => {
    movieRefreshTimer = null;
    fetch(base + '/api/refresh', { method: 'POST', headers: { 'x-refresh-key': key }, signal: AbortSignal.timeout(30000) })
      .then(r => { movieRefreshState.lastAt = new Date().toISOString(); movieRefreshState.lastStatus = r.status;
        movieRefreshState.lastError = r.ok ? null : '影视站返回 HTTP ' + r.status;
        console.log('影视站即时匹配触发', r.status); })
      .catch(e => { movieRefreshState.lastAt = new Date().toISOString(); movieRefreshState.lastStatus = null;
        movieRefreshState.lastError = String(e.message || e).slice(0, 120);
        console.error('影视站即时匹配触发失败（扫描兜底）', e.message); });
  }, 1500);
  if (movieRefreshTimer.unref) movieRefreshTimer.unref();
}
const SHARE_LIST_SELECT = { id: true, shortCode: true, fileName: true, mimeType: true, sizeBytes: true,
  downloads: true, expiresAt: true, createdAt: true, downloadWorker: true };
  // 列表轻投影（2026-12-25 最近分享0）：不含 chunks/caption/电报id等大字段，
  // 2000行全字段拉取在2连接池下超时被吞成空；播放/详情走 byCode 全行不受影响
const mem = new Map();
// 账本流量优化（2026-12-20 egress 超额）：播放 Range 请求每次 byCode 都拉
// chunks JSON（几十KB），面板/首页 list 反复拉 200-2000 行。内存缓存 2 分钟/
// 15 秒，写操作失效；chunks 只在真正播放时拉一次。
const byCodeCache = new Map(); // code -> {at,row}
const listCache = new Map(); // key -> {at,rows}
const bustStoreCaches = code => { if (code) byCodeCache.delete(code); else byCodeCache.clear(); listCache.clear(); };
const store = {
  async create(data) {
    const row = prisma ? await prisma.fileShare.create({ data })
      : { id: crypto.randomUUID(), downloads: 0, isPublic: true, createdAt: new Date(), ...data };
    if (!prisma) mem.set(row.shortCode, row);
    bustStoreCaches(row.shortCode);
    triggerMovieRefresh(); // 入库即触发影视站自动匹配
    return row;
  },
  async byCode(code) {
    const hit = byCodeCache.get(code);
    if (hit && Date.now() - hit.at < 120000) return hit.row;
    const row = prisma ? await prisma.fileShare.findUnique({ where: { shortCode: code } })
      : mem.get(code) || null;
    if (row) byCodeCache.set(code, { at: Date.now(), row });
    if (byCodeCache.size > 200) byCodeCache.delete(byCodeCache.keys().next().value);
    return row;
  },
  async list(limit = 50) {
    const cacheKey = 'list:' + limit;
    const hit = listCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 15000) return hit.rows;
    // 列表去重（2026-12-19）：旧版完成钩子报错重试建了重复分享行，
    // 同名同大小只显示最早一条；账本行/分享地址不删，byCode 直达不受影响
    const rows = prisma
      ? await prisma.fileShare.findMany({ orderBy: { createdAt: 'asc' }, take: Math.min(limit * 10, 2000), select: SHARE_LIST_SELECT })
          .catch(e => { if (hit) return hit.rows; throw e; }) // 查失败回旧缓存，绝不装空（最近分享0）
      : [...mem.values()].sort((a, b) => a.createdAt - b.createdAt);
    const seen = new Set(); const out = [];
    for (const r of rows) {
      const k = `${r.fileName}|${r.sizeBytes ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k); out.push(r);
    }
    const result = out.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit);
    listCache.set(cacheKey, { at: Date.now(), rows: result });
    return result;
  },
  async listByUploader(uid, limit = 20) {
    const rows = prisma
      ? await prisma.fileShare.findMany({ where: { uploaderId: String(uid) }, orderBy: { createdAt: 'asc' }, take: Math.min(limit * 10, 500), select: SHARE_LIST_SELECT })
      : [...mem.values()].filter(r => r.uploaderId === String(uid)).sort((a, b) => a.createdAt - b.createdAt);
    const seen = new Set(); const out = [];
    for (const r of rows) {
      const k = `${r.fileName}|${r.sizeBytes ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k); out.push(r);
    }
    return out.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit);
  },
  async dupStats() {
    if (!prisma) return null;
    if (store._dupCache && Date.now() - store._dupCache.at < 300000) return store._dupCache.v;
    const rows = await prisma.$queryRawUnsafe(
      'SELECT COUNT(*)::int AS groups, COALESCE(SUM(c-1),0)::int AS extra FROM (SELECT COUNT(*) c FROM "FileShare" GROUP BY "fileName","sizeBytes" HAVING COUNT(*)>1) t')
      .catch(() => null);
    const v = rows?.[0] ? { dupGroups: rows[0].groups, extraRows: rows[0].extra } : null;
    store._dupCache = { at: Date.now(), v };
    return v;
  },
  async incDownloads(code) {
    if (prisma) return prisma.fileShare.update({ where: { shortCode: code }, data: { downloads: { increment: 1 } } }).catch(() => null);
    const r = mem.get(code); if (r) r.downloads++; return r;
  },
  async updateFileId(code, fileId) {
    bustStoreCaches(code);
    if (prisma) return prisma.fileShare.update({ where: { shortCode: code }, data: { telegramFileId: fileId } }).catch(() => null);
    const r = mem.get(code); if (r) r.telegramFileId = fileId; return r;
  },
  async remove(code) {
    bustStoreCaches(code);
    if (prisma) return prisma.fileShare.delete({ where: { shortCode: code } }).catch(() => null);
    const r = mem.get(code); mem.delete(code); return r;
  },
};

// ---------- 工具 ----------
const B62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const shortCode = (n = 8) => [...crypto.randomBytes(n)].map(b => B62[b % 62]).join('');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = n => { if (n == null) return '-'; n = Number(n); return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1073741824).toFixed(2) + ' GB'; };
const baseUrl = req => (BASE_URL && !BASE_URL.includes('localhost')) ? BASE_URL
  : req?.headers?.host?.includes('localhost') ? `http://localhost:${PORT}`
  : LINK_HOST ? `https://${LINK_HOST}`
  : req?.headers?.host ? `https://${req.headers.host}`
  : cfg.publicHost ? `https://${cfg.publicHost}` : `http://localhost:${PORT}`;
const shareUrl = (code, req) => `${baseUrl(req)}/s/${code}`;
const downloadUrl = (code, req) => `${baseUrl(req)}/d/${code}`;
const playUrl = (code, req) => `${baseUrl(req)}/p/${code}`; // 播放直链：Range+inline，第三方播放器可直接打开

async function tgWith(token, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json().catch(() => null);
}
const tg = (method, body) => tgWith(BOT_TOKEN, method, body);
const tg2 = (method, body) => tgWith(BOT_TOKEN_2, method, body);
async function tgSend(chatId, text, replyTo) {
  // 完成通知不能发了不管：失败重试并打日志（之前 fire-and-forget+吞错，
  // 重启/网络抖动时完成消息悄悄丢了，用户私聊收不到完整版链接）
  // bot2:<id> 是第二入口机器人私聊：完成/失败通知用它的 token 发回去
  const viaBot2 = isBot2ChatId(chatId);
  const realChatId = stripBot2ChatId(chatId);
  let lastError = '无响应';
  for (let a = 0; a < 3; a++) {
    const j = await (viaBot2 ? tg2 : tg)('sendMessage', { chat_id: realChatId, text, reply_to_message_id: replyTo, disable_web_page_preview: true }).catch(e => ({ ok: false, description: e.message }));
    if (j?.ok) return j;
    lastError = j?.description || '无响应';
    console.error('tgSend 失败', a + 1, lastError);
    await new Promise(r => setTimeout(r, 2000 * (a + 1)));
  }
  // 带回失败原因供完成通知逐目标落库/health 诊断，不能只回 null 被吞。
  return { ok: false, error: lastError };
}
// webhook 必须绑到当前实例域名：换实例/重启恢复配置后若不重绑，机器人消息还会发到旧实例
// （2026-12-16 实测：新实例 setup 保存时 BOT_TOKEN 还没从 Prisma 恢复，webhook 没绑，机器人一直回旧实例的错）
let webhookBoundHost = '';
// webhook 诊断（2026-12-18 地址频道没反应深查）：health 里能直接看到
// 电报侧 allowed_updates/待投递/最近错误，和本机最近收到的 update 类型。
// 只记类型/会话类型/标题，不记消息正文和地址。
// lastUpdates 存持久卷：重启不丢，不然每次部署诊断清零，看不出帖子到底到没到
const webhookDiag = { info: null, infoAt: null,
  lastUpdates: Array.isArray(cfg.lastUpdates) ? cfg.lastUpdates.slice(0, 10) : [] };
async function refreshWebhookInfo() {
  if (!BOT_TOKEN) return;
  const j = await tg('getWebhookInfo', {}).catch(() => null);
  if (j?.ok && j.result) {
    let host = null; try { host = new URL(j.result.url || '').host; } catch {}
    webhookDiag.info = { host, allowedUpdates: j.result.allowed_updates || null,
      pending: j.result.pending_update_count ?? null,
      lastErrorAt: j.result.last_error_date ? new Date(j.result.last_error_date * 1000).toISOString() : null,
      lastError: j.result.last_error_message || null };
    webhookDiag.infoAt = new Date().toISOString();
  }
}
function recordUpdate(body, unauthorized = false, bot = 'main') {
  const kind = body?.my_chat_member ? 'my_chat_member'
    : body?.channel_post ? 'channel_post'
    : body?.edited_channel_post ? 'edited_channel_post'
    : body?.message ? 'message' : 'other';
  const chat = body?.my_chat_member?.chat || body?.channel_post?.chat
    || body?.edited_channel_post?.chat || body?.message?.chat || {};
  webhookDiag.lastUpdates.unshift({ at: new Date().toISOString(), bot, kind,
    chatType: chat.type || null, title: chat.title || null,
    status: body?.my_chat_member?.new_chat_member?.status || null,
    canPost: body?.my_chat_member?.new_chat_member?.can_post_messages ?? null,
    ...(unauthorized ? { unauthorized: true } : {}) });
  webhookDiag.lastUpdates = webhookDiag.lastUpdates.slice(0, 10);
  cfg.lastUpdates = webhookDiag.lastUpdates;
  try { saveCfg(); } catch {}
}
// webhook 绑定目标：主控域名 LINK_HOST（yss.xccde.nyc.mn，Worker 转发到 IDX 主控）。
// 旧逻辑只允许 *.unikraft.app，主控迁 IDX 后本地改的 yss 绑定没进 GitHub，
// keepalive 拉新代码重启后 secret 被账本旧值覆盖又不重绑，Telegram 投递全 401
// （2026-12-21 用户批量磁力没入队实测）。允许 LINK_HOST/cfg.publicHost/unikraft。
const webhookTargetHost = () => LINK_HOST || cfg.publicHost || '';
const webhookHostAllowed = host => !!host && !host.includes('localhost') && host !== OLD_HOST
  && (host === LINK_HOST || host === cfg.publicHost || host.endsWith('.unikraft.app'));
let lastWebhookBindAt = 0, lastWebhook2BindAt = 0;
async function bindWebhook(host) {
  host = host || webhookTargetHost();
  if (PASSIVE || !BOT_TOKEN || REDIRECT_ONLY || !webhookHostAllowed(host)) return null; // 第二线/待命绝不绑 webhook
  if (!WEBHOOK_SECRET) { WEBHOOK_SECRET = cfg.webhookSecret || crypto.randomBytes(24).toString('hex'); cfg.webhookSecret = WEBHOOK_SECRET; try { saveCfg(); } catch {} }
  lastWebhookBindAt = Date.now();
  const j = await tg('setWebhook', { url: `https://${host}/webhook`, secret_token: WEBHOOK_SECRET || undefined, allowed_updates: ['message', 'channel_post', 'edited_channel_post', 'my_chat_member'] }).catch(() => null);
  if (j?.ok) { webhookBoundHost = host; console.log('webhook 已绑到', host); refreshWebhookInfo().catch(() => {}); }
  else console.error('webhook 绑定失败:', j?.description || '无响应');
  return j;
}
// 记住本机域名（存持久卷 cfg，不进 Prisma 备份，免得换实例恢复出旧域名）；域名变了就重绑
let webhook2BoundHost = '';
const webhook2Diag = { info: null, infoAt: null };
async function refreshWebhook2Info() {
  if (!BOT_TOKEN_2) return;
  const j = await tg2('getWebhookInfo', {}).catch(() => null);
  if (j?.ok && j.result) {
    let host = null, pathName = null;
    try { const u = new URL(j.result.url || ''); host = u.host; pathName = u.pathname; } catch {}
    webhook2Diag.info = { host, path: pathName, allowedUpdates: j.result.allowed_updates || null,
      pending: j.result.pending_update_count ?? null,
      lastErrorAt: j.result.last_error_date ? new Date(j.result.last_error_date * 1000).toISOString() : null,
      lastError: j.result.last_error_message || null };
    webhook2Diag.infoAt = new Date().toISOString();
  }
}
async function bindWebhook2(host) {
  host = host || webhookTargetHost();
  if (PASSIVE || !BOT_TOKEN_2 || REDIRECT_ONLY || !webhookHostAllowed(host)) return null;
  if (!WEBHOOK_SECRET_2) { WEBHOOK_SECRET_2 = cfg.webhookSecret2 || crypto.randomBytes(24).toString('hex'); cfg.webhookSecret2 = WEBHOOK_SECRET_2; try { saveCfg(); } catch {} }
  lastWebhook2BindAt = Date.now();
  const j = await tg2('setWebhook', { url: `https://${host}/webhook2`, secret_token: WEBHOOK_SECRET_2 || undefined, allowed_updates: ['message'] }).catch(() => null);
  if (j?.ok) { webhook2BoundHost = host; console.log('第二机器人 webhook 已绑到', host); refreshWebhook2Info().catch(() => {}); }
  else console.error('第二机器人 webhook 绑定失败:', j?.description || '无响应');
  return j;
}
// webhook 自愈：Telegram 侧 host 不是 LINK_HOST、或最近错误 401（secret 不一致），
// 用当前 secret 重绑 LINK_HOST。限频 5 分钟/机器人，health 和看门狗都可调。
function maybeHealWebhooks() {
  if (PASSIVE || REDIRECT_ONLY) return;
  const target = webhookTargetHost(); if (!target) return;
  const bad = info => info && (info.host !== target || /401/.test(String(info.lastError || '')));
  if (BOT_TOKEN && bad(webhookDiag.info) && Date.now() - lastWebhookBindAt > 5 * 60 * 1000)
    bindWebhook(target).catch(() => {});
  if (BOT_TOKEN_2 && bad(webhook2Diag.info) && Date.now() - lastWebhook2BindAt > 5 * 60 * 1000)
    bindWebhook2(target).catch(() => {});
}
function noteHost(req) {
  if (PASSIVE) return; // 第二线/待命不记域名、不绑 webhook
  const host = hostOf(req);
  if (!host || host.includes('localhost') || host === OLD_HOST || REDIRECT_ONLY) return;
  if (host !== LINK_HOST && !host.endsWith('.unikraft.app')) return; // 只认主控域名/unikraft 原域名
  if (host.endsWith('.unikraft.app') && cfg.publicHost !== host) { cfg.publicHost = host; try { saveCfg(); } catch {} }
  const target = webhookTargetHost();
  if (BOT_TOKEN && webhookBoundHost !== target) bindWebhook(target).catch(() => {});
  if (BOT_TOKEN_2 && webhook2BoundHost !== target) bindWebhook2(target).catch(() => {});
}

/** 完成地址另发一份到地址频道（只地址不分片）。失败只记日志：
 *  私聊那条才是主通知，不能因为地址频道抖动把完成通知拖失败/重复发。
 *  excludeId 是已发过同一条的会话，避免地址频道和私聊是同一个时重复。 */
async function notifyAddressChannel(text, excludeId) {
  if (!addressChannel() || String(ADDRESS_CHAT_ID) === String(excludeId || '')) return false;
  const sent = await tgSend(ADDRESS_CHAT_ID, text).catch(() => null);
  if (!sent?.ok) console.error('地址频道发送失败（私聊通知不受影响）');
  return !!sent?.ok;
}

/** 网页上传完成后，在机器人会话里显示下载地址（文件消息保留不删），地址频道同步一份 */
async function notifyStorageAddress(row, req) {
  const target = notifyChatId();
  const text = `📥 ${row.fileName}（${fmtSize(row.sizeBytes)}）\n▶️ 播放地址：${playUrl(row.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}`;
  if (target) await tgSend(target, text);
  await notifyAddressChannel(text, target);
}

/** 文件名兜底：电报很多类型不带 file_name（图片/贴纸/动画/语音…），
 *  Prisma 的 fileName 是必填，绝不能传 null/空。 */
function safeFileName(name, fallbackExt = 'bin') {
  const n = String(name ?? '').trim();
  return n || `file-${Date.now()}.${fallbackExt}`;
}
/** 分享/下载用的原文件名：去掉旧版分片后缀（xxx.mp4.part / xxx.mp4.part1 → xxx.mp4），
 *  保证 mp4 等扩展名在最后，不多加尾巴。 */
function cleanShareName(name, fallbackExt = 'bin') {
  return safeFileName(String(name ?? '').trim().replace(/\.part\d*$/i, ''), fallbackExt);
}
/** 分片存电报时保持原文件名，一律不加后缀（不要 xxx.mp4.part1，也不要 xxx.part1.mp4），
 *  电报里看到的就是原名；分片顺序靠 Prisma 里的 chunks 记录，不靠文件名。 */
function chunkName(name) {
  return cleanShareName(name);
}
const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'application/pdf': 'pdf',
};

/** 从一条 Telegram 消息里提取文件信息 */
function extractFile(msg) {
  if (!msg) return null;
  const f = msg.document || msg.video || msg.audio || msg.voice || msg.animation ||
    msg.sticker || msg.video_note ||
    (Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1] : null);
  if (!f || !f.file_id) return null;
  const mimeType = f.mime_type || (msg.photo ? 'image/jpeg' : msg.sticker ? 'image/webp' : null);
  const ext = EXT_BY_MIME[mimeType] ||
    (msg.photo ? 'jpg' : msg.video || msg.video_note || msg.animation ? 'mp4'
      : msg.audio ? 'mp3' : msg.voice ? 'ogg' : msg.sticker ? 'webp' : 'bin');
  const rawName = String(f.file_name ?? '').trim();
  return {
    fileId: f.file_id, fileUniqueId: f.file_unique_id || null,
    fileName: rawName || `telegram-${msg.message_id ?? Date.now()}.${ext}`,
    mimeType,
    sizeBytes: f.file_size != null ? BigInt(f.file_size) : null,
  };
}

function parseChunks(row) {
  try { const c = JSON.parse(row?.chunks || 'null'); return Array.isArray(c) && c.length ? c : null; }
  catch { return null; }
}
let onShareSaved = null; // 转码模块挂钩：视频下好/上传后后台排队生成 720/480
async function saveShare({ file, chatId, messageId, uploaderId, caption, chunks, downloadWorker }) {
  if (!file?.fileId) throw new Error('没拿到电报文件 id，换个文件再试');
  const ext = EXT_BY_MIME[file.mimeType] || 'bin';
  // 入库幂等：同一电报文件重试入库直接返回已有行，不再建重复分享
  if (prisma && file.fileId) {
    const exist = await prisma.fileShare.findFirst({
      where: { telegramFileId: file.fileId, fileName: cleanShareName(file.fileName, ext) },
      orderBy: { createdAt: 'asc' }, select: SHARE_LIST_SELECT }).catch(() => null);
    if (exist) return exist;
  }
  for (let i = 0; i < 5; i++) {
    try {
      const row = await store.create({
        shortCode: shortCode(), fileName: cleanShareName(file.fileName, ext), mimeType: file.mimeType || null,
        sizeBytes: file.sizeBytes, telegramFileId: file.fileId,
        telegramFileUniqueId: file.fileUniqueId,
        chatId: chatId != null ? String(chatId) : null,
        messageId: messageId ?? null,
        uploaderId: uploaderId != null ? String(uploaderId) : null,
        caption: caption || null,
        downloadWorker: downloadWorker || null, // 哪条线路下的：was/sin/vps-us/idx/idx-tw/idx-fr/vela-hk
        chunks: chunks?.length ? JSON.stringify(chunks) : null,
      });
      // 钩子在 worker 模式下不转码、可能不返回 Promise：必须包一层，
      // 直接 .catch 会在新加坡线入库成功后抛错、重试建重复分享行并把任务标失败
      // （2026-12-19 实测：312 片全转存完，任务却 failed）。
      if (onShareSaved) Promise.resolve().then(() => onShareSaved(row)).catch(() => {});
      return row;
    } catch (e) { if (i === 4) throw e; } // shortCode 撞了重试
  }
}

/** 取一片文件流；file_id 失效（换 bot）时用频道原消息 copyMessage 恢复。
 *  getFile 下载地址短时缓存 45 分钟：播放器每次 Range/拖进度都来取片，
 *  不缓存的话每片都要多一趟 getFile 往返，首帧和拖动都慢半拍。 */
const filePathCache = new Map(); // fileId -> {path, exp}
// range={start,end} 时只向电报取需要的字节（播放探头/拖动不用整片 4MB 拉下来）；
// 电报不支持 Range 回 200 时 r._rangeHonored=false，调用方流式跳过 offset。
// signal 用于播放器断开时取消预取，别白占带宽和连接。
async function fetchTelegramChunk(fileId, chatIdRaw, messageId, backup, range, signal, opts = {}) {
  const tryGet = async id => {
    const headers = {};
    if (range) headers.Range = `bytes=${range.start}-${range.end}`;
    const opts = { headers, ...(signal ? { signal } : {}) };
    const accept = r => {
      if (!r || !(r.status === 200 || r.status === 206)) return null;
      r._rangeHonored = !!range && r.status === 206;
      // 分片兜底：声明长度不足（坏片/截断）不算成功，换备份位置重试，
      // 别把短读交给播放器误报解码错误（2027-01-02 秘蜜 chunk33）。
      const cl = Number(r.headers?.get?.('content-length') || 0);
      if (range && cl > 0) {
        const need = r._rangeHonored ? range.end - range.start + 1 : range.end + 1;
        if (cl < need) { try { r.body?.cancel?.(); } catch {} return null; }
      }
      return r;
    };
    const cached = filePathCache.get(id);
    if (cached && cached.exp > Date.now()) {
      const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${cached.path}`, opts).catch(() => null);
      if (accept(r)) return r;
      if (r && r.status === 416 && range) // 记录大小与实际不符：退回整片取，调用方切片
        return accept(await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${cached.path}`,
          { ...(signal ? { signal } : {}) }).catch(() => null));
      filePathCache.delete(id); // 地址过期/失效，清掉走正常 getFile
    }
    const j = await tg('getFile', { file_id: id });
    if (!j?.ok) return null;
    filePathCache.set(id, { path: j.result.file_path, exp: Date.now() + 45 * 60 * 1000 });
    if (filePathCache.size > 2000) filePathCache.clear();
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${j.result.file_path}`, opts);
    if (accept(r)) return r;
    if (r.status === 416 && range)
      return accept(await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${j.result.file_path}`,
        { ...(signal ? { signal } : {}) }).catch(() => null));
    return null;
  };
  // 双频道：主位置和备份位置都试。先用现成 file_id（便宜），
  // 都不行再逐个用原消息 copyMessage 恢复（换 bot 后 file_id 全失效、
  // 或主频道被封时靠备份频道原消息恢复）。
  let locs = locationsFor({ fileId, chatId: chatIdRaw, messageId, backup });
  if (opts.backupFirst && locs.length > 1) locs = [...locs.slice(1), locs[0]];
  if (!opts.copyOnly) for (const loc of locs) {
    if (!loc.fileId) continue;
    const r = await tryGet(loc.fileId).catch(() => null);
    if (r) return r;
  }
  for (const loc of locs) {
    const chatId = Number(loc.chatId);
    if (!(chatId < 0) || !loc.messageId) continue;
    const copy = await tg('copyMessage', { chat_id: chatId, from_chat_id: chatId, message_id: loc.messageId }).catch(() => null);
    const m = copy?.result;
    if (!m) continue;
    const f = extractFile(m);
    const r = f ? await tryGet(f.fileId).catch(() => null) : null;
    await tg('deleteMessage', { chat_id: chatId, message_id: m.message_id }).catch(() => {});
    if (r) return r;
  }
  return null;
}
const fetchTelegramFile = row => fetchTelegramChunk(row.telegramFileId, row.chatId, row.messageId);
// 打开分享页时后台预热前几片的 getFile 下载地址（只拿地址不下载）：
// 播放器第一下 Range 不用再多等一趟 getFile 往返，首帧更快。
function warmChunkPaths(chunks, n = 4) {
  for (const c of (chunks || []).slice(0, n)) {
    const id = c?.fileId;
    if (!id || (filePathCache.get(id)?.exp || 0) > Date.now()) continue;
    tg('getFile', { file_id: id }).then(j => {
      if (j?.ok) filePathCache.set(id, { path: j.result.file_path, exp: Date.now() + 45 * 60 * 1000 });
    }).catch(() => {});
  }
}

/** copyMessage 镜像一片到目标频道（电报服务端复制，不占源站流量） */
async function copyChunkTo(fromChatId, messageId, toChatId, rec) {
  const j = await tg('copyMessage', { chat_id: toChatId, from_chat_id: fromChatId,
    message_id: messageId, disable_notification: true }).catch(e => ({ ok: false, description: e.message }));
  if (j?.ok) {
    // copyMessage 只回 MessageId（无 chat/文件），fileId 留空靠 chatId+messageId 恢复
    const m = j.result;
    const f = extractFile(m) || {};
    return { fileId: f.fileId || null, fileUniqueId: f.fileUniqueId || null,
      chatId: String(m.chat?.id ?? toChatId), messageId: m.message_id };
  }
  const copyErr = j?.description || 'copyMessage 失败';
  // 兜底：原消息没了（旧频道/私聊片）时用现成 fileId 在备份频道重发一份，
  // 电报服务端按 fileId 复制、不经本机流量。限流不兜底，等重试节奏。
  if (rec?.fileId && !j?.parameters?.retry_after) {
    const j2 = await tg('sendDocument', { chat_id: toChatId, document: rec.fileId,
      disable_notification: true }).catch(e => ({ ok: false, description: e.message }));
    if (j2?.ok) {
      const m = j2.result;
      const f = extractFile(m) || {};
      return { fileId: f.fileId || rec.fileId, fileUniqueId: f.fileUniqueId || rec.fileUniqueId || null,
        chatId: String(m.chat?.id ?? toChatId), messageId: m.message_id };
    }
    const err = new Error(`${copyErr}；fileId 兜底重发也失败：${j2?.description || 'sendDocument 失败'}`);
    err.retryAfter = j2?.parameters?.retry_after || 0;
    throw err;
  }
  const err = new Error(copyErr);
  err.retryAfter = j?.parameters?.retry_after || 0;
  throw err;
}
/** 双频道镜像：主分片存好后镜像一份到第二频道；失败不拖垮下载，后台回填补齐。
 *  单 owner：同一片另一线正在镜像时本线跳过不重复补（回填会识别已补并落库）。 */
async function mirrorToBackup(rec) {
  if (!BACKUP_CHAT_ID || !needsMirror(rec, BACKUP_CHAT_ID)) return rec;
  const key = `mirror:${rec.chatId}:${rec.messageId}:${BACKUP_CHAT_ID}`;
  let r;
  try {
    r = await shardLock.withLock(key, 3 * 60 * 1000,
      () => mirrorRecord(rec, BACKUP_CHAT_ID, copyChunkTo));
  } catch (e) {
    console.error('分片镜像锁失败（后台回填会补）:', e.message);
    return rec;
  }
  if (r.skipped) console.log('镜像跳过：另一条线正在补同一片，本线不重复补', rec.messageId);
  else if (!r.result) console.error('分片镜像到备份频道失败（后台回填会补）:', rec.backupError);
  return rec;
}

/** 把一片发到电报存档会话，返回片信息（双频道时含 backup 镜像位置） */
async function sendChunkToTelegram(buffer, name, mimeType) {
  const fd = new FormData();
  fd.append('chat_id', STORAGE_CHAT_ID);
  fd.append('disable_notification', 'true'); // 分片静默发送，不刷屏提醒
  fd.append('document', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), name);
  // 必须有超时：上传挂住会堵死流式读片，下载还在囤内存分片直到 OOM（2026-12-16 实测）
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`,
    { method: 'POST', body: fd, signal: AbortSignal.timeout(120000) });
  const j = await r.json().catch(() => null);
  if (!j?.ok) throw new Error('发到电报失败：' + (j?.description || r.status));
  const msg = j.result;
  const f = extractFile(msg) || {};
  if (!f.fileId) throw new Error('电报没返回文件 id');
  const rec = { fileId: f.fileId, fileUniqueId: f.fileUniqueId || null,
    chatId: String(msg.chat.id), messageId: msg.message_id, size: buffer.length };
  return mirrorToBackup(rec);
}


// ---------- 双频道回填镜像：旧分片/镜像失败的分片后台补齐到第二频道 ----------
// 接上第二频道时跑一轮，之后每 30 分钟扫一轮（补下载间隙/失败的片）；
// 全部齐了就静默。逐片 copyMessage + 间隔防电报限流，断了重启会接着扫（已镜像的跳过）。
const mirrorState = { running: false, total: 0, done: 0, failed: 0, startedAt: null, finishedAt: null, lastError: '', errors: {} };
async function backfillMirror(reason = '') {
  if (mirrorState.running || !prisma || !BOT_TOKEN || !BACKUP_CHAT_ID) return mirrorState;
  mirrorState.running = true; mirrorState.total = 0; mirrorState.done = 0; mirrorState.failed = 0;
  mirrorState.startedAt = new Date().toISOString(); mirrorState.lastError = ''; mirrorState.errors = {};
  const pace = () => new Promise(r => setTimeout(r, 700));
  // 单 owner 补一片：抢锁失败=另一线正在补同一片，跳过；补前重读最新记录，
  // 已补好的识别跳过；落库合并最新记录，不冲掉别人补好的（重要指令）。
  async function backfillChunks(chunks, readFresh, writeMerged) {
    const missing = chunks.filter(c => needsMirror(c, BACKUP_CHAT_ID));
    if (!missing.length) return;
    mirrorState.total += missing.length;
    for (const c of missing) {
      if (!BACKUP_CHAT_ID) break;
      const key = `mirror:${c.chatId}:${c.messageId}:${BACKUP_CHAT_ID}`;
      let r;
      try {
        r = await shardLock.withLock(key, 3 * 60 * 1000, async () => {
          const fresh = await readFresh().catch(() => null);
          const freshChunk = Array.isArray(fresh) && fresh.find(x => x
            && String(x.chatId) === String(c.chatId) && Number(x.messageId) === Number(c.messageId));
          if (freshChunk?.backup?.messageId) { // 已补好：识别采用，不重复补
            c.backup = freshChunk.backup; delete c.backupError;
            return 'already';
          }
          return mirrorRecord(c, BACKUP_CHAT_ID, copyChunkTo);
        });
      } catch (e) { r = { skipped: false, result: false }; c.backupError = e.message; }
      if (r.skipped) console.log('回填跳过：另一条线正在补同一片', c.messageId);
      else if (r.result) mirrorState.done++;
      else { mirrorState.failed++; mirrorState.lastError = c.backupError || '';
        const ek = (c.backupError || '未知错误').slice(0, 120);
        mirrorState.errors[ek] = (mirrorState.errors[ek] || 0) + 1; }
      await pace();
    }
    const fresh = await readFresh().catch(() => null);
    await writeMerged(mergeMirrorChunks(chunks, fresh));
  }
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT "shortCode","telegramFileId","chatId","messageId","sizeBytes",chunks FROM "FileShare"
       WHERE chunks IS NULL OR chunks='' OR chunks NOT LIKE '%"backup"%' ORDER BY "createdAt" DESC LIMIT 30`).catch(() => []);
    for (const row of rows) {
      if (!BACKUP_CHAT_ID) break; // 中途备份频道被移出就停
      const chunks = parseChunks(row) || (row.messageId && row.chatId
        ? [{ fileId: row.telegramFileId, chatId: row.chatId, messageId: row.messageId, size: Number(row.sizeBytes || 0) }] : null);
      if (!chunks) continue;
      await backfillChunks(chunks,
        async () => {
          const fresh = await prisma.fileShare.findUnique({
            where: { shortCode: row.shortCode }, select: { chunks: true } }).catch(() => null);
          return fresh ? parseChunks(fresh) : null;
        },
        merged => prisma.fileShare.update({ where: { shortCode: row.shortCode },
          data: { chunks: JSON.stringify(merged) } })
          .catch(e => console.error('回填镜像落库失败', row.shortCode, e.message)));
    }
    const variants = await prisma.$queryRawUnsafe(
      "SELECT id, chunks_json FROM file_variants WHERE status='done' AND chunks_json <> '' AND chunks_json NOT LIKE '%\"backup\"%' ORDER BY id DESC LIMIT 20").catch(() => []);
    for (const v of variants) {
      if (!BACKUP_CHAT_ID) break;
      let chunks = null; try { chunks = JSON.parse(v.chunks_json || 'null'); } catch {}
      if (!Array.isArray(chunks)) continue;
      await backfillChunks(chunks,
        async () => {
          const freshRows = await prisma.$queryRawUnsafe(
            'SELECT chunks_json FROM file_variants WHERE id=$1', v.id).catch(() => []);
          try { return JSON.parse(freshRows[0]?.chunks_json || 'null'); } catch { return null; }
        },
        merged => prisma.$executeRawUnsafe('UPDATE file_variants SET chunks_json=$1 WHERE id=$2',
          JSON.stringify(merged), v.id).catch(() => {}));
    }
  } catch (e) {
    mirrorState.lastError = e.message;
    console.error('回填镜像出错:', e.message);
  } finally {
    mirrorState.running = false; mirrorState.finishedAt = new Date().toISOString();
    if ((mirrorState.done || mirrorState.failed) && notifyChatId())
      tgSend(notifyChatId(), mirrorState.failed
        ? `🪞 双频道镜像回填：已补 ${mirrorState.done} 片，还有 ${mirrorState.failed} 片没镜像上（${mirrorState.lastError || '电报限流'}），后台会继续自动补，不用管。`
        : `🪞 双频道镜像回填完成：${mirrorState.done} 片已镜像到${backupLabel()}。现在任一频道出事，另一个都能继续播/下。`).catch(() => {});
    console.log(`回填镜像(${reason}) done=${mirrorState.done} failed=${mirrorState.failed} total=${mirrorState.total}`);
  }
  return mirrorState;
}


// ---------- 离线下载（电驴/磁力/直链/迅雷等，见 src/offline.js） ----------
const offline = require('./offline')({
  DATA_DIR, MAX_MB, CHUNK_BYTES, fmtSize, cleanShareName, saveShare, sendChunkToTelegram,
  notifyStorageAddress, tgSend, downloadUrl, shareUrl, playUrl, cfg, saveCfg, getNotifyChatId: notifyChatId,
  notifyAddressChannel, getAddressChatId: () => (addressChannel() ? ADDRESS_CHAT_ID : null),
  getBot2NotifyChatId: () => (BOT_TOKEN_2 && BOT2_OWNER_CHAT_ID ? bot2ChatId(BOT2_OWNER_CHAT_ID) : null),
  downloadFetchUrl, getDownloadLineName: () => (downloadLine() ? downloadLine().name : '本机'),
  getLineProxy, workerId: WORKER_ID, workerMode: WORKER_MODE, standby: STANDBY,
  getDownloadWorkerRoute: () => cfg.downloadWorkerRoute || 'auto',
  recordTraffic: (route, rx, tx) => traffic.record(route, rx, tx),
  getTrafficTodayTotal: () => traffic.sample().today.total,
  // 心跳上报本机网卡流量，主控面板全线路汇总（2026-12-23）
  getTrafficReport: () => { const s = traffic.sample(); const p = x => ({ rx: x.rx, tx: x.tx });
    return { play: s.play || null, at: Date.now(), day: trafficDayKey(), since: s.since,
      today: p(s.today), week: p(s.week), month: p(s.month), year: p(s.year || s.month), cumulative: p(s.cumulative || s.year || s.month) }; },
  getPrisma: () => prisma,
  // 自动校正探活：每片只取首字节，下载线执行；主控只在完成通知时查坏片登记
  probeChunk: async (c, row) => {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 15000);
    try {
      const r = await fetchTelegramChunk(c.fileId, c.chatId ?? row.chatId,
        c.messageId ?? row.messageId, c.backup, { start: 0, end: 0 }, ac.signal);
      if (!r) return false;
      const reader = r.body?.getReader?.();
      if (!reader) return false;
      const first = await reader.read().catch(() => null);
      try { await reader.cancel(); } catch {}
      return !!(first && first.value && first.value.length);
    } catch { return false; } finally { clearTimeout(t); }
  },
  ready: () => !prisma ? { ok: false, error: 'Prisma 数据库还没连上：打开 /setup 填直连串保存后再试' }
    : !BOT_TOKEN ? { ok: false, error: '机器人还没配置：打开 /setup 填 BOT_TOKEN' }
    : !STORAGE_CHAT_ID ? { ok: false, error: '先给电报机器人发一次 /start 记下存档会话，再来离线下载' }
    : { ok: true },
});

// 测试线（用户 2026-12-22）：面板一个地址、三条 Unikraft 路线（旧金山/新加坡/华盛顿）限量50MB测速执行，
// 不入正常队列不转存；测好点转入正常队列才走 offline.createTask。
const testLine = createTestLine({ DATA_DIR, workerId: WORKER_ID,
  parseLink: offline.parseLink, getPrisma: () => prisma });

// 一条消息多地址全部入队（无数量上限）：四入口共用，单地址保持原回复，
// 多地址回汇总（展示可截断，入队不截断）。自家 /p//s//d/ 只跳过该条。
const ownHosts = () => [LINK_HOST, NEW_HOST, cfg.publicHost].filter(Boolean);
const submitBatch = (text, req, chatId) =>
  offline.createTasks(text, req, chatId, { ownHosts: ownHosts() });
function batchResultLabel(r) {
  if (r.skippedOwn) return '⏭️ 自家地址跳过';
  if (r.batchDuplicate) return '⏭️ 批内重复剔除';
  if (r.error) return '❌ 错误';
  if (r.alreadyDone) return '✅ 已完成';
  if (r.duplicate) return '⏭️ 重复剔除（已在下载）';
  if (r.retried) return '⚡ 失败重试';
  if (r.task && r.task.status === 'queued') return '⏳ 已排队';
  return '⚡ 开始下载';
}
function batchSummaryText(batch, footer = '') {
  const s = batch.summary;
  const parts = [`共 ${s.total} 个地址`];
  if (s.started) parts.push(`开始 ${s.started}`);
  if (s.queued) parts.push(`排队 ${s.queued}`);
  if (s.duplicate) parts.push(`重复剔除 ${s.duplicate}`);
  if (s.alreadyDone) parts.push(`已完成 ${s.alreadyDone}`);
  if (s.retried) parts.push(`失败重试 ${s.retried}`);
  if (s.skippedOwn) parts.push(`自家跳过 ${s.skippedOwn}`);
  if (s.errors) parts.push(`错误 ${s.errors}`);
  const lines = [`📥 多地址入队汇总：${parts.join('，')}`];
  const show = batch.results.slice(0, 30);
  for (const r of show) {
    const name = String((r.task && r.task.name) || r.link || '').slice(0, 70);
    lines.push(`${batchResultLabel(r)}：${name}${r.error && !r.batchDuplicate ? '（' + String(r.error).slice(0, 100) + '）' : ''}`);
  }
  if (batch.results.length > show.length)
    lines.push(`…还有 ${batch.results.length - show.length} 个已处理，队列里看全部`);
  if (footer) lines.push(footer);
  return lines.join('\n').slice(0, 3800);
}

// ---------- 分辨率档位转码：原画 + 720 + 480，后台排队生成 ----------
const transcode = require('./transcode')({
  DATA_DIR, CHUNK_BYTES, sendChunkToTelegram, mediaKind,
  getPrisma: () => prisma,
  listShares: limit => store.list(limit),
  inputUrlFor: row => `http://127.0.0.1:${PORT}/p/${row.shortCode}`,
  isDownloadBusy: () => offline.health(),
  shardLock, workerId: WORKER_ID,
});
// 转码执行端（2026-12-23 用户拍板从 IDX idx 线挪走，先停待定新家）：
// TRANSCODE_WORKER 单独不再启用，只有将来新家显式 TRANSCODE_ENABLED=1 且非 idx 才转。
const TRANSCODE_HERE = process.env.TRANSCODE_ENABLED === '1' && WORKER_ID !== 'idx';
onShareSaved = row => (TRANSCODE_HERE ? transcode.enqueueShare(row) : null);

// ---------- Prisma 账本预防备份：防 Prisma 被删账本没了、分片对不上号 ----------
// 每 12 小时自动导出全部账本表+机器人配置，管理密码加密后存持久卷并发送到备份频道
// （没接备份频道就发主存档频道）。Prisma 真没了时：新库填 /setup 保存建表后，
// 在 /setup 账本备份卡上传频道里的备份文件+管理密码恢复，只补缺失不覆盖。
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_INTERVAL_MS = Math.max(1, Number(process.env.LEDGER_BACKUP_HOURS || 12)) * 3600000;
const backupState = { running: false, stage: null, stageStartedAt: null, lastOkAt: cfg.ledgerBackupLastOkAt || null,
  lastFile: cfg.ledgerBackupLastFile || null, lastCounts: cfg.ledgerBackupCounts || null,
  // 双频道发送实证落 cfg 持久化，重启不清零（2026-12-22 补：以前重启后 health 证明不了发没发）
  lastError: '', channelOk: cfg.ledgerBackupChannelOk ?? null, channels: cfg.ledgerBackupChannels || null };
// Aiven 影子账本（不切生产）：/setup 填连接串加密存卷，导入快照+只读回放，health 看状态
let configBackupTimer = null;
let configBackupTries = 0;
function scheduleConfigBackup() { // 影子 persist 频繁，合并 5 秒后写账本；失败重试，绝不静默丢影子配置
  if (configBackupTimer) return;
  configBackupTimer = setTimeout(async () => { configBackupTimer = null;
    try { await backupConfigToDb(); configBackupTries = 0; }
    catch (e) { if (++configBackupTries <= 20) { console.error('配置备份账本失败重试', configBackupTries, e.message); scheduleConfigBackup(); } }
  }, configBackupTries ? 15000 : 5000);
  if (configBackupTimer.unref) configBackupTimer.unref();
}
// 主控流量守卫（用户 2026-12-27 定死 ≤5GB/天）：≥4GB 暂停影子自动轮换等非必要后台；
// 备份/完成通知/webhook 永不砍。手动一键轮换不受限（用户明确操作）。
const MAIN_DAILY_CAP_BYTES = 5e9;
function mainTrafficGuard() {
  let today = 0;
  try { today = traffic.sample().today.total || 0; } catch {}
  return { todayBytes: today, capBytes: MAIN_DAILY_CAP_BYTES, level: today >= 4.5e9 ? 2 : today >= 4e9 ? 1 : 0 };
}
// 重查询并发闸（2026-12-28 防堵）：面板预热/流量汇总/备份导出等重查询
// 同时最多 2 条，给心跳/完成通知/claim 留连接；等待超时放行防死锁。
const heavyDbGate = dbGuard.createHeavyGate({ max: 1, waitMs: 20000 }); // 面板/备份互斥
const PROCESS_BOOT_AT = Date.now();
// 事件循环延迟观测（2027-01-02 假死修复可观测）：health 直接看堵没堵
let eventLoopDelayHist = null;
try { const { monitorEventLoopDelay } = require('perf_hooks');
  eventLoopDelayHist = monitorEventLoopDelay({ resolution: 20 }); eventLoopDelayHist.enable(); } catch {}
function setBackupStage(stage) { backupState.stage = stage; backupState.stageStartedAt = new Date().toISOString(); }
const BOOT_BACKUP_DELAY_MS = dbGuard.bootBackupDelayMs();
const shadowLedger = createShadowLedger({ getProductionPrisma: () => prisma,
  getProductionUrl: () => process.env.DATABASE_URL || cfg.databaseUrl || '',
  getAdminKeyMaterial: () => ADMIN_KEY(), cfg, saveCfg, backupDir: BACKUP_DIR, passive: PASSIVE,
  getTrafficSnapshot: () => traffic.snapshot(), onPersist: scheduleConfigBackup,
  shouldPauseAuto: () => mainTrafficGuard().level >= 1, shouldDeferHeavy: () => backupState.running || integrateState.running });
// 一键整合（2026-12-25 用户定）：账本再多也只点一次——先整套备份，再逐个影子同步同一份
// 完整快照并校验，最后报哪一槽是最新完整版。迁移时拿最新完整版整套切，不逐个账本凑。
const integrateState = { running: false, stage: '', startedAt: null, finishedAt: null,
  file: null, counts: null, results: [], newestComplete: null, lastError: '',
  ...(cfg.ledgerIntegrateLast || {}) };
// 整合状态落 cfg：主控重启（部署/达拉斯抽风）不能让正在跑的整合无声消失。
// 上一进程留下的 running=true 说明被重启打断，开机自动续跑（2026-12-25 影子5卡40分钟实证：
// 整合被两次部署重启打断，状态只在内存，重启后 running=false 无结果，影子5永远没人同步）。
const integrateInterrupted = !!integrateState.running;
if (integrateInterrupted) {
  integrateState.running = false; integrateState.stage = 'interrupted';
  integrateState.lastError = '上次一键整合被主控重启打断，开机后自动续跑';
}
function persistIntegrate() {
  cfg.ledgerIntegrateLast = { running: integrateState.running, stage: integrateState.stage,
    startedAt: integrateState.startedAt, finishedAt: integrateState.finishedAt,
    file: integrateState.file, counts: integrateState.counts, results: integrateState.results,
    newestComplete: integrateState.newestComplete, lastError: integrateState.lastError || '' };
  try { saveCfg(); } catch {}
}
async function sendBackupToChannel(bufOrFile, name, caption, onlyKeys) {
  // 流式发送（2027-01-02）：传 {filePath,size} 时逐卷异步读，不驻整份 buf
  const isFile = bufOrFile && typeof bufOrFile === 'object' && bufOrFile.filePath;
  const totalSize = isFile ? bufOrFile.size : bufOrFile.length;
  // 主频道+备份频道各发一份，防任一频道被冻结。逐目标顺序错峰发送（间隔3秒，
  // 降低同时撞 Telegram 限流）；单目标遇 429 按 retry_after+1 秒重试、其他错误
  // 指数退避，最多6次总等待封顶5分钟（2026-12-23 主频道两次 retry after 失败实证）。
  // 一边失败不影响另一边，attempts/messageId 带回 health/面板。
  const targets = [
    { key: 'primary', chatId: STORAGE_CHAT_ID, token: BOT_TOKEN },
    { key: 'backup', chatId: BACKUP_CHAT_ID, token: BOT_TOKEN },
    // 用户 2026-12-26 定：备份也发一份到 xlooop_bot 私聊，多一层保险
    { key: 'bot2', chatId: BOT2_OWNER_CHAT_ID, token: BOT_TOKEN_2 },
  ].filter((t, i, a) => t.chatId && t.token && (!onlyKeys || onlyKeys.includes(t.key))
    && a.findIndex(x => String(x.chatId) === String(t.chatId) && x.token === t.token) === i);
  const result = { primary: null, backup: null, bot2: null, errors: {}, attempts: {}, messageIds: {} };
  for (const [i, { key, chatId, token: chatIdToken }] of targets.entries()) {
    if (i > 0) await new Promise(r => setTimeout(r, 3000)); // 错峰
    // 备份超45MB分卷发（电报机器人单文件50MB上限，2027-01-01备份52MB三处
    // 全报Request Entity Too Large）：40MB一卷，卷名 .partNofM，恢复时
    // 按序合并成原 .tgfsbak 再上传。任一卷失败整目标算失败，补发重发全卷。
    const PART = 40 * 1024 * 1024;
    const parts = [];
    if (totalSize <= 45 * 1024 * 1024) parts.push({ start: 0, len: totalSize, name, caption });
    else for (let i = 0, n = Math.ceil(totalSize / PART); i < n; i++)
      parts.push({ start: i * PART, len: Math.min(PART, totalSize - i * PART),
        name: `${name}.part${i + 1}of${n}`,
        caption: caption + `\n📦 分卷 ${i + 1}/${n}（备份超电报50MB上限，恢复时${n}卷按序合并）` });
    let r = { ok: true, attempts: 0 };
    const partIds = [];
    for (const part of parts) {
      const pr = await ledgerBackup.sendWithRetry(async () => {
        let data;
        if (isFile) { const fh = await fs.promises.open(bufOrFile.filePath, 'r');
          try { data = Buffer.alloc(part.len); await fh.read(data, 0, part.len, part.start); }
          finally { await fh.close(); } }
        else data = bufOrFile.subarray(part.start, part.start + part.len);
        const fd = new FormData();
        fd.append('chat_id', chatId); fd.append('disable_notification', 'true');
        fd.append('caption', part.caption);
        fd.append('document', new Blob([data], { type: 'application/octet-stream' }), part.name);
        const resp = await fetch(`https://api.telegram.org/bot${chatIdToken}/sendDocument`,
          { method: 'POST', body: fd, signal: AbortSignal.timeout(90000) });
        const j = await resp.json().catch(() => null);
        if (j?.ok) return { ok: true, messageId: j.result?.message_id || null };
        const error = String(j?.description || ('HTTP ' + resp.status)).slice(0, 200);
        return { ok: false, error, retryAfterSec: ledgerBackup.parseRetryAfter(j, error) };
      });
      r.attempts += pr.attempts || 0;
      if (pr.messageId) partIds.push(pr.messageId);
      if (!pr.ok) { r = { ...pr, attempts: r.attempts }; break; }
    }
    if (r.ok && partIds.length) r.messageId = partIds[0];
    if (partIds.length > 1) (result.partMessageIds ||= {})[key] = partIds;
    result[key] = !!r.ok; result.attempts[key] = r.attempts;
    if (r.messageId) result.messageIds[key] = r.messageId;
    if (!r.ok) { result.errors[key] = r.error; console.error('账本备份发频道失败', key, r.error, 'attempts=' + r.attempts); }
    else if (r.attempts > 1) console.log('账本备份发频道重试成功', key, 'attempts=' + r.attempts);
  }
  return result;
}
// 未发成目标补发队列：失败文件保留本地，pending 落 cfg，重启/每小时检查自动补发
// 只补未确认目标；补成清队列。主控低频：只在开机2分钟与每小时 tick 时查。
let backupResendRunning = false;
async function resendPendingBackup() {
  const pending = cfg.ledgerBackupPending;
  if (!pending || !pending.file || !pending.keys?.length || backupResendRunning || backupState.running) return;
  if (!BOT_TOKEN || !(BACKUP_CHAT_ID || STORAGE_CHAT_ID)) return;
  const file = path.join(BACKUP_DIR, path.basename(pending.file));
  if (!fs.existsSync(file)) { cfg.ledgerBackupPending = null; try { saveCfg(); } catch {} return; }
  backupResendRunning = true;
  try {
    const channels = await sendBackupToChannel({ filePath: file, size: fs.statSync(file).size }, pending.file,
      `🗄️ 账本备份 ${pending.file}（补发）\n这是账本的加密备份（管理密码加密），之前限流没发成，现补发。别删、别开自动删除。`, pending.keys);
    const still = pending.keys.filter(k => !channels[k]);
    cfg.ledgerBackupPending = still.length ? { ...pending, keys: still, lastTryAt: new Date().toISOString() } : null;
    if (backupState.lastFile === pending.file) {
      backupState.channels = { ...(backupState.channels || {}), ...Object.fromEntries(pending.keys.map(k => [k, channels[k]])),
        errors: { ...(backupState.channels?.errors || {}), ...channels.errors },
        attempts: { ...(backupState.channels?.attempts || {}), ...channels.attempts },
        messageIds: { ...(backupState.channels?.messageIds || {}), ...channels.messageIds } };
      for (const k of pending.keys) if (channels[k]) delete backupState.channels.errors[k];
      backupState.channelOk = !!(backupState.channels.primary || backupState.channels.backup);
      cfg.ledgerBackupChannels = backupState.channels; cfg.ledgerBackupChannelOk = backupState.channelOk;
    }
    try { saveCfg(); } catch {}
    console.log('账本备份补发', pending.file, pending.keys.join(','), 'still=', still.join(',') || 'none');
  } catch (e) { console.error('账本备份补发失败:', e.message); }
  finally { backupResendRunning = false; }
}

let backupVerifyRunning=false;
async function verifyLatestBackup(reason='manual', fileName=null, expectedSha256=null){
  if(backupVerifyRunning) return cfg.ledgerBackupVerify||null;
  backupVerifyRunning=true;
  try{
    let name=fileName?path.basename(String(fileName)):null;
    if(!name){ try{name=fs.readdirSync(BACKUP_DIR).filter(f=>f.endsWith('.tgfsbak')).sort().reverse()[0]||null;}catch{} }
    if(!name){ cfg.ledgerBackupVerify={at:new Date().toISOString(),file:null,ok:false,error:'no-local-file',reason}; try{saveCfg();}catch{} return cfg.ledgerBackupVerify; }
    const buf=await fs.promises.readFile(path.join(BACKUP_DIR,name));
    const r=await ledgerBackup.verifyBackupAsync(buf, ADMIN_KEY(), {expectedSha256: expectedSha256||undefined});
    cfg.ledgerBackupVerify={at:new Date().toISOString(),file:name,sha256:r.sha256,ok:r.ok,counts:r.counts,createdAt:r.createdAt,error:r.error||'',reason};
    try{saveCfg();}catch{}
    if(!r.ok){ const key=name+':'+(r.error||''); const last=cfg.ledgerBackupVerifyAlert||{};
      if(last.key!==key || Date.now()-Date.parse(last.at||0)>86400000){ cfg.ledgerBackupVerifyAlert={key,at:new Date().toISOString()}; try{saveCfg();}catch{}
        try{await tgSend(notifyChatId(),'⚠️ 账本备份解密校验失败 '+name+' '+(r.error||''));}catch{} } }
    return cfg.ledgerBackupVerify;
  }catch(e){ cfg.ledgerBackupVerify={at:new Date().toISOString(),file:fileName||null,ok:false,error:String(e.message||e).slice(0,200),reason}; try{saveCfg();}catch{} return cfg.ledgerBackupVerify; }
  finally{backupVerifyRunning=false;}
}

async function runLedgerBackup(reason = 'manual') {
  if (backupState.running) return { ok: false, error: '账本备份正在跑，等它跑完' };
  // 重活严格互斥（2027-01-02 到期备份叠影子/整合假死）：自动备份遇影子
  // 同步或整合在跑就延后下个 tick；整合内部调用 reason=integrate 不拦。
  if (reason === 'auto' && (integrateState.running || shadowLedger.health().rotation?.busySlotId))
    return { ok: false, error: '影子/整合正在跑，自动备份延后' };
  if (!prisma) return { ok: false, error: 'Prisma 还没连上，没法备份账本' };
  if (!adminSet()) return { ok: false, error: '还没设管理密码，备份没法加密' };
  backupState.running = true; setBackupStage('gate-wait');
  try {
    // 备份导出不走事务 statement_timeout：2026-12-28 实测整表导出在事务里被超时
    // 逐表吞成空、生成空备份。重查询闸仍限并发，导出本身只读。
    const data = await heavyDbGate.runExclusive(() => ledgerBackup.exportLedger(prisma, { config: {
      botToken: BOT_TOKEN, storageChatId: STORAGE_CHAT_ID, ownerChatId: OWNER_CHAT_ID,
      storageChatTitle: STORAGE_CHAT_TITLE, storageChatType: STORAGE_CHAT_TYPE,
      backupChatId: BACKUP_CHAT_ID, backupChatTitle: BACKUP_CHAT_TITLE, backupChatType: BACKUP_CHAT_TYPE,
      addressChatId: ADDRESS_CHAT_ID, addressChatTitle: ADDRESS_CHAT_TITLE, addressChatType: ADDRESS_CHAT_TYPE,
      webhookSecret: WEBHOOK_SECRET, adminPasswordHash: ADMIN_PASSWORD_HASH, botUsername: BOT_USERNAME || '',
      botToken2: BOT_TOKEN_2 || '', bot2Username: BOT2_USERNAME || '', bot2OwnerChatId: BOT2_OWNER_CHAT_ID || '', webhookSecret2: WEBHOOK_SECRET_2 || '',
      customLines: cfg.customLines || [], downloadLineId: cfg.downloadLineId || 'local', downloadWorkerRoute: cfg.downloadWorkerRoute || 'auto',
      deletedSeedCustomLineHosts: cfg.deletedSeedCustomLineHosts || [],
      shadowSlots: cfg.shadowSlots || [], shadowDatabaseUrlEnc: cfg.shadowDatabaseUrlEnc || '',
      shadowRotateLast: cfg.shadowRotateLast || null, shadowRotateAt: cfg.shadowRotateAt || null },
      traffic: traffic.snapshot(),
      onProgress: (t, n) => { if (backupState.stage !== t + ':' + n) setBackupStage(t + ':' + n); } }));
    if (!data) { setBackupStage('gate-deferred'); return { ok:false, error:'账本忙，备份延后' }; }
    const name = ledgerBackup.backupFileName();
    setBackupStage('encrypt-stream');
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const filePath = path.join(BACKUP_DIR, name);
    const enc = await ledgerBackup.encryptBackupDataToFileAsync(data, ADMIN_PASSWORD_HASH, filePath);
    setBackupStage('verify-light'); const _vr=await ledgerBackup.verifyBackupFileLightAsync(filePath, ADMIN_KEY(), data.counts); cfg.ledgerBackupVerify={at:new Date().toISOString(),file:name,sha256:_vr.sha256,ok:_vr.ok,counts:_vr.counts,createdAt:_vr.createdAt,error:_vr.error||'',reason:'pre-send'}; try{saveCfg();}catch{} if(!_vr.ok) throw new Error('备份解密校验未过，不发送: '+(_vr.error||''));
    for (const old of ledgerBackup.pruneList(fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.tgfsbak')), 14))
      fs.unlinkSync(path.join(BACKUP_DIR, old));
    const countsText = `文件记录 ${data.counts.FileShare} · 离线任务 ${data.counts.offline_tasks} · 转码档 ${data.counts.file_variants} · 电视台 ${data.counts.tv_channels}`;
    backupState.lastOkAt = new Date().toISOString(); backupState.lastFile = name;
    backupState.lastCounts = data.counts; backupState.lastError = '';
    backupState.channelOk = null; backupState.channels = null;
    cfg.ledgerBackupLastOkAt = backupState.lastOkAt; cfg.ledgerBackupLastFile = name;
    cfg.ledgerBackupCounts = data.counts; try { saveCfg(); } catch {}
    let channels = null;
    if (BOT_TOKEN && (BACKUP_CHAT_ID || STORAGE_CHAT_ID))
      channels = await sendBackupToChannel({ filePath, size: enc.size }, name,
        `🗄️ 账本备份 ${name}\n${countsText}\n这是账本的加密备份（管理密码加密），主/备份频道各一份，xlooop 私聊也一份。账本出事时在 /setup 上传这个文件恢复。别删、别开自动删除。管理密码忘了这份备份解不开。`);
    const channelOk = !!(channels && (channels.primary || channels.backup));
    backupState.lastOkAt = new Date().toISOString(); backupState.lastFile = name;
    backupState.lastCounts = data.counts; backupState.lastError = ''; backupState.channelOk = channelOk;
    backupState.channels = channels;
    cfg.ledgerBackupLastOkAt = backupState.lastOkAt; cfg.ledgerBackupLastFile = name;
    cfg.ledgerBackupCounts = data.counts; cfg.ledgerBackupChannelOk = channelOk;
    cfg.ledgerBackupChannels = channels;
    const failedKeys = channels ? ['primary', 'backup', 'bot2'].filter(k => channels[k] === false) : [];
    cfg.ledgerBackupPending = failedKeys.length ? { file: name, keys: failedKeys, at: new Date().toISOString() } : null;
    setBackupStage('done');
    // 影子事件触发（2027-01-02）：备份刚生成本地文件，错开60秒同步下一槽，
    // 不等6小时定时器凑窗口；与备份重活互斥（backupState.running 已在 finally 前，
    // 延迟后复查），守卫暂停规则在 rotateOnce 内照旧。
    setTimeout(() => { if (!backupState.running) shadowLedger.rotateOnce().catch(() => {}); }, 60000).unref?.();
    try { saveCfg(); } catch {}
    console.log(`账本备份(${reason}) ${name} ${countsText} primary=${channels?.primary} backup=${channels?.backup} bot2=${channels?.bot2}`);
    if (reason !== 'manual' && notifyChatId())
      tgSend(notifyChatId(), `🗄️ 账本备份完成：${name}\n${countsText}\n已存持久卷，主频道${channels?.primary ? '✅' : '❌'} 备份频道${channels?.backup ? '✅' : '❌'}。账本出事时在 /setup 上传备份文件恢复。`).catch(() => {});
    return { ok: true, file: name, counts: data.counts, size: enc.size, channelOk, channels };
  } catch (e) {
    backupState.lastError = e.message;
    console.error('账本备份失败:', e.message);
    if (reason !== 'manual' && notifyChatId())
      tgSend(notifyChatId(), `⚠️ 账本自动备份失败：${e.message}\n下次会自动重试；也可以打开 /setup 手动备份一次。`).catch(() => {});
    return { ok: false, error: e.message };
  } finally { backupState.running = false; }
}
function scheduleLedgerBackup() {
  const tick = () => {
    resendPendingBackup().catch(() => {});
    // 无卷重启后本地备份文件没了（lastOkAt 还新）：影子同步靠本地备份，
    // 没文件就先补备一份，否则影子最长等 12 小时还报错。
    let hasLocal = false;
    try { hasLocal = fs.readdirSync(BACKUP_DIR).some(f => f.endsWith('.tgfsbak')); } catch {}
    // 2026-12-28 防堵：开机补备份延迟15–30分钟错峰+流量守卫level≥1延后，
    // 不再开机2分钟整表导出抢池（堵35分钟实证）；到期24小时没成功仍跑。
    if (cfg.ledgerBackupLastOkAt && (!backupState.lastOkAt || cfg.ledgerBackupLastOkAt > backupState.lastOkAt)) {
      backupState.lastOkAt = cfg.ledgerBackupLastOkAt;
      if (backupState.channelOk == null) backupState.channelOk = cfg.ledgerBackupChannelOk ?? null;
    }
    const d = dbGuard.autoBackupDecision({ hasLocal, lastOkAt: backupState.lastOkAt, channelOk: backupState.channelOk === true,
      now: Date.now(), intervalMs: BACKUP_INTERVAL_MS,
      bootAgeMs: Date.now() - PROCESS_BOOT_AT, bootDelayMs: BOOT_BACKUP_DELAY_MS,
      guardLevel: mainTrafficGuard().level });
    if (d.run) runLedgerBackup('auto').catch(() => {});
    else if (d.reason !== 'not-due') console.log('账本自动备份延后:', d.reason);
  };
  setTimeout(tick, BOOT_BACKUP_DELAY_MS).unref?.(); // 开机补备份错峰15–30分钟
  setInterval(tick, 3600000).unref?.(); // 主控低频：备份到期检查1小时（备份本身12小时不变）
}
async function consolidateLedgers() {
  if (integrateState.running) return { ok: false, error: '一键整合正在跑，等它跑完' };
  const slots = shadowLedger.health().slots.filter(x => x.configured && !x.sameAsProduction);
  if (!slots.length) return { ok: false, error: '还没有已配置的影子槽，先填一个影子再整合' };
  integrateState.running = true; integrateState.stage = 'backup';
  integrateState.startedAt = new Date().toISOString(); integrateState.finishedAt = null;
  integrateState.results = []; integrateState.newestComplete = null; integrateState.lastError = '';
  persistIntegrate();
  try {
    // 自动备份正在跑就等它跑完（最多10分钟），别直接判整合失败
    for (let i = 0; backupState.running && i < 40; i++) await new Promise(r => setTimeout(r, 15000));
    // 1) 先整套备份：全部表+配置+流量一份完整版，双频道都发
    const bk = await runLedgerBackup('integrate');
    if (!bk.ok) throw new Error('整套备份失败，已停下不往影子写：' + (bk.error || '未知错误'));
    integrateState.file = bk.file; integrateState.counts = bk.counts;
    // 2) 每个影子逐个同步同一份完整快照（本地最新备份），一个失败不拖垮其他
    for (const s of slots) {
      integrateState.stage = 'sync:' + s.id; persistIntegrate();
      let lastErr = '';
      for (let attempt = 0; attempt < 40; attempt++) {
        try { await shadowLedger.importSnapshot(s.id); lastErr = ''; break; }
        catch (e) {
          lastErr = String(e.message || e);
          if (!/正在跑/.test(lastErr)) break; // 轮换同步占用时等它结束再接
          await new Promise(r => setTimeout(r, 15000));
        }
      }
      const after = shadowLedger.health().slots.find(x => x.id === s.id) || {};
      const complete = !lastErr && after.verifyOk
        && JSON.stringify(after.counts) === JSON.stringify(bk.counts);
      integrateState.results.push({ slot: s.id, label: s.label, accountHint: s.accountHint || '',
        ok: !!complete, counts: after.counts || null, lastSyncAt: after.lastSyncAt || null,
        error: complete ? '' : (lastErr || after.lastError || '校验计数与整套备份不一致') });
    }
    const done = integrateState.results.filter(x => x.ok)
      .sort((a, b) => String(b.lastSyncAt).localeCompare(String(a.lastSyncAt)));
    integrateState.newestComplete = done[0] || null;
    integrateState.stage = 'done'; integrateState.finishedAt = new Date().toISOString();
    integrateState.running = false; persistIntegrate();
    const okN = done.length, failN = integrateState.results.length - okN;
    return { ok: okN > 0, file: bk.file, counts: bk.counts, results: integrateState.results,
      newestComplete: integrateState.newestComplete,
      msg: `一键整合完成：整套备份 ${bk.file}（文件 ${bk.counts.FileShare} 条），${okN} 个影子同步校验通过`
        + (failN ? `，${failN} 个失败看下面原因` : '')
        + (done[0] ? `。最新完整版是${done[0].label}${done[0].accountHint ? '（' + done[0].accountHint + '）' : ''}，迁移就整套切它，不用逐个账本凑。` : '。没有一个影子校验通过，先看失败原因。') };
  } catch (e) {
    integrateState.stage = 'error'; integrateState.finishedAt = new Date().toISOString();
    integrateState.lastError = String(e.message || e);
    integrateState.running = false; persistIntegrate();
    return { ok: false, error: integrateState.lastError, results: integrateState.results };
  } finally { integrateState.running = false; }
}

// ---------- Web ----------
const app = express();
if (WORKER_MODE) app.use((req, res, next) => {
  // 下载线不开公开面板：根路径与主控同款伪装页；只留健康检查；还没配置时允许 /setup 填 DATABASE_URL 一次
  if (req.path === '/health' || req.path === '/ping' || req.path === '/asm-health') return next();
  // 组装线试点（方案A）：ASSEMBLER=1 或 idx 线（代码认 WORKER_ID，见
  // play-assembler.js）只放行带主控签名的 /p/ 播放组装，签名在 /p/
  // 路由里验；没签名/过期一律 403，不开面板、不当开放代理。
  if (isAssemblerWorker() && /^\/p\/[^/]+$/.test(req.path)) return next();
  if (req.path === '/setup') return next(); // 已配置也可进：保存需管理密码校验，换账本连接串（如 Prisma→Neon）走这里
  if (req.path === '/' || req.path === '/index.html') return res.type('html').send(disguisePage()); // 与主控同款伪装页（隐藏优先，各下载线一致）
  return res.status(404).send('not found');
});
// 区域线路实例（旧金山旧实例 / PROXY_TO 实例）只做反代到华盛顿源站：
// 保留 path+query+Range，播放拖进度走本区域取片；不绑 webhook、不装引擎、不抢机器人。
// 旧分享链接经旧金山域名打开也直接可用，不再 302。
app.use((req, res, next) => {
  const target = PROXY_TO || (hostOf(req) === OLD_HOST ? `https://${NEW_HOST}` : '');
  if (!target) return next();
  // 自带线路 dl-fetch（旧金山跑全量代码）：带线路密钥签名的取源请求在本机线路直接取源，
  // 不绕回华盛顿源站，这样选旧金山下载就真从旧金山出口走。验签在 /dl-fetch 路由里做。
  if (req.path === '/dl-fetch' && LINE_PROXY_SECRET) {
    const url = Buffer.from(String(req.query.u || ''), 'base64url').toString('utf8');
    const exp = Number(req.query.exp || 0);
    if (url && exp > Date.now() && String(req.query.sig || '') === dlFetchLineSig(url, exp)) return next();
  }
  const u = new URL(target + (req.originalUrl || '/'));
  const headers = { ...req.headers, host: u.host, 'x-tgfs-via-host': hostOf(req) }; // 告诉源站这条流量经哪条自带线路进来（流量识别）
  delete headers['content-length'];
  const up = https.request(u, { method: req.method, headers }, r => {
    const h = { ...r.headers };
    if (h.location) h.location = h.location.replace(`https://${NEW_HOST}`, `https://${hostOf(req)}`);
    res.writeHead(r.statusCode, h);
    r.pipe(res);
  });
  up.on('error', e => { if (!res.headersSent) res.status(502).send('线路暂时连不上源站，请换一条线路'); else res.end(); });
  req.pipe(up);
});
// 流量来源自动识别：按 via 标记/转发域名区分外部VPS线路、自带线路、当前服务器直达，
// 统计每条请求的响应字节（+请求体大小），记入每日流量桶与网卡总量对照显示。
// 本机内部请求（转码读 /p/）不计，归到「当前服务器其他」。
app.use((req, res, next) => {
  const h = hostOf(req);
  if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return next();
  const route = classifyRoute({
    via: req.query?.via, viaHost: req.headers['x-tgfs-via-host'],
    forwardedHost: String(req.headers['x-forwarded-host'] || '').split(',')[0],
    host: h, referer: req.headers.referer || req.headers.referrer,
  }, { custom: customLines(), builtin: BUILTIN_LINES });
  let tx = 0, done = false;
  const count = (chunk, enc) => {
    try { if (chunk) tx += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), typeof enc === 'string' ? enc : 'utf8'); } catch {}
  };
  const write = res.write.bind(res), end = res.end.bind(res);
  res.write = (chunk, enc, cb) => { count(chunk, enc); return write(chunk, enc, cb); };
  res.end = (chunk, enc, cb) => { if (chunk && typeof chunk !== 'function') count(chunk, enc); return end(chunk, enc, cb); };
  const finish = () => {
    if (done) return; done = true;
    const rx = Number(req.headers['content-length']) || 0;
    try { traffic.record(route, rx, tx); } catch {}
  };
  res.on('finish', finish); res.on('close', finish);
  next();
});
// 页面 gzip：分享页内联脚本约 99KB，经慢外部线路打开要拉好几秒；
// Cloudflare 入口会自己压，但 Deplexo/serv00/IDX 等外部线路不一定。
// 只压 HTML 页面（/s/ /tv 首页等），视频 /p/ /d/ 绝不碰。
const zlib = require('zlib');
app.use((req, res, next) => {
  const isPage = req.method === 'GET' && /^(\/s\/|\/tv$|\/cinema$|\/$|\/login|\/setup|\/unlock|\/panel$|\/api\/offline$|\/api\/files$|\/health$)/.test(req.path);
  if (!isPage || !/gzip/.test(String(req.headers['accept-encoding'] || ''))) return next();
  const chunks = [];
  const write = res.write.bind(res), end = res.end.bind(res);
  res.write = (chunk, enc, cb) => { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8')); if (typeof enc === 'function') enc(); if (cb) cb(); return true; };
  res.end = (chunk, enc, cb) => {
    if (chunk && typeof chunk !== 'function') chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8'));
    const body = Buffer.concat(chunks);
    const ct = String(res.getHeader('Content-Type') || '');
    if (body.length > 1024 && /(text\/html|application\/json)/.test(ct) && !res.getHeader('Content-Encoding')) {
      const gz = zlib.gzipSync(body, { level: 6 });
      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      return end(gz, typeof chunk === 'function' ? chunk : cb);
    }
    return end(body.length ? body : undefined, typeof chunk === 'function' ? chunk : cb);
  };
  next();
});
const jsonSmall = express.json({ limit: '2mb' });
app.use((req, res, next) => ['/api/upload-complete', '/api/cf-http/chunk'].includes(req.path) ? next() : jsonSmall(req, res, next)); // 分片记录随文件变大，complete 单独放大
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 256 * 1024 * 1024 } }); // 整文件接口进内存，封顶 256MB 防 OOM；大文件走分片上传（无上限）
const uploadChunk = multer({ storage: multer.memoryStorage(), limits: { fileSize: (CHUNK_MB + 1) * 1024 * 1024 } });

// ---------- 页面密码：首页/上传/文件列表要登录，防止别人偷跑流量 ----------
// 用现有管理密码登录（/setup 里设的那个），不用再记一个新密码；
// 登录后 cookie 记住 30 天。分享页 /s 和下载 /d 链接本身带随机码，保持可分享。
const AUTH_COOKIE = 'tgfs_auth';
const AUTH_TTL_MS = 30 * 24 * 3600 * 1000;
function authToken(exp) {
  const sig = crypto.createHmac('sha256', ADMIN_KEY()).update('tgfs:' + exp).digest('hex');
  return exp + '.' + sig;
}
function isAuthed(req) {
  if (!adminSet()) return false;
  if (req.headers['x-admin-password'] && passwordOk(req.headers['x-admin-password'])) return true; // API 客户端
  const raw = String(req.headers.cookie || '').split(';').map(s => s.trim())
    .find(s => s.startsWith(AUTH_COOKIE + '='));
  if (!raw) return false;
  const [exp, sig] = decodeURIComponent(raw.slice(AUTH_COOKIE.length + 1)).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const expect = crypto.createHmac('sha256', ADMIN_KEY()).update('tgfs:' + exp).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function setAuthCookie(req, res) {
  const exp = Date.now() + AUTH_TTL_MS;
  const secure = req.headers['x-forwarded-proto'] === 'https' ||
    (req.headers.host && !req.headers.host.includes('localhost'));
  res.setHeader('Set-Cookie',
    `${AUTH_COOKIE}=${encodeURIComponent(authToken(exp))}; Path=/; Max-Age=${AUTH_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
}
const safeNext = n => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/login') && !n.startsWith('/unlock') && !(DISGUISE_HOME && n === '/')) ? n : HOME_PATH;
// 第二层锁：设了面板密码后，光登录不够，还要解锁才能看首页/电视台/下载等面板功能；
// 分享链接 /s /d /p 不走这里、不受影响。x-admin-password 头是管理凭据本身，直接放行。
const panelSet = () => panelLock.isPanelHash(PANEL_PASSWORD_HASH);
const isUnlockedReq = req => (!!req.headers['x-admin-password'] && passwordOk(req.headers['x-admin-password']))
  || panelLock.isUnlocked(req.headers.cookie, PANEL_PASSWORD_HASH, ADMIN_KEY());
function setUnlockCookie(req, res) {
  if (!panelSet()) return;
  const exp = Date.now() + panelLock.UNLOCK_TTL_MS;
  const secure = req.headers['x-forwarded-proto'] === 'https' ||
    (req.headers.host && !req.headers.host.includes('localhost'));
  res.append('Set-Cookie',
    `${panelLock.UNLOCK_COOKIE}=${encodeURIComponent(panelLock.unlockToken(PANEL_PASSWORD_HASH, ADMIN_KEY(), exp))}; Path=/; Max-Age=${panelLock.UNLOCK_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
}
function requireAuthPage(req, res, next) {
  if (!adminSet()) return res.redirect('/setup'); // 还没设管理密码，先去配置页设
  const d = panelLock.decideAccess({ authed: isAuthed(req), panelSet: panelSet(), unlocked: isUnlockedReq(req) });
  if (d === 'ok') return next();
  const back = encodeURIComponent(req.originalUrl || '/');
  return res.redirect(d === 'unlock' ? '/unlock?next=' + back : '/login?next=' + back);
}
function requireAuthApi(req, res, next) {
  const d = panelLock.decideAccess({ authed: isAuthed(req), panelSet: panelSet(), unlocked: isUnlockedReq(req) });
  if (d === 'ok') return next();
  if (d === 'unlock') return res.status(401).json({ error: '面板已锁定：打开首页输入第二层密码解锁后再试', needUnlock: true });
  return res.status(401).json({ error: '需要先登录：打开首页输入管理密码后再上传' });
}
const loginFails = new Map(); // ip -> {n, until} 简单防爆破
function passwordOk(input) {
  return !!input && panelLock.verifyAdminPassword(String(input), ADMIN_PASSWORD_HASH);
}

const LOGO = require('./logo');
const page = (title, body) => `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#050f1d"><meta name="color-scheme" content="dark"><link rel="icon" type="image/webp" href="${LOGO}"><title>${esc(title === '极速影音中心' ? title : title + ' · 极速影音中心')}</title>
<style>*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;background:#050f1d;color-scheme:dark}
body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#eaf2ff;line-height:1.55;min-height:100vh;background-color:#050f1d;background:radial-gradient(900px 520px at 85% -10%,rgba(29,78,137,.85),transparent 60%),radial-gradient(700px 480px at -10% 30%,rgba(14,116,144,.35),transparent 55%),linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
/* 面板全宽贴边（用户2026-12-23定）：手机左右延伸到头只留9px防贴字，宽屏>1100限1080居中防太散 */
.wrap{width:100%;max-width:none;margin:0 auto;padding:12px 9px 44px}
@media(min-width:1101px){.wrap{max-width:1080px;padding:18px 14px 48px}}
/* 手机下滑到底修复（2026-12-24 用户报刚开始滑不到底）：队列几百行时每行闪烁动画+毛玻璃把安卓滚动拖死。
   横向溢出锁死、离屏行跳过渲染、手机关毛玻璃与排队/失败闪烁（颜色保留）、底部留安全区 */
/* 2026-12-24 滑不动修复：html+body 双 overflow-x:hidden 在安卓上造滚动容器锁死原生滚动；
   改 overflow-x:clip（不造滚动容器）只挂 body，overscroll 放开原生（深色底防露白） */
/* 2026-12-25 电报内置浏览器直接滑不动：html{overflow-y:auto} 在安卓 WebView 造嵌套滚动容器，
   body touch-action:pan-y 又限制手势方向，合起来锁死原生纵滑。只留 body overflow-x:clip 防横溢，
   纵滑完全交原生（touch-action pan-x pan-y=不限制），overscroll 放开 */
html,body{height:auto}
body{overflow-x:clip;max-width:100%;background-color:#050f1d;touch-action:pan-x pan-y;overscroll-behavior-y:auto}
/* 2026-12-24 白屏修复：content-visibility 在安卓上滚动时整屏露白，已撤；改靠限量渲染（排队先80条）+深色底 */
.page-end{text-align:center;color:#7d97b5;font-size:12px;padding:18px 0 6px;letter-spacing:.2em}
@media(max-width:560px){*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
body{background:#050f1d}
.topbar{background:#0a1f38;position:static}.card{background:#0a1e36;box-shadow:none}.row{box-shadow:none;background:#0a1e36}
.stbadge.queued,.pfill.queued,.pfill.failed,.totalspeed,.tcard::after,.region-panel::before,.tcard .tico,.traffic-head .ticon{animation:none!important;filter:none!important}
.region-panel::before,.region-panel::after,.tcard::after{display:none!important}
.region-panel,.tcard,.troute{background:#0a2447!important;box-shadow:none!important}
button,.btn,.stbadge,.workerbadge{box-shadow:none!important}
.wrap{padding-bottom:calc(72px + env(safe-area-inset-bottom,0px))}}
.topbar{position:sticky;top:10px;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;margin-bottom:16px;border-radius:16px;background:rgba(8,25,47,.72);border:1px solid rgba(140,190,255,.28);backdrop-filter:blur(14px);box-shadow:0 10px 30px rgba(0,0,0,.35)}
.brand{display:flex;align-items:center;gap:8px;font-size:19px;font-weight:800;letter-spacing:.02em;white-space:nowrap}.brand .logo{width:28px;height:28px;border-radius:8px;flex:0 0 28px;box-shadow:0 3px 10px rgba(2,132,199,.4)}.brand small{display:block;font-size:11px;font-weight:500;color:#9db8d6;letter-spacing:.14em}
.nav{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.nav a{color:#cfe6ff;text-decoration:none;font-size:13px;padding:7px 12px;border-radius:999px;border:1px solid rgba(140,190,255,.3);background:rgba(255,255,255,.05)}
.nav a:active,.nav a:hover{background:rgba(56,189,248,.22);color:#fff}
h1{font-size:24px;margin:6px 0 14px}h2{font-size:19px;margin:2px 0 8px;word-break:break-all}h3{font-size:16px;margin:2px 0 10px}
.card{background:linear-gradient(160deg,rgba(255,255,255,.09),rgba(255,255,255,.04));border:1px solid rgba(140,190,255,.26);border-radius:18px;padding:18px;margin-top:14px;backdrop-filter:blur(10px);box-shadow:0 12px 32px rgba(0,0,0,.28)}
.card:first-of-type{margin-top:0}
.sec{display:flex;align-items:center;gap:9px;margin:0 0 12px;font-size:16px;font-weight:750}
.srcbadge{display:inline-block;padding:1px 8px;margin-right:6px;border-radius:999px;font-size:11px;font-weight:700;color:#bae6fd;background:linear-gradient(145deg,rgba(56,189,248,.28),rgba(37,99,235,.28));border:1px solid rgba(140,190,255,.45);vertical-align:1px;white-space:nowrap}
.workerbadge{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;margin-right:6px;border-radius:999px;font-size:11px;font-weight:700;vertical-align:1px;white-space:nowrap}
.workerbadge img{width:16px;height:11px;object-fit:cover;border-radius:2px}
.workerbadge.was{color:#dbeafe;background:linear-gradient(145deg,rgba(37,99,235,.45),rgba(30,64,175,.45));border:1px solid rgba(147,197,253,.6)}
.workerbadge.sin{color:#dcfce7;background:linear-gradient(145deg,rgba(22,163,74,.45),rgba(21,128,61,.45));border:1px solid rgba(134,239,172,.6)}
.workerbadge.vps{color:#f3e8ff;background:linear-gradient(145deg,rgba(147,51,234,.45),rgba(107,33,168,.45));border:1px solid rgba(216,180,254,.6)}
.workerbadge.idx{color:#ffedd5;background:linear-gradient(145deg,rgba(234,88,12,.45),rgba(154,52,18,.45));border:1px solid rgba(253,186,116,.6)}
.workerbadge.idxtw{color:#ffe4e6;background:linear-gradient(145deg,rgba(225,29,72,.45),rgba(136,19,55,.45));border:1px solid rgba(253,164,175,.6)}
.workerbadge.cfhttp{color:#ffedd5;background:linear-gradient(145deg,rgba(249,115,22,.55),rgba(194,65,12,.55));border:1px solid rgba(253,186,116,.75)}
.workerbadge.vpsfilm{color:#ede9fe;background:linear-gradient(145deg,rgba(124,58,237,.55),rgba(76,29,149,.55));border:1px solid rgba(196,181,253,.75)}
.workerbadge.idxfr{color:#eff6ff;background:linear-gradient(90deg,rgba(37,99,235,.55),rgba(248,250,252,.35),rgba(220,38,38,.55));border:1px solid rgba(191,219,254,.65)}
.workerbadge.velahk{color:#ffe4e6;background:linear-gradient(145deg,rgba(220,38,38,.55),rgba(153,27,27,.55));border:1px solid rgba(254,202,202,.7)}
.workerbadge.probe{color:#042f2e;background:linear-gradient(145deg,#2dd4bf,#14b8a6);border:1px solid #5eead4;box-shadow:0 0 10px rgba(45,212,191,.65)}
.workerbadge.tsdl{color:#ecfeff;background:linear-gradient(145deg,rgba(8,145,178,.65),rgba(21,94,117,.65));border:1px solid #67e8f9}
.probebadge{display:inline-block;padding:1px 8px;margin-right:6px;border-radius:999px;font-size:11px;font-weight:800;vertical-align:1px;white-space:nowrap}
.probebadge.probing{color:#451a03;background:linear-gradient(145deg,#fbbf24,#f59e0b);border:1px solid #fde68a;box-shadow:0 0 10px rgba(245,158,11,.6)}
.probebadge.verified{color:#0f172a;background:linear-gradient(145deg,#ffffff,#e2e8f0);border:1px solid #ffffff;box-shadow:0 0 14px rgba(255,255,255,.85)}
.row.task-probe-verified{border-left:5px solid #ffffff!important;background:rgba(255,255,255,.16)!important;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35),0 0 14px rgba(255,255,255,.25)}
.stbadge.probe-verified{color:#0f172a;background:linear-gradient(145deg,#ffffff,#e2e8f0);border:1px solid #ffffff;box-shadow:0 0 12px rgba(255,255,255,.8)}
.pbar.probe-verified{height:12px;background:rgba(255,255,255,.16);border:1px solid #ffffff}
.pfill.probe-verified{background:repeating-linear-gradient(45deg,#ffffff 0 14px,#e2e8f0 14px 28px,#f8fafc 28px 42px);background-size:60px 100%;box-shadow:0 0 14px rgba(255,255,255,.85);animation:pflow 1s linear infinite,qblink 1.2s ease-in-out infinite}
.plabel.probe-verified{color:#ffffff}
.row.task-probe-probing{border-left:5px solid #f59e0b!important;background:rgba(245,158,11,.12)!important}
.probe-live-row{display:flex;gap:10px;align-items:center;margin:8px 0;padding:12px;border:2px solid #2dd4bf;border-left:8px solid #2dd4bf;border-radius:14px;background:linear-gradient(145deg,rgba(45,212,191,.28),rgba(13,148,136,.12));box-shadow:0 0 18px rgba(45,212,191,.55);color:#ecfdf5}
.probe-live-row .probe-dot{width:12px;height:12px;flex:0 0 12px;border-radius:50%;background:#2dd4bf;box-shadow:0 0 14px #2dd4bf;animation:stpulse 1s ease-in-out infinite}
.probe-live-row.offline{border-color:#64748b;border-left-color:#64748b;background:rgba(100,116,139,.16);box-shadow:none}.probe-live-row.offline .probe-dot{background:#94a3b8;box-shadow:none;animation:none}
.probe-live-main{flex:1;min-width:0;word-break:break-all}.probe-live-main b{font-size:16px}.probe-live-main small{color:#99f6e4}
.probe-live-arrow{flex:0 0 auto;text-align:center;color:#ffffff;text-shadow:0 0 10px rgba(255,255,255,.8);font-weight:900;font-size:12px;line-height:1.35}
.sec .chip{width:30px;height:30px;flex:0 0 30px;display:grid;place-items:center;border-radius:10px;background:linear-gradient(145deg,rgba(56,189,248,.35),rgba(37,99,235,.35));border:1px solid rgba(140,190,255,.4);font-size:15px}
.sec small{margin-left:auto;font-weight:500;text-align:right}
.notice{border-color:rgba(250,204,21,.45);background:linear-gradient(160deg,rgba(250,204,21,.12),rgba(255,255,255,.04))}
.storage{display:flex;gap:10px;align-items:flex-start}.storage .dot{width:9px;height:9px;flex:0 0 9px;margin-top:7px;border-radius:50%;background:#4ade80;box-shadow:0 0 10px #4ade80}
a{color:#7cc4ff;text-decoration:none}a:hover{text-decoration:underline}
button,.btn{background:linear-gradient(92deg,#0284c7,#2563eb);color:#fff;border:1px solid rgba(186,230,253,.35);border-radius:12px;padding:11px 18px;min-height:44px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;font-size:15px;font-weight:650;font-family:inherit;box-shadow:0 6px 16px rgba(2,132,199,.3)}
button:active,.btn:active{transform:translateY(1px)}button:disabled{opacity:.45;cursor:not-allowed;box-shadow:none}
.btn.ghost,button.ghost{background:rgba(255,255,255,.07);border-color:rgba(140,190,255,.35);box-shadow:none;color:#dbeafe}
input,textarea,select{width:100%;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid rgba(140,190,255,.35);background:rgba(2,12,27,.55);color:#fff;margin:7px 0;font-size:16px;font-family:inherit;outline:none}
input:focus,textarea:focus,select:focus{border-color:#38bdf8;box-shadow:0 0 0 3px rgba(56,189,248,.22)}
input[type=file]{padding:14px;border-style:dashed;background:rgba(14,165,233,.07)}
input[type=checkbox]{width:20px;height:20px;flex:0 0 20px;accent-color:#0ea5e9}
textarea{word-break:break-all;resize:vertical}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 12px;margin:8px 0;border:1px solid rgba(140,190,255,.16);border-radius:14px;background:rgba(255,255,255,.045)}
.row>div{min-width:0;word-break:break-all}.ops{width:auto!important;margin:0!important;padding:8px 10px!important;min-height:38px;font-size:14px!important}.row .btn,.row button{padding:8px 14px;min-height:38px;font-size:14px;white-space:nowrap}
small{color:#9db8d6}
.pbar{height:9px;border-radius:99px;background:rgba(140,190,255,.16);overflow:hidden;margin-top:8px;min-width:160px}
.pfill{height:100%;border-radius:99px;background:linear-gradient(90deg,#0284c7,#38bdf8);box-shadow:0 0 10px rgba(56,189,248,.55);transition:width .6s}
.pfill.done{background:linear-gradient(90deg,#16a34a,#4ade80)}.pfill.failed{background:linear-gradient(90deg,#dc2626,#f87171)}
.pfill.searching{width:35%!important;background:repeating-linear-gradient(45deg,#0284c7 0 12px,#38bdf8 12px 24px);animation:pslide 1.1s linear infinite}
@keyframes pslide{from{transform:translateX(-60%)}to{transform:translateX(260%)}}
/* 任务状态一目了然（用户定）：下载中醒目动态、排队灰虚线等待、暂停/失败/完成不混淆 */
.row.task-downloading,.row.task-uploading{border-left:5px solid #38bdf8;background:rgba(14,116,233,.13)}
.row.task-queued{border-left:5px solid #a78bfa;background:rgba(139,92,246,.09)}
.row.task-paused{border-left:5px solid #64748b;opacity:.85}
.row.task-failed{border-left:5px solid #ef4444;background:rgba(220,38,38,.12)}
.row.task-cancelled{border-left:5px solid #ef4444}
.row.task-done{border-left:5px solid #22c55e}
.stbadge{display:inline-flex;align-items:center;gap:5px;padding:1px 9px;margin-right:6px;border-radius:999px;font-size:11px;font-weight:800;vertical-align:1px;white-space:nowrap}
.stbadge.downloading,.stbadge.uploading{color:#e0f2fe;background:linear-gradient(145deg,rgba(2,132,199,.75),rgba(14,165,233,.55));border:1px solid #7dd3fc;box-shadow:0 0 10px rgba(56,189,248,.5)}
.stbadge.downloading i,.stbadge.uploading i{width:7px;height:7px;border-radius:50%;background:#4ade80;box-shadow:0 0 8px #4ade80;animation:stpulse 1s ease-in-out infinite}
@keyframes stpulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.75)}}
.stbadge.queued{color:#ede9fe;background:linear-gradient(145deg,rgba(109,40,217,.72),rgba(139,92,246,.55));border:1px solid #c4b5fd;box-shadow:0 0 10px rgba(139,92,246,.5);animation:qblink 1.2s ease-in-out infinite}
@keyframes qblink{0%,100%{filter:brightness(1)}50%{filter:brightness(1.45)}}
.stbadge.paused{color:#e2e8f0;background:rgba(100,116,139,.35);border:1px solid #94a3b8}
.stbadge.failed{color:#fff;background:linear-gradient(145deg,rgba(185,28,28,.9),rgba(220,38,38,.72));border:1px solid #fca5a5;box-shadow:0 0 10px rgba(239,68,68,.55);letter-spacing:.06em}
.stbadge.cancelled{color:#fee2e2;background:rgba(220,38,38,.32);border:1px solid #f87171}
.stbadge.done{color:#dcfce7;background:rgba(22,163,74,.35);border:1px solid #4ade80}
.row.task-seeking{border-left:5px solid #64748b;background:rgba(100,116,139,.08);opacity:.72}
.stbadge.seeking{color:#cbd5e1;background:rgba(100,116,139,.35);border:1px solid #94a3b8;box-shadow:none}
.plabel.seeking{color:#94a3b8}.pfill.seeking{background:linear-gradient(90deg,#475569,#64748b);box-shadow:none}
.livecounts{margin:8px 0;padding:9px 12px;border:1px solid rgba(125,211,252,.4);border-radius:14px;background:rgba(2,32,71,.55);font-weight:800}
/* 正在下载进度条不变（用户定）：原蓝色实条，只改排队为紫色闪烁 */
.pfill.downloading,.pfill.uploading{background:linear-gradient(90deg,#0284c7,#38bdf8);box-shadow:0 0 10px rgba(56,189,248,.55)}
@keyframes pflow{from{background-position:0 0}to{background-position:60px 0}}
.pbar.queued{height:12px;background:rgba(139,92,246,.14);border:1px solid rgba(196,181,253,.65)}
.pfill.queued{width:100%!important;background:repeating-linear-gradient(45deg,#7c3aed 0 14px,#8b5cf6 14px 28px,#c4b5fd 28px 42px);background-size:60px 100%;box-shadow:0 0 12px rgba(139,92,246,.65);animation:pflow 1s linear infinite,qblink 1.2s ease-in-out infinite}
.pbar.paused{border:1px solid rgba(148,163,184,.55)}.pfill.paused{background:linear-gradient(90deg,#475569,#94a3b8);box-shadow:none}
.pbar.failed{height:14px;background:rgba(127,29,29,.35);border:1px solid #f87171}
.pfill.failed{width:100%!important;background:repeating-linear-gradient(45deg,#991b1b 0 14px,#dc2626 14px 28px,#f87171 28px 42px);box-shadow:0 0 12px rgba(239,68,68,.65);animation:qblink 1.2s ease-in-out infinite}
.pfill.failed::after{content:"XXX   XXX   XXX   XXX";display:flex;align-items:center;justify-content:center;height:100%;color:#fff;font-size:10px;line-height:1;font-weight:900;letter-spacing:.18em;text-shadow:0 1px 3px rgba(0,0,0,.65);white-space:nowrap}
.pbar.cancelled{border:1px solid rgba(248,113,113,.55)}
.pbar.done{border:1px solid rgba(74,222,128,.5)}
.plabel{display:flex;justify-content:space-between;gap:8px;margin-top:6px;font-size:12px;font-weight:700}
.plabel.downloading,.plabel.uploading{color:#7dd3fc}.plabel.queued{color:#c4b5fd}.plabel.paused{color:#a8b8cc}
.plabel.failed,.plabel.cancelled{color:#fca5a5}.plabel.done{color:#86efac}@keyframes totalspeedGlow{0%,100%{box-shadow:0 0 8px rgba(37,99,235,.45);filter:brightness(1)}50%{box-shadow:0 0 22px rgba(96,165,250,.95),0 0 6px rgba(255,255,255,.6);filter:brightness(1.25)}}.totalspeed{animation:totalspeedGlow 1.2s ease-in-out infinite;display:inline-flex;align-items:center;gap:6px;color:#fff;background:linear-gradient(135deg,rgba(30,58,138,.9),rgba(37,99,235,.75));border:1px solid rgba(147,197,253,.95);border-radius:999px;padding:8px 14px;font-weight:800;white-space:nowrap;box-shadow:0 0 14px rgba(37,99,235,.5)}.totalspeed small{font-weight:600;opacity:.85}.dedupelog{margin:8px 0;padding:10px 12px;border:1px solid rgba(216,180,254,.45);border-radius:14px;background:rgba(124,58,237,.12)}.dedupelog h4{margin:0 0 6px;font-size:14px;color:#e9d5ff}.dedupelog .drow{padding:6px 0;border-top:1px dashed rgba(216,180,254,.25);font-size:13px;line-height:1.5;word-break:break-all}.dedupelog .drow:first-of-type{border-top:none}.dedupelog small{opacity:.85}.speedkb{color:#fff;background:rgba(2,132,199,.55);border:1px solid rgba(125,211,252,.8);border-radius:999px;padding:1px 8px;white-space:nowrap}
@media(max-width:560px){.pbar{min-width:120px}.plabel{font-size:12.5px}.stbadge{font-size:11.5px;padding:2px 9px}}
video,audio,img.preview{width:100%;max-height:70vh;border-radius:14px;background:#000;margin:10px 0;border:1px solid rgba(140,190,255,.25)}
.btnrow{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.btnrow .btn,.btnrow button{padding:9px 15px;min-height:40px;font-size:14px}
.qbtn{background:rgba(255,255,255,.05);border:1px solid rgba(140,190,255,.45);color:#bcd7f5;box-shadow:none;font-weight:600}
.qbtn.on{background:linear-gradient(92deg,#0284c7,#38bdf8);border-color:#bae6fd;color:#fff;font-weight:850;box-shadow:0 0 0 2px rgba(56,189,248,.45),0 8px 20px rgba(2,132,199,.45)}
.qbtn:disabled{background:rgba(100,116,139,.18);border-color:rgba(148,163,184,.3);color:#94a3b8;opacity:1}
.qnow{align-self:center;font-weight:800;color:#7dd3fc;background:rgba(14,165,233,.14);border:1px solid rgba(56,189,248,.4);border-radius:999px;padding:7px 13px;font-size:14px}
input[type=range].vol{flex:1 1 160px;width:auto;min-width:140px;margin:0;padding:0;border:none;background:transparent;accent-color:#38bdf8;height:40px}
.fold-head{cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent}.fold-head .cnt{margin-left:2px;padding:1px 9px;border-radius:999px;background:rgba(56,189,248,.2);border:1px solid rgba(140,190,255,.4);font-size:12px;font-weight:700}.fold-head .arrow{margin-left:auto;color:#9db8d6;transition:transform .25s;font-size:14px}.fold-head.open .arrow{transform:rotate(180deg)}.fold-body{display:none}.fold-body.open{display:block}
.vwrap{position:relative}.vwrap video{display:block;margin-bottom:0}.qbtn{touch-action:manipulation;-webkit-tap-highlight-color:transparent}.qbtn.switching{outline:2px solid #f59e0b}.qbtn.hostban,.hostban{color:#fff!important;background:#dc2626!important;border:1px solid #fca5a5!important;font-weight:900}.hostban-msg{color:#f87171;font-weight:900}
.playui,.playhead{max-height:900px;overflow:hidden;opacity:1;visibility:visible;transition:opacity .45s ease,max-height .45s ease,visibility .45s,padding .45s ease,margin .45s ease}
body.ui-hidden .playui,body.ui-hidden .playhead{opacity:0;visibility:hidden;pointer-events:none;max-height:0}
body.ui-hidden .topbar.playhead{padding-top:0;padding-bottom:0;margin-bottom:0;border-width:0}
.nowplay{display:inline-flex;align-items:center;gap:5px;margin-left:8px;padding:3px 8px;border-radius:999px;border:1px solid rgba(56,189,248,.35);background:rgba(14,165,233,.1);color:#7dd3fc;font-size:11.5px;font-weight:700;white-space:nowrap;opacity:0;visibility:hidden;transform:translateX(-4px);transition:opacity .35s,transform .35s,visibility .35s}
.nowplay.show{opacity:1;visibility:visible;transform:none}
.nowplay .eq{display:inline-flex;align-items:center;gap:7px}
.nowplay .eq i{width:8px;height:8px;border-radius:50%;animation:dotpulse 1.1s ease-in-out infinite}
.nowplay .eq i:nth-child(1){background:#f43f5e;box-shadow:0 0 10px 2px rgba(244,63,94,.9),0 0 18px rgba(244,63,94,.55)}
.nowplay .eq i:nth-child(2){background:#f59e0b;box-shadow:0 0 10px 2px rgba(245,158,11,.9),0 0 18px rgba(245,158,11,.55);animation-delay:.18s}
.nowplay .eq i:nth-child(3){background:#10b981;box-shadow:0 0 10px 2px rgba(16,185,129,.9),0 0 18px rgba(16,185,129,.55);animation-delay:.36s}
.nowplay .eq i:nth-child(4){background:#8b5cf6;box-shadow:0 0 10px 2px rgba(139,92,246,.9),0 0 18px rgba(139,92,246,.55);animation-delay:.54s}
@keyframes dotpulse{0%,100%{transform:translateY(0) scale(.85);opacity:.6;filter:brightness(.9)}50%{transform:translateY(-3px) scale(1.25);opacity:1;filter:brightness(1.7) saturate(1.4)}}
.nowplay.paused{border-color:rgba(148,163,184,.4);background:rgba(100,116,139,.16);color:#94a3b8}
.nowplay.paused .eq i{animation-play-state:paused;transform:none;opacity:.6;background:#64748b;box-shadow:none}
@media(max-width:560px){.nowplay{margin-left:5px;padding:3px 7px;font-size:11px}.nowplay .eq{gap:6px}.nowplay .eq i{width:7px;height:7px}}
/* 区域识别板块：军蓝极光+耀眼流动条纹+四色圆点（复用正在播放圆点） */
.region-panel{position:relative;overflow:hidden;border:1px solid rgba(125,211,252,.55)!important;background:linear-gradient(115deg,rgba(2,32,71,.92),rgba(8,74,140,.78) 38%,rgba(14,116,144,.72) 68%,rgba(30,27,120,.85))!important;box-shadow:0 0 0 1px rgba(56,189,248,.25),0 12px 34px rgba(2,132,199,.4),inset 0 1px 0 rgba(186,230,253,.45)}
.region-panel::before{content:"";position:absolute;inset:0;pointer-events:none;background:repeating-linear-gradient(115deg,transparent 0 26px,rgba(125,211,252,.16) 26px 30px,rgba(167,139,250,.14) 30px 33px,transparent 33px 62px);background-size:200% 100%;animation:regionstripes 7s linear infinite}
.region-panel::after{content:"";position:absolute;inset:-40% -10%;pointer-events:none;background:radial-gradient(45% 60% at 18% 0%,rgba(56,189,248,.5),transparent 70%),radial-gradient(40% 55% at 85% 100%,rgba(139,92,246,.45),transparent 70%);filter:blur(6px)}
.region-panel>*{position:relative;z-index:1}
@keyframes regionstripes{from{background-position:0 0}to{background-position:200% 0}}
.region-panel .eq{display:inline-flex;align-items:center;gap:7px;margin-left:8px;vertical-align:middle}
.region-panel .eq i{width:8px;height:8px;border-radius:50%;animation:dotpulse 1.1s ease-in-out infinite}
.region-panel .eq i:nth-child(1){background:#f43f5e;box-shadow:0 0 10px 2px rgba(244,63,94,.9)}
.region-panel .eq i:nth-child(2){background:#f59e0b;box-shadow:0 0 10px 2px rgba(245,158,11,.9);animation-delay:.18s}
.region-panel .eq i:nth-child(3){background:#10b981;box-shadow:0 0 10px 2px rgba(16,185,129,.9);animation-delay:.36s}
.region-panel .eq i:nth-child(4){background:#8b5cf6;box-shadow:0 0 10px 2px rgba(139,92,246,.9);animation-delay:.54s}
#regionbar,#linebar.region-panel{border-radius:14px;padding:8px 10px;margin:8px 0;gap:6px}
.region-panel{padding:10px 12px!important;margin-bottom:12px}
.region-panel .eq{gap:6px;margin-left:6px}
.region-panel .eq i{width:7px;height:7px}
#linebar .qbtn{padding:6px 10px;min-height:34px;font-size:13px}
#linebar .qnow{padding:5px 10px;font-size:13px}
.region-oneline .region-line,#linebar.region-panel{white-space:nowrap;overflow-x:auto;scrollbar-width:none;touch-action:pan-x pan-y;overscroll-behavior-x:contain}
.region-oneline .region-line::-webkit-scrollbar,#linebar.region-panel::-webkit-scrollbar{display:none}
#linebar.region-panel{flex-wrap:nowrap}
#linebar .qbtn,#linebar .qnow{flex:0 0 auto}
/* 家庭影院模式：影院黑氛围+氛围光晕+画面增强（适度，不糊不假） */
body.cinema{background:radial-gradient(120% 90% at 50% 0%,#0a1e3d 0%,#02060f 55%,#000 100%)}
body.cinema .card{box-shadow:0 0 0 1px rgba(56,189,248,.18),0 24px 70px rgba(0,0,0,.75),0 0 90px rgba(14,116,233,.22)}
body.cinema .vwrap{border-radius:14px;box-shadow:0 0 60px rgba(14,165,233,.35),0 18px 50px rgba(0,0,0,.8)}
body.cinema .vwrap::after{content:'';position:absolute;inset:0;border-radius:14px;pointer-events:none;z-index:1;background:radial-gradient(115% 100% at 50% 45%,transparent 62%,rgba(0,0,0,.42) 100%)}
body.cinema video{filter:contrast(1.04) saturate(1.07) brightness(1.01);border-color:rgba(125,211,252,.45)}
body.cinema audio{box-shadow:0 0 40px rgba(14,165,233,.3)}
/* HD 增强：对比/饱和/亮度微调（适度，不糊不假）；锐化层由 SVG 滤镜叠加，可与影院模式同开 */
body.hd video{filter:contrast(1.03) saturate(1.05) brightness(1.01)}
body.hd-sharp video{filter:url(#hdsharpen) contrast(1.03) saturate(1.05) brightness(1.01)}
body.cinema.hd video{filter:contrast(1.05) saturate(1.08) brightness(1.01)}
body.cinema.hd-sharp video{filter:url(#hdsharpen) contrast(1.05) saturate(1.08) brightness(1.01)}
.meta{word-break:break-all;background:rgba(2,12,27,.45);border:1px solid rgba(140,190,255,.16);border-radius:12px;padding:10px 12px}
/* 分享页/电视台播放器横向贴边：页面加宽、播放器冲出卡片内边距，两边延伸到边、尽量靠上 */
.wrap:has(.sharecard),.wrap:has(.tvcard){max-width:1180px;padding-top:10px}
.sharecard,.tvcard{padding-top:14px}
.sharecard .vwrap,.tvcard .vwrap{margin:10px -18px 0}
.sharecard .vwrap video,.tvcard .vwrap video{border-radius:0;border-left:none;border-right:none;margin:0}
body.cinema .sharecard .vwrap,body.cinema .sharecard .vwrap::after,body.cinema .tvcard .vwrap,body.cinema .tvcard .vwrap::after{border-radius:0}
@media(max-width:560px){.wrap:has(.sharecard),.wrap:has(.tvcard){padding:6px 0 40px}.wrap:has(.sharecard) .topbar,.wrap:has(.tvcard) .topbar{margin:0 8px 8px}.sharecard,.tvcard{border-left:none;border-right:none;border-radius:0;padding:12px 10px}.sharecard h2{font-size:16px}.sharecard .vwrap,.tvcard .vwrap{margin:8px -10px 0}.sharecard audio,.sharecard img.preview{width:calc(100% + 20px);margin-left:-10px;margin-right:-10px;border-radius:0;border-left:none;border-right:none}.wrap:has(.tvcard) .card:not(.tvcard){margin-left:8px;margin-right:8px}}
.traffic .eq{display:inline-flex;gap:6px;margin-left:2px}.traffic .eq i{width:7px;height:7px;border-radius:50%;animation:dotpulse 1.1s ease-in-out infinite}.traffic .eq i:nth-child(1){background:#f43f5e;box-shadow:0 0 10px 2px rgba(244,63,94,.9)}.traffic .eq i:nth-child(2){background:#f59e0b;box-shadow:0 0 10px 2px rgba(245,158,11,.9);animation-delay:.18s}.traffic .eq i:nth-child(3){background:#10b981;box-shadow:0 0 10px 2px rgba(16,185,129,.9);animation-delay:.36s}.traffic .eq i:nth-child(4){background:#8b5cf6;box-shadow:0 0 10px 2px rgba(139,92,246,.9);animation-delay:.54s}
.traffic{margin:10px 0 2px}.traffic-head{display:flex;align-items:center;gap:8px;font-weight:750;margin-bottom:8px}
.traffic-head .ticon{width:30px;height:30px;display:grid;place-items:center;border-radius:10px;font-size:16px;background:linear-gradient(145deg,#0ea5e9,#6366f1 55%,#a855f7);box-shadow:0 0 14px rgba(56,189,248,.75),0 0 26px rgba(168,85,247,.45);animation:tshine 1.8s ease-in-out infinite}
.traffic-head small{margin-left:auto;font-weight:500;opacity:.75;text-align:right}
.traffic-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
.tcard{position:relative;overflow:hidden;border-radius:14px;padding:10px;border:1px solid rgba(125,211,252,.45);background:linear-gradient(150deg,rgba(2,32,71,.85),rgba(8,74,140,.55) 55%,rgba(76,29,149,.55));box-shadow:inset 0 1px 0 rgba(186,230,253,.4),0 6px 18px rgba(2,132,199,.28)}
.tcard::after{content:"";position:absolute;inset:0;background:linear-gradient(115deg,transparent 30%,rgba(255,255,255,.22) 48%,transparent 62%);background-size:220% 100%;animation:tsweep 3.2s linear infinite;pointer-events:none}
.tcard .tico{font-size:20px;filter:drop-shadow(0 0 6px rgba(125,211,252,.95)) drop-shadow(0 0 14px rgba(168,85,247,.7));animation:tshine 1.8s ease-in-out infinite}
.tcard b{display:block;font-size:15px;margin:2px 0}.tcard small{display:block;line-height:1.55;opacity:.92}
.tcard .dn{color:#38bdf8;font-weight:700;text-shadow:0 0 8px rgba(56,189,248,.8)}
.tcard .up{color:#c084fc;font-weight:700;text-shadow:0 0 8px rgba(192,132,252,.8)}
@keyframes tshine{0%,100%{filter:brightness(1)}50%{filter:brightness(1.45) saturate(1.3)}}
@keyframes tsweep{from{background-position:180% 0}to{background-position:-80% 0}}
.troute{margin-top:8px;border-radius:14px;padding:10px 12px;border:1px solid rgba(125,211,252,.4);background:linear-gradient(150deg,rgba(2,32,71,.8),rgba(14,116,144,.45) 55%,rgba(76,29,149,.45));box-shadow:inset 0 1px 0 rgba(186,230,253,.35)}
.troute .rhead{font-weight:750;display:flex;align-items:center;gap:6px}.troute .rhead.open{margin-bottom:6px}.troute .fold-body{margin-top:2px}.troute .rrow{display:flex;justify-content:space-between;gap:8px;padding:3px 0;font-size:13px}
.troute .rrow b{white-space:nowrap}.troute .vps{color:#fbbf24;text-shadow:0 0 8px rgba(251,191,36,.65)}
.troute .local{color:#38bdf8;text-shadow:0 0 8px rgba(56,189,248,.65)}.troute .builtin{color:#c084fc;text-shadow:0 0 8px rgba(192,132,252,.65)}
.troute small{display:block;margin-top:6px;line-height:1.55}
@media(max-width:560px){.traffic-grid{grid-template-columns:repeat(6,1fr);gap:6px}.traffic-grid .tcard{grid-column:span 2}.traffic-grid .tcard:nth-child(4){grid-column:2/span 2}.tcard{padding:8px}.tcard b{font-size:13px}.tcard small{font-size:11px}.troute .rrow{font-size:12px}}
@media(max-width:560px){.wrap{padding:10px 8px calc(72px + env(safe-area-inset-bottom,0px))}.card{padding:15px 12px;border-radius:16px}.brand{font-size:17px}.brand .logo{width:26px;height:26px;flex-basis:26px}.nav a{padding:6px 10px}.row{align-items:flex-start}button,.btn{width:auto}form>button{width:100%}}</style></head>
<body><div class="wrap">${body}</div></body></html>`;

// ---------- 流媒体电视台 /tv（需登录，用户自己加频道，见 src/tv.js） ----------
const { cinemaBarHtml, cinemaScript } = require('./cinema');
const tv = require('./tv')({ getPrisma: () => prisma, esc, page, requireAuthPage, requireAuthApi,
  playLinesWithIp, flagImg, getProxySecret: () => ADMIN_KEY() + '|' + PANEL_PASSWORD_HASH,
  sharedKeyOk: req => movieKeyOk(req) });
tv.mount(app);

// ---------- 个人影视站 /cinema（需登录+第二层解锁，与首页同级） ----------
// 电报频道分片是大仓库、Prisma 是账本，这里只做海报墙门面：读账本已完成文件，
// 下载完自动上架；点海报进现有 /s/ 播放器（线路/画质/KMPlayer 沿用）。不公开。
const POSTER_DIR = path.join(DATA_DIR, 'posters'); // 抽帧封面缓存（可再生小图，上限 200 张自动清旧）
const posterQueue = []; const posterQueued = new Set(); let posterRunning = false;
function posterPaths(code) {
  const safe = String(code).replace(/[^A-Za-z0-9_-]/g, '');
  return { jpg: path.join(POSTER_DIR, safe + '.jpg'), fail: path.join(POSTER_DIR, safe + '.fail') };
}
function prunePosters() {
  try {
    const files = fs.readdirSync(POSTER_DIR).filter(f => f.endsWith('.jpg'))
      .map(f => ({ f, t: fs.statSync(path.join(POSTER_DIR, f)).mtimeMs })).sort((a, b) => a.t - b.t);
    for (const x of files.slice(0, Math.max(0, files.length - 200)))
      fs.unlinkSync(path.join(POSTER_DIR, x.f));
  } catch {}
}
function extractPoster(code) {
  return new Promise(resolve => {
    const bin = fs.existsSync(path.join(DATA_DIR, 'ffmpeg', 'ffmpeg'))
      ? path.join(DATA_DIR, 'ffmpeg', 'ffmpeg')
      : ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(x => fs.existsSync(x)) || null;
    if (!bin) return resolve(false); // ffmpeg 还没装好：先占位，转码装好后下次自动抽
    const { jpg, fail } = posterPaths(code);
    const tmp = jpg + '.tmp.jpg';
    const { execFile } = require('child_process');
    const run = seek => execFile(bin,
      ['-nostdin', '-loglevel', 'error', '-ss', String(seek),
       '-i', `http://127.0.0.1:${PORT}/p/${code}`,
       '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-y', tmp],
      { timeout: 45000 }, err => {
        let ok = false;
        try { ok = !err && fs.statSync(tmp).size > 2048; } catch {}
        if (ok) { try { fs.renameSync(tmp, jpg); fs.unlinkSync(fail); } catch {} prunePosters(); return resolve(true); }
        try { fs.unlinkSync(tmp); } catch {}
        if (seek > 5) return run(5); // 短片 90 秒处没帧，退到 5 秒再抽一次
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
  try { if (Date.now() - fs.statSync(fail).mtimeMs < 86400000) return; } catch {} // 失败一天内不重试，免拖源站
  posterQueued.add(code); posterQueue.push(code);
  if (posterRunning) return;
  posterRunning = true;
  (async () => { // 一次只抽一张，nice 级别靠 ffmpeg 本身轻量；边下边转存时也不抢
    while (posterQueue.length) {
      const c = posterQueue.shift();
      await extractPoster(c).catch(() => false);
      posterQueued.delete(c);
    }
    posterRunning = false;
  })();
}
app.get('/cinema', requireAuthPage, async (req, res) => {
  const cat = ['movie', 'series', 'library'].includes(req.query.cat) ? req.query.cat : 'home';
  const q = String(req.query.q || '').trim().slice(0, 60);
  const rows = await store.list(500).catch(() => []); // 分享已327，200上限会让老片在/cinema消失（2026-12-23 同类挤出）
  let items = rows
    .filter(r => !r.expiresAt || new Date(r.expiresAt) > new Date())
    .map(r => ({ code: r.shortCode, fileName: r.fileName,
      title: movieSite.cleanTitle(r.fileName), year: movieSite.yearOf(r.fileName),
      quality: movieSite.qualityOf(r.fileName), episode: movieSite.episodeLabel(r.fileName),
      cat: movieSite.classify(r.fileName), kind: mediaKind(r.fileName, r.mimeType),
      sizeLabel: fmtSize(r.sizeBytes), createdAt: r.createdAt }));
  if (q) { const needle = q.toLowerCase();
    items = items.filter(i => i.title.toLowerCase().includes(needle) || i.fileName.toLowerCase().includes(needle)); }
  res.send(movieSite.renderCinemaPage({ items, logo: LOGO, cat, q }));
});
app.get('/cinema/poster/:code', requireAuthPage, async (req, res) => {
  const row = await store.byCode(req.params.code).catch(() => null);
  if (!row || mediaKind(row.fileName, row.mimeType) !== 'video') return res.status(404).end();
  const { jpg } = posterPaths(row.shortCode);
  if (fs.existsSync(jpg)) {
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return fs.createReadStream(jpg).pipe(res);
  }
  queuePoster(row.shortCode); // 懒生成：先回占位，抽好后刷新即是真封面
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(movieSite.placeholderSvg(movieSite.cleanTitle(row.fileName)));
});

app.get('/login', (req, res) => {
  if (!adminSet()) return res.redirect('/setup');
  if (isAuthed(req)) return res.redirect(panelSet() && !isUnlockedReq(req)
    ? '/unlock?next=' + encodeURIComponent(safeNext(req.query.next)) : safeNext(req.query.next));
  res.send(page('登录', `<div class="topbar"><div class="brand"><img class="logo" src="${LOGO}" alt="极速影音中心"><span>极速影音中心<small>离线下载 · 高清播放 · 电视直播</small></span></div></div><div class="card">
    <p><small>欢迎使用，请登陆您的密码</small></p>
    <form id="f"><input type="password" name="password" placeholder="管理密码" required autocomplete="current-password" autofocus>
    <button style="width:100%">进入</button></form><p id="out"></p></div>
    <script>const next=${JSON.stringify(safeNext(req.query.next))};
    f.onsubmit=async e=>{e.preventDefault();out.textContent='验证中…';
    const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({password:f.password.value,next})});
    const j=await r.json().catch(()=>({}));
    if(j.ok)location.href=j.next||'/panel';else out.textContent='❌ '+(j.error||'登录失败');};</script>`));
});
app.post('/login', (req, res) => {
  if (!adminSet()) return res.status(400).json({ error: '还没设管理密码，先打开 /setup 设置' });
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
  const rec = loginFails.get(ip);
  if (rec && rec.until > Date.now())
    return res.status(429).json({ error: '密码错太多次，10 分钟后再试' });
  if (!passwordOk(req.body?.password)) {
    const n = (rec?.n || 0) + 1;
    loginFails.set(ip, { n, until: n >= 10 ? Date.now() + 10 * 60 * 1000 : 0 });
    if (n >= 10) loginFails.set(ip, { n: 0, until: Date.now() + 10 * 60 * 1000 });
    return res.status(401).json({ error: '密码不对' });
  }
  loginFails.delete(ip);
  setAuthCookie(req, res);
  noteHost(req); // 登录成功顺手确认 webhook 绑在本域名（换实例后不用再去 setup 保存）
  const dest = safeNext(req.body?.next);
  res.json({ ok: true, next: panelSet() && !isUnlockedReq(req) ? '/unlock?next=' + encodeURIComponent(dest) : dest });
});
const unlockFails = new Map(); // ip -> {n, until} 第二层防爆破（与登录分开计数）
app.get('/unlock', (req, res) => {
  if (!adminSet()) return res.redirect('/setup');
  if (!isAuthed(req)) return res.redirect('/login?next=' + encodeURIComponent(safeNext(req.query.next)));
  if (!panelSet() || isUnlockedReq(req)) return res.redirect(safeNext(req.query.next));
  res.send(page('面板锁定', `<div class="topbar"><div class="brand"><img class="logo" src="${LOGO}" alt="极速影音中心"><span>极速影音中心</span></div></div><div class="card">
    <p>🔒 <b>面板已锁定</b></p>
    <p><small>这是第二层密码（在设置里设的那个，和管理密码不一样）。输入后 7 天内不用再输；分享链接不受影响，照常能打开。</small></p>
    <form id="f"><input type="password" name="password" placeholder="第二层密码" required autocomplete="current-password" autofocus>
    <button style="width:100%">解锁进入</button></form><p id="out"></p>
    <p><small>忘了第二层密码？用管理密码打开 <a href="/setup">设置页</a> 重设或清除，不会锁死。</small></p></div>
    <script>const next=${JSON.stringify(safeNext(req.query.next))};
    f.onsubmit=async e=>{e.preventDefault();out.textContent='验证中…';
    const r=await fetch('/unlock',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({password:f.password.value,next})});
    const j=await r.json().catch(()=>({}));
    if(j.ok)location.href=j.next||'/panel';else out.textContent='❌ '+(j.error||'解锁失败');};</script>`));
});
app.post('/unlock', (req, res) => {
  if (!isAuthed(req)) return res.status(401).json({ error: '先登录管理密码，再解锁' });
  if (!panelSet()) return res.json({ ok: true, next: safeNext(req.body?.next) });
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
  const rec = unlockFails.get(ip);
  if (rec && rec.until > Date.now()) return res.status(429).json({ error: '第二层密码错太多次，10 分钟后再试' });
  if (!panelLock.verifyPanelPassword(req.body?.password, PANEL_PASSWORD_HASH)) {
    const n = (rec?.n || 0) + 1;
    unlockFails.set(ip, n >= 10 ? { n: 0, until: Date.now() + 10 * 60 * 1000 } : { n, until: 0 });
    return res.status(401).json({ error: '第二层密码不对' });
  }
  unlockFails.delete(ip);
  setUnlockCookie(req, res);
  res.json({ ok: true, next: safeNext(req.body?.next) });
});
app.get('/lock', (req, res) => { // 手动锁定：只清第二层，登录态保留，下次打开要输第二层密码
  res.setHeader('Set-Cookie', `${panelLock.UNLOCK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  res.redirect('/unlock');
});
app.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', [`${AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`,
    `${panelLock.UNLOCK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`]);
  res.redirect('/login');
});

app.get('/', (req, res, next) => DISGUISE_HOME ? res.send(disguisePage()) : next(), requireAuthPage, panelHome);
app.get('/panel', requireAuthPage, panelHome);
async function panelHome(req, res) {
  noteHost(req); // 已登录访问首页也确认 webhook 绑在本域名
  const rows = await store.list(30).catch(() => []);
  const list = rows.map(r => `<div class="row"><div><a href="/s/${r.shortCode}">${esc(r.fileName)}</a><br><small>${fmtSize(r.sizeBytes)} · 下载 ${r.downloads} · ${new Date(r.createdAt).toLocaleString('zh-CN')}</small></div><a class="btn" href="/d/${r.shortCode}">下载</a></div>`).join('') || '<p><small>还没有文件，上传一个或给机器人发文件。</small></p>';
  const needSetup = !prisma || !BOT_TOKEN;
  const needStart = !needSetup && !STORAGE_CHAT_ID;
  const botLink = BOT_USERNAME ? `<a class="btn" href="https://t.me/${esc(BOT_USERNAME)}" target="_blank">打开机器人 @${esc(BOT_USERNAME)}</a>` : '打开你的电报机器人';
  const homeLines = await playLinesWithIp();
  const curLine = homeLines[0] || null; // 播放只接外部线，主控本机不在播放线路里
  const lineCard = curLine ? `<div class="card region-panel region-oneline"><div class="storage"><span class="dot"></span><div class="region-line">外部播放线路：<b>${flagImg(curLine.cc)}${esc(curLine.country)}${curLine.city ? ' · ' + esc(curLine.city) : ''} · ${esc(curLine.name)}</b>${curLine.ip ? ' · ' + esc(curLine.ip) : ''}<span class="eq"><i></i><i></i><i></i><i></i></span><small>　${homeLines.map(l => `${flagImg(l.cc)}${esc(l.name)}${l.health === false ? ' ⚠️连不上' : ''}`).join(' ')}</small> <button type="button" class="hostban" onclick="this.textContent='⛔ 禁止主机播放，只接外部线路'">主机播放</button></div></div></div>` : '<div class="card"><span class="hostban-msg">⛔ 禁止主机播放，只接外部线路（外部线路未配置）</span></div>';
  res.send(page('极速影音中心', `<div class="topbar"><div class="brand"><img class="logo" src="${LOGO}" alt="极速影音中心"><span>极速影音中心<small>离线下载 · 高清播放 · 电视直播</small></span></div>
    <nav class="nav"><a href="/cinema">🎬 影视站</a><a href="/tv">📺 电视台</a><a href="/setup">⚙️ 设置</a>${panelSet() ? '<a href="/lock">🔒 锁定</a>' : ''}<a href="/logout">退出</a></nav></div>
    ${lineCard}
    ${needSetup ? '<div class="card notice">⚙️ 还没配置完（Prisma / 机器人）：<a href="/setup">打开配置页</a>填一次即可。</div>' : ''}
    ${needStart ? `<div class="card notice">👉 还差一步才能网页上传：先给机器人发一次 <b>/start</b>，它会自动记下存档会话。${botLink}<br><small>发完回来刷新本页即可上传；也可以直接把文件发给机器人，它会回分享链接。</small></div>` : ''}
    <div class="card"><div class="sec"><span class="chip">🧪</span>测试线<small>三条路线可切换：旧金山 / 新加坡 / 华盛顿 · 只放一个地址 · 限量50MB/5分钟自动停</small></div>
    <p><small>平时不下载、不入正常队列、不转存。专攻磁力/电驴/种子/直链找源和速度，视频播放页测解析（只公开、无 DRM、无需登录）；测好点「转入正常队列」才正式下载。选哪条路线哪条测，没选的不领；切换路线地址保留、计数清零在新路线重测。</small></p>
    <label><small>测试路线（三条可切换）</small></label>
    <select id="testRoute"><option value="sfo">旧金山路线（美国）</option><option value="sin">新加坡路线</option><option value="was">华盛顿路线（美国）</option></select>
    <textarea id="testLink" rows="2" placeholder="把要测的一个地址粘贴到这里：magnet 磁力 / ed2k 电驴 / 种子直链 / http 直链 / 视频网站播放页（测解析）"></textarea>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">
    <button id="testStart" type="button">▶️ 开始测试</button>
    <button id="testPause" type="button">⏸️ 暂停</button>
    <button id="testResume" type="button">▶️ 继续</button>
    <button id="testPromote" type="button">⬆️ 转入正常队列</button>
    <button id="testDelete" type="button">🗑️ 删除</button></div>
    <p id="testOut" style="min-height:26px;font-weight:600;margin:6px 0 0"></p></div>
    ${STORAGE_CHAT_ID ? `<div class="card"><div class="storage"><span class="dot"></span><div>分片存档位置：<b>${esc(storageLabel())}</b>${storageKind() === 'private' ? '<br><small>不想分片刷私聊：电报里建一个频道，把机器人加为管理员（给发消息权限），分片会自动改存频道，私聊只留完整版播放/下载链接。</small>' : dualChannel() ? `<br><small>🪞 双频道备份已接通：${esc(backupLabel())}。每片两边都存，任一频道出事另一个自动顶上${mirrorState.running ? `（旧分片镜像回填中 ${mirrorState.done}/${mirrorState.total} 片）` : ''}。两个频道都别删、别清消息、自动删除保持关闭。</small>` : '<br><small>分片只进频道，你的私聊只收到完整版播放/下载链接。想防频道被封：再建一个私密频道、把机器人加为管理员（给发消息权限），会自动接为第二备份频道，旧分片后台自动镜像过去。</small>'}${addressChannel() ? `<br><small>🔗 地址频道：${esc(addressLabel())}，完成地址同步发那里（只地址不分片）。</small>` : '<br><small>🔗 想另收一份完成地址：建私密频道起名带「地址」（如 ℡xlkkcccc机器人-地址）把机器人' + (BOT_USERNAME ? ' @' + esc(BOT_USERNAME) : '') + '（认准这个用户名，别加同名的其他机器人）加为管理员，自动接为地址频道，只收地址不存分片、不抢主/备份。</small>'}</div></div></div>` : ''}
    <div class="card"><div class="sec"><span class="chip">⬆️</span>上传文件<small>${MAX_MB > 0 ? '上限 ' + MAX_LABEL : '无上限 · 分片转存'}</small></div>
    <form id="f"><input type="file" name="file" required><button>上传并生成分享链接</button> <small>分片上传（每片 ${CHUNK_MB}MB），突破电报 20MB 下载限制；文件存电报，记录存 Prisma</small></form>
    <p id="out"></p></div>
    <div class="card"><div class="sec"><span class="chip">⚡</span>离线下载<small>磁力 · 电驴 · 直链 · 全球视频网站</small></div>
    <label><small>下载线路（五条自带 + 外部线路都可切换；只对 http/https 直链和视频网站解析生效，磁力/种子/电驴是 P2P 直连本机找源，选线路也不生效）</small></label>
    <select id="dlLine"><optgroup label="自带线路"><option value="local"${downloadLine() ? '' : ' selected'}>华盛顿（本机直连 · 美国）</option>${BUILTIN_LINES.filter(l => l.host).map(l => `<option value="${esc(l.id)}"${downloadLine() && downloadLine().id === l.id ? ' selected' : ''}>${esc(l.name)}（${esc(l.country)}）</option>`).join('')}</optgroup>${customLines().length ? `<optgroup label="外部线路">${customLines().map(l => `<option value="${esc(l.id)}"${downloadLine() && downloadLine().id === l.id ? ' selected' : ''}>${esc(l.name)}（${esc(l.country)}${l.city ? ' · ' + esc(l.city) : ''}）</option>`).join('')}</optgroup>` : ''}</select>
    <p><small id="dlLineOut">当前下载线路：${downloadLine() ? esc(downloadLine().name) + '，直链从这条线路出口取源、视频解析先走这条' : '华盛顿本机直连'}。切换只影响之后新开始/重试的任务，正在下的不断。</small></p>
    <label><small>下载机器（自动分流：磁力/ed2k/torrent 优先旧金山线1条+🎬影视VPS线3条（离线回IDX），http走IDX三线共9条 + cf-http线2条（只接http直链）；新加坡/华盛顿测试线仍只测速。idx路线-fr 法国旗只是标记区分，出口地区未实测。全套协议边下边转存，通知仍主控统一发）</small></label>
    <select id="dlWorker"><option value="auto"${(cfg.downloadWorkerRoute||'auto')==='auto'?' selected':''}>自动分流（磁力优先旧金山+影视VPS+IDX三线+香港线+美国VPS+cf-http）</option><option value="was"${cfg.downloadWorkerRoute==='was'?' selected':''}>华盛顿（原线）</option><option value="vps-us"${cfg.downloadWorkerRoute==='vps-us'?' selected':''}>美国VPS（第三线）</option><option value="idx"${cfg.downloadWorkerRoute==='idx'?' selected':''}>IDX（试用线）</option><option value="idx-tw"${cfg.downloadWorkerRoute==='idx-tw'?' selected':''}>idx路线-tw</option><option value="idx-fr"${cfg.downloadWorkerRoute==='idx-fr'?' selected':''}>idx路线-fr</option><option value="vela-hk"${cfg.downloadWorkerRoute==='vela-hk'?' selected':''}>香港线</option><option value="cf-http"${cfg.downloadWorkerRoute==='cf-http'?' selected':''}>cf-http线（只http直链）</option><option value="vps-film"${cfg.downloadWorkerRoute==='vps-film'?' selected':''}>🎬 影视VPS线（只磁力/ed2k/torrent）</option><option value="uk-test"${cfg.downloadWorkerRoute==='uk-test'?' selected':''}>旧金山线（只磁力/ed2k/torrent，日流量5GB封顶）</option></select>
    <p><small id="dlWorkerOut">当前：${cfg.downloadWorkerRoute==='sin'?'新加坡已删，自动分流三线':cfg.downloadWorkerRoute==='vps-us'?'美国VPS第三线':cfg.downloadWorkerRoute==='idx-tw'?'idx路线-tw':cfg.downloadWorkerRoute==='idx-fr'?'idx路线-fr':cfg.downloadWorkerRoute==='vela-hk'?'香港线':cfg.downloadWorkerRoute==='cf-http'?'cf-http线':cfg.downloadWorkerRoute==='vps-film'?'🎬 影视VPS线':cfg.downloadWorkerRoute==='uk-test'?'旧金山线':cfg.downloadWorkerRoute==='idx'?'IDX试用线':cfg.downloadWorkerRoute==='was'?'华盛顿原线':'自动分流'}。切换只影响之后新任务。</small></p>
    <form id="of" onsubmit="return false"><textarea id="linkInput" name="link" rows="4" placeholder="把地址粘贴到这里，可一次粘多个（无数量上限，换行或空格分隔，全部入队）：ed2k 电驴 / magnet 磁力 / http 直链 / 视频网站播放页（YouTube/TikTok/Instagram/X/B站等全球站点，只公开无DRM）/ thunder 迅雷" required></textarea>
    <button id="offlineBtn" type="submit">开始离线下载</button> <small>服务器先下好，自动转存电报并在机器人里回下载地址；${MAX_MB > 0 ? '上限 ' + MAX_LABEL : '大小无上限，边下边转存、排队下载'}。视频网站只解析公开、无 DRM、无需登录/付费的内容，付费/会员/私密/直播会明确拒绝。也可以直接把地址发给机器人。</small></form>
    <p id="oout" style="min-height:26px;font-weight:600;margin:10px 0 0"></p>
    <p><small id="odisk"></small></p>
    <div class="traffic" id="otraffic"><div class="traffic-head"><span class="ticon">📊</span>服务器流量（全线路汇总）<small>各线网卡实测 · 心跳上报汇总</small></div><small>统计中…</small></div>
    <p id="otaskerr" style="margin:4px 0 0"></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">
    <button id="resumeAllBtn" type="button">▶️ 一键全部下载</button>
    <button id="pauseAllBtn" type="button">⏸️ 一键全部暂停后自动入队</button>
    <button id="failedCleanupBtn" type="button">🧹 清理失败</button>
    <span class="totalspeed" id="totalSpeed" title="全部下载中任务实时速度合计">⚡ 总速度 0 KB/s</span>
    <small>全部暂停都会自动加入排队（含手动暂停，断点保留）；全部下载 = 已取消/失败的重新排队。自动分流同时下多条（旧金山1/影视VPS3/IDX三线9/美国VPS2/cf-http2），其余紫色排队。</small></div>
    <div class="dedupelog" id="odedupe">⏭️ 已剔除 … 条</div>
    <div id="ofailedCleanup" style="display:none;margin:8px 0"></div>
    <div id="otasks"><p><small>⏳ 任务加载中…</small></p></div>
    <form id="tf" style="margin-top:12px"><input type="file" name="torrent" accept=".torrent" required>
    <button>上传种子文件离线下载</button> <small>.torrent 种子也可以直接发给机器人。</small></form></div>
    <div class="card" id="odoneWrap" style="display:none"><div class="sec fold-head" id="odoneHead"><span class="chip">✅</span>已下载完成<span class="cnt" id="odoneCnt">0</span><span class="arrow">▾</span></div><div id="odone" class="fold-body"></div></div>
    <div class="card"><div class="sec fold-head" id="recentHead"><span class="chip">🕘</span>最近分享<span class="cnt" id="recentCnt">…</span><span class="arrow">▾</span></div><div id="recentList" class="fold-body">${list}</div></div>
    <div class="page-end">— 到底了 —</div>
    <script>const CHUNK=${CHUNK_BYTES};
    const $=id=>document.getElementById(id);
    const f=$('f'),out=$('out'),of=$('of'),tf=$('tf'),oout=$('oout'),otasks=$('otasks'),otaskerr=$('otaskerr'),linkInput=$('linkInput');
    const dlWorker=$('dlWorker');if(dlWorker)dlWorker.onchange=async()=>{const o=$('dlWorkerOut');o.textContent='保存下载机器…';
      const r=await fetch('/api/download-worker',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({route:dlWorker.value})});
      const j=await r.json().catch(()=>({}));o.textContent=j.ok?('✅ 下载机器已切换：'+j.name):('❌ '+(j.error||'保存失败'));}
    const dlLine=$('dlLine');if(dlLine)dlLine.onchange=async()=>{const o=$('dlLineOut');o.textContent='保存下载线路…';
      try{const r=await fetch('/api/download-line',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:dlLine.value})});
      const j=await r.json().catch(()=>({}));o.textContent=j.ok?('✅ 下载线路已切换：'+j.name+'（直链/视频解析生效，磁力/电驴仍本机直连）'):('❌ '+(j.error||'保存失败'));}
      catch(e){o.textContent='❌ '+e.message}};
    f.onsubmit=async e=>{e.preventDefault();const file=f.querySelector('input[type=file]').files[0];
    const btn=f.querySelector('button');
    if(!file){out.textContent='❌ 先选文件再点上传';return;}
    if(btn.disabled)return;
    btn.disabled=true;const btnTxt=btn.textContent;btn.textContent='上传中…别关页面';
    out.textContent='⏳ 开始上传 '+file.name+'（'+(file.size/1048576).toFixed(1)+'MB），第一片发送中…';
    out.scrollIntoView({block:'center',behavior:'smooth'});
    const chunks=[];let done=0;
    const postChunk=fd=>new Promise((resolve,reject)=>{const x=new XMLHttpRequest();
      x.open('POST','/api/upload-chunk');x.timeout=180000;
      x.upload.onprogress=ev=>{if(ev.lengthComputable)out.textContent='⏳ 上传中… '+Math.min(99,Math.round((done+ev.loaded)/file.size*100))+'%（'+chunks.length+' 片已转存电报）';};
      x.onload=()=>{let j=null;try{j=JSON.parse(x.responseText)}catch{}resolve({status:x.status,j});};
      x.onerror=()=>reject(new Error('网络中断'));x.ontimeout=()=>reject(new Error('等太久没回应'));x.send(fd);});
    const up=async(start,end,idx,total)=>{
      let lastErr='';for(let a=0;a<3;a++){try{
        const fd=new FormData();fd.append('chunk',file.slice(start,end),file.name);
        fd.append('partIndex',idx);fd.append('partTotal',total);
        const {status,j}=await postChunk(fd);
        if(status===413&&end-start>262144){const mid=start+Math.floor((end-start)/2);await up(start,mid,idx,total);await up(mid,end,idx,total);return;}
        if(j&&j.ok){chunks.push(j.chunk);done+=end-start;out.textContent='⏳ 上传中… '+Math.round(done/file.size*100)+'%（'+chunks.length+' 片已转存电报）';return;}
        lastErr=(j&&j.error)||('服务器返回 '+status);}catch(e){lastErr=e.message}
        out.textContent='⚠️ 第 '+(idx+1)+' 片没成（'+lastErr+'），重试 '+(a+1)+'/3…';await new Promise(r=>setTimeout(r,1500));}
      throw new Error('分片上传失败：'+lastErr+'（检查网络后重试）');};
    try{const total=Math.max(1,Math.ceil(file.size/CHUNK));
      for(let i=0;i<total;i++)await up(i*CHUNK,Math.min(file.size,(i+1)*CHUNK),i,total);
      out.textContent='⏳ 分片全到，合并记录中…';
      const r=await fetch('/api/upload-complete',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({fileName:file.name,mimeType:file.type||null,sizeBytes:file.size,chunks})});
      const j=await r.json().catch(()=>({}));if(!j.url)throw new Error(j.error||'生成链接失败');
      out.innerHTML='✅ 下载地址：<a href="'+j.downloadUrl+'">'+j.downloadUrl+'</a><br>🔗 分享页：<a href="'+j.url+'">'+j.url+'</a>';
      loadRecent();
    }catch(err){out.textContent='❌ '+err.message}
    finally{btn.disabled=false;btn.textContent=btnTxt;}};
    // 折叠区：默认收起只显示条数不占地方，点标题展开/收起，状态记 localStorage
    const initFold=(key,headId,bodyId)=>{const head=$(headId),body=$(bodyId);if(!head||!body)return;
      const apply=open=>{head.classList.toggle('open',open);body.classList.toggle('open',open);};
      apply((()=>{try{return localStorage.getItem(key)==='1';}catch{return false;}})()); // 折叠状态读不到也不能拖死整段脚本（任务/路线不显示）
      head.addEventListener('click',()=>{const open=!body.classList.contains('open');apply(open);
        try{localStorage.setItem(key,open?'1':'0');}catch{}
        if(open&&bodyId==='odone'&&typeof loadTasks==='function')loadTasks();});};
    initFold('fold-odone','odoneHead','odone');
    initFold('fold-recent','recentHead','recentList');
    // 今日各线路流量折叠：otraffic 每轮轮询重渲染，用事件委托绑一次，展开状态记 localStorage
    {const ot=$('otraffic');if(ot)ot.addEventListener('click',e=>{const head=e.target.closest('#trafficLinesHead');if(!head)return;
      const body=$('trafficLinesBody');if(!body)return;const open=!body.classList.contains('open');
      head.classList.toggle('open',open);body.classList.toggle('open',open);head.setAttribute('aria-expanded',open);
      try{localStorage.setItem('fold-traffic-lines',open?'1':'0');}catch{}});}
    const escH=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const stTxt={downloading:'⬇️ 下载中',queued:'⏳ 排队',uploading:'📤 转存电报中',done:'✅ 完成',failed:'XXX 出错',cancelled:'🚫 已取消',paused:'⏸️ 已暂停'};
    let recentRows=[],recentShowAll=false;
    function renderRecent(){const rows=recentRows;
      const dwb=w=>w==='sin'?'<span class="workerbadge sin"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/sg.png" alt="">新加坡线下</span>':w==='vps-us'?'<span class="workerbadge vps"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/us.png" alt="">美国VPS线下</span>':w==='idx-tw'?'<span class="workerbadge idxtw"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/tw.png" alt="">idx路线-tw</span>':w==='idx-fr'?'<span class="workerbadge idxfr"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/fr.png" alt="">idx路线-fr</span>':w==='vela-hk'?'<span class="workerbadge velahk"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/hk.png" alt="">香港线下</span>':w==='cf-http'?'<span class="workerbadge cfhttp">☁️ cf-http线下</span>':w==='vps-film'?'<span class="workerbadge vpsfilm">🎬 影视VPS线下</span>':w==='uk-test'?'<span class="workerbadge uksfo"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/us.png" alt="">旧金山线下</span>':w==='idx'?'<span class="workerbadge idx">IDX线下</span>':w==='was'?'<span class="workerbadge was"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/us.png" alt="">华盛顿线下</span>':'';
      const shown=recentShowAll?rows:rows.slice(0,30);
      $('recentList').innerHTML=(shown.map(x=>'<div class="row"><div>'+dwb(x.downloadWorker)+'<a href="/s/'+x.code+'">'+escH(x.name)+'</a><br><small>'
        +(x.size?(Number(x.size)/1048576).toFixed(2)+' MB':'-')+' · 下载 '+x.downloads
        +(x.createdAt?' · '+new Date(x.createdAt).toLocaleString('zh-CN'):'')
        +'</small></div><a class="btn" href="/d/'+x.code+'">下载</a></div>').join('')
        +(rows.length>30?'<button type="button" id="recentMore" style="width:100%;margin-top:8px">'+(recentShowAll?'收起，只看最近 30 条':'显示全部 '+rows.length+' 条')+'</button>':''))
        ||'<p><small>还没有文件，上传一个或给机器人发文件。</small></p>';
      const more=$('recentMore');if(more)more.onclick=()=>{recentShowAll=!recentShowAll;renderRecent();};}
    async function loadRecent(){if(window.__lrBusy)return;window.__lrBusy=true;try{const r=await fetch('/api/files');const rows=await r.json().catch(()=>null);
      if(!Array.isArray(rows)){setTimeout(loadRecent,10000);return;} // 查空重试，不渲染成0
      recentRows=rows;$('recentCnt').textContent=rows.length;renderRecent();
      }catch{}finally{window.__lrBusy=false;}}
    const fmtTotalSpeed=n=>{n=Math.max(0,Math.round(Number(n)||0));
      return '⚡ 总速度 '+n.toLocaleString()+' KB/s'+(n>=1024?' ('+(n/1024).toFixed(1)+' MB/s)':'');};
    async function loadTotalSpeed(){if(document.hidden||window.__tsBusy)return;window.__tsBusy=true;
      // 单飞：账本慢时每秒新请求会在连接池排队越堵越死（2026-12-25 health 30秒超时实证）
      try{const ctl=new AbortController();const tm=setTimeout(()=>ctl.abort(),4000);
        const r=await fetch('/api/offline/total-speed?t='+Date.now(),{cache:'no-store',signal:ctl.signal});clearTimeout(tm);
        const j=await r.json().catch(()=>null);
        if(j&&j.ok&&$('totalSpeed'))$('totalSpeed').textContent=fmtTotalSpeed(j.totalKBs);
        const pr=j&&j.probe; // 测源实线3秒实时：当前地址+速度+下一条（不等30秒任务刷新）
        if(pr&&$('probeLiveTitle')){$('probeLiveTitle').textContent=pr.online?(pr.idle?'连续轮测 · 下一条马上测':'实时测源中'):'测源线离线 · 等心跳';
          if($('probeLiveDetail'))$('probeLiveDetail').textContent=(pr.online&&!pr.idle?'正在测：'+(pr.name||'排队地址')+(pr.from?'（'+pr.from+'）':'')+(pr.cycle?' · 第'+pr.cycle+'轮轮测':' · 第'+(pr.attempts||1)+'/3次')+' · ':(pr.queue?'排队'+(pr.queue.queued||0)+'条（已测通'+(pr.queue.verified||0)+' · 已放行'+(pr.queue.exhausted||0)+' · 等重试'+(pr.queue.waiting||0)+'）· ':'只测源不下载 · 连续测下一条 · '))
            +'⚡ '+(pr.speedKbs||0)+' KB/s · 已测'+(pr.probed||0)+' · 测通'+(pr.verified||0)+' · 没源'+(pr.failed||0)+' · 删除'+(pr.deleted||0)
            +(pr.last?' · 上条'+(pr.last.ok?'🚀测通已扔下载线 · 测速 '+(pr.last.speedKbs||0)+' KB/s':'没找到源'):'');}
        }catch{}finally{window.__tsBusy=false;}}
    async function loadTasks(force){if(window.__ltBusy)return;
      // 首载/强制刷新绝不因滚动手势被无限推迟（2026-12-25 卡「任务加载中」：
      // touchcancel 没复位 __touching 时旧逻辑每1.6秒自推迟，永远不发请求）；
      // 只有已有内容后的定时刷新才在滚动中短暂让路，且最多让路约5秒。
      const __loaded=!!window.__ltLoaded;
      if(__loaded&&!force&&(window.__touching||Date.now()-(window.__lastScroll||0)<1200)
        &&Date.now()-(window.__ltDeferSince||(window.__ltDeferSince=Date.now()))<5000){
        clearTimeout(window.__ltTimer);window.__ltTimer=setTimeout(loadTasks,1600);return;}
      window.__ltDeferSince=0;window.__ltBusy=true;
      try{const __ctl=new AbortController();const __tm=setTimeout(()=>__ctl.abort(),12000);
      const r=await fetch('/api/offline?t='+Date.now(),{cache:'no-store',signal:__ctl.signal});
      clearTimeout(__tm);const j=await r.json().catch(()=>null);
      if(!j||!Array.isArray(j.tasks))throw new Error('服务器返回异常 '+r.status);
      window.__ltRetry=0;
      otaskerr.innerHTML='';
      if(!j.tasksStale||Number(j.dedupeCount)>0)
        $('odedupe').textContent='⏭️ 已剔除 '+(Number(j.dedupeCount)||0).toLocaleString()+' 条';
      if(j.engine&&j.engine.disk)$('odisk').textContent='服务器可用空间 '+j.engine.disk.freeMB+'MB（持久卷共 '+j.engine.disk.totalMB+'MB）；大文件自动边下边转存，不占满空间。'+(j.mem?' 内存 '+j.mem.rssMB+'MB（堆 '+j.mem.heapMB+'MB'+(j.mem.level==='high'?'，已自动清缓存保命':j.mem.level==='warn'?'，偏高看护中':'，正常')+'）':'');
      if(j.traffic){const fm=n=>{n=Number(n)||0;return n>=1073741824?(n/1073741824).toFixed(2)+'GB':n>=1048576?(n/1048576).toFixed(1)+'MB':n>=1024?(n/1024).toFixed(1)+'KB':n+'B'};
        const card=(ico,label,x)=>'<div class="tcard"><span class="tico">'+ico+'</span><b>'+label+' '+fm(x.total)+'</b><small><span class="dn">⬇ 下载 '+fm(x.rx)+'</span><br><span class="up">⬆ 上传 '+fm(x.tx)+'</span></small></div>';
        const pct=n=>j.traffic.today.total?Math.round((Number(n)||0)/j.traffic.today.total*100)+'%':'—';
        const tlines=(j.traffic.lines||[]).map(l=>{
          const hb=l.online?'🟢':(l.heartbeatAt?'⚪ 离线·最后心跳 '+new Date(l.heartbeatAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'⚪');
          const cap=l.capped?' ⚠️今日已达封顶休息':(l.id==='uk-test'?'（日封顶5GB）':'');
          const wait=l.reported===false?' · 流量待上报（拉新代码后自动有）':'';
          const probe=l.id==='idx-ts-probe';
          return '<div class="rrow"'+(probe?' style="background:linear-gradient(145deg,rgba(45,212,191,.22),rgba(20,184,166,.10));border:1px solid #2dd4bf;border-radius:10px;padding:6px 8px;box-shadow:0 0 12px rgba(45,212,191,.45)"':'')+'><span>'+hb+' '+(probe?'<span class="workerbadge probe">🛰️测源专线 · 独一无二</span> '+(l.probe?(l.probe.idle?'实时待命 · 等新地址':'实时测源中：'+escH(l.probe.name||'')+' 第'+(l.probe.attempts||1)+'/3次')+' · ⚡'+(l.probe.speedKbs||0)+' KB/s · 已测'+(l.probe.probed||0)+' 测通'+(l.probe.verified||0)+' 没源'+(l.probe.failed||0)+' 删除'+(l.probe.deleted||0)+(l.probe.last?' · 上条'+(l.probe.last.ok?'🚀测通扔下载线':'没找到源'):''):'只测源不下载 · 测通扔下载线优先')+'':escH(l.name))+cap+wait+'</span><b>'+fm(l.today.total)+' · '+pct(l.today.total)+'</b></div>'
            +'<div class="rrow"><span><small>⬇ 下载 '+fm(l.today.rx)+'　⬆ 上传 '+fm(l.today.tx)+'　本周 '+fm(l.week.total)+'　本月 '+fm(l.month.total)+'　本年 '+fm((l.year||l.month).total)+'　累计 '+fm((l.cumulative||l.year||l.month).total)+'</small></span></div>';
        }).join('');
        const tOpen=(()=>{try{return localStorage.getItem('fold-traffic-lines')==='1';}catch{return false;}})();
        const __thtml='<div class="traffic-head"><span class="ticon">📊</span>服务器流量（全线路汇总）<span class="eq"><i></i><i></i><i></i><i></i></span><small>各线网卡实测 · 心跳上报汇总</small></div><div class="traffic-grid">'
          +card('☀️','今日',j.traffic.today)+card('📆','本周',j.traffic.week)+card('🌙','本月',j.traffic.month)+card('🗓️','本年',j.traffic.year||j.traffic.month)+card('♾️','累计总计',j.traffic.cumulative||j.traffic.year||j.traffic.month)+'</div>'
          +(j.traffic.play?'<div class="troute" style="margin-top:8px"><div class="rhead">🎬 外部播放流量（已含在总流量里，不重复计）</div><div class="rrow"><span><small>今日 '+fm(j.traffic.play.today)+'　本周 '+fm(j.traffic.play.week)+'　本月 '+fm(j.traffic.play.month)+'　本年 '+fm(j.traffic.play.year)+'　累计 '+fm(j.traffic.play.cumulative)+'</small></span></div>'
          +((j.traffic.playAssemblers||[]).length?'<div class="rhead" style="margin-top:6px">🎞️ 外部播放组装线（'+j.traffic.playAssemblers.length+' 条）</div>'+j.traffic.playAssemblers.map(a=>'<div class="rrow"><span>'+(a.healthy?'🟢':'🔴')+' '+escH(a.name)+(a.healthy?'':' · 不健康')+'</span><b>今日播放 '+fm(a.todayPlay)+'</b></div>').join(''):'')
          +'</div>':'')
          +(j.traffic.tvEstimate?'<div class="troute" style="margin-top:8px"><div class="rhead">📺 电视估算流量（直连官方源，按时长×码率估算，不计入总流量）</div><div class="rrow"><span><small>今日 '+fm(j.traffic.tvEstimate.today)+'　本周 '+fm(j.traffic.tvEstimate.week)+'　本月 '+fm(j.traffic.tvEstimate.month)+'　本年 '+fm(j.traffic.tvEstimate.year)+'　累计 '+fm(j.traffic.tvEstimate.cumulative)+'<br>口径：1080p档 5Mbps · 720p档 2.5Mbps · 其他 1.2Mbps，播放时长估算</small></span></div></div>':'')
          +'<div class="troute"><div class="rhead fold-head'+(tOpen?' open':'')+'" id="trafficLinesHead" role="button" tabindex="0" aria-expanded="'+tOpen+'">🔎 今日各线路流量<span class="cnt">'+(j.traffic.lines||[]).length+' 条线</span><span class="arrow">▾</span></div>'
          +'<div class="fold-body'+(tOpen?' open':'')+'" id="trafficLinesBody">'
          +(tlines||'<div class="rrow"><span>各线流量待上报，拉新代码后自动汇总</span></div>')
          +'<small>口径：⬇下载=下文件，⬆上传=分片上传电报，两者都计，同一文件经一条线下载+上传约2倍；每条线只算自己网卡，主控汇总不重复加。旧金山日封顶5GB按它本机网卡不变。</small></div></div>';
        if(window.__thtml!==__thtml){window.__thtml=__thtml;$('otraffic').innerHTML=__thtml;}}
      if(j.tasksStale){ // 账本慢查空：流量/剔除已更新，任务保留已显示（首载保留「加载中」），绝不渲染成0锁死（2026-12-25）
        otaskerr.innerHTML='<small>⚠️ 账本暂时慢，任务列表自动重试中，数据没丢…</small>';
        clearTimeout(window.__ltTimer);window.__ltTimer=setTimeout(()=>loadTasks(true),5000);return;}
      // 任务排序（用户定）：正在下载/转存的 5 条置顶，其后排队、暂停、失败、取消、完成；
      // 同状态按线路（华盛顿→新加坡→美国VPS）+创建时间+id 稳定排序，刷新不跳动。
      const taskStatusRank={downloading:0,uploading:0,queued:1,paused:2,failed:3,cancelled:4,done:5};
      const taskLineRank={was:0,sin:1,'vps-us':2,idx:3,'idx-tw':4,'idx-fr':5,'vela-hk':6,'cf-http':7,'vps-film':8,'uk-test':9,'idx-ts-download':10,'idx-ts-probe':11};
      const qRank=t=>t.restartPhase==='restart-queued'?0:(t.probeLinePhase==='verified-waiting'||t.probeLinePhase==='verified')?1:t.sourceProbePhase==='rotate-queued'?2:t.retryPhase==='priority-queued'?3:(t.queueDemoted||t.retryPhase==='normal-queued')?5:4;
      const qTime=t=>qRank(t)===5?(Number(t.demotedQueuedAt)||Number(t.retryQueuedAt)||Date.now()):Number(t.restartQueuedAt)||Number(t.probeLineQueuedAt)||Number(t.sourceProbeQueuedAt)||Number(t.retryQueuedAt)||new Date(t.createdAt||0).getTime()||0;
      // 下载/转存内分区（用户2026-12-29定）：真下载全部在最前面，灰色找源中全部接下面；
      // 组内保持原线路+创建时间稳定排序，其他状态顺序不变。
      const seekRank=t=>(['downloading','uploading'].includes(t.status)&&t.displayState==='seeking')?1:0;
      const whiteRank=t=>['verified-waiting','verified'].includes(t.probeLinePhase)&&['queued','downloading','uploading'].includes(t.status)?0:1; // 白色测通排最上面（用户2027-01-01）
      const sortedTasks=[...j.tasks].sort((a,b)=>
        (whiteRank(a)-whiteRank(b))
        ||((taskStatusRank[a.status]??6)-(taskStatusRank[b.status]??6))
        ||(seekRank(a)-seekRank(b))
        ||(a.status==='queued'&&b.status==='queued'?qRank(a)-qRank(b):0)
        ||((taskLineRank[a.worker||a.assignedWorker]??0)-(taskLineRank[b.worker||b.assignedWorker]??0))
        ||(a.status==='queued'&&b.status==='queued'?qTime(a)-qTime(b):new Date(a.createdAt||0)-new Date(b.createdAt||0))
        ||String(a.id).localeCompare(String(b.id)));
      // 排队序号：按分配线路内排（出错优先重试最前，普通重试按入队时间），前面还有几个一目了然
      const queuePos={};{const byLine={};
        sortedTasks.filter(t=>t.status==='queued')
          .sort((a,b)=>qRank(a)-qRank(b)||qTime(a)-qTime(b)||String(a.id).localeCompare(String(b.id)))
          .forEach(t=>{const w=t.assignedWorker||t.worker||'was';byLine[w]=(byLine[w]||0)+1;queuePos[t.id]=byLine[w];});}
      // 总速度只由 1 秒轮询更新，任务列表刷新不覆盖，防两个快照打架跳数
      const lineName=w=>w==='sin'?'新加坡线':w==='vps-us'?'美国VPS线':w==='idx-tw'?'idx路线-tw':w==='idx-fr'?'idx路线-fr':w==='vela-hk'?'香港线':w==='cf-http'?'cf-http线':w==='vps-film'?'影视VPS线':w==='uk-test'?'旧金山线':w==='idx-ts-probe'?'🛰️测源专线':w==='idx-ts-download'?'888新增下载线':w==='idx'?'IDX线':'华盛顿线';
      const taskRow=t=>{const pct=t.status==='done'?100:Math.max(0,Math.min(100,Number(t.progress)||0));
      const seeking=['downloading','uploading'].includes(t.status)&&t.displayState==='seeking';
      const searching=seeking||(['downloading','uploading'].includes(t.status)&&!(pct>0));const queued=t.status==='queued';
      const stCls=seeking?'seeking':(['downloading','uploading','queued','paused','failed','cancelled','done'].includes(t.status)?t.status:'queued');
      const pos=queuePos[t.id]||1;
      const retryWait=t.status==='failed'&&t.retryPhase==='priority-wait';
      const retrySecs=retryWait&&t.retryAt?Math.max(0,Math.ceil((Number(t.retryAt)-Date.now())/1000)):0;
      const retryCountdown=retrySecs>0?'约'+Math.floor(retrySecs/60)+'分'+(retrySecs%60)+'秒后优先自动重试':'即将优先自动重试';
      const prioQ=queued&&t.retryPhase==='priority-queued';
      const normalQ=queued&&t.retryPhase==='normal-queued';
      const demotedQ=queued&&(t.queueDemoted||normalQ);
      const probeQ=queued&&t.sourceProbePhase==='rotate-queued';
      const probeActive=['downloading','uploading'].includes(t.status)&&t.sourceProbePhase==='rotate-active';
      const pausedQ=queued&&!!t.pausedAutoQueue;const probeVerifiedQ=queued&&(t.probeLinePhase==='verified-waiting'||t.probeLinePhase==='verified');const probeVerifiedActive=['downloading','uploading'].includes(t.status)&&(t.probeLinePhase==='verified-waiting'||t.probeLinePhase==='verified');const probeVerified=probeVerifiedQ||probeVerifiedActive;const probeProbing=queued&&t.probeLinePhase==='probing';
      const restartQ=queued&&t.restartPhase==='restart-queued';
      const restartActive=['downloading','uploading'].includes(t.status)&&t.restartPhase==='restart-active';
      const bar='<div class="pbar '+stCls+(probeVerified?' probe-verified':'')+'"><div class="pfill '+(probeVerified?'probe-verified':searching?'searching':stCls)+'" style="width:'+(probeVerifiedQ?100:pct)+'%"></div></div>'
        +'<div class="plabel '+stCls+(probeVerified?' probe-verified':'')+'"><span>'
        +(probeVerifiedActive?'🚀测源通过 · 下载线已接住 · '+lineName(t.worker)+' · 测速 '+(t.probeLineSpeedKbs||0)+' KB/s':probeVerifiedQ?'🚀测源通过 · 待源优先等候中 · 排队第 '+pos+' 位 · '+lineName(t.assignedWorker||t.worker)+' · 测速 '+(t.probeLineSpeedKbs||0)+' KB/s':probeProbing?'🛰️测源专线测源中 '+(t.probeLineAttempts||0)+'/3 · 排队第 '+pos+' 位':restartQ?'⏳ 重启优先恢复 · 排队第 '+pos+' 位 · 前面还有 '+(pos-1)+' 个 · '+lineName(t.assignedWorker||t.worker)
          :probeQ?'🔎 换线找源 · 排队第 '+pos+' 位 · 前面还有 '+(pos-1)+' 个 · '+lineName(t.assignedWorker||t.worker)
          :prioQ?'⏳ 出错优先重试排队第 '+pos+' 位 · 前面还有 '+(pos-1)+' 个 · '+lineName(t.assignedWorker||t.worker)
          :demotedQ?'⏳ 排队最后面第 '+pos+' 位 · 前面还有 '+(pos-1)+' 个 · '+lineName(t.assignedWorker||t.worker)
          :pausedQ?'⏳ 暂停自动入队 · 排队第 '+pos+' 位 · 前面还有 '+(pos-1)+' 个 · '+lineName(t.assignedWorker||t.worker)
          :queued?'⏳ 排队第 '+pos+' 位 · 前面还有 '+(pos-1)+' 个 · '+lineName(t.assignedWorker||t.worker)
          :probeActive?'🔎 换线找源中 · '+lineName(t.worker)
          :restartActive?'⬇️ 重启优先恢复 · 断点续传 · '+lineName(t.worker)
          :searching?'🔎 找源中 · '+lineName(t.worker)
          :t.status==='downloading'?'⬇️ 正在下载 · '+lineName(t.worker)
          :t.status==='uploading'?'📤 转存中 · '+lineName(t.worker)
          :t.status==='paused'?'⏸️ 已暂停':t.status==='done'?'✅ 已完成'
          :retryWait?'XXX 出错 · '+retryCountdown
          :t.status==='failed'?'XXX 出错':'🚫 已取消')
        +'</span><span>'+Math.round(pct)+'%'
        +(['downloading','uploading'].includes(t.status)
          ? ' · <b class="speedkb">'+(Number(t.speedKBs)>0?Math.round(Number(t.speedKBs)).toLocaleString():'0')+' KB/s</b>'
            +(Number(t.speedKBs)>=1024?' ('+(Number(t.speedKBs)/1024).toFixed(1)+' MB/s)':'')
          : '')
        +'</span></div>';
      const stBadge='<span class="stbadge '+stCls+(probeVerified?' probe-verified':'')+'">'
        +(['downloading','uploading'].includes(t.status)&&!seeking?'<i></i>':'')
        +(probeVerifiedActive?'🚀测源通过·已接住下载':probeVerifiedQ?'🚀测源通过·待源优先等候':probeProbing?'🛰️测源专线测源中 '+(t.probeLineAttempts||0)+'/3':seeking?'🔎 找源中':restartQ?'⏳ 重启优先恢复第'+pos+'位':restartActive?'⬇️ 重启优先恢复':probeQ?'🔎 换线找源第'+pos+'位':probeActive?'🔎 换线找源中':prioQ?'⏳ 优先重试排队第'+pos+'位':demotedQ?'⏳ 排队最后面第'+pos+'位'
          :pausedQ?'⏳ 暂停自动入队第'+pos+'位':queued?'⏳ 排队第'+pos+'位':retryWait?'XXX 出错 · 2分钟后优先重试':stTxt[t.status]||t.status)+'</span>';
      const badgeWorker=['downloading','uploading'].includes(t.status)?t.worker:(t.assignedWorker||t.worker);
      const wb=badgeWorker==='sin'?'<span class="workerbadge sin"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/sg.png" alt="">新加坡第二线</span>':badgeWorker==='vps-us'?'<span class="workerbadge vps"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/us.png" alt="">美国VPS第三线</span>':badgeWorker==='idx-tw'?'<span class="workerbadge idxtw"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/tw.png" alt="">idx路线-tw</span>':badgeWorker==='idx-fr'?'<span class="workerbadge idxfr"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/fr.png" alt="">idx路线-fr</span>':badgeWorker==='vela-hk'?'<span class="workerbadge velahk"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/hk.png" alt="">香港线</span>':badgeWorker==='cf-http'?'<span class="workerbadge cfhttp">☁️ cf-http线</span>':badgeWorker==='vps-film'?'<span class="workerbadge vpsfilm">🎬 影视VPS线</span>':badgeWorker==='uk-test'?'<span class="workerbadge uksfo"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/us.png" alt="">旧金山线</span>':badgeWorker==='idx-ts-probe'?'<span class="workerbadge probe">🛰️测源专线</span>':badgeWorker==='idx-ts-download'?'<span class="workerbadge tsdl">888新增下载线</span>':badgeWorker==='idx'?'<span class="workerbadge idx">IDX试用线</span>':'<span class="workerbadge was"><img loading="lazy" decoding="async" src="https://flagcdn.com/w40/us.png" alt="">华盛顿原线</span>';
      const pb=probeVerified?'<span class="probebadge verified">🚀测源通过·'+(probeVerifiedActive?'下载线已接住':'优先下载')+' · 测速 '+(t.probeLineSpeedKbs||0)+' KB/s</span>':probeProbing?'<span class="probebadge probing">🛰️测源专线测源中 '+(t.probeLineAttempts||0)+'/3</span>':'';return '<div class="row task-'+stCls+(probeVerified?' task-probe-verified':probeProbing?' task-probe-probing':'')+'"><div style="flex:1;min-width:0">'+stBadge+wb+pb+(t.source?'<span class="srcbadge">'+escH(t.source)+'</span>':'')+escH(t.name)+'<br><small>'
      +(probeVerifiedActive?'🚀测源通过 · '+lineName(t.worker)+'已接住正在下载（白色=测好的地址，测速 '+(t.probeLineSpeedKbs||0)+' KB/s）':probeVerifiedQ?'🚀测源通过 · 待源优先等候中 · '+lineName(t.assignedWorker||t.worker)+'第 '+pos+' 位（下载满排最前，空槽优先下）':probeProbing?'🛰️测源专线测源中 '+(t.probeLineAttempts||0)+'/3（5分钟3次无效删）':restartQ?'⏳ 重启优先恢复 · '+lineName(t.assignedWorker||t.worker)+'第 '+pos+' 位（断点续传）'
        :restartActive?'⬇️ 重启优先恢复 · 断点续传中'
        :probeQ?'🔎 换线找源 · 已找过'+(t.sourceProbeTried||[]).length+'条线，换'+lineName(t.assignedWorker||t.worker)+'继续找 · 第 '+pos+' 位'
        :probeActive?'🔎 换线找源中 · 已找过'+(t.sourceProbeTried||[]).length+'条线'
        :prioQ?'⏳ 出错优先重试排队中 · '+lineName(t.assignedWorker||t.worker)+'第 '+pos+' 位'
        :demotedQ?'⏳ 已分配到排队最后面 · '+lineName(t.assignedWorker||t.worker)+'第 '+pos+' 位（'+escH(t.demotionReason||'反复出错/找不到源')+'）'
        :pausedQ?'⏳ 暂停自动入队 · '+lineName(t.assignedWorker||t.worker)+'第 '+pos+' 位（断点保留）'
        :queued?'⏳ 排队中（前面完成自动开始）· '+lineName(t.assignedWorker||t.worker)+'第 '+pos+' 位':searching?'🔎 找源/获取文件信息中（还没开始下文件）'
        :(stTxt[t.status]||t.status)+' · 已下 '+Math.round(pct)+'%')
      +(t.mode==='stream'&&t.status!=='done'?' · 边下边转存':'')
      +(t.uploadedBytes>0&&t.status!=='done'?' · 已转存 '+(Number(t.uploadedBytes)/1048576).toFixed(1)+'MB（'+(t.chunkCount||0)+' 片）':'')
      +(t.size?' · 共 '+(Number(t.size)/1048576).toFixed(1)+'MB':'')
      +(t.error&&!probeVerified?' · '+escH(t.error):'')+'</small>'+bar+'</div>'
      +'<span style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;align-items:center">'
      +(t.shareCode?'<a class="btn" href="/s/'+t.shareCode+'">▶️ 播放</a><a class="btn" href="/d/'+t.shareCode+'">下载</a>':'')
      +'<select class="ops" data-ops="'+escH(t.id)+'" data-name="'+escH(t.name)+'" data-link="'+escH(t.link||'')+'" aria-label="任务操作">'
      +'<option value="">操作…</option>'
      +(['downloading','queued','uploading'].includes(t.status)?'<option value="pause">⏸️ 暂停后自动入队</option>':'')
      +(['paused','cancelled','failed'].includes(t.status)?'<option value="resume">▶️ 继续</option>':'')
      +(['downloading','queued','uploading','paused'].includes(t.status)?'<option value="cancel">🚫 取消</option>':'')
      +(t.link?'<option value="copy">📋 复制原始地址</option>':'')
      +'<option value="delete">🗑️ 删除任务</option></select></span></div>'};
      const active=sortedTasks.filter(t=>t.status!=='done'),done=sortedTasks.filter(t=>t.status==='done');
      if(!window.__bulkBusy){const rn=sortedTasks.filter(t=>['cancelled','failed'].includes(t.status)).length;
      const pn=sortedTasks.filter(t=>['downloading','queued','uploading'].includes(t.status)).length;
      const rb=$('resumeAllBtn'),pb=$('pauseAllBtn');
      if(rb){rb.textContent='▶️ 一键全部下载（'+rn+'）';rb.disabled=!rn;}
      if(pb){pb.textContent='⏸️ 一键全部暂停后自动入队（'+pn+'）';pb.disabled=!pn;}}
      const __sy=window.scrollY; // 30秒刷新重绘几百行时保住滚动位置，不把人弹回去滑不到底
      const __qlim=window.innerWidth<=560?30:80; // 手机排队先30条防 DOM 太重滑不动，按钮展开全部
      const __queued=active.filter(t=>t.status==='queued');
      const __live=active.filter(t=>['downloading','uploading'].includes(t.status));
      const __rest=active.filter(t=>!['downloading','uploading','queued'].includes(t.status)); // 失败/暂停/取消也限量，否则几百行 DOM 滑到路线区就卡死
      const __shown=window.__showAllQueued?active:__live.concat(__queued.slice(0,__qlim),__rest.slice(0,__qlim));
      otasks.style.minHeight=otasks.offsetHeight+'px'; // 重绘期间撑住高度防滚动位置被夹
      // 保持原排序：按 active 原顺序过滤
      const __shownSet=new Set(__shown.map(t=>t.id));
      const __lc=j.liveCounts||{total:__live.length,downloading:__live.length,seeking:0,queued:__queued.length};
      const __probeLine=(j.traffic&&j.traffic.lines||[]).find(l=>l.id==='idx-ts-probe')||null;
      const __probe=__probeLine&&__probeLine.probe;
      const __probeOnline=!!(__probeLine&&__probeLine.online);
      const __probeRow='<div class="probe-live-row'+(__probeOnline?'':' offline')+'" aria-label="测源专线实线"><span class="probe-dot"></span><div class="probe-live-main"><span class="workerbadge probe">🛰️测源专线 · 独一无二</span> <b id="probeLiveTitle">'+(__probeOnline?(__probe&&!__probe.idle?'实时测源中':'连续轮测 · 下一条马上测'):'测源线离线 · 等心跳')+'</b><br><small id="probeLiveDetail">'
        +(__probe&&!__probe.idle?'正在测：'+escH(__probe.name||'排队地址')+(__probe.from?'（'+__probe.from+'）':'')+(__probe.cycle?' · 第'+__probe.cycle+'轮轮测':' · 第'+(__probe.attempts||1)+'/3次')+' · ':'只测源不下载 · 连续测下一条 · '+(__probe&&__probe.queue?'排队'+__probe.queue.queued+'条（已测通'+__probe.queue.verified+' · 已放行'+__probe.queue.exhausted+' · 等重试'+__probe.queue.waiting+'）· ':''))
        +(__probe?'⚡ '+(__probe.speedKbs||0)+' KB/s · 已测'+(__probe.probed||0)+' · 测通'+(__probe.verified||0)+' · 没源'+(__probe.failed||0)+' · 删除'+(__probe.deleted||0):'等待测源状态上报')
        +(__probe&&__probe.last?' · 上条'+(__probe.last.ok?'🚀测通已扔下载线 · 测速 '+(__probe.last.speedKbs||0)+' KB/s':'没找到源'):'')
        +'</small></div><div class="probe-live-arrow">🚀测通<br>➜ 下载线优先</div></div>';
      otasks.innerHTML=('<div class="livecounts">⬇️ 下载中 '+__lc.total+'（真下载 '+__lc.downloading+' · 🔎 找源中 '+__lc.seeking+'）· 🛰️测源专线 1条 · ⏳ 排队 '+__lc.queued+'</div>'
      +__probeRow
      +active.filter(t=>__shownSet.has(t.id)).map(taskRow).join('')
      +((__queued.length>__qlim||__rest.length>__qlim)?'<button type="button" id="queueMore" style="width:100%;margin-top:8px">'+(window.__showAllQueued?'收起，只看前 '+__qlim+' 条':'显示全部（排队 '+__queued.length+' · 失败/暂停/取消 '+__rest.length+'，当前各显示前 '+__qlim+' 条）')+'</button>':''))
      ||'<p><small>没有进行中的任务。把磁力/电驴地址粘贴到上面框里，点「开始离线下载」；下好的会自动移到下面「已下载完成」。</small></p>';
      const __qm=$('queueMore');if(__qm)__qm.onclick=()=>{window.__showAllQueued=!window.__showAllQueued;loadTasks();};
      $('odoneWrap').style.display=done.length?'':'none';
      $('odoneCnt').textContent=done.length;
      // 已完成折叠时不渲染几百行 DOM，展开才渲染
      $('odone').innerHTML=$('odone').classList.contains('open')?done.map(taskRow).join(''):'<p><small>点上面标题展开 '+done.length+' 条已完成</small></p>';
      // 不 scrollTo 抢滚动：电报 WebView 里程序滚动会杀惯性、像滑不动；minHeight 撑过一帧防塌陷夹位
      requestAnimationFrame(()=>{otasks.style.minHeight='';});
      window.__ltLoaded=true;
      }catch(e){otaskerr.innerHTML='<small>⚠️ 任务列表暂时读不到（'+escH(e.name==='AbortError'?'等太久没回应':e.message)+'），已显示的任务先保留，3秒后自动重试。</small>';
        window.__ltRetry=Math.min(4,(window.__ltRetry||0)+1);
        clearTimeout(window.__ltTimer);window.__ltTimer=setTimeout(()=>loadTasks(true),Math.min(30000,3000*Math.pow(2,window.__ltRetry-1)));}
      finally{window.__ltBusy=false;}}
    const taskOps=async e=>{const sel=e.target.closest('[data-ops]');if(!sel||!sel.value)return;
      const act=sel.value,id=sel.dataset.ops,name=sel.dataset.name||'这个任务';sel.value='';
      if(act==='copy'){const link=sel.dataset.link;
        try{await navigator.clipboard.writeText(link);oout.textContent='✅ 原始地址已复制';}
        catch{prompt('复制原始地址：',link);}return;}
      if(act==='cancel'&&!confirm('确定取消任务「'+name+'」吗？原始地址会保留，之后可继续。'))return;
      if(act==='delete'&&!confirm('确定删除任务「'+name+'」吗？删了任务和原始地址就没了（已下好的文件不受影响）。'))return;
      const label={pause:'暂停后自动入队',resume:'继续',cancel:'取消',delete:'删除'}[act];
      oout.textContent='⏳ '+label+'中…';
      try{const r=await fetch('/api/offline/'+encodeURIComponent(id)+'/'+act,{method:'POST'});
        const j=await r.json().catch(()=>({}));
        oout.textContent=j.ok?('✅ 已'+label+'：'+name):('❌ '+(j.error||label+'失败，服务器返回 '+r.status));
      }catch(err){oout.textContent='❌ '+label+'失败：'+err.message}
      loadTasks();};
    const bulkOps=async act=>{if(window.__bulkBusy)return;window.__bulkBusy=true;
      const rb=$('resumeAllBtn'),pb=$('pauseAllBtn');if(rb)rb.disabled=true;if(pb)pb.disabled=true;
      oout.textContent=act==='resume-all'?'⏳ 一键全部下载：重新排队中…':'⏳ 一键全部暂停后自动入队中…';
      try{const r=await fetch('/api/offline/'+act,{method:'POST'});const j=await r.json().catch(()=>({}));
        oout.textContent=j.ok?(act==='resume-all'
          ?('✅ 已一键全部下载：'+j.resumed+' 个重新排队'+(j.skipped?'，'+j.skipped+' 个跳过（已完成同地址/空间不足等）':'')+'，三线同时下5个、其余紫色排队')
          :('✅ 已一键全部暂停并自动入队：暂停 '+j.paused+' 个，已入队 '+(j.queued||0)+' 个，跨线未停完的停后自动入队，断点都保留'))
          :('❌ '+(j.error||'操作失败，服务器返回 '+r.status));
      }catch(err){oout.textContent='❌ 操作失败：'+err.message}
      window.__bulkBusy=false;loadTasks();};
    if($('resumeAllBtn'))$('resumeAllBtn').onclick=()=>bulkOps('resume-all');
    if($('pauseAllBtn'))$('pauseAllBtn').onclick=()=>bulkOps('pause-all');
    let fcIds=[],fcReIds=[];
    if($('failedCleanupBtn'))$('failedCleanupBtn').onclick=async()=>{
      const box=$('ofailedCleanup');box.style.display='';box.innerHTML='<small>⏳ 筛选中…</small>';
      try{const r=await fetch('/api/offline/failed-cleanup');const j=await r.json();
        fcIds=(j.items||[]).map(x=>x.id);fcReIds=(j.requeue||[]).map(x=>x.id);
        const fmtD=v=>v?new Date(v).toLocaleString('zh-CN',{hour12:false}):'';
        const rowHtml=x=>'<div style="padding:5px 0;border-bottom:1px solid rgba(128,128,128,.18)">'+escH(x.name)
          +'<br><small>🕐 '+fmtD(x.createdAt)+' · '+escH(x.error||'')+(x.failures?' · 失败 '+x.failures+' 次':'')+'</small></div>';
        const rescueHtml=(j.rescueTotal?'<div style="border:1px solid rgba(255,180,60,.5);border-radius:10px;padding:10px;margin-top:8px">'
          +'<b>🛟 中途停了·待救 '+j.rescueTotal+' 条（不删）</b><small>：已经下过一部分/转存过分片，点「回到队伍」断点续传、自动换线。</small>'
          +' <button id="fcRescueAllBtn" type="button">▶️ 全部回到队伍（'+j.rescueTotal+' 条）</button>'
          +'<div style="max-height:240px;overflow:auto;margin:8px 0;font-size:13px">'
          +(j.rescue||[]).map(x=>'<div style="padding:5px 0;border-bottom:1px solid rgba(128,128,128,.18)">'+escH(x.name)
            +'<br><small>🕐 '+fmtD(x.createdAt)+' · 进度 '+x.progress+'% · 已转存 '+x.uploadedMB+'MB（'+x.chunkCount+' 片）· '+escH(x.error||'')+'</small>'
            +(x.sharePageBad?'<br><small>⚠️ 这是 HTML 分享页误下，回到队伍大概率还会失败，建议剔除后重投真地址（不替你删，想试也能点）。</small>':'')
            +'<br><button type="button" class="fcRescueBtn" data-id="'+escH(x.id)+'">▶️ 回到队伍</button></div>').join('')
          +'</div></div>':'');
        const reHtml=(j.requeueTotal?'<div style="border:1px solid rgba(80,220,160,.5);border-radius:10px;padding:10px;margin-bottom:8px">'
          +'<b>🛟 可救·重新排队 '+j.requeueTotal+' 条</b><small>：旧空间不足/网络解析类/最近48小时刚放进来的，现在能下，不删。重新排队排队尾、自动分流。</small>'
          +' <button id="fcReBtn" type="button">▶️ 全部重新排队（'+j.requeueTotal+' 条）</button>'
          +'<div style="max-height:260px;overflow:auto;margin:8px 0;font-size:13px">'
          +(j.requeue||[]).map(rowHtml).join('')
          +'</div></div>'
          :'<div style="margin-bottom:8px"><small>🛟 可救·重新排队 0 条。</small></div>');
        const delHtml=(j.total?'<div style="border:1px solid rgba(255,90,90,.45);border-radius:10px;padding:10px">'
          +'<b>🧹 可剔除 '+j.total+' 条</b><small>：只剩真多次失败死源（超过48小时、非空间不足/网络类）。有进度/已转存分片/已完成的不会删。</small>'
          +'<div style="max-height:260px;overflow:auto;margin:8px 0;font-size:13px">'
          +(j.items||[]).map(rowHtml).join('')
          +'</div><button id="fcDelBtn" type="button">🗑️ 剔除这 '+j.total+' 条</button> '
          +'<button id="fcCloseBtn" type="button">先不删</button></div>'
          :'<div><small>🧹 可剔除 0 条，没有真死源要清。</small> <button id="fcCloseBtn" type="button">关闭</button></div>');
        const allBackTotal=(j.requeueTotal||0)+(j.rescueTotal||0);
        const allHtml=allBackTotal?('<div style="border:1px solid rgba(120,200,255,.55);border-radius:10px;padding:10px;margin-bottom:8px">'
          +'<b>▶️ 一次性全部回到队伍 '+allBackTotal+' 条</b><small>：可救重新排队 '+(j.requeueTotal||0)+' 条 + 待救回到队伍 '+(j.rescueTotal||0)+' 条，一次点完，逐条复核，有进度/分片绝不删、断点续传。</small>'
          +' <button id="fcAllBackBtn" type="button" style="font-size:15px;padding:8px 14px">▶️ 一次性全部回到队伍（'+allBackTotal+' 条）</button></div>'):'';
        box.innerHTML=allHtml+reHtml+rescueHtml+delHtml;
        if($('fcCloseBtn'))$('fcCloseBtn').onclick=()=>{box.style.display='none';};
        if($('fcReBtn'))$('fcReBtn').onclick=async()=>{
          const btn=$('fcReBtn');btn.disabled=true;btn.textContent='重新排队中…';
          try{const r2=await fetch('/api/offline/failed-requeue',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:fcReIds})});
            const j2=await r2.json().catch(()=>({}));
            box.innerHTML='<small>'+(j2.ok?('✅ 已重新排队 '+j2.queued+' 条'+(j2.skipped?'，'+j2.skipped+' 条复核不符跳过':'')+'，排在队尾自动分流下载。'):('❌ '+(j2.error||'重新排队失败')))+'</small>';
          }catch(e){box.innerHTML='<small>❌ 重新排队失败：'+escH(e.message)+'</small>';}
          loadTasks();};
        const rescueBack=async(ids,btn)=>{
          if(btn){btn.disabled=true;btn.textContent='回到队伍中…';}
          try{const r2=await fetch('/api/offline/rescue-requeue',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})});
            const j2=await r2.json().catch(()=>({}));
            box.innerHTML='<small>'+(j2.ok?('✅ 已回到队伍 '+j2.queued+' 条'+(j2.skipped?'，'+j2.skipped+' 条复核不符跳过':'')+'，断点续传、排在队尾自动分流。还剩待救 '+j2.remaining+' 条。'):('❌ '+(j2.error||'回到队伍失败')))+'</small>';
          }catch(e){box.innerHTML='<small>❌ 回到队伍失败：'+escH(e.message)+'</small>';}
          loadTasks();};
        box.querySelectorAll('.fcRescueBtn').forEach(b=>{b.onclick=()=>rescueBack([b.dataset.id],b);});
        if($('fcRescueAllBtn'))$('fcRescueAllBtn').onclick=()=>rescueBack((j.rescue||[]).map(x=>x.id),$('fcRescueAllBtn'));
        if($('fcAllBackBtn'))$('fcAllBackBtn').onclick=async()=>{
          const btn=$('fcAllBackBtn');btn.disabled=true;btn.textContent='一次性回到队伍中…';
          try{let q1=0,s1=0,q2=0,s2=0;
            if(fcReIds.length){const r1=await fetch('/api/offline/failed-requeue',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:fcReIds})});
              const j1=await r1.json().catch(()=>({}));if(!j1.ok)throw new Error(j1.error||'可救重新排队失败');q1=j1.queued||0;s1=j1.skipped||0;}
            const rescueIds=(j.rescue||[]).map(x=>x.id);
            if(rescueIds.length){const r2=await fetch('/api/offline/rescue-requeue',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:rescueIds})});
              const j2=await r2.json().catch(()=>({}));if(!j2.ok)throw new Error(j2.error||'待救回到队伍失败');q2=j2.queued||0;s2=j2.skipped||0;}
            box.innerHTML='<small>✅ 一次性全部回到队伍 '+(q1+q2)+' 条（可救 '+q1+' + 待救 '+q2+'）'
              +((s1+s2)?'，'+(s1+s2)+' 条复核不符跳过':'')+'，断点续传、排在队尾自动分流。</small>';
          }catch(e){box.innerHTML='<small>❌ 一次性回到队伍失败：'+escH(e.message)+'</small>';}
          loadTasks();};
        if($('fcDelBtn'))$('fcDelBtn').onclick=async()=>{
          if(!confirm('确定剔除这 '+fcIds.length+' 条真死源吗？删了任务和原始地址就没了（可救/待救/有进度/已完成/48小时内新放的都不会动）。剔除后同地址可重新扔进来下载。'))return;
          const btn=$('fcDelBtn');btn.disabled=true;btn.textContent='剔除中…';
          try{const r2=await fetch('/api/offline/failed-cleanup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:fcIds})});
            const j2=await r2.json().catch(()=>({}));
            box.innerHTML='<small>'+(j2.ok?('✅ 已剔除 '+j2.deleted+' 条'+(j2.skipped?'，'+j2.skipped+' 条复核不符跳过':'')+'，还剩可剔除 '+j2.remaining+' 条。'):('❌ '+(j2.error||'剔除失败')))+'</small>';
          }catch(e){box.innerHTML='<small>❌ 剔除失败：'+escH(e.message)+'</small>';}
          loadTasks();};
      }catch(e){box.innerHTML='<small>❌ 筛选失败：'+escH(e.message)+'</small>';}};
    otasks.addEventListener('change',taskOps);
    $('odone').addEventListener('change',taskOps);
    async function submitOffline(link){
      if(!link){oout.textContent='❌ 先把磁力/电驴地址粘贴到框里';linkInput.focus();return;}
      const btn=$('offlineBtn');btn.disabled=true;btn.textContent='提交中…';
      oout.textContent='⏳ 提交中…磁力提交后先找源，0% 是在等源。';
      oout.scrollIntoView({block:'center',behavior:'smooth'});
      try{const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),600000); // 多地址无上限，逐个入队可能较久
      const r=await fetch('/api/offline',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({link}),signal:ctl.signal});
      clearTimeout(timer);
      const j=await r.json().catch(()=>({}));
      // 提交成功清空输入框（用户要求）；有错误保留地址方便改了再提交（重复的会自动去重）
      if(j.ok&&!(j.summary&&j.summary.errors))linkInput.value='';
      oout.style.whiteSpace='pre-line';
      oout.textContent=(j.total>1||(j.summary&&(j.summary.errors||j.summary.skippedOwn)))&&j.summaryText?j.summaryText
        :j.ok?(j.alreadyDone?('✅ 这个地址已经下载完成了，不重复下载：'+j.task.name+'，看下面「已下载完成」播放/下载'):j.duplicate?('ℹ️ 这个地址已经在下载了：'+j.task.name+'，看下面任务列表进度（找源中 0% 正常）'):j.retried?('✅ 之前失败的任务已重新开始：'+j.task.name+'，已下部分续传，看下面任务列表进度'):(j.task.status==='queued'?('⏳ 已排队：'+j.task.name+'，前面任务完成自动开始（最多2个同时下载），下好后机器人会回下载地址'):('✅ 已提交离线下载：'+j.task.name+'，正在找源（0% 正常），下好后机器人会回下载地址')))
        :('❌ 提交失败：'+(j.error||'服务器返回 '+r.status)+'。地址还留在框里，可以再点一次。');
      }catch(err){oout.textContent='❌ 提交失败：'+(err.name==='AbortError'?'等太久没回应':err.message)+'。地址还留在框里，可以再点一次。';}
      btn.disabled=false;btn.textContent='开始离线下载';
      await loadTasks();oout.scrollIntoView({block:'center',behavior:'smooth'});}
    of.addEventListener('submit',e=>{e.preventDefault();submitOffline(linkInput.value.trim());});
    tf.onsubmit=async e=>{e.preventDefault();oout.textContent='⏳ 提交种子中…';oout.scrollIntoView({block:'center',behavior:'smooth'});
      try{const r=await fetch('/api/offline/torrent',{method:'POST',body:new FormData(tf)});
      const j=await r.json().catch(()=>({}));
      oout.textContent=j.ok?(j.alreadyDone?('✅ 这个种子已经下载完成了，不重复下载：'+j.task.name):j.duplicate?('ℹ️ 这个种子已经在下载了：'+j.task.name):('✅ 已开始离线下载种子：'+j.task.name+'，看下面任务列表进度')):('❌ '+(j.error||'提交失败，服务器返回 '+r.status));}
      catch(err){oout.textContent='❌ 提交失败：'+err.message}
      loadTasks();};
    const testOut=$('testOut');
    const fmtTest=t=>{if(!t||t.status==='idle')return '测试线空闲（当前路线：'+((t&&t.routeLabel)||'旧金山')+'）：放一个地址点开始测试，限量50MB/5分钟。';
      const st={queued:'⏳ 等测试线领取',running:'🧪 测试中',paused:'⏸️ 已暂停','done-limit':'⏹️ 已达限量自动停',done:'✅ 限量内下完',failed:'XXX 出错'}[t.status]||t.status;
      const parseInfo=t.parse?(t.parse.ok?' · 解析✅ '+escH((t.parse.icon||'')+' '+(t.parse.site||''))+(t.parse.height?' '+t.parse.height+'p':'')+(t.parse.estBytes?' 约'+(t.parse.estBytes/1048576).toFixed(1)+'MB':'')+(t.parse.durationS?' '+Math.round(t.parse.durationS/60)+'分钟':''):' · 解析中 '+escH((t.parse.icon||'')+' '+(t.parse.site||''))):'';
      return st+' · 路线 '+escH(t.routeLabel||'旧金山')+' · '+escH(t.name)+parseInfo+' · 源 '+t.peers+' · 速度 '+Math.round(t.speedKBs||0).toLocaleString()+' KB/s'
        +(t.speedKBs>=1024?' ('+(t.speedKBs/1024).toFixed(1)+' MB/s)':'')
        +' · 峰值 '+Math.round(t.peakKBs||0).toLocaleString()+' KB/s · 已下 '+(t.downloaded/1048576).toFixed(1)+'MB/50MB'
        +' · 已跑 '+Math.floor(t.elapsedS/60)+'分'+(t.elapsedS%60)+'秒/5分钟'
        +(t.verdict?' · '+escH(t.verdict):'')+(t.error?' · '+escH(t.error):'');};
    async function loadTest(){if(window.__ltstBusy)return;window.__ltstBusy=true;try{const r=await fetch('/api/test-line');const j=await r.json().catch(()=>null);
      if(j&&j.ok){testOut.textContent=fmtTest(j.test);
        if(j.test&&j.test.route&&document.activeElement!==$('testRoute'))$('testRoute').value=j.test.route;
        if(j.test&&document.activeElement!==$('testLink')&&!$('testLink').value)$('testLink').value=j.test.link||'';}}catch{}finally{window.__ltstBusy=false;}}
    const testAct=async(act,body)=>{testOut.textContent='⏳ 处理中…';
      try{const r=await fetch('/api/test-line/'+act,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});
      const j=await r.json().catch(()=>({}));
      testOut.textContent=j.ok?(act==='promote'?'✅ 已转入正常队列，看上面任务列表':fmtTest(j.test)):('❌ '+(j.error||'失败，服务器返回 '+r.status));
      if(j.ok&&act==='delete')$('testLink').value='';
      if(j.ok&&act==='promote'){loadTasks();}}catch(e){testOut.textContent='❌ '+e.message}
      loadTest();};
    if($('testStart'))$('testStart').onclick=()=>testAct('start',{link:$('testLink').value.trim(),route:$('testRoute').value});
    if($('testRoute'))$('testRoute').onchange=()=>testAct('route',{route:$('testRoute').value});
    if($('testPause'))$('testPause').onclick=()=>testAct('pause');
    if($('testResume'))$('testResume').onclick=()=>testAct('resume');
    if($('testDelete'))$('testDelete').onclick=()=>{if(confirm('确定删除测试线这个地址吗？删了不可恢复（不影响正常下载队列）。'))testAct('delete');};
    if($('testPromote'))$('testPromote').onclick=()=>testAct('promote');
    setTimeout(loadTest,2500);setInterval(()=>{if(!document.hidden)loadTest();},15000); // 账本让路:测试线15秒
    addEventListener('scroll',()=>{window.__lastScroll=Date.now()},{passive:true});
    const __touchOff=()=>{setTimeout(()=>{window.__touching=false},300)};
    addEventListener('touchstart',()=>{window.__touching=true;clearTimeout(window.__touchTimer);
      window.__touchTimer=setTimeout(()=>{window.__touching=false},4000);},{passive:true}); // 手势被系统接管时touchend可能不来，4秒自动复位防卡死
    addEventListener('touchend',__touchOff,{passive:true});
    addEventListener('touchcancel',__touchOff,{passive:true});
    loadTasks();setTimeout(loadTotalSpeed,1500);setInterval(loadTotalSpeed,3000);setInterval(()=>{if(!document.hidden)loadTasks();},30000); // 任务优先首载,总速度3秒错峰
    setTimeout(loadRecent,3500);setInterval(()=>{if(!document.hidden)loadRecent();},60000);
    // 兜底：旧缓存页面曾把表单 GET 跳转成 /?link=磁力…，自动填回并提交一次，随即清掉参数防刷新重复提交
    const qLink=new URLSearchParams(location.search).get('link');
    if(qLink){history.replaceState(null,'',location.pathname);
      linkInput.value=qLink;submitOffline(qLink.trim());}</script>`));
}

function requireUploadReady(res) {
  if (!prisma) { res.status(500).json({ error: 'Prisma 数据库还没连上：打开 /setup 填直连串保存后再上传' }); return false; }
  if (!BOT_TOKEN) { res.status(500).json({ error: '机器人还没配置：打开 /setup 填 BOT_TOKEN' }); return false; }
  if (!STORAGE_CHAT_ID) { res.status(400).json({ error: `还差一步：先给电报机器人${BOT_USERNAME ? ' @' + BOT_USERNAME : ''} 发一次 /start，它记下存档会话后回来刷新再上传；或直接把文件发给机器人。` }); return false; }
  return true;
}
function decodeName(raw, mime) {
  let name = raw || '';
  try { const d = Buffer.from(name, 'latin1').toString('utf8'); if (d && !d.includes('\uFFFD')) name = d; } catch {}
  return safeFileName(name, EXT_BY_MIME[mime] || 'bin');
}

// 分片上传：浏览器把大文件切成 4MB 一片（网关上限约 8MB，413 时前端自动对半切）逐片发，服务端立刻转存电报，不占内存
app.post('/api/upload-chunk', requireAuthApi, uploadChunk.single('chunk'), async (req, res) => {
  try {
    if (!requireUploadReady(res)) return;
    if (!req.file) return res.status(400).json({ error: '没收到分片' });
    const name = chunkName(decodeName(req.file.originalname, req.file.mimetype));
    const chunk = await sendChunkToTelegram(req.file.buffer, name, 'application/octet-stream');
    res.json({ ok: true, chunk });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/upload-complete', requireAuthApi, express.json({ limit: '64mb' }), async (req, res) => {
  try {
    if (!requireUploadReady(res)) return;
    const b = req.body || {};
    const chunks = Array.isArray(b.chunks) ? b.chunks.filter(c => c && c.fileId) : [];
    if (!chunks.length) return res.status(400).json({ error: '没有分片记录' });
    const totalChunkBytes = chunks.reduce((a, c) => a + Number(c.size || 0), 0);
    if (MAX_MB > 0 && totalChunkBytes > MAX_MB * 1024 * 1024) return res.status(400).json({ error: '文件超过上限 ' + MAX_LABEL });
    const fileName = cleanShareName(b.fileName, EXT_BY_MIME[b.mimeType] || 'bin');
    const size = b.sizeBytes != null ? BigInt(b.sizeBytes) : BigInt(chunks.reduce((a, c) => a + Number(c.size || 0), 0));
    const row = await saveShare({
      file: { fileId: chunks[0].fileId, fileUniqueId: chunks[0].fileUniqueId || null,
        fileName, mimeType: b.mimeType || null, sizeBytes: size },
      chatId: chunks[0].chatId, messageId: chunks[0].messageId, uploaderId: 'web', chunks,
    });
    // 不删电报里的文件消息：用户要在机器人会话里看到并保留 mp4/文件
    notifyStorageAddress(row, req).catch(() => {}); // 机器人里显示下载地址
    res.json({ ok: true, code: row.shortCode, url: shareUrl(row.shortCode, req),
      downloadUrl: downloadUrl(row.shortCode, req), chunks: chunks.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 兼容旧接口：整文件上传，服务端自动分片转存电报
app.post('/api/upload', requireAuthApi, upload.single('file'), async (req, res) => {
  try {
    if (!requireUploadReady(res)) return;
    if (!req.file) return res.status(400).json({ error: '没收到文件' });
    const originalName = decodeName(req.file.originalname, req.file.mimetype);
    const buf = req.file.buffer;
    const total = Math.max(1, Math.ceil(buf.length / CHUNK_BYTES));
    const chunks = [];
    for (let i = 0; i < total; i++)
      chunks.push(await sendChunkToTelegram(buf.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES),
        chunkName(originalName), 'application/octet-stream'));
    const row = await saveShare({
      file: { fileId: chunks[0].fileId, fileUniqueId: chunks[0].fileUniqueId,
        fileName: originalName, mimeType: req.file.mimetype || null, sizeBytes: BigInt(buf.length) },
      chatId: chunks[0].chatId, messageId: chunks[0].messageId, uploaderId: 'web', chunks,
    });
    // 不删电报里的文件消息：用户要在机器人会话里看到并保留 mp4/文件
    notifyStorageAddress(row, req).catch(() => {}); // 机器人里显示下载地址
    res.json({ ok: true, code: row.shortCode, url: shareUrl(row.shortCode, req),
      downloadUrl: downloadUrl(row.shortCode, req), chunks: chunks.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/offline', requireAuthApi, async (req, res) => {
  try {
    const batch = await submitBatch(req.body?.link, req, notifyChatId());
    if (!batch.total)
      return res.status(400).json({ error: '不认识这个地址。支持：ed2k 电驴、magnet 磁力、http/https/ftp 直链、全球视频网站播放页（只公开无DRM）、thunder 迅雷、qqdl、flashget 快车', total: 0 });
    const first = batch.results[0] || {};
    const accepted = batch.results.some(r => !r.error && !r.skippedOwn);
    const body = { ok: accepted, total: batch.total, summary: batch.summary,
      summaryText: batchSummaryText(batch, '看下面任务列表进度，下好后机器人会回下载地址。'),
      results: batch.results.map(r => ({ name: (r.task && r.task.name) || '', status: (r.task && r.task.status) || '',
        duplicate: !!r.duplicate, retried: !!r.retried, alreadyDone: !!r.alreadyDone,
        skippedOwn: !!r.skippedOwn, error: r.error || '' })),
      // 单地址旧字段兼容
      duplicate: !!first.duplicate, retried: !!first.retried, alreadyDone: !!first.alreadyDone,
      task: first.task ? { id: first.task.id, name: first.task.name, kind: first.task.kind,
        status: first.task.status, shareCode: first.task.shareCode || '' } : null,
      error: first.error || (batch.summary.skippedOwn === batch.total ? '这是自家播放/下载地址，不重复下载' : '') };
    res.status(accepted ? 200 : 400).json(body);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
const uploadTorrent = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
app.post('/api/offline/torrent', requireAuthApi, uploadTorrent.single('torrent'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: '没收到种子文件' });
    const { task, duplicate, alreadyDone } = await offline.createTorrentTask(req.file.buffer, decodeName(req.file.originalname), req, notifyChatId());
    res.json({ ok: true, duplicate: !!duplicate, alreadyDone: !!alreadyDone,
      task: { id: task.id, name: task.name, kind: task.kind, status: task.status, shareCode: task.shareCode || '' } });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 全线路流量汇总（2026-12-23）：本机网卡 + 各线心跳上报，20 秒缓存护主控/账本。
let trafficAllCache = { at: 0, body: null };
let trafficAllInFlight = null;
// 累计总计永不清零（用户2027-01-01定死）：最大值存账本 app_config，线掉线/重装/主控重启都不许变小
let cumFloor = null, cumFloorLoaded = false, cumFloorSavedAt = 0;
let playFloor = null, playFloorLoaded = false, playFloorSavedAt = 0;
async function applyCumFloor(body) {
  if (!body || WORKER_MODE || STANDBY || !prisma) return body;
  try {
    if (!cumFloorLoaded) {
      await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
      const rows = await prisma.$queryRawUnsafe("SELECT value FROM app_config WHERE key='traffic-cumulative-max'");
      const v = rows?.[0]?.value ? JSON.parse(rows[0].value) : null;
      if (v && Number(v.rx) >= 0 && Number(v.tx) >= 0) cumFloor = { rx: Number(v.rx) || 0, tx: Number(v.tx) || 0 };
      cumFloorLoaded = true;
    }
    const c = body.cumulative || { rx: 0, tx: 0, total: 0 };
    if (!cumFloor || c.rx > cumFloor.rx || c.tx > cumFloor.tx) {
      cumFloor = { rx: Math.max(c.rx, cumFloor?.rx || 0), tx: Math.max(c.tx, cumFloor?.tx || 0) };
      if (Date.now() - cumFloorSavedAt > 5 * 60000) {
        cumFloorSavedAt = Date.now();
        await prisma.$executeRawUnsafe(
          'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
          'traffic-cumulative-max', JSON.stringify(cumFloor));
      }
    }
    body.cumulative = { rx: cumFloor.rx, tx: cumFloor.tx, total: cumFloor.rx + cumFloor.tx };
    // 外部播放地板（2027-01-02）：组装线重启清零/未报时按线最大值兜底，只增不减
    if (!playFloorLoaded) {
      const pr = await prisma.$queryRawUnsafe("SELECT value FROM app_config WHERE key='traffic-play-max'");
      playFloor = pr?.[0]?.value ? JSON.parse(pr[0].value) : null;
      playFloorLoaded = true;
    }
    playFloor = applyPlayFloor(body, playFloor);
    if (Date.now() - playFloorSavedAt > 5 * 60000) {
      playFloorSavedAt = Date.now();
      await prisma.$executeRawUnsafe(
        'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
        'traffic-play-max', JSON.stringify(playFloor));
    }
  } catch (e) { if (cumFloor) body.cumulative = { ...cumFloor, total: cumFloor.rx + cumFloor.tx };
    if (playFloor) try { applyPlayFloor(body, playFloor); } catch {} }
  return body;
}
// 电视估算（2027-01-02 用户批准）：TV 流直连官方源数不到真字节，播放器
// 30 秒一跳小数字心跳（会话/频道/画质/时长增量），按码率估算单独显示，
// 不混真流量；状态进账本 app_config，主控只收小数字。下载线不收心跳。
const tvEstimate = createTvEstimateStore({ getPrisma: () => prisma });
async function attachTvEstimate(body) {
  if (!body || WORKER_MODE) return body;
  try { body.tvEstimate = await tvEstimate.summary(); } catch {}
  return body;
}
// 面板组装线显示：health 的 playAssembler 健康 + playByLine 今日播放，
// 面板接口 traffic.playAssemblers 带上，用户看得见四线（含 Railway 荷兰）。
function attachPlayAssemblers(body) {
  if (!body || WORKER_MODE) return body;
  try { body.playAssemblers = playAsm.assemblerDisplay(playAssemblerHealth().lines, body.playByLine); } catch {}
  return body;
}
const tvEstimateHandler = async (req, res) => {
  if (WORKER_MODE) return res.status(409).json({ ok: false, error: '下载线不收电视心跳' });
  try {
    const b = req.body || {};
    const r = await tvEstimate.record({
      sessionId: b.sessionId, seq: b.seq, deltaSec: b.deltaSec,
      height: b.height, quality: b.quality,
      channelId: String(b.channelId || '').slice(0, 64),
    });
    if (trafficAllCache.body) trafficAllCache.body.tvEstimate = r.tvEstimate;
    res.json({ ok: true, accepted: r.accepted });
  } catch (e) { res.status(500).json({ ok: false, error: '电视估算记录失败' }); }
};
app.post('/api/tv/estimate', requireAuthApi, tvEstimateHandler);
// 影视站 ysdd /tv 经本站服务端转发（x-refresh-key 同收藏写回一把钥匙）
app.post('/api/tv/estimate-shared', async (req, res) => {
  if (!movieKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  return tvEstimateHandler(req, res);
});
async function trafficAll() {
  if (trafficAllCache.body && Date.now() - trafficAllCache.at < 20000)
    return trafficAllCache.body;
  if (trafficAllInFlight) return trafficAllCache.body || trafficAllInFlight;
  trafficAllInFlight = (async () => {
    // app_workers 轻查询不走重查询闸：闸被面板/备份占时测源状态滞后数分钟没反应
    const rows = await Promise.race([offline.workerTrafficRows().catch(() => null),
      new Promise(rs => setTimeout(() => rs(null), 6000))]);
    // 2026-12-26 流量清零根因:查询超时回[]还缓存20秒,面板只剩主控本机。
    // 超时/查空绝不覆盖上一份好汇总;没好缓存才用本机数兜底且不缓存降级版。
    if (!rows || !rows.length) {
      if (trafficAllCache.body) return trafficAllCache.body;
      return attachPlayAssemblers(await attachTvEstimate(aggregateTraffic(traffic.sample(), [], { localId: WORKER_ID })));
    }
    const body = attachPlayAssemblers(await attachTvEstimate(await applyCumFloor(aggregateTraffic(traffic.sample(), rows, { localId: WORKER_ID }))));
    // 好汇总只进不退:新汇总今日总量明显小于缓存(某线心跳暂时读不到)时保留旧的
    if (trafficAllCache.body && body.today.total < trafficAllCache.body.today.total * 0.5
        && body.lines.length < trafficAllCache.body.lines.length)
      return trafficAllCache.body;
    trafficAllCache = { at: Date.now(), body };
    return body;
  })().finally(() => { trafficAllInFlight = null; });
  return trafficAllCache.body || trafficAllInFlight;
}
// 总速度轻量口：每秒刷新只查一行聚合（400ms 缓存护主控），不拉任务列表/账本大字段。
let totalSpeedCache = { at: 0, body: null };
let totalSpeedInFlight = null;
app.get('/api/offline/total-speed', requireAuthApi, async (req, res) => {
  if (offlinePanelInFlight && totalSpeedCache.body) return res.json(totalSpeedCache.body); // 任务查询优先,总速度让路不抢池
  if (totalSpeedCache.body && Date.now() - totalSpeedCache.at < 2000)
    return res.json(totalSpeedCache.body);
  if (totalSpeedInFlight) { // 单飞+回旧值：慢查询期间不往连接池堆新查询
    if (totalSpeedCache.body) return res.json(totalSpeedCache.body);
    return res.json(await totalSpeedInFlight.catch(() => ({ ok: false, totalKBs: 0, active: 0 })));
  }
  totalSpeedInFlight = (async () => {
  const r = await Promise.race([offline.totalSpeed().catch(() => null),
    new Promise(rs => setTimeout(() => rs(null), 3000))]);
  if (Date.now() - trafficAllCache.at > 20000) trafficAll().catch(() => {});
  // 测源状态直查执行线心跳两行（不依赖流量汇总缓存，旧版缓存滞后看着没反应）
  let probe = await Promise.race([offline.probeStatus().catch(() => null),
    new Promise(rs => setTimeout(() => rs(null), 2500))]);
  if (!probe) { const __pl = ((trafficAllCache.body || {}).lines || []).find(l => l.id === 'idx-ts-probe');
    probe = __pl ? { online: !!__pl.online, ...(__pl.probe || { idle: true, speedKbs: 0 }) } : null; }
  const body = r ? { ok: true, totalKBs: r.totalKBs, active: r.active, byWorker: r.byWorker || {}, probe }
    : { ok: false, totalKBs: 0, active: 0, probe };
  if (r) totalSpeedCache = { at: Date.now(), body };
  return totalSpeedCache.body || body;
  })().finally(() => { totalSpeedInFlight = null; });
  res.json(await totalSpeedInFlight);
});
// 找源中显示（2026-12-29 用户批准）：只改面板显示口径，不改调度/状态/数据。
// 真实字节窗口判定+滞回防闪烁：30s增量>=256KB(跨度>=10s)或>=2MB进真下载；
// 连续60s零增量退找源中；新任务45s宽限。bytes=max(已转存,进度字节)。
const __seekSamples = new Map(); // id -> {pts:[{t,b}], prev, firstSeen}
function __displayState(t) {
  if (!['downloading', 'uploading'].includes(t.status)) return '';
  const now = Date.now();
  const bytes = Math.max(Number(t.uploadedBytes) || 0,
    Number(t.size) > 0 ? Number(t.size) * (Number(t.progress) || 0) / 100 : 0);
  let s = __seekSamples.get(t.id);
  if (!s) { s = { pts: [], prev: null, firstSeen: now }; __seekSamples.set(t.id, s); }
  const lastPt = s.pts[s.pts.length - 1];
  if (!lastPt || now - lastPt.t >= 8000) s.pts.push({ t: now, b: Math.max(bytes, lastPt ? lastPt.b : 0) });
  s.pts = s.pts.filter(p => now - p.t <= 300000);
  const pts = s.pts, last = pts[pts.length - 1];
  let state;
  if (pts.length < 2) state = s.prev || ((now - s.firstSeen) < 45000 ? 'downloading' : 'seeking');
  else {
    let base = pts[0];
    for (const p of pts) { if (p.t <= now - 30000) base = p; else break; }
    if (base === last) base = pts[pts.length - 2];
    const span = last.t - base.t, delta = Math.max(0, last.b - base.b);
    let lastGrowth = pts[0].t;
    for (let i = 1; i < pts.length; i++) if (pts[i].b > pts[i - 1].b) lastGrowth = pts[i].t;
    const stall = now - lastGrowth, everGrew = last.b > pts[0].b;
    if (delta >= 2 * 1024 * 1024 || (span >= 10000 && delta >= 256 * 1024)) state = 'downloading';
    else if (s.prev === 'downloading' && stall < 60000) state = 'downloading';
    else if ((now - s.firstSeen) < 45000 && !everGrew) state = 'downloading';
    else state = (stall >= 60000 || !everGrew) ? 'seeking' : (s.prev || 'seeking');
  }
  s.prev = state;
  return state;
}
let offlinePanelCache = { at: 0, body: null };
let dedupeCountCache = { at: 0, body: 0 };
let healthDbCache = { at: 0, body: null };
let healthDbInFlight = null;
let offlinePanelInFlight = null;
async function refreshOfflinePanel() {
  if (offlinePanelInFlight) return offlinePanelInFlight;
  offlinePanelInFlight = heavyDbGate.runExclusive(async () => { // 面板等闸最多5秒就放行,不让用户干等
  // 三查并行+各自超时兜底（2026-12-25 面板卡「任务加载中/统计中」）：
  // 旧版串行等账本，任一查询被连接池/影子同步拖住整口无回应、前端无超时干等。
  const withTimeout = (p, ms, fb) => Promise.race([
    Promise.resolve(p).catch(() => fb),
    new Promise(r => setTimeout(() => r(fb), ms)),
  ]);
  // 串行+任务优先(2026-12-25救账本堵):池只有2连接,三查并行+health/totalSpeed
  // 一起抢,超时查询不取消仍占池越堵越死。先任务,成功后再依次查剔除(60秒缓存)/流量(20秒缓存)。
  // 2026-12-26 提速:任务/流量/剔除三查并行(池已提3),不再串行等账本往返
  const __dedupeP = (Date.now() - dedupeCountCache.at >= 60000)
    ? withTimeout(offline.dedupeCount(), 4000, null) : Promise.resolve(null);
  const [__tasksRaw0, trafficBody0, __dedupeV] = await Promise.all([
    withTimeout(offline.listTasks(), 25000, null),
    withTimeout(trafficAll(), 7000, trafficAllCache.body),
    __dedupeP]);
  const tasksStale = !Array.isArray(__tasksRaw0);
  const tasks = tasksStale ? [] : __tasksRaw0;
  let dedupeCount = dedupeCountCache.body || 0;
  if (__dedupeV != null) { dedupeCount = __dedupeV; dedupeCountCache = { at: Date.now(), body: __dedupeV }; }
  const trafficBody = trafficBody0 || trafficAllCache.body;
  // 只给面板需要的字段；原始地址给复制用，种子文件任务的 link 是 base64 不外发
  const KIND_SOURCE = { 'magnet-bt': '🧲 磁力', torrent: '🧲 种子', ed2k: '🐴 电驴', http: '🔗 直链' };
  const autoRetryOf = t => { try { return JSON.parse(t.streamState || '{}').autoRetry || null; } catch { return null; } };
  const pausedAutoQueueOf = t => { try { return JSON.parse(t.streamState || '{}').pausedAutoQueue || null; } catch { return null; } };
  const restartPriorityOf = t => { try { return JSON.parse(t.streamState || '{}').restartPriority || null; } catch { return null; } };
  const queueDemotionOf = t => { try { return JSON.parse(t.streamState || '{}').queueDemotion || null; } catch { return null; } };
  const sourceProbeOf = t => { try { return JSON.parse(t.streamState || '{}').sourceProbe || null; } catch { return null; } };
  const probeLineOf = t => { try { return JSON.parse(t.streamState || '{}').sourceProbeLine || null; } catch { return null; } };
  const __body = { ok: true, tasksStale, mem: memGuardState, engine: offline.health(), traffic: trafficBody || traffic.sample(), dedupeCount, tasks: tasks.map(t => { const ar = autoRetryOf(t); return ({
    id: t.id, name: t.name, kind: t.kind, status: t.status, progress: t.progress,
    displayState: __displayState(t),
    source: t.kind === 'video' ? (videoSite.sourceOf(t.link).icon + ' ' + videoSite.sourceOf(t.link).label)
      : (KIND_SOURCE[t.kind] || t.kind),
    error: t.error, shareCode: t.shareCode, mode: t.mode,
    worker: (() => { const w = ['downloading','uploading'].includes(t.status)
        ? (t.workerId || t.assignedWorker) : (t.assignedWorker || t.workerId);
      return ['was','sin','vps-us','idx','idx-tw','idx-fr','vela-hk','cf-http','vps-film','uk-test','idx-ts-probe','idx-ts-download'].includes(w) ? w : 'was'; })(),
    assignedWorker: ['was', 'sin', 'vps-us', 'idx', 'idx-tw', 'idx-fr', 'vela-hk', 'cf-http', 'vps-film', 'uk-test', 'idx-ts-probe', 'idx-ts-download'].includes(t.assignedWorker) ? t.assignedWorker : 'was',
    createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : null,
    uploadedBytes: t.uploadedBytes, chunkCount: t.chunkCount,
    size: t.size != null ? String(t.size) : null,
    link: t.status !== 'done' && t.link && !t.link.startsWith('torrent-file:') ? t.link : '', // done不外发长磁力链减负，复制地址只对进行中任务
    speedKBs: (() => { if (!['downloading','uploading'].includes(t.status)) return 0;
      if (Number(t.speedKbs) > 0) return Math.round(Number(t.speedKbs)); // 校正速度按字节推进算，updatedAt 旧也不清零
      const fresh = t.updatedAt && Date.now() - new Date(t.updatedAt).getTime() < 30000;
      if (!fresh) return 0;
      if (t.speedCalibrated) return 0; // 已校正为0，别再从备注解析陈旧假速度
      const m = String(t.error || '').match(/速度\s*([\d.]+)\s*([KMG]i?B)\/s/i) || String(t.error || '').match(/·\s*([\d.]+)\s*([KMG]i?B)\/s/i);
      if (!m) return 0;
      const mul = { KB: 1, KIB: 1, MB: 1024, MIB: 1024, GB: 1048576, GIB: 1048576 };
      return Math.round(Number(m[1]) * (mul[m[2].toUpperCase()] || 0)); })(),
    retryPhase: ar?.phase || '', retryAt: ar?.retryAt || null,
    retryFailures: ar?.failures || 0, retryQueuedAt: ar?.queuedAt || null,
    pausedAutoQueue: !!pausedAutoQueueOf(t), pausedAutoQueuedAt: pausedAutoQueueOf(t)?.queuedAt || null,
    restartPhase: restartPriorityOf(t)?.phase || '', restartQueuedAt: restartPriorityOf(t)?.queuedAt || null,
    queueDemoted: !!queueDemotionOf(t), demotedQueuedAt: queueDemotionOf(t)?.queuedAt || null,
    demotionReason: queueDemotionOf(t)?.reason || '', demotionCount: queueDemotionOf(t)?.count || 0,
    sourceProbePhase: sourceProbeOf(t)?.phase || '', sourceProbeTried: sourceProbeOf(t)?.tried || [], probeLinePhase: probeLineOf(t)?.phase || '', probeLineAttempts: probeLineOf(t)?.attempts || 0, probeLineQueuedAt: probeLineOf(t)?.queuedAt || probeLineOf(t)?.verifiedAt || null, probeLineSpeedKbs: probeLineOf(t)?.speedKbs || 0,
    sourceProbeQueuedAt: sourceProbeOf(t)?.queuedAt || null,
  }); }) };
  { const __live = __body.tasks.filter(x => ['downloading', 'uploading'].includes(x.status));
    __body.liveCounts = { total: __live.length,
      downloading: __live.filter(x => x.displayState !== 'seeking').length,
      seeking: __live.filter(x => x.displayState === 'seeking').length,
      queued: __body.tasks.filter(x => x.status === 'queued').length }; }
  if (__body.tasks.length && !tasksStale) offlinePanelCache = { at: Date.now(), body: __body };
  else if (offlinePanelCache.body) return offlinePanelCache.body; // 查空/超时不塌陷
  return __body;
  }, 5000).finally(() => { offlinePanelInFlight = null; });
  return offlinePanelInFlight;
}
app.get('/api/offline', requireAuthApi, async (req, res) => {
  // 面板下滑卡死根因：账本慢时每刷都等满超时、内容塌陷滑不动。
  // 有好缓存永远先回缓存（哪怕旧），后台单飞刷新；没缓存才等一次。
  if (offlinePanelCache.body) {
    if (Date.now() - offlinePanelCache.at >= 15000) refreshOfflinePanel().catch(() => {});
    return res.json(offlinePanelCache.body);
  }
  res.json(await refreshOfflinePanel() || offlinePanelCache.body || { ok:true, tasks:[], tasksStale:true });
});
// 2026-12-26 提速+流量不清零:主控开机预热面板缓存(首次打开不用等账本),
// 之后5分钟保温一次;本机流量快照进账本 app_config,无卷重启后按日取大恢复,
// 绝不清零(用户铁律:所有数据不能随便清除,哪怕流量)。
let trafficLedgerRestored = false;
async function trafficLedgerSync() {
  if (STANDBY || PASSIVE || !prisma || !WORKER_ID) return; // 主控+各线都同步自己快照，组装线无卷重启播放计数不丢（2027-01-02）
  try {
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
    if (!trafficLedgerRestored) {
      const rows = await prisma.$queryRawUnsafe('SELECT value FROM app_config WHERE key=$1', 'traffic-' + WORKER_ID);
      const snap = rows?.[0]?.value ? JSON.parse(rows[0].value) : null;
      if (snap && snap.days) {
        const local = traffic.snapshot();
        // 强制同源按日取大:本地文件还在(IDX卷)不双计,无卷丢失则补回旧值
        traffic.mergeSnapshot({ ...snap, since: local.since || snap.since }, WORKER_ID);
      }
      trafficLedgerRestored = true;
    }
    const snap = traffic.snapshot();
    await prisma.$executeRawUnsafe(
      'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      'traffic-' + WORKER_ID, JSON.stringify(snap));
  } catch (e) { console.error('流量账本同步失败', String(e.message || e).slice(0, 160)); }
}
if (!STANDBY) {
  // 启动错峰（2026-12-28 防堵）：预热三件错开45/90/150秒，不开机全挤抢池
  if (!WORKER_MODE) {
    setTimeout(() => refreshOfflinePanel().catch(() => {}), dbGuard.BOOT_STAGGER_MS.panelWarm).unref?.();
    setTimeout(() => trafficAll().catch(() => {}), dbGuard.BOOT_STAGGER_MS.trafficAll).unref?.();
    setInterval(() => { refreshOfflinePanel().catch(() => {}); }, 5 * 60000).unref?.();
  }
  setTimeout(() => trafficLedgerSync().catch(() => {}), dbGuard.BOOT_STAGGER_MS.trafficLedger).unref?.();
  setInterval(() => { trafficLedgerSync().catch(() => {}); }, 5 * 60000).unref?.();
}
// tracker 碎片清理维护口（2026-12-20 用户批准清理 announce 碎片）：
// 一次性令牌（只存哈希，1 小时过期），dryRun 默认只列不删；只删严格匹配的碎片。
app.post('/api/maintenance/tracker-fragments', async (req, res) => {
  const dryRun = req.body?.dryRun !== false;
  const tokenHash = crypto.createHash('sha256').update(String(req.body?.token || '')).digest('hex');
  const a = Buffer.from(tokenHash), b = Buffer.from('8e0823713ad70d722634b1ea424e4c5d29575f00e0fb373776a969f98328461a');
  if (Date.now() > 1797742437000 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: '令牌不对或已过期' });
  }
  try { res.json(await offline.cleanupTrackerFragments(dryRun)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// 清理没下到的失败任务：GET 只筛选计数+名单不删；POST 二次确认后批量剔除，
// 服务端逐 id 复核口径（见 offline.classifyFailedCleanup），不信任前端名单。
app.get('/api/offline/failed-cleanup', requireAuthApi, async (req, res) => {
  res.json(await offline.listFailedCleanup());
});
app.post('/api/offline/failed-cleanup', requireAuthApi, async (req, res) => {
  res.json(await offline.cleanupFailedTasks(req.body?.ids));
});
// 签名维护口（2026-12-31 用户批准）：没源3次零进度批删，不用面板cookie。
// 只认 Ed25519 签名；dryRun默认只列符合批，正式删逐条服务端复核+清dedupe。
app.post('/api/maintenance/failed-cleanup-signed', async (req, res) => {
  if (!verifyBootstrapToken(req.headers['x-bootstrap-token']).ok)
    return res.status(403).json({ error: 'forbidden' });
  if (PASSIVE) return res.status(400).json({ error: '只在主控跑' });
  try {
    const list = await offline.listFailedCleanup();
    // noSource 标记由 offline.isNoSourceDead 同一份口径算（含 lastError），
    // 不在此处复制正则，防与自动清/classify 漂移。
    const noSrc = list.items.filter(it => it.noSource);
    const want = Array.isArray(req.body?.ids) && req.body.ids.length
      ? noSrc.filter(it => req.body.ids.map(String).includes(String(it.id))) : noSrc;
    if (req.body?.dryRun !== false)
      return res.json({ ok: true, dryRun: true, total: list.total, matched: want.length,
        items: want.map(it => ({ id: it.id, name: it.name, failures: it.failures, error: it.error })) });
    const r = await offline.cleanupFailedTasks(want.map(it => it.id));
    res.json({ ok: true, dryRun: false, matched: want.length, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/offline/failed-requeue', requireAuthApi, async (req, res) => {
  res.json(await offline.requeueFailedTasks(req.body?.ids));
});
app.post('/api/offline/rescue-requeue', requireAuthApi, async (req, res) => {
  res.json(await offline.requeueRescueTasks(req.body?.ids));
});
app.post('/api/offline/pause-all', requireAuthApi, async (req, res) => {
  res.json(await offline.pauseAll());
});
app.post('/api/offline/resume-all', requireAuthApi, async (req, res) => {
  res.json(await offline.resumeAll(req, notifyChatId()));
});
app.delete('/api/offline/:id', requireAuthApi, async (req, res) => {
  res.json({ ok: await offline.cancelTask(req.params.id) });
});
app.post('/api/offline/:id/pause', requireAuthApi, async (req, res) => {
  const r = await offline.pauseTask(req.params.id);
  res.status(r.ok ? 200 : 400).json(r);
});
app.post('/api/offline/:id/cancel', requireAuthApi, async (req, res) => {
  res.json({ ok: await offline.cancelTask(req.params.id) });
});
app.post('/api/offline/:id/delete', requireAuthApi, async (req, res) => {
  const r = await offline.deleteTask(req.params.id);
  res.status(r.ok ? 200 : 400).json(r);
});
app.post('/api/offline/:id/resume', requireAuthApi, async (req, res) => {
  const r = await offline.retryTask(req.params.id, req, notifyChatId());
  res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true, task: { id: r.task.id, name: r.task.name } } : { ok: false, error: r.error });
});
app.post('/api/offline/:id/retry', requireAuthApi, async (req, res) => {
  const r = await offline.retryTask(req.params.id, req, notifyChatId());
  res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true, task: { id: r.task.id, name: r.task.name } } : { ok: false, error: r.error });
});

// 测试线接口：面板指令写账本单槽，选中路线执行（旧金山/新加坡/华盛顿）；转正常队列才建正式任务
app.get('/api/test-line', requireAuthApi, async (req, res) => {
  res.json({ ok: true, test: await testLine.read().catch(() => null) });
});
app.post('/api/test-line/start', requireAuthApi, async (req, res) => {
  try { res.json({ ok: true, test: await testLine.start(req.body?.link, req.body?.route) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
for (const act of ['pause', 'resume', 'delete', 'route']) {
  app.post('/api/test-line/' + act, requireAuthApi, async (req, res) => {
    try { res.json({ ok: true, test: await testLine.act(act, req.body?.route) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
}
app.post('/api/test-line/promote', requireAuthApi, async (req, res) => {
  try {
    const t = await testLine.read();
    if (!t || !t.link) return res.status(400).json({ error: '测试线现在没有地址' });
    const r = await offline.createTask(t.link, req, notifyChatId());
    await testLine.clear();
    res.json({ ok: true, duplicate: !!r.duplicate, alreadyDone: !!r.alreadyDone,
      task: r.task ? { id: r.task.id, name: r.task.name, status: r.task.status } : null });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/s/:code', async (req, res) => {
  const row = await playRow(req.params.code); // 60 秒缓存，免每次打开分享页查一趟 Prisma
  if (!row || (row.expiresAt && new Date(row.expiresAt) < new Date()))
    return res.status(404).send(page('不存在', '<div class="card">链接不存在或已过期。<br><a href="/">回首页</a></div>'));
  const kind = mediaKind(row.fileName, row.mimeType);
  // 组装线试点透传：/s/:code?asm=1 时本页所有 /p/ 地址都带 &asm=1，
  // 外部线反代回主控后主控才 pilot 跳组装线；不带 asm 行为完全不变。
  const asmSuffix = String(req.query.asm || '') === '1' ? '&asm=1' : '';
  const asmJs = asmSuffix ? "+'&asm=1'" : ''; // 前端拼 URL 用；无 asm 时模板原文不变
  let pUrl = ''; // 播放地址只走外部线路，下面拿到线路后定；无外部线不回退本机
  // 打开分享页也触发补生成（已有文件/失败重试），后台排队不挡页面
  if (kind === 'video') transcode.enqueueShare(row, { priority: true }).catch(() => {});
  if (kind === 'video' || kind === 'audio')
    warmChunkPaths(parseChunks(row) || [{ fileId: row.telegramFileId }]);
  // 档位查询（Prisma）与线路 IP/探活并行，不串行等两趟，分享页首字节更快
  const [variants, playLines] = await Promise.all([
    kind === 'video' ? transcode.variantsFor(row).catch(() => []) : [],
    (kind === 'video' || kind === 'audio') ? playLinesWithIp().catch(() => []) : [],
  ]);
  if ((kind === 'video' || kind === 'audio') && playLines.length && playLines[0].host)
    pUrl = `https://${playLines[0].host}/p/${row.shortCode}?via=${encodeURIComponent(playLines[0].id)}${asmSuffix}`;
  const vLabel = v => { const n = v.quality === 1080 ? '兼容档' : `${v.quality}p`;
    return v.status === 'done' ? n
    : v.status === 'skipped' ? (v.quality === 1080 ? '兼容档（原画已兼容）' : `${n}（原画更低）`)
    : v.status === 'running' ? `${n} 生成中 ${v.progress || 0}%`
    : v.status === 'failed' ? `${n}（未生成）`
    : `${n}（未生成）`; };
  const qualityBar = kind === 'video' ? `<div class="btnrow" id="qbar">
    <span class="qnow" id="qnow">当前：原画</span><span class="qnow" id="bufnow" title="已缓冲时长（浏览器分段预取）">缓冲 --s</span>
    <button type="button" data-q="" class="qbtn on" aria-pressed="true">✓ 原画</button>
    ${variants.map(v => `<button type="button" data-q="${v.quality}" class="qbtn" aria-pressed="false" ${v.status === 'done' ? '' : 'disabled'}>${vLabel(v)}</button>`).join('')}
    </div>` : '';
  const lineBar = `<div class="btnrow region-panel" id="linebar">
    <span class="qnow" id="linenow">${playLines.length ? `当前线路：${flagImg(playLines[0].cc)}${esc(playLines[0].country)}${playLines[0].city ? ' · ' + esc(playLines[0].city) : ''} · ${esc(playLines[0].name)}${playLines[0].ip ? ' · ' + esc(playLines[0].ip) : ''}` : '<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路（无外部线路）</span>'}</span>
    ${playLines.map((l, i) => `<button type="button" data-line="${esc(l.id)}" data-name="${esc(l.name)}" data-host="${esc(l.host)}" data-ip="${esc(l.ip)}" data-cc="${l.cc}" data-country="${esc(l.country)}" data-city="${esc(l.city || '')}" data-health="${l.health === false ? '0' : '1'}" class="qbtn${i === 0 ? ' on' : ''}" aria-pressed="${i === 0}" ${!l.host ? 'disabled' : ''}>${i === 0 ? '✓ ' : ''}${flagImg(l.cc)}${esc(l.name)}${!l.host ? '（待开通）' : l.health === false ? ' ⚠️连不上' : ''}</button>`).join('')}
    <button type="button" class="qbtn hostban" data-host-ban="1" aria-pressed="false">主机播放</button>
    </div>`;
  const syncBar = kind === 'video' ? `<div class="btnrow" id="syncbar">
    <span class="qnow" id="syncnow">音画同步：0.0s</span>
    <button type="button" class="qbtn" data-sync="-0.1">声音提前 0.1s</button>
    <button type="button" class="qbtn" data-sync="0.1">声音延后 0.1s</button>
    <button type="button" class="qbtn" data-sync="reset">重置</button>
    </div>` : '';
  // 播放设置（分辨率/音画同步/音量/家庭影院）折叠式：点标题展开，不占地方，记住开合状态
  const controlsFold = inner => `<div class="btnrow fold-head" id="ctlhead" role="button" tabindex="0" aria-expanded="false"><span class="qnow">⚙️ 播放设置（兼容档/分辨率 · 音画同步 · 音量 · 家庭影院）</span><span class="arrow">▾</span></div><div class="fold-body" id="ctlbody">${inner}</div>`;
  // 记住的外部线路直接作为首个播放地址：旧版先按华盛顿 preload 再切到记住的
  // 线路，等于下两遍、首播和切换都慢。内联小脚本在解析到播放器时立刻换源，
  // 浏览器还没来得及拉华盛顿那份；线路表只含 id->host，不含任何凭据。
  const lineHosts = Object.fromEntries(playLines.filter(l => l.host).map(l => [l.id, l.host]));
  const firstLineHost = playLines.length ? playLines[0].host : '';
  const initLineScript = (kind === 'video' || kind === 'audio') && Object.keys(lineHosts).length
    ? `<script>(function(){try{var id=localStorage.getItem('play-line');var hosts=${JSON.stringify(lineHosts)};
      if(id&&hosts[id]){var el=document.getElementById('player');
        window.__initialLine=id;el.src='https://'+hosts[id]+'/p/${row.shortCode}?via='+encodeURIComponent(id)${asmJs};}}catch(e){}})();</script>` : '';
  const player = kind === 'video'
    ? `<div class="vwrap"><video id="player" controls playsinline crossorigin="anonymous" preload="auto"${firstLineHost ? ` src="https://${esc(firstLineHost)}/p/${row.shortCode}?via=${encodeURIComponent(playLines[0].id)}${asmSuffix}"` : ''}></video></div>${initLineScript}`
    : kind === 'audio'
    ? `<audio id="player" controls crossorigin="anonymous" preload="auto"${firstLineHost ? ` src="https://${esc(firstLineHost)}/p/${row.shortCode}?via=${encodeURIComponent(playLines[0].id)}${asmSuffix}"` : ''}></audio>${initLineScript}`
    : kind === 'image'
    ? `<img class="preview" alt="${esc(row.fileName)}" src="/p/${row.shortCode}">`
    : '';
  // KMPlayer（安卓包名 com.kmplayer）用 intent 唤起并把播放直链交给它；
  // 切线路/画质后 href 由前端同步更新，外部播放器走当前选的线路。
  const kmIntent = (() => { try { const u = new URL(pUrl);
    return `intent://${u.host}${u.pathname}${u.search}#Intent;scheme=${u.protocol.replace(':', '')};action=android.intent.action.VIEW;type=${kind === 'audio' ? 'audio/*' : 'video/*'};package=com.kmplayer;end`;
  } catch { return `kmplayer://${pUrl}`; } })();
  const thirdParty = (kind === 'video' || kind === 'audio') ? `
    <a class="btn" id="extKm" href="${esc(kmIntent)}">KMPlayer 打开</a>
    <a class="btn" id="extVlc" href="vlc://${esc(pUrl)}">VLC 打开</a>
    <a class="btn" id="extIina" href="iina://weblink?url=${encodeURIComponent(pUrl)}">IINA 打开</a>
    <a class="btn" id="extPot" href="potplayer://${esc(pUrl)}">PotPlayer 打开</a>` : '';
  res.send(page(row.fileName, `<div class="topbar playhead"><div class="brand"><img class="logo" src="${LOGO}" alt="极速影音中心"><span>极速影音中心<small>离线下载 · 高清播放 · 电视直播</small></span>${(kind === 'video' || kind === 'audio') ? '<span class="nowplay" id="nowplay"><span id="nowplaytxt">正在播放</span><span class="eq"><i></i><i></i><i></i><i></i></span></span>' : ''}</div></div><div class="card sharecard"><div class="playhead"><h2>📄 ${esc(row.fileName)}</h2>
    <p><small>大小 ${fmtSize(row.sizeBytes)} · 已下载 ${row.downloads} 次 · ${new Date(row.createdAt).toLocaleString('zh-CN')}</small></p>
    ${row.caption ? `<p>${esc(row.caption)}</p>` : ''}</div>
    ${player}
    <div class="playui" id="playui">${(kind === 'video' || kind === 'audio') ? controlsFold(kind === 'video' ? lineBar + qualityBar + cinemaBarHtml + syncBar : lineBar + cinemaBarHtml) : ''}
    <div class="btnrow">
    <a class="btn" href="/d/${row.shortCode}">⬇️ 下载文件</a>
    <button type="button" id="copyPlay">📋 复制播放地址</button>${thirdParty}
    </div>
    <p class="meta"><small>播放地址：${esc(pUrl)}<br>分享链接：${esc(shareUrl(row.shortCode, req))}</small></p></div></div>
    <script>document.getElementById('copyPlay').onclick=async e=>{
      const url=window.__curPlayUrl||${JSON.stringify(pUrl)};
      try{await navigator.clipboard.writeText(url);e.target.textContent='✅ 已复制播放地址';}
      catch{prompt('复制播放地址：',url);}};
    // 正常播放时功能区自动隐藏，点画面/页面任意处重新显示；暂停时保持显示。
    // 点画面只显示功能（不误暂停），双击画面暂停/播放；底部原生控制条不被遮挡。
    (function(){
      const el=document.getElementById('player'),ui=document.getElementById('playui');
      if(!el||!ui)return;
      let timer=null;
      const show=()=>{document.body.classList.remove('ui-hidden');};
      const schedule=()=>{
        clearTimeout(timer);
        if(el.paused||el.ended)return;
        timer=setTimeout(()=>{
          const body=document.getElementById('ctlbody');
          if(body&&body.classList.contains('open')){schedule();return;} // 设置展开中不打扰，关了再隐藏
          if(!el.paused&&!el.ended)document.body.classList.add('ui-hidden');
        },2500);
      };
      const poke=()=>{show();schedule();};
      const np=document.getElementById('nowplay'),npt=document.getElementById('nowplaytxt');
      const npState=()=>{if(!np)return;const playing=!el.paused&&!el.ended;
        np.classList.toggle('show',playing||el.currentTime>0);
        np.classList.toggle('paused',!playing);
        if(npt)npt.textContent=playing?'正在播放':(el.ended?'播放结束':'已暂停');};
      el.addEventListener('play',npState);
      el.addEventListener('playing',npState);
      el.addEventListener('pause',npState);
      el.addEventListener('ended',npState);
      el.addEventListener('play',poke);
      el.addEventListener('playing',poke);
      el.addEventListener('pause',()=>{clearTimeout(timer);show();});
      el.addEventListener('ended',()=>{clearTimeout(timer);show();});
      el.addEventListener('waiting',show);
      document.addEventListener('pointerdown',poke,true);
      let lastMove=0;
      document.addEventListener('mousemove',()=>{const n=Date.now();if(n-lastMove>800){lastMove=n;poke();}});
      // 不再用透明点击层盖画面（它会挡住原生 controls，点屏幕不显示进度条）；
      // 只保留原生进度条一条，点画面显示，2.5秒无操作自动隐藏功能区。
      el.addEventListener('click',poke);
    })();
    // 播放设置折叠：点标题展开/收起，记住状态
    (function(){
      const head=document.getElementById('ctlhead'),body=document.getElementById('ctlbody');
      if(!head||!body)return;
      const set=open=>{head.classList.toggle('open',open);body.classList.toggle('open',open);
        head.setAttribute('aria-expanded',open?'true':'false');
        localStorage.setItem('playctl-open',open?'1':'0');};
      set(localStorage.getItem('playctl-open')==='1');
      head.addEventListener('click',()=>set(!body.classList.contains('open')));
      head.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();set(!body.classList.contains('open'));}});
    })();
    // 记忆播放（断点续播）：按 shareCode 存 localStorage，每5秒/暂停/离开保存；
    // 打开时进度>10秒且距结尾>30秒自动恢复并提示，可点从头播；播完清记录。
    (function(){
      const el=document.getElementById('player');if(!el)return;
      const code=${JSON.stringify(row.shortCode)},title=${JSON.stringify(movieSite.cleanTitle(row.fileName)).replace(/</g,'\\u003c')};
      const load=()=>{try{return JSON.parse(localStorage.getItem('watch-progress')||'{}');}catch(e){return{};}};
      const save=()=>{try{if(!(el.duration>0)||el.currentTime<5)return;
        const all=load();
        if(el.ended||el.duration-el.currentTime<=30)delete all[code];
        else all[code]={t:el.currentTime,d:el.duration,at:Date.now(),title:title};
        localStorage.setItem('watch-progress',JSON.stringify(all));}catch(e){}};
      const clear=()=>{try{const all=load();delete all[code];
        localStorage.setItem('watch-progress',JSON.stringify(all));}catch(e){}};
      let last=0;el.addEventListener('timeupdate',()=>{const n=Date.now();if(n-last>5000){last=n;save();}});
      el.addEventListener('pause',save);el.addEventListener('ended',clear);
      window.addEventListener('pagehide',save);
      document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')save();});
      const fmt=s=>{s=Math.floor(s);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;
        return (h?h+':':'')+String(m).padStart(2,'0')+':'+String(x).padStart(2,'0');};
      const toast=t=>{
        const d=document.createElement('div');d.setAttribute('role','status');
        d.style.cssText='position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:9999;max-width:88vw;padding:11px 18px;border-radius:999px;background:rgba(8,26,56,.96);border:1px solid rgba(125,211,252,.7);color:#eaf2ff;font-size:14px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,.55);text-align:center';
        d.textContent='已恢复到 '+fmt(t)+' ';
        const b=document.createElement('button');b.type='button';b.textContent='从头播';
        b.style.cssText='margin-left:8px;padding:4px 12px;border-radius:999px;border:1px solid rgba(125,211,252,.7);background:transparent;color:#7dd3fc;font-weight:700;cursor:pointer';
        b.onclick=()=>{clear();try{el.currentTime=0;}catch(e){}d.remove();};
        d.appendChild(b);document.body.appendChild(d);
        setTimeout(()=>d.remove(),6000);};
      const m=String(location.hash||'').match(/#t=([0-9.]+)/);
      let resumeAt=m?parseFloat(m[1]):0;
      if(!resumeAt){const p=load()[code];
        if(p&&p.t>10&&p.d>0&&p.d-p.t>30)resumeAt=p.t;}
      if(resumeAt>10){
        const seek=()=>{try{el.currentTime=resumeAt;toast(resumeAt);}catch(e){}};
        if(el.readyState>=1)seek();else el.addEventListener('loadedmetadata',seek,{once:true});}
    })();
    ${cinemaScript}
    // 播放线路选择：记住选择；切线路保持进度/播放状态。
    // 切换慢优化（2026-12-18 用户报外部线路切换全过程反应慢）：
    // ①打开播放设置/手指碰到线路按钮就预热各线路连接（preconnect+ping），
    //   点下去时 DNS/TLS 已建好，不再从零握手（外部线路多一跳网关最吃这个）；
    // ②点同一条线路不重载；③立即给「正在切换」反馈+按钮转圈态；
    // ④新地址带 #t=进度 且立刻 play，不等 loadedmetadata 才播；
    // ⑤连点多条线路只认最后一次（序号作废旧回调，不堆监听器）；
    // ⑥KMPlayer/VLC/IINA/PotPlayer 与复制地址同步跟随当前线路+画质。
    (function(){
      const bar=document.getElementById('linebar'),el=document.getElementById('player');
      window.__lineBase='';window.__curQ='';window.__lineId='';
      if(!bar||!el)return;
      const code=${JSON.stringify(row.shortCode)};
      const showHostBan=()=>{const ln=document.getElementById('linenow');if(ln)ln.innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路</span>';try{el.pause();}catch(e){}};
      window.__showHostBan=showHostBan;
      const escH=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
      const flag=cc=>cc?'<img loading="lazy" decoding="async" src="https://flagcdn.com/w40/'+cc+'.png" alt="" style="width:20px;height:14px;object-fit:cover;border-radius:3px;vertical-align:-2px;margin-right:4px">':'<span style="margin-right:4px">🌐</span>';
      const warmed=new Map(),preconnected=new Set();
      const warm=(host,pingIt)=>{
        if(!host)return;
        if(!preconnected.has(host)){preconnected.add(host);
          try{const l=document.createElement('link');l.rel='preconnect';l.href='https://'+host;l.crossOrigin='anonymous';document.head.appendChild(l);}catch(e){}}
        if(!pingIt)return; // 全部线路只预建连接；ping 预热只给手指碰到的那条，
        // 11 条一起 ping 会跟正在播的视频抢带宽，反而越切越慢
        const now=Date.now();
        if(now-(warmed.get(host)||0)<60000)return;
        warmed.set(host,now);
        try{fetch('https://'+host+'/ping?warm=1',{mode:'no-cors',cache:'no-store',keepalive:true}).catch(()=>{});}catch(e){}
      };
      const warmAll=()=>{let i=0;
        bar.querySelectorAll('[data-line]').forEach(b=>{
          if(b.dataset.host&&!b.disabled)setTimeout(()=>warm(b.dataset.host,false),(i++)*120);});};
      window.__warmLines=warmAll;
      const ctlhead=document.getElementById('ctlhead');
      if(ctlhead)ctlhead.addEventListener('pointerdown',warmAll,{passive:true});
      bar.addEventListener('pointerover',e=>{const b=e.target.closest('.qbtn');
        if(b)warm(b.dataset.host,false);},{passive:true});
      bar.addEventListener('pointerdown',e=>{const b=e.target.closest('.qbtn');
        if(b)warm(b.dataset.host,true);},{passive:true});
      const extUrl=()=>{
        if(!window.__lineBase)return ''; // 主机不播放：无外部线不回退本机
        return window.__lineBase+'/p/'+code+'?via='+encodeURIComponent(window.__lineId||'')
          +(window.__curQ?'&q='+window.__curQ:'')${asmJs};
      };
      const syncExt=()=>{
        const url=extUrl();window.__curPlayUrl=url;
        const set=(id,href)=>{const a=document.getElementById(id);if(a)a.href=href;};
        set('extVlc','vlc://'+url);
        set('extIina','iina://weblink?url='+encodeURIComponent(url));
        set('extPot','potplayer://'+url);
        try{const u=new URL(url);
          set('extKm','intent://'+u.host+u.pathname+u.search
            +'#Intent;scheme='+u.protocol.replace(':','')
            +';action=android.intent.action.VIEW;type='
            +(el.tagName==='AUDIO'?'audio/*':'video/*')
            +';package=com.kmplayer;end');
        }catch(e){set('extKm','kmplayer://'+url);}
      };
      window.__syncExtPlayers=syncExt;
      let seq=0;
      // 切线保进度：出错后 currentTime 可能清零，持续记最后真实进度+播放意图
      window.__lastPlayTime=0;window.__intendPlaying=false;
      el.addEventListener('timeupdate',()=>{if(el.currentTime>0)window.__lastPlayTime=el.currentTime;});
      el.addEventListener('playing',()=>{window.__intendPlaying=true;});
      el.addEventListener('pause',()=>{if(!el.ended)window.__intendPlaying=false;});
      const apply=(id,reload)=>{
        const b=bar.querySelector('[data-line="'+id+'"]');
        if(!b||b.disabled||!b.dataset.host||id==='was'||id==='local'||/本机|华盛顿源站/.test(b.dataset.name||'')){if(reload)showHostBan();return false;}
        if(reload&&id===window.__lineId&&el.src)return true; // 同线路不重载
        const mySeq=++seq;
        window.__lineBase=b.dataset.host?'https://'+b.dataset.host:'';window.__lineId=id;
        bar.querySelectorAll('.qbtn[data-line]').forEach(x=>{const on=x===b;
          x.classList.toggle('on',on);x.setAttribute('aria-pressed',on?'true':'false');
          x.classList.toggle('switching',on&&!!reload);
          x.innerHTML=(on?(reload?'⏳ ':'✓ '):'')+flag(x.dataset.cc)+escH(x.dataset.name||x.dataset.line)+(x.disabled?'（待开通）':x.dataset.health==='0'?' ⚠️连不上':'');});
        const ln=document.getElementById('linenow');
        const lineLabel=flag(b.dataset.cc)+escH(b.dataset.country)+(b.dataset.city?' · '+escH(b.dataset.city):'')+' · '+escH(b.dataset.name||id)+(b.dataset.ip?' · '+escH(b.dataset.ip):'');
        if(ln)ln.innerHTML=(reload?'⏳ 正在切换到：':'当前线路：')+lineLabel;
        localStorage.setItem('play-line',id);
        if(window.__pingLineChanged)window.__pingLineChanged(id); // 延迟徽章立即对应新线路
        syncExt();
        if(reload){
          warm(b.dataset.host,true);
          const curT=el.currentTime||0,t=curT>1?curT:(window.__lastPlayTime||0),wasPlaying=(!el.paused&&!el.ended)||window.__intendPlaying,rate=el.playbackRate;
          const done=ok=>{
            if(mySeq!==seq)return;
            b.classList.remove('switching');
            b.innerHTML='✓ '+flag(b.dataset.cc)+escH(b.dataset.name||id)+(b.dataset.health==='0'?' ⚠️连不上':'');
            if(ln)ln.innerHTML=(ok?'当前线路：':'⏳ 线路较慢，仍在缓冲：')+lineLabel;
          };
          const onReady=()=>{
            if(mySeq!==seq)return;
            try{if(t>0.5&&Math.abs(el.currentTime-t)>1.5)el.currentTime=t;}catch(e){}
            el.playbackRate=rate;
            if(wasPlaying)el.play().catch(()=>{});
            done(true);
          };
          el.addEventListener('canplay',onReady,{once:true});
          setTimeout(()=>{if(mySeq===seq&&el.readyState<3)done(false);},8000);
          el.src=extUrl()+(t>0.5?'#t='+t.toFixed(3):'');
          el.load();
          if(wasPlaying)el.play().catch(()=>{}); // 不等元数据，浏览器边拉边播
        }
        return true;
      };
      const saved=localStorage.getItem('play-line');
      // 内联脚本已把记住的外部线路设为首源时只同步 UI，不再重载一遍；
      // 记住的是旧本机/已剔除线路时改选第一条外部线，绝不回退本机播放
      if(saved&&apply(saved,window.__initialLine!==saved)){}
      else{const first=bar.querySelector('[data-line]:not([disabled])');
        if(first)apply(first.dataset.line,window.__initialLine!==first.dataset.line);
        else syncExt();}
      let manualLine=false; // 本次打开后用户亲手点过线路 = 锁定，自动逻辑不切走
      bar.addEventListener('click',e=>{const b=e.target.closest('.qbtn');if(!b)return;
        if(b.dataset.hostBan){showHostBan();return;}
        if(!b.disabled){manualLine=true;apply(b.dataset.line,true);}});
      // 线路类错误（code 4 等）自动换线：换到没试过的外部线，主机线永不选；
      // 不覆盖用户记住的线路偏好；手动锁定返回 'manual' 只同线重试；
      // 全部试完返回 'exhausted'，由调用方按编码问题收尾。播起来清试过名单。
      const autoTried=new Set();
      el.addEventListener('playing',()=>autoTried.clear());
      window.__lineFailover=()=>{
        if(manualLine)return 'manual';
        if(window.__lineId)autoTried.add(window.__lineId);
        const cand=[...bar.querySelectorAll('[data-line]')].find(b=>
          !b.disabled&&b.dataset.host&&!autoTried.has(b.dataset.line)
          &&b.dataset.line!=='was'&&b.dataset.line!=='local'
          &&!/本机|华盛顿源站/.test(b.dataset.name||''));
        if(!cand)return 'exhausted';
        const pref=localStorage.getItem('play-line');
        const ok=apply(cand.dataset.line,true);
        if(pref)localStorage.setItem('play-line',pref);else localStorage.removeItem('play-line');
        return ok?'switched':'exhausted';
      };
    })();
    // 分辨率切换：保持播放进度和播放状态；未生成好的档位轮询状态，好了自动可点
    const player=document.getElementById('player'),qbar=document.getElementById('qbar');
    if(player&&qbar){
      const code=${JSON.stringify(row.shortCode)};
      let curQ='';
      const qName=q=>q==='1080'?'兼容档':q?q+'p':'原画';
      const mark=q=>{curQ=q;
        qbar.querySelectorAll('.qbtn').forEach(b=>{
          const on=b.dataset.q===q;
          b.classList.toggle('on',on);
          b.setAttribute('aria-pressed',on?'true':'false');
          const base=b.dataset.q?b.textContent.replace(/^✓ /,''):qName('');
          if(!b.disabled||!b.dataset.q)b.textContent=(on?'✓ ':'')+(b.dataset.q?qName(b.dataset.q):base);
        });
        const qn=document.getElementById('qnow');
        if(qn)qn.textContent='当前：'+qName(q);};
      mark('');
      qbar.addEventListener('click',e=>{
        const b=e.target.closest('.qbtn');if(!b||b.disabled)return;
        if(!window.__lineBase){if(window.__showHostBan)window.__showHostBan();return;}
        const q=b.dataset.q,curT=player.currentTime||0,t=curT>1?curT:(window.__lastPlayTime||0),wasPlaying=!player.paused||window.__intendPlaying;
        if(q===curQ&&player.src)return; // 同档位不重载
        window.__curQ=q;mark(q);
        if(window.__syncExtPlayers)window.__syncExtPlayers();
        const qn=document.getElementById('qnow');
        if(qn)qn.textContent='正在切换：'+qName(q)+'…';
        b.classList.add('switching');
        document.body.classList.remove('ui-hidden');
        let done=false;
        const finish=()=>{if(done)return;done=true;b.classList.remove('switching');
          if(qn)qn.textContent='当前：'+qName(q);
          try{if(Math.abs(player.currentTime-t)>1)player.currentTime=t;}catch{}
          if(wasPlaying)player.play().catch(()=>{});};
        player.addEventListener('loadedmetadata',finish,{once:true});
        player.addEventListener('canplay',finish,{once:true});
        setTimeout(finish,6000);
        player.src=window.__lineBase+'/p/'+code+'?via='+encodeURIComponent(window.__lineId||'')+(q?'&q='+q:'')${asmJs}+(t>0.5?'#t='+t.toFixed(3):'');
        player.load();
        if(wasPlaying)player.play().catch(()=>{});
      });
      const label=v=>{const n=v.quality===1080?'兼容档':v.quality+'p';
        return v.status==='done'?n
        :v.status==='skipped'?(v.quality===1080?'兼容档（原画已兼容）':n+'（原画更低）')
        :v.status==='running'?n+' 生成中 '+(v.progress||0)+'%'
        :v.status==='failed'?n+'（未生成）':n+'（未生成）';};
      const poll=async()=>{
        try{
          const r=await fetch('/api/variants/'+code);const j=await r.json();
          if(!j.ok)return;
          let pending=false;
          for(const v of j.variants){
            const b=qbar.querySelector('[data-q="'+v.quality+'"]');if(!b)continue;
            b.textContent=(String(v.quality)===curQ?'✓ ':'')+label(v);b.disabled=v.status!=='done';
            if(v.status==='running')pending=true; // 转码暂停时排队档不会生成，不再轮询打扰主控
          }
          const cv=j.variants.find(v=>v.quality===1080);
          if(cv&&cv.status==='done'&&window.__origStuck&&!curQ){
            const cb=qbar.querySelector('[data-q="1080"]');
            if(cb&&!cb.disabled){const qn=document.getElementById('qnow');
              if(qn)qn.textContent='兼容档已生成好，自动切换播放';cb.click();return;}
          }
          if(pending)setTimeout(poll,10000);
        }catch{setTimeout(poll,15000);}
      };
      setTimeout(poll,8000); // 兼容档生成好且原画卡住时要能自动切，不只更新按钮
      // 错误分流（2026-12-31 误判修复）：只有 code 3（MEDIA_ERR_DECODE）是
      // 真解码错，走编码分流（有兼容档切档、没有提示 KMPlayer，不切线）；
      // code 4（SRC_NOT_SUPPORTED）在源 403/404、跳转/CORS/组装线连不上时
      // 同样触发，是线路问题：先同线重试一次，再自动换线（手动锁定不切走），
      // 全部线路都 code 4 后才按编码问题收尾。勿把 code 4 加回解码判定。
      let autoCompatTried=false,lineRetryTried=false;
      player.addEventListener('playing',()=>{lineRetryTried=false;});
      const codecFallback=()=>{
        if(autoCompatTried)return;autoCompatTried=true;window.__origStuck=true;
        const cb=qbar.querySelector('[data-q="1080"]');
        const qn=document.getElementById('qnow');
        if(cb&&!cb.disabled){if(qn)qn.textContent='原画编码浏览器解不了，已自动切兼容档（线路不变）';cb.click();}
        else if(qn)qn.textContent='本集编码浏览器无法解码，且无兼容档，请用 KMPlayer 打开（换线路也一样）';
      };
      player.addEventListener('error',()=>{
        const err=player.error;if(!err)return;
        const qn=document.getElementById('qnow');
        if(err.code===3){ // 真解码错
          if(curQ==='1080'){if(qn)qn.textContent='兼容档仍无法解码，请用 KMPlayer 打开（换线路也一样）';return;}
          if(!curQ)codecFallback();
          return;
        }
        if(err.code!==4)return; // 其他错误不抢原有逻辑
        if(!lineRetryTried){ // 先同线重试一次（线路抖动）
          lineRetryTried=true;
          if(qn)qn.textContent='线路抖动，同线重试…';
          const t=player.currentTime>1?player.currentTime:(window.__lastPlayTime||0);
          const src=(window.__curPlayUrl||player.currentSrc||player.src||'').split('#')[0];
          if(src){player.src=src+(t>0.5?'#t='+t.toFixed(3):'');player.load();
            if(window.__intendPlaying)player.play().catch(()=>{});}
          return;
        }
        const r=window.__lineFailover?window.__lineFailover():'exhausted';
        if(r==='switched'){lineRetryTried=false;if(qn)qn.textContent='当前线路出错，已自动换一条线路重试…';}
        else if(r==='manual'){if(qn)qn.textContent='当前线路出错（你手动锁定的线路不会被自动换走），可以手动换一条线路试试。';}
        else if(!curQ)codecFallback(); // 全部线路都 code 4，才按编码问题收尾
        else if(qn)qn.textContent='全部线路都出错，已停止自动重试。可以手动换线，或稍后再点播放。';
      });
      // 10 秒还没拿到时长/可播只提示加载慢（慢线也会这样），不下编码结论、
      // 不自动切兼容档（2026-12-31 误判修复）。
      setTimeout(()=>{
        if(curQ||player.ended)return;
        const ok=isFinite(player.duration)&&player.duration>0&&player.readyState>=1;
        if(ok)return;
        const qn=document.getElementById('qnow');
        if(qn)qn.textContent='加载较慢，正在缓冲…可以换一条线路试试';
      },10000);
      // 音画同步微调：原文件时间戳正常时不用动；手机解码漂移/源片固定偏移时，
      // 启用独立音轨（同地址）按偏移播放，视频静音，漂移超 0.35s 自动校正。
      // 正偏移=声音延后，负偏移=声音提前；按文件记住，下次打开自动生效。
      const syncbar=document.getElementById('syncbar'),syncnow=document.getElementById('syncnow');
      let syncOff=parseFloat(localStorage.getItem('avsync:'+code)||'0')||0;
      let syncAudio=null;
      let syncOn=false;
      const syncLabel=()=>{if(syncnow)syncnow.textContent='音画同步：'+(syncOff>0?'+':'')+syncOff.toFixed(1)+'s'+(syncOff?(syncOn?'（已微调）':'（点提前/延后生效）'):'（原生）');};
      // 柔和校正：小漂移只微调音轨速度（±2%，听不出）慢慢追回，不跳进度；
      // 大漂移才 seek。旧版每2秒超0.35s就硬跳，听感就是声音一顿一顿/忽大忽小。
      const syncAlign=force=>{
        if(!syncAudio)return;
        const target=Math.max(0,(player.currentTime||0)+syncOff);
        const drift=syncAudio.currentTime-target;
        if(force||Math.abs(drift)>0.6){try{syncAudio.currentTime=target;}catch{}syncAudio.playbackRate=player.playbackRate;}
        else if(Math.abs(drift)>0.08)syncAudio.playbackRate=player.playbackRate*(drift>0?0.98:1.02);
        else syncAudio.playbackRate=player.playbackRate;
      };
      const syncEnable=()=>{
        if(syncAudio||!syncOff)return;
        syncOn=true;syncLabel();
        syncAudio=document.createElement('audio');
        syncAudio.crossOrigin='anonymous';
        syncAudio.preload='auto';syncAudio.src=player.currentSrc||player.src;
        syncAudio.style.display='none';document.body.appendChild(syncAudio);
        window.__syncAudioEl=syncAudio;
        if(window.__gainConnect)window.__gainConnect(syncAudio); // 独立音轨也走音量增益
        player.muted=true;
        syncAudio.addEventListener('loadedmetadata',()=>{syncAlign(true);if(!player.paused)syncAudio.play().catch(()=>{});});
        player.addEventListener('play',()=>{syncAlign(true);syncAudio.play().catch(()=>{});});
        player.addEventListener('pause',()=>syncAudio.pause());
        player.addEventListener('waiting',()=>syncAudio.pause());
        player.addEventListener('stalled',()=>syncAudio.pause());
        player.addEventListener('playing',()=>{syncAlign(true);syncAudio.play().catch(()=>{});});
        player.addEventListener('seeked',()=>syncAlign(true));
        player.addEventListener('ratechange',()=>{syncAudio.playbackRate=player.playbackRate;});
        setInterval(()=>{if(syncAudio&&!player.paused&&!syncAudio.paused)syncAlign(false);},500);
      };
      const syncApply=()=>{
        syncLabel();
        localStorage.setItem('avsync:'+code,String(syncOff));
        if(!syncOff){syncOn=false;syncLabel();if(syncAudio){syncAudio.pause();syncAudio.remove();syncAudio=null;window.__syncAudioEl=null;}player.muted=false;return;}
        syncEnable();syncAlign(true);
        if(syncAudio&&!player.paused)syncAudio.play().catch(()=>{});
      };
      if(syncbar)syncbar.addEventListener('click',e=>{
        const b=e.target.closest('[data-sync]');if(!b)return;
        syncOff=b.dataset.sync==='reset'?0:Math.max(-3,Math.min(3,Math.round((syncOff+parseFloat(b.dataset.sync))*10)/10));
        syncApply();
      });
      syncLabel(); // 记住的偏移不自动启用独立音轨：默认原生音画一体，点提前/延后才启用
      // 切分辨率时独立音轨跟着换源
      qbar.addEventListener('click',()=>{if(syncAudio)setTimeout(()=>{syncAudio.src=player.src;syncAudio.load();},50);});
      const linebarEl=document.getElementById('linebar');
      if(linebarEl)linebarEl.addEventListener('click',()=>{if(syncAudio)setTimeout(()=>{syncAudio.src=player.src;syncAudio.load();},50);});
      // YouTube 式缓冲/卡顿自恢复：浏览器用 Range 分段预取（等效 MSE 分段拉取，
      // 但音视频同轨原生解码，iOS 也能播）；显示已缓冲秒数，卡住超 6 秒自动
      // 同地址同进度重连一次（最多 3 次），不降清晰度、不切线路。
      const bufnow=document.getElementById('bufnow');
      const bufLabel=()=>{if(!bufnow)return;let ahead=0;
        try{for(let i=0;i<player.buffered.length;i++){
          if(player.buffered.start(i)<=player.currentTime+0.5&&player.buffered.end(i)>player.currentTime)
            ahead=Math.max(ahead,player.buffered.end(i)-player.currentTime);}}catch{}
        bufnow.textContent='缓冲 '+ahead.toFixed(0)+'s';};
      player.addEventListener('progress',bufLabel);
      player.addEventListener('timeupdate',bufLabel);
      let stallTimer=null,stallRetries=0,stallAt=0;
      player.addEventListener('waiting',()=>{
        if(player.paused||stallTimer)return;stallAt=player.currentTime;
        stallTimer=setTimeout(()=>{stallTimer=null;
          if(player.paused||player.ended)return;
          if(Math.abs(player.currentTime-stallAt)>0.5||stallRetries>=3)return;
          stallRetries++;const t=player.currentTime,src=player.currentSrc||player.src;
          const qn=document.getElementById('qnow');
          if(qn)qn.textContent='缓冲卡住，正在重连（第 '+stallRetries+' 次）…';
          player.src=src;player.load();
          player.addEventListener('loadedmetadata',function h(){player.removeEventListener('loadedmetadata',h);
            try{player.currentTime=t;}catch{}player.play().catch(()=>{});});
        },6000);
      });
      player.addEventListener('playing',()=>{if(stallTimer){clearTimeout(stallTimer);stallTimer=null;}bufLabel();});
    }</script>`));
});

app.get('/api/line-traffic', (req, res) => {
  const t = traffic.sample();
  res.json({ ok: true, caps: t.caps, lineStatus: t.lineStatus, since: t.since });
});
app.get('/api/variants/:code', async (req, res) => {
  const row = await store.byCode(req.params.code).catch(() => null);
  if (!row) return res.status(404).json({ ok: false, error: 'not found' });
  // 有人打开播放页查状态 = 正在等这部：优先排队转码（影视站轮询也走这里）
  if (TRANSCODE_HERE) transcode.enqueueShare(row, { priority: true }).catch(() => {});
  const variants = await transcode.variantsFor(row).catch(() => []);
  res.json({ ok: true, transcodeNote: TRANSCODE_HERE ? '' : '转码暂无执行端，兼容档/720p/480p 排队等待（原画照常播）', variants: variants.map(v => ({ quality: v.quality, status: v.status,
    progress: v.progress || 0, size: v.size != null ? String(v.size) : null, error: v.error || '' })) });
});
// 播放热路径缓存：播放器一次播放发很多 Range 请求，每次都查 Prisma（新加坡）
// 会给每次拖动/续播加一趟跨区往返。分享记录和已生成档位 60 秒内复用。
const playRowCache = new Map(); // code -> {row, exp}
let playRowDbError = null;
async function playRow(code) {
  const c = playRowCache.get(code);
  if (c && c.exp > Date.now()) return c.row;
  playRowDbError = null;
  const row = await store.byCode(code).catch(e => { playRowDbError = e; return null; });
  if (row) {
    playRowCache.set(code, { row, exp: Date.now() + 60000 });
    if (playRowCache.size > 500) playRowCache.clear();
  }
  return row;
}
const variantCache = new Map(); // code:q -> {vs, exp}
// 内存看护（2026-12-25 用户要求自动清缓存保不崩）：只清可丢缓存，
// 任务/分享/计数/状态数据绝不清除（mem 兜底存储、cfg、账本都不碰）。
const memGuardState = { rssMB: 0, heapMB: 0, level: 'normal', cleans: 0, lastCleanAt: null, lastCheckAt: null };
function memGuardTick() {
  try {
    const m = process.memoryUsage();
    memGuardState.rssMB = Math.round(m.rss / 1048576);
    memGuardState.heapMB = Math.round(m.heapUsed / 1048576);
    memGuardState.lastCheckAt = new Date().toISOString();
    const now = Date.now();
    for (const [k, v] of filePathCache) if (!v || v.exp <= now) filePathCache.delete(k);
    for (const [k, v] of playRowCache) if (!v || v.exp <= now) playRowCache.delete(k);
    for (const [k, v] of variantCache) if (!v || v.exp <= now) variantCache.delete(k);
    for (const [k, v] of loginFails) if (!v || (v.until && v.until <= now)) loginFails.delete(k);
    for (const [k, v] of unlockFails) if (!v || (v.until && v.until <= now)) unlockFails.delete(k);
    const high = memGuardState.heapMB > 420 || memGuardState.rssMB > 700;
    const warn = memGuardState.heapMB > 320 || memGuardState.rssMB > 580;
    memGuardState.level = high ? 'high' : warn ? 'warn' : 'normal';
    globalThis.__memDegraded = high; // 高水位降级：总速度等轮询缓存拉长，少打账本
    if (high) {
      byCodeCache.clear(); listCache.clear(); playRowCache.clear(); variantCache.clear();
      lineIpCache.clear(); lineGeoCache.clear(); lineHealthCache.clear();
      if (filePathCache.size > 500) filePathCache.clear();
      trafficAllCache = { at: 0, body: null }; totalSpeedCache = { at: 0, body: null };
      if (typeof global.gc === 'function') { try { global.gc(); } catch {} }
      memGuardState.cleans++; memGuardState.lastCleanAt = new Date().toISOString();
    }
  } catch {}
}
setInterval(memGuardTick, 60000).unref?.(); memGuardTick();

/** ?q=720/480 时换成该档位的分片/大小；没生成好返回 {error}。原画返回 null 用原记录。 */
async function variantSource(row, req) {
  const q = Number(req.query.q || 0);
  if (!q) return null;
  if (!transcode.QUALITIES.includes(q)) return { error: '不支持的分辨率档位' };
  const ck = `${row.shortCode}:${q}`;
  const cachedVs = variantCache.get(ck);
  if (cachedVs && cachedVs.exp > Date.now()) return cachedVs.vs;
  const v = await transcode.getVariant(row.shortCode, q).catch(() => null);
  if (!v || v.status !== 'done')
    return { error: v?.status === 'skipped' ? (q === 1080 ? '原画已兼容，不用兼容档' : `原画分辨率更低，没有 ${q}p 档`) : `${q === 1080 ? '兼容档' : q + 'p'} 转码暂无执行端，排队等待中，先看原画` };
  let chunks = null;
  try { chunks = JSON.parse(v.chunksJson || 'null'); } catch {}
  if (!Array.isArray(chunks) || !chunks.length) return { error: `${q}p 记录不完整` };
  const vs = { chunks, size: v.size, quality: q,
    fileName: String(row.fileName || 'video').replace(/\.[a-z0-9]+$/i, '') + (q === 1080 ? '_兼容档.mp4' : `_${q}p.mp4`) };
  variantCache.set(ck, { vs, exp: Date.now() + 60000 });
  if (variantCache.size > 500) variantCache.clear();
  return vs;
}

app.get('/d/:code', async (req, res) => {
  const row = await store.byCode(req.params.code).catch(() => null);
  if (!row) return res.status(404).send('not found');
  if (!BOT_TOKEN) return res.status(500).send('BOT_TOKEN not configured');
  const vs = await variantSource(row, req);
  if (vs?.error) return res.status(404).send(vs.error);
  const chunks = vs?.chunks || parseChunks(row) || [{ fileId: row.telegramFileId, chatId: row.chatId, messageId: row.messageId }];
  // 先取第一片确认能下，再发响应头
  const first = await fetchTelegramChunk(chunks[0].fileId, chunks[0].chatId ?? row.chatId, chunks[0].messageId ?? row.messageId, chunks[0].backup).catch(() => null);
  if (!first) return res.status(502).send('文件取回失败（机器人直发超过 20MB 的文件电报不让 bot 下载，请改用网页分片上传；或原文件已删除）');
  await store.incDownloads(row.shortCode);
  res.setHeader('Content-Type', vs ? 'video/mp4' : row.mimeType || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(cleanShareName(vs?.fileName || row.fileName))}`);
  const dlSize = vs?.size ?? row.sizeBytes;
  if (dlSize != null) res.setHeader('Content-Length', String(dlSize));
  try {
    for (let i = 0; i < chunks.length; i++) {
      const up = i === 0 ? first
        : await fetchTelegramChunk(chunks[i].fileId, chunks[i].chatId ?? row.chatId, chunks[i].messageId, chunks[i].backup).catch(() => null);
      if (!up) throw new Error('chunk ' + (i + 1) + ' fetch failed');
      const reader = up.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(Buffer.from(value)); }
    }
    res.end();
  } catch (e) { console.error('download error:', e.message); res.end(); }
});

// 播放直链：Range + inline，网页播放器拖动进度、KMPlayer/VLC/IINA/PotPlayer 等第三方播放器都能直接打开。
// 跨分片定位只取需要的片、片内切片流式输出，不整文件载入内存；/d/ 下载保持原样。
app.all('/p/:code', async (req, res) => {
  // 跨域头先行：302 跳组装线/403/404/206 全带（播放器 crossorigin
  // 跨域跟随重定向要求跳转响应本身过 CORS，2026-12-28 备用站实证）
  playAsm.applyPlayCors(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send('method not allowed');
  // 播放组装线（方案A试点）：主控只回签名跳转，字节走组装线；组装线只认签名。
  // PLAY_ASSEMBLER_MODE=off|pilot|on（pilot 仅 ?asm=1 跳）；地址
  // PLAY_ASSEMBLER_URLS 逗号多线 / cfg.playAssemblerUrls，fallback 旧单
  // PLAY_ASSEMBLER_URL / cfg.playAssemblerUrl，按 code+q 哈希选健康线。
  // 验签密钥统一派生材料（2026-12-28：PLAY_ASM_SECRET 在 Unikraft API
  // 被掩码读不回、idx 加 env 要登录 IDX 不许）：部署时删 was/主控的
  // PLAY_ASM_SECRET env、sin 不设，三线+idx 都靠账本统一的
  // adminPasswordHash 派生（syncConfigWithDb 已统一）；顺序保留 env/cfg
  // 显式密钥优先，方便将来统一换。
  const asmSecret = process.env.PLAY_ASM_SECRET || cfg.playAsmSecret || LINE_PROXY_SECRET || ADMIN_KEY();
  if (isAssemblerWorker()) {
    if (!playAsm.verifyAsmSig(asmSecret, req.params.code, req.query.q, req.query.exp, req.query.asig))
      return res.status(403).send('组装线签名无效或已过期');
  } else if (!WORKER_MODE) {
    ensurePlayAssemblerProbe();
    const asmUrls = playAssemblerUrls();
    if (playAsm.shouldRedirect({
      mode: playAssemblerMode(), asmParam: req.query.asmLine ? '1' : req.query.asm,
      hasSig: !!req.query.asig, assemblerUrls: asmUrls,
    })) {
      const healthy = playAsmLines(asmUrls).filter(l => l.healthy).map(l => l.url);
      // ?asmLine=railway-nl：播放器手动锁定指定组装线（直连无签名 403，
      // 必须经主控签名跳）；指定线不健康回 503 让播放器换线，不偷换线
      const wantAsm = String(req.query.asmLine || '');
      if (wantAsm) {
        const hit = healthy.find(u => playAsm.assemblerDisplay([{ url: u, healthy: true }], {})[0].id === wantAsm);
        if (!hit) return res.status(503).send('assembler line unavailable');
        return res.redirect(302, playAsm.assemblerRedirectUrl({
          assemblerUrl: hit, code: req.params.code, q: req.query.q, secret: asmSecret }));
      }
      const picked = playAsm.pickAssembler(healthy, req.params.code, req.query.q);
      if (picked) return res.redirect(302, playAsm.assemblerRedirectUrl({
        assemblerUrl: picked, code: req.params.code, q: req.query.q, secret: asmSecret }));
      // 全挂：回退下面本地组装，播放不断；日志 60 秒限频别刷屏
      if (Date.now() - playAsmAllDownLogAt > 60000) {
        playAsmAllDownLogAt = Date.now();
        console.warn('[play-assembler] 组装线全部不健康，回退本地组装:', asmUrls.join(','));
      }
    }
  }
  const row = await playRow(req.params.code);
  // DB 查失败（连接槽满等）回 503 不是 404：播放器/选线能分辨线路问题自动换线，
  // 不再误报 media could not be loaded 当片不存在（2027-01-02 荷兰线）
  if (!row && playRowDbError) return res.status(503).send('ledger unavailable');
  if (!row || (row.expiresAt && new Date(row.expiresAt) < new Date())) return res.status(404).send('not found');
  if (!BOT_TOKEN) return res.status(500).send('BOT_TOKEN not configured');
  const vs = await variantSource(row, req);
  if (vs?.error) return res.status(404).send(vs.error);
  const chunks = vs?.chunks || parseChunks(row) || [{ fileId: row.telegramFileId, chatId: row.chatId, messageId: row.messageId }];
  const srcSize = vs?.size ?? (row.sizeBytes != null ? Number(row.sizeBytes) : null);
  const sizes = chunkSizes(chunks, srcSize || 0, CHUNK_BYTES);
  const total = srcSize != null ? srcSize : sizes.reduce((a, s) => a + s, 0);
  res.setHeader('Content-Type', vs ? 'video/mp4' : contentTypeFor(row.fileName, row.mimeType));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(cleanShareName(vs?.fileName || row.fileName))}`);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Accel-Buffering', 'no'); // 外部线路网关（IDX 预览等）别攒包缓冲，边到边送
  // 内容不变（分片不可变）：允许浏览器/播放器缓存，拖回已播位置不用重新取片。
  // 原画永不变可长缓存；转码档可能重转，保守 1 小时。
  res.setHeader('Cache-Control', vs ? 'public, max-age=3600' : 'public, max-age=86400, immutable');
  const etag = `"${row.shortCode}-${vs?.quality || 'orig'}-${total}"`;
  res.setHeader('ETag', etag);
  if (!req.headers.range && req.headers['if-none-match'] === etag) return res.status(304).end();
  try { res.socket?.setNoDelay(true); } catch {} // 小包不等 Nagle，首帧/拖动更跟手
  if (!total) { // 大小未知：整文件流式（无 Range），和 /d/ 一样逐片拼
    if (req.method === 'HEAD') return res.end();
    try {
      for (const c of chunks) {
        const up = await fetchTelegramChunk(c.fileId, c.chatId ?? row.chatId, c.messageId, c.backup).catch(() => null);
        if (!up) throw new Error('chunk fetch failed');
        const reader = up.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; try { traffic.recordPlay(value.byteLength); } catch {} if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r)); }
      }
      res.end();
    } catch (e) { console.error('play error:', e.message); res.end(); }
    return;
  }
  // 无 Range 的 GET 也封顶回第一段 206（总长在 Content-Range 里）：
  // Firefox/Edge 读 moov 在尾部的大文件时，整文件顺序流中途断开会报
  // file is corrupt / 0:00；分段回浏览器能直接跳尾部。HEAD 保持全长。
  const range = parseRange(req.headers.range, total)
    || (req.method === 'GET' && total > MAX_RANGE_BYTES
      ? { start: 0, end: MAX_RANGE_BYTES - 1 } : null);
  if (range === 'invalid') {
    res.setHeader('Content-Range', `bytes */${total}`);
    return res.status(416).send('range not satisfiable');
  }
  const { start, end } = range || { start: 0, end: total - 1 };
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  }
  res.setHeader('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') return res.end();
  try { res.flushHeaders(); } catch {} // 206 头先送到播放器，不等电报取片，切换/拖动反应更快
  // 播放器断开（拖动换 Range/关页面）就取消在途取片，别白占电报连接和带宽
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  try {
    const plan = planChunks(sizes, start, end);
    // 取片优化（2026-12-18）：旧版每片 arrayBuffer 整片 4MB 下完才写第一字节，
    // 实测首字节 1.6~2.4s，探头小 Range 也拉整片，拖动/续播一卡一卡。
    // 现在：①带 Range 只取需要的字节；②当前片边读边写，首字节=电报首包；
    // ③后面 3 片并行预取整片缓冲（电报单连接约 4.3Mbps，多连接叠加带宽），
    // 当前片播完下一片已就绪。内存上限约预取 3 片 12MB。
    const partRange = part => ({ start: part.offset, end: part.offset + part.length - 1 });
    const fetchPart = (part, opts, signal) => {
      const c = chunks[part.index];
      return fetchTelegramChunk(c.fileId, c.chatId ?? row.chatId,
        c.messageId ?? row.messageId, c.backup, partRange(part), signal || ac.signal, opts).catch(() => null);
    };
    // 分片兜底（2027-01-02）：短读/超时/校验不过自动换备份位置、再 copyMessage
    // 恢复重试；整片时用入库 sha256 校验（记录已有），坏片不交给播放器。
    const fetchPartBuf = async part => {
      let lastErr = null;
      for (const opts of [{}, { backupFirst: true }, { copyOnly: true }]) {
        const tac = new AbortController();
        const timer = setTimeout(() => tac.abort(), 25000); // 坏片stall超时换镜像，不无限等
        const onAbort = () => tac.abort();
        ac.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const up = await fetchPart(part, opts, tac.signal);
          if (!up) throw new Error('chunk ' + (part.index + 1) + ' fetch failed');
          const buf = Buffer.from(await up.arrayBuffer());
          const out = up._rangeHonored ? buf.subarray(0, part.length)
            : buf.subarray(part.offset, part.offset + part.length);
          if (out.length < part.length) throw new Error('chunk ' + (part.index + 1) + ' short read');
          const c = chunks[part.index];
          if (part.offset === 0 && c?.sha256 && Number(c.size) === part.length) {
            const sha = crypto.createHash('sha256').update(out).digest('hex');
            if (sha !== c.sha256) throw new Error('chunk ' + (part.index + 1) + ' sha256 mismatch');
          }
          return out;
        } catch (e) { lastErr = e; if (ac.signal.aborted) throw e; }
        finally { clearTimeout(timer); ac.signal.removeEventListener('abort', onAbort); }
      }
      throw lastErr || new Error('chunk ' + (part.index + 1) + ' fetch failed');
    };
    const writeBuf = async buf => {
      if (res.destroyed) throw new Error('client gone');
      // 预取好的整片 4MB 一次 res.write 会在外部线路网关（IDX 预览）里攒成
      // 一大包再慢慢吐，播放器看到的是一阵一阵的；切 256KB 小块流式写，
      // 背压照旧，网关和播放器都平滑。
      for (let off = 0; off < buf.length; off += 256 * 1024) {
        if (res.destroyed) throw new Error('client gone');
        const part = buf.subarray(off, off + 256 * 1024);
        try { traffic.recordPlay(part.length); } catch {} // 外部播放分项记账（组装线本机数，不经主控）
        if (!res.write(part))
          await new Promise(r => res.once('drain', r));
      }
    };
    // 预取 2 片（当前+预取共 3 条电报连接叠加带宽）；且等当前片第一批
    // 字节写出后才启动预取——旧版一上来 3 片预取跟当前片抢连接/getFile，
    // 首字节被拖到 3 秒级，切换线路感觉很慢。先保首帧，再并行攒缓冲。
    const PREFETCH = 2;
    const pending = new Map();
    const launch = i => {
      if (i < plan.length && !pending.has(i)) {
        const p = fetchPartBuf(plan[i]);
        p.catch(() => {}); // 断开取消时不冒未处理拒绝，真正用到时再抛
        pending.set(i, p);
      }
    };
    const startPrefetch = pi => {
      for (let i = pi + 1; i <= Math.min(pi + PREFETCH, plan.length - 1); i++) launch(i);
    };
    for (let pi = 0; pi < plan.length; pi++) {
      if (res.destroyed) return;
      if (pi > 0) startPrefetch(pi);
      if (pending.has(pi)) { // 预取好的片直接写
        const buf = await pending.get(pi);
        pending.delete(pi);
        await writeBuf(buf);
      } else { // 第一片（或预取没覆盖到的）流式边读边写
        const part = plan[pi];
        let firstWrite = true, writtenTotal = 0;
        // 流式片短读：已写部分不回退，剩余字节换备份位置续取（分片兜底）。
        for (const opts of [{}, { backupFirst: true }, { copyOnly: true }]) {
          if (writtenTotal >= part.length) break;
          const sub = { ...part, offset: part.offset + writtenTotal, length: part.length - writtenTotal };
          const tac = new AbortController();
          const timer = setTimeout(() => tac.abort(), 25000);
          const onAbort = () => tac.abort();
          ac.signal.addEventListener('abort', onAbort, { once: true });
          try {
            const up = await fetchPart(sub, opts, tac.signal);
            if (!up) continue;
            const written = await pipeSlice(up.body.getReader(),
              up._rangeHonored ? 0 : sub.offset, sub.length, async buf => {
                await writeBuf(buf);
                if (firstWrite) { firstWrite = false; startPrefetch(pi); }
              }).catch(() => 0);
            writtenTotal += written;
          } finally { clearTimeout(timer); ac.signal.removeEventListener('abort', onAbort); }
        }
        if (writtenTotal < part.length) throw new Error('chunk ' + (part.index + 1) + ' short read');
      }
    }
    res.end();
  } catch (e) {
    if (!ac.signal.aborted) {
      console.error('play error:', e.message);
      // 坏片登记（补片模式）：三位置都取不到/校验不过才到这里，登记后同源重扔只补这一片
      const m = String(e.message || '').match(/chunk (\d+)/);
      if (m && !vs && prisma) {
        const idx = Number(m[1]) - 1;
        // 播放发现坏片自动补片：用原任务地址建 repair，用户不用回去找地址
        offline.ensureAutoRepair(row.shortCode, [idx]).catch(() => {});
      }
    }
    try { res.end(); } catch {}
  }
});

app.get('/api/files', requireAuthApi, async (req, res) => {
  const rows = await store.list(200).catch(() => null);
  if (!rows) return res.status(503).json({ error: '账本暂时慢，自动重试' }); // 不装空，最近分享不显示0
  res.json(rows.map(r => ({ code: r.shortCode, name: r.fileName, size: r.sizeBytes?.toString() ?? null, downloads: r.downloads, url: shareUrl(r.shortCode, req), createdAt: r.createdAt, downloadWorker: r.downloadWorker || null })));
});

app.delete('/api/files/:code', async (req, res) => {
  if (!isAuthed(req))
    return res.status(401).json({ error: '需要管理密码' });
  const row = await store.remove(req.params.code);
  res.json({ ok: !!row });
});

// 线路延迟实测 ping：轻量不查库，跨域可测（分享页/电视台测当前线路往返 ms）
app.all('/ping', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Timing-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  res.json({ ok: true, t: Date.now() });
});

// 组装线真探活：真查 DB（SELECT 1，4 秒超时，20 秒缓存防探活本身占池）。
// DB 不通回 503，主控探活立即剔除该线不选；/ping 仍轻量测延迟不变。
let asmHealthCache = { at: 0, ok: false };
app.all('/asm-health', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (Date.now() - asmHealthCache.at < 20000)
    return res.status(asmHealthCache.ok ? 200 : 503).json({ ok: asmHealthCache.ok, db: asmHealthCache.ok, cached: true });
  let ok = false;
  if (prisma) {
    try {
      await Promise.race([prisma.$queryRaw`SELECT 1`,
        new Promise((_, rej) => setTimeout(() => rej(new Error('db timeout')), 4000))]);
      ok = true;
    } catch {}
  }
  asmHealthCache = { at: Date.now(), ok };
  res.status(ok ? 200 : 503).json({ ok, db: ok });
});

// 下载线路选择保存（面板下拉，登录后可改）
app.post('/api/download-line', requireAuthApi, (req, res) => {
  const id = String(req.body?.id || 'local');
  if (id !== 'local' && id !== 'was' && !downloadLines().some(l => l.id === id))
    return res.status(400).json({ error: '这条线路不存在' });
  cfg.downloadLineId = (id === 'was' ? 'local' : id);
  try { saveCfg(); } catch {}
  backupConfigToDb().catch(() => {});
  res.json({ ok: true, id: cfg.downloadLineId, name: downloadLine() ? downloadLine().name : '华盛顿（本机直连）' });
});
// 直链经线路反代取源：线路域名把 /dl-fetch 转发回源站，这里验签名后向源地址取流（Range 透传，断点续传不断）。
// 签名绑定原地址+过期时间，防被当开放代理；只允许 http/https 公网地址（内网拦截，防 SSRF）。
app.all('/dl-fetch', async (req, res) => {
  try {
    const url = Buffer.from(String(req.query.u || ''), 'base64url').toString('utf8');
    const exp = Number(req.query.exp || 0);
    const sigOk = String(req.query.sig || '') === dlFetchSig(url, exp) ||
      (!!LINE_PROXY_SECRET && String(req.query.sig || '') === dlFetchLineSig(url, exp));
    if (!url || !exp || exp < Date.now() || !sigOk)
      return res.status(403).send('链接签名无效或已过期');
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return res.status(400).send('只支持 http/https 直链');
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
        /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host))
      return res.status(400).send('不能取内网地址');
    const headers = { 'User-Agent': 'Mozilla/5.0' };
    if (req.headers.range) headers.Range = req.headers.range;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
    const r = await fetch(url, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'follow' });
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'etag', 'last-modified']) {
      const v = r.headers.get(h); if (v) res.setHeader(h, v);
    }
    res.status(r.status);
    if (req.method === 'HEAD' || !r.body) return res.end();
    const reader = r.body.getReader();
    req.on('close', () => reader.cancel().catch(() => {}));
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(Buffer.from(value))) await new Promise(r2 => res.once('drain', r2)); }
    res.end();
  } catch (e) { if (!res.headersSent) res.status(502).send('取源失败：' + e.message); else res.end(); }
});


// ---------- cf-http 下载线内部接口（Cloudflare Worker 专用） ----------
// 只认 x-cf-http-key（env CF_HTTP_KEY 或 /setup 填的 cfg.cfHttpKey），
// 密钥不进公开仓；Worker 不持机器人/账本密钥，分片回传主控存频道记账本。
function cfHttpKeyOk(req) {
  const want = String(process.env.CF_HTTP_KEY || cfg.cfHttpKey || '');
  const got = String(req.headers['x-cf-http-key'] || '');
  if (!want || got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch { return false; }
}
app.post('/api/cf-http/claim', async (req, res) => {
  if (!cfHttpKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  try { res.json(await offline.cfClaim()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/cf-http/chunk', express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
  if (!cfHttpKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  try {
    const r = await offline.cfChunk(String(req.headers['x-task-id'] || ''),
      Number(req.headers['x-offset']), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), {
        totalSize: Number(req.headers['x-total-size']) || null,
        name: req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : '',
        speedKbs: Number(req.headers['x-speed-kbs']) || 0,
        contentType: String(req.headers['x-source-content-type'] || ''),
      });
    res.status(r.status).json(r.body);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/cf-http/finish', async (req, res) => {
  if (!cfHttpKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  try {
    const r = await offline.cfFinish(String(req.body?.taskId || ''),
      { totalSize: Number(req.body?.totalSize) || null, name: String(req.body?.name || '') });
    res.status(r.status).json(r.body);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/cf-http/fail', async (req, res) => {
  if (!cfHttpKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  try {
    const r = await offline.cfFail(String(req.body?.taskId || ''), String(req.body?.error || ''));
    res.status(r.status).json(r.body);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/download-worker', (req, res) => {
  if (!isAuthed(req) || !isUnlockedReq(req)) return res.status(401).json({ error: '先登录' });
  const route = String(req.body?.route || 'auto');
  if (!['auto', 'was', 'vps-us', 'idx', 'idx-tw', 'idx-fr', 'vela-hk', 'cf-http', 'vps-film', 'uk-test'].includes(route)) return res.status(400).json({ error: '下载机器不对' });
  cfg.downloadWorkerRoute = route;
  try { saveCfg(); } catch {}
  backupConfigToDb().catch(() => {});
  res.json({ ok: true, route, name: route === 'vps-us' ? '美国VPS第三线' : route === 'idx-tw' ? 'idx路线-tw' : route === 'idx-fr' ? 'idx路线-fr' : route === 'vela-hk' ? '香港线' : route === 'cf-http' ? 'cf-http线' : route === 'vps-film' ? '🎬 影视VPS线' : route === 'uk-test' ? '旧金山线' : route === 'idx' ? 'IDX试用线' : route === 'was' ? '华盛顿原线' : '自动分流' });
});
// 无卷新实例启动拉配置：只认 Ed25519 签名 token（私钥在本地，公钥在
// bootstrap-cfg.js）。cfg 含连接串/token，绝不打日志，验签不过一律 403。
function bootstrapCfgOut() {
  let out = cfg;
  try { out = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  return out;
}
app.post('/api/bootstrap-cfg', (req, res) => {
  if (!verifyBootstrapToken(req.headers['x-bootstrap-token']).ok)
    return res.status(403).json({ error: 'forbidden' });
  res.set('Cache-Control', 'no-store');
  res.json(bootstrapCfgOut());
});
// 新下载线配对领配置（device-code 式）：机器生成 8 位 code 轮询 claim，
// 本地签名批准后一次性领走 cfg。code 内存表 10 分钟过期，不落盘；
// cfg 含连接串/token，绝不打日志。未批准/过期/不存在一律只回 pending。
const pairStore = createPairStore();
app.post('/api/pair-claim', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!pairStore.allowIp(String(req.ip || '')))
    return res.status(429).json({ pending: true });
  if (pairStore.claim(String(req.body?.code || '')) !== 'approved')
    return res.json({ pending: true });
  res.json(bootstrapCfgOut());
});
app.post('/api/pair-approve', (req, res) => {
  if (!verifyBootstrapToken(req.headers['x-bootstrap-token']).ok)
    return res.status(403).json({ error: 'forbidden' });
  if (!pairStore.approve(String(req.body?.code || '')))
    return res.status(400).json({ error: 'bad code' });
  res.json({ ok: true });
});
// 影子账本签名维护口（2026-12-27 用户定：账本全权委托，不再让他粘贴 token）：
// 只认 Ed25519 签名 token（同 bootstrap 信任锚），只许 save/aiven-fetch/import/
// integrate/status，绝不许 promote/rollback 切生产。token/连接串不打日志。
app.post('/api/shadow-ledger-signed', async (req, res) => {
  if (!verifyBootstrapToken(req.headers['x-bootstrap-token']).ok)
    return res.status(403).json({ error: 'forbidden' });
  if (PASSIVE) return res.status(400).json({ error: '影子账本只在主控跑' });
  const action = String(req.body?.action || '');
  const slot = String(req.body?.slot || 'slot1');
  try {
    let shadow;
    if (action === 'backup-channel-fetch') {
      // 本地无备份文件时（无卷重启丢 /tmp）从主频道取最新一份：转发到 owner
      // 私聊拿 file_id → 下载 → 删转发消息。文件仍是加密 .tgfsbak。
      // 分卷拼齐（2027-01-02 用户批准离线做）：>45MB 备份分 .partNofM 发频道，
      // 回取必须按 partMessageIds 顺序逐卷转发下载拼齐，绝不返回半份。
      const partIds = backupState.channels?.partMessageIds?.primary;
      const mids = (Array.isArray(partIds) && partIds.length)
        ? partIds : [backupState.channels?.messageIds?.primary].filter(Boolean);
      if (!BOT_TOKEN || !mids.length || !OWNER_CHAT_ID)
        return res.status(404).json({ error: '频道备份消息记录缺失' });
      const bufs = [];
      let firstName = '';
      for (const mid of mids) {
        const fwd = await tg('forwardMessage', { chat_id: OWNER_CHAT_ID, from_chat_id: STORAGE_CHAT_ID, message_id: mid });
        const doc = fwd?.result?.document;
        if (!doc?.file_id) return res.status(502).json({ error: '转发取文件失败', part: bufs.length + 1, parts: mids.length });
        try {
          const gf = await tg('getFile', { file_id: doc.file_id });
          const fp = gf?.result?.file_path;
          if (!fp) return res.status(502).json({ error: 'getFile 失败', size: doc.file_size || null, tgError: gf?.description || null });
          const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${fp}`);
          if (!r.ok) return res.status(502).json({ error: '下载备份失败 ' + r.status, part: bufs.length + 1, parts: mids.length });
          const part = Buffer.from(await r.arrayBuffer());
          if (doc.file_size && part.length !== doc.file_size)
            return res.status(502).json({ error: '分卷长度不符', part: bufs.length + 1, got: part.length, want: doc.file_size });
          if (!firstName) firstName = doc.file_name || '';
          bufs.push(part);
        } finally {
          if (fwd.result?.message_id)
            tg('deleteMessage', { chat_id: OWNER_CHAT_ID, message_id: fwd.result.message_id }).catch(() => {});
        }
      }
      const buf = Buffer.concat(bufs);
      const name = (backupState.lastFile || firstName.replace(/\.part\d+of\d+$/, '') || 'ledger-backup.tgfsbak');
      res.setHeader('Content-Disposition', 'attachment; filename=' + name);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Backup-File', name);
      res.setHeader('X-Backup-Parts', String(mids.length));
      res.setHeader('X-Backup-Counts', JSON.stringify(backupState.lastCounts || {}));
      res.setHeader('X-Backup-Last-Ok-At', backupState.lastOkAt || '');
      return res.send(buf);
    }
    if (action === 'backup-verify') { const v=await verifyLatestBackup('signed', req.body?.file||null, req.body?.sha256||null); return res.json({ok:!!(v&&v.ok),verify:v}); }
    if (action === 'backup-fetch' || action === 'backup-now') {
      // Muse 网盘直连（用户 2026-12-28）：签名口取最新整套备份（已加密 .tgfsbak）
      // 同步到 Muse Cloud Drive 多一份副本；backup-now 先生成一份新的再取。
      // 只认 Ed25519 签名（与影子维护同级），文件本身 AES 加密，无明文外泄。
      if (action === 'backup-now') {
        // 异步生成（整表导出+三处发送常超网关 60 秒）：立即返回，调用方轮询
        // health.ledgerBackup.running=false 后再 backup-fetch 取文件。
        if (!backupState.running) runLedgerBackup('manual').catch(() => {});
        return res.json({ ok: true, running: true, lastFile: backupState.lastFile });
      }
      const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.tgfsbak')).sort().reverse();
      if (!files.length) return res.status(404).json({ error: '还没有备份' });
      const want = path.basename(String(req.body?.file || ''));
      const name = want ? files.find(f => f === want) : files[0];
      if (!name) return res.status(404).json({ error: '本地没有这份备份：' + want });
      const buf = fs.readFileSync(path.join(BACKUP_DIR, name));
      // 分片拉取（2027-01-01整份52MB在47MB断流）：offset/length 切片，
      // X-Backup-Total 带整份大小，调用方拼齐验 sha。
      const off = Math.max(0, Math.min(buf.length, Number(req.body?.offset) || 0));
      const len = Number(req.body?.length) > 0 ? Number(req.body.length) : buf.length - off;
      res.setHeader('Content-Disposition', 'attachment; filename=' + name);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Backup-File', name);
      res.setHeader('X-Backup-Total', String(buf.length));
      res.setHeader('X-Backup-Counts', JSON.stringify(backupState.lastCounts || {}));
      res.setHeader('X-Backup-Last-Ok-At', backupState.lastOkAt || '');
      return res.send(buf.subarray(off, off + len));
    }
    if (action === 'save') {
      const v = String(req.body?.shadowDatabaseUrl || '').trim();
      if (!v) return res.status(400).json({ error: '缺连接串' });
      shadow = await shadowLedger.save(v, slot, { accountHint: req.body?.accountHint });
    } else if (action === 'aiven-fetch') shadow = await shadowLedger.saveFromAiven({ slotId: slot,
        project: req.body?.project, service: req.body?.service, token: req.body?.aivenToken, accountHint: req.body?.accountHint });
    else if (action === 'import') shadow = shadowLedger.startImport(slot);
    else if (action === 'rotate') {
      // 一键轮换：清空所选槽旧数据并接入最新整套（同步本身按快照裁剪=清旧纳新）。
      // 定死规则（用户 2026-12-27）：一次最多清 4 个，另一边 4 个号里必须留至少一份
      // 校验通过的完整备份，否则拒绝轮换，备份永不归零。
      const group = String(req.body?.group || '').toUpperCase();
      const slots = (group === 'A' ? ['slot1', 'slot2', 'slot3', 'slot4']
        : group === 'B' ? ['slot5', 'slot6', 'slot7', 'slot8']
        : (Array.isArray(req.body?.slots) ? req.body.slots : []))
        .map(String).filter((s) => /^slot[1-8]$/.test(s)).slice(0, 4);
      if (!slots.length) return res.status(400).json({ error: '没选槽' });
      const others = shadowLedger.health().slots
        .filter((s) => !slots.includes(s.id) && (s.state === 'verified' || s.state === 'connected'));
      if (others.length < 1)
        return res.status(400).json({ error: '另一边没有校验通过的备份，拒绝轮换' });
      (async () => { for (const s of slots) { try { await shadowLedger.importSnapshot(s); } catch {} } })();
      return res.json({ ok: true, rotating: slots, kept: others.map((s) => s.id), shadow: shadowLedger.health() });
    }
    else if (action === 'lines-add') {
      const { name, host } = normalizeCustomLine(req.body?.name, req.body?.host);
      const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
      if (list.some(l => String(l.host).toLowerCase() === host.toLowerCase()))
        return res.json({ ok: true, msg: '已存在', lines: list.length });
      cfg.customLines = [...list, { id: 'custom-' + crypto.randomBytes(4).toString('hex'), name, host }];
      saveCfg(); backupConfigToDb().catch(() => {});
      return res.json({ ok: true, lines: cfg.customLines.length });
    }
    else if (action === 'lines-rename') {
      // 线路改名对版部署方（用户 2026-12-28）：按 host 找线改显示名，
      // 持久化进账本 app_config，重启合并 saved 同 host 压过种子旧名不回退。
      const { name, host } = normalizeCustomLine(req.body?.name, req.body?.host);
      if (isRetiredLine({ name })) return res.status(400).json({ error: '这个名字已退役' });
      const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
      const line = list.find(l => String(l.host).toLowerCase() === host.toLowerCase());
      if (!line) return res.status(404).json({ error: '没这条线' });
      const oldName = line.name; line.name = name;
      saveCfg(); await backupConfigToDb().catch(() => {});
      return res.json({ ok: true, oldName, name, lines: list.length });
    }
    else if (action === 'status') shadow = shadowLedger.health();
    else if (action === 'integrate') {
      if (!integrateState.running) consolidateLedgers().catch(() => {});
      return res.json({ ok: true, shadow: shadowLedger.health(), integrate: integrateState });
    } else return res.status(400).json({ error: '动作不对' });
    let configPersisted = null;
    if (action === 'save' || action === 'aiven-fetch') {
      try { await backupConfigToDb(); configPersisted = true; }
      catch (e) { configPersisted = false; scheduleConfigBackup(); }
    }
    res.json({ ok: true, shadow, integrate: integrateState, configPersisted });
  } catch (e) { res.status(400).json({ error: sanitizeDbError(e.message, req.body?.shadowDatabaseUrl) }); }
});
app.get('/health', async (req, res) => {
  ensurePlayAssemblerProbe(); // mode/地址经 cfg 后改时补启动探活（非阻塞）
  // webhookInfo 超过 60 秒就后台刷新，不然 pending/lastError 是旧快照会误判
  if (!webhookDiag.infoAt || Date.now() - Date.parse(webhookDiag.infoAt) > 300000)
    refreshWebhookInfo().catch(() => {});
  if (BOT_TOKEN_2 && (!webhook2Diag.infoAt || Date.now() - Date.parse(webhook2Diag.infoAt) > 300000))
    refreshWebhook2Info().catch(() => {});
  maybeHealWebhooks(); // host 不对/401 就限频重绑当前 secret
  // 只报离线任务计数/状态，不暴露地址和文件名，方便远程判断“提交到底建没建上任务”
  // health 被监控每分钟打：只查聚合计数+最新一条，不拉 list(200)（账本流量）
  const __withTo = (p, ms, fb) => Promise.race([Promise.resolve(p).catch(() => fb),
    new Promise(rs => setTimeout(() => rs(fb), ms))]);
  // health缓存30秒单飞(2026-12-25):监控每分钟打+面板刷新抢2连接池,
  // Promise.race超时不取消底层查询,旧版每次4查排队占池。面板刷新中只回缓存让路。
  if (!healthDbCache.body || Date.now() - healthDbCache.at >= 30000) {
    if (!healthDbInFlight && !offlinePanelInFlight) {
      healthDbInFlight = (async () => {
        const c = await __withTo(offline.taskCounts(), 3000, null);
        const t = await __withTo(testLine.healthAsync(), 3000, null);
        const tr = await __withTo(trafficAll(), 3000, null);
        const dup = await __withTo(store.dupStats(), 2000, null);
        healthDbCache = { at: Date.now(), body: {
          counts: c || healthDbCache.body?.counts || { byStatus: {}, last: null },
          testLine: t || healthDbCache.body?.testLine || testLine.health(),
          trafficAll: tr || healthDbCache.body?.trafficAll || trafficAllCache.body,
          shareDup: dup ?? healthDbCache.body?.shareDup ?? null } };
      })().catch(() => {}).finally(() => { healthDbInFlight = null; });
      // health永不等库，先回缓存后台刷新
    }
  }
  const counts = healthDbCache.body?.counts || { byStatus: {}, last: null };
  const byStatus = counts.byStatus || {};
  const last = counts.last || null;
  res.json({
    ok: true, prisma: !!prisma, bot: !!BOT_TOKEN, botUsername: BOT_USERNAME || null,
    bot2: !!BOT_TOKEN_2, bot2Username: BOT2_USERNAME || null, bot2Owner: !!BOT2_OWNER_CHAT_ID, webhook2Info: webhook2Diag.info,
    storageChat: !!STORAGE_CHAT_ID, storageKind: storageKind(), storageTitle: STORAGE_CHAT_TITLE || null, ownerChat: !!OWNER_CHAT_ID,
    dualChannel: dualChannel(), backupChat: !!BACKUP_CHAT_ID, backupTitle: BACKUP_CHAT_TITLE || null,
    addressChat: addressChannel(), addressTitle: ADDRESS_CHAT_TITLE || null,
    mirror: { running: mirrorState.running, total: mirrorState.total, done: mirrorState.done,
      failed: mirrorState.failed, startedAt: mirrorState.startedAt, finishedAt: mirrorState.finishedAt,
      lastError: mirrorState.lastError || null, errors: mirrorState.errors },
    configured: !!prisma && !!BOT_TOKEN,
    readyForWebUpload: !!prisma && !!BOT_TOKEN && !!STORAGE_CHAT_ID,
    offline: (() => { const h = offline.health(); delete h.streamTasks; const pl=((healthDbCache.body?.trafficAll||trafficAllCache.body)?.lines||[]).find(l=>l.id==='idx-ts-probe'); return { ...h, sourceProbeLine: h.sourceProbeLine || (pl&&pl.probe) || null, tasks: byStatus, lastTask: last }; })(), // 2026-12-26 health瘦身:streamTasks占56KB里50KB,监控/面板都不需要
    testLine: healthDbCache.body?.testLine || testLine.health(),
    mem: memGuardState,
    traffic: traffic.sample(),
    trafficAll: healthDbCache.body?.trafficAll || trafficAllCache.body,
    dbProvider: dbProviderOf(process.env.DATABASE_URL || cfg.databaseUrl || ''), dbPoolLimit: DB_POOL_LIMIT, configSync: configSyncState,
    ledgerPromote: { available: true, allowAivenProduction: aivenProductionAllowed(), hasRollback: !!cfg.prevDatabaseUrlEnc },
    shadowLedger: shadowLedger.health(),
    ledgerIntegrate: { running: integrateState.running, stage: integrateState.stage,
      startedAt: integrateState.startedAt, finishedAt: integrateState.finishedAt,
      file: integrateState.file, counts: integrateState.counts, results: integrateState.results,
      newestComplete: integrateState.newestComplete, lastError: integrateState.lastError || null },
    ledgerBackup: { lastOkAt: backupState.lastOkAt, lastFile: backupState.lastFile,
      counts: backupState.lastCounts, channelOk: backupState.channelOk, channels: backupState.channels,
      running: backupState.running, verify: cfg.ledgerBackupVerify || null, stage: backupState.stage || null, stageStartedAt: backupState.stageStartedAt || null, bootBackupDelayMs: BOOT_BACKUP_DELAY_MS, pending: cfg.ledgerBackupPending || null, ...(backupState.lastError ? { lastError: backupState.lastError } : {}) },
    transcode: transcode.health(), shareDup: healthDbCache.body?.shareDup ?? null,
    webhookHost: webhookBoundHost || cfg.publicHost || null, linkHost: LINK_HOST,
    webhookInfo: webhookDiag.info, webhookInfoAt: webhookDiag.infoAt,
    lastUpdates: webhookDiag.lastUpdates, customLines: customLines().length,
    movieRefresh: { ...movieRefreshState, ...(() => { const c = movieRefreshConfig(); return { configured: !!(c.base && c.key), urlConfigured: !!c.base, keyConfigured: !!c.key }; })() },
    downloadLine: downloadLine() ? downloadLine().name : 'local', panelLock: panelSet(), workerId: WORKER_ID, workerMode: WORKER_MODE, standby: STANDBY, downloadWorkerRoute: cfg.downloadWorkerRoute || 'auto',
    bundleVersion: process.env.BUNDLE_VERSION || null, mainTrafficGuard: mainTrafficGuard(),
    playAssembler: playAssemblerHealth(),
    signatureOk: process.env.SIGNATURE_OK === '1' ? true : (process.env.SIGNATURE_OK === '0' ? false : null),
    memMB: Math.round(process.memoryUsage().rss / 1048576),
    heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
    uptimeS: Math.round(process.uptime()),
    eventLoopDelayMs: eventLoopDelayHist ? { mean: Math.round(eventLoopDelayHist.mean / 1e6), p99: Math.round(eventLoopDelayHist.percentile(99) / 1e6), max: Math.round(eventLoopDelayHist.max / 1e6) } : null,
    ...(prismaError ? { prismaError } : {}),
  });
});


// ---------- 海报分片：影视站海报/背景转存电报频道（像文件分片一样持久备份） ----------
// 影视站不存机器人 token：它把 TMDB 图片地址发来（x-refresh-key 校验，与即时触发同一密钥），
// 源站下载后 sendDocument 到主频道并自动镜像备份频道（sendChunkToTelegram 双频道），
// 返回 file_id/chatId/messageId/backup 给影视站记账本；本地缓存仍是热缓存，
// 卷丢了影视站凭账本记录经 /api/poster-file 取回。只收 image.tmdb.org，防滥用成图床。
function movieKeyOk(req) {
  const want = String(process.env.MOVIE_REFRESH_KEY || cfg.movieRefreshKey || '');
  const got = String(req.headers['x-refresh-key'] || '');
  if (!want || got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch { return false; }
}
const posterStoreInFlight = new Map(); // 同一海报分片只补一次（单 owner）
app.post('/api/poster-store', async (req, res) => {
  try {
    if (!movieKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
    if (!BOT_TOKEN || !STORAGE_CHAT_ID) return res.status(503).json({ error: '源站机器人/频道未配置' });
    if (req.body?.dataBase64) {
      // 自定义海报（影视站用户上传）：只收图片字节，存主+备份频道，账本记映射
      const buf = Buffer.from(String(req.body.dataBase64), 'base64');
      if (!buf.length || buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: '图片大小不对（最大4MB）' });
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50;
      const isWebp = buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
      if (!isJpg && !isPng && !isWebp) return res.status(400).json({ error: '只收 JPG/PNG/WebP 图片' });
      const ext = isPng ? 'png' : isWebp ? 'webp' : 'jpg';
      const mime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
      const name = 'poster-custom-' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) + '.' + ext;
      const rec = await sendChunkToTelegram(buf, name, mime);
      return res.json({ ok: true, ...rec });
    }
    const u = new URL(String(req.body?.url || ''));
    if (u.protocol !== 'https:' || u.hostname !== 'image.tmdb.org' || !/^\/t\/p\/(w342|w500|w780|w1280)\//.test(u.pathname))
      return res.status(400).json({ error: '只收 TMDB 海报/背景图地址' });
    // 主/备影视站同时请求同一海报：只执行一次上传，后来者共享同一结果；
    // 失败清掉，之后可顺序重试接管。已补好的影视站查账本识别跳过。
    const rec = await singleFlight(posterStoreInFlight, u.pathname, async () => {
      const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('TMDB 图片下载失败 ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length || buf.length > 4 * 1024 * 1024) throw new Error('图片大小不对');
      const name = 'poster-' + crypto.createHash('sha256').update(u.pathname).digest('hex').slice(0, 16) + '.jpg';
      return sendChunkToTelegram(buf, name, 'image/jpeg');
    });
    res.json({ ok: true, ...rec });
  } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 200) }); }
});
app.get('/api/poster-file', async (req, res) => {
  try {
    if (!movieKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
    const fileId = String(req.query.fileId || '');
    if (!fileId) return res.status(400).json({ error: '缺 fileId' });
    let backup = null;
    try { backup = req.query.backup ? JSON.parse(String(req.query.backup)) : null; } catch {}
    const r = await fetchTelegramChunk(fileId, req.query.chatId || null,
      req.query.messageId ? Number(req.query.messageId) : null, backup, null, null);
    if (!r) return res.status(404).json({ error: '海报分片取不到' });
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=604800');
    res.end(buf);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: String(e.message || e).slice(0, 200) }); }
});

// ---------- 自定义外部线路：/setup 填名称+反代域名，分享页/电视台可切换 ----------
// 备用影视站线路共享：x-refresh-key 鉴权（与海报/TV 同密钥），只返回外部自定义线路，
// 备用站自动拉取不用重复填 PLAY_LINES；只给外部线路（主机不播放）；域名不公开裸奔。
// 影视站片库共享：主控代查账本，影视站不再直连占 Aiven 20 槽（2027-01-02 两站抢不到槽片库空）
app.get('/api/film-rows-shared', async (req, res) => {
  if (!movieKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  try {
    const rows = await prisma.fileShare.findMany({ orderBy: { createdAt: 'desc' },
      select: { shortCode: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true, expiresAt: true, telegramFileUniqueId: true, downloadWorker: true } });
    let posterShards = [];
    try { posterShards = await prisma.$queryRawUnsafe('SELECT "key","fileId","chatId","messageId","backup","sizeBytes" FROM "MoviePosterShard"'); } catch {}
    res.json({ ok: true, rows: rows.map(r => ({ ...r, sizeBytes: r.sizeBytes == null ? null : Number(r.sizeBytes) })),
      posterShards: posterShards.map(r => ({ ...r, messageId: r.messageId == null ? null : Number(r.messageId), sizeBytes: r.sizeBytes == null ? null : Number(r.sizeBytes) })) });
  } catch (e) { res.status(503).json({ ok: false, error: String(e.message || e).slice(0, 160) }); }
});
app.get('/api/play-lines-shared', (req, res) => {
  if (!movieKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
  const lines = customLines().map(l => ({ name: l.name, base: `https://${l.host}`, cc: l.cc, country: l.country, city: l.city, note: l.note }));
  res.json({ ok: true, lines });
});
const lineAdminOk = req => (isAuthed(req) && isUnlockedReq(req)) || passwordOk(req.body?.adminPassword);
app.get('/api/lines', async (req, res) => {
  if (!lineAdminOk(req)) return res.status(401).json({ error: '需要先登录或填管理密码' });
  const lines = (await playLinesWithIp().catch(() => customLines())).filter(l => l.custom);
  res.json({ ok: true, lines });
});
app.post('/api/lines', async (req, res) => {
  try {
    if (!lineAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再添加）' });
    const { name, host } = normalizeCustomLine(req.body?.name, req.body?.host);
    if (isRetiredLine({ name })) return res.status(400).json({ error: '这条线路已剔除，不再添加' });
    const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
    if (list.some(l => String(l.host).toLowerCase() === host.toLowerCase()))
      return res.status(400).json({ error: '这个域名已经加过了' });
    if (playLines().some(l => l.host && l.host.toLowerCase() === host.toLowerCase()))
      return res.status(400).json({ error: '这个域名是已有线路，不用重复加' });
    const line = { id: 'custom-' + crypto.randomBytes(4).toString('hex'), name, host };
    cfg.customLines = [...list, line];
    // 手动重加同 host（改名流程=删旧加新）：清掉已删种子记录，否则恢复合并会把新名过滤掉
    if (Array.isArray(cfg.deletedSeedCustomLineHosts))
      cfg.deletedSeedCustomLineHosts = cfg.deletedSeedCustomLineHosts.filter(h => String(h).toLowerCase() !== host.toLowerCase());
    saveCfg(); backupConfigToDb().catch(() => {});
    // 保存后真测一次外部反代 /ping：连不通也保存并如实报告，修好反代不用重加
    let test = { ok: false, error: '没连通' };
    const t0 = Date.now();
    try {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(`https://${host}/ping?r=${Date.now()}`, { signal: ctl.signal, redirect: 'follow' });
      clearTimeout(timer);
      const j = await r.json().catch(() => null);
      test = (r.ok && j?.ok) ? { ok: true, ms: Date.now() - t0 }
        : { ok: false, error: `外部域名返回 HTTP ${r.status}，反代可能没转发到源站` };
    } catch (e) { test = { ok: false, error: e.name === 'AbortError' ? '连接超时（8秒）' : e.message }; }
    const enriched = (await playLinesWithIp().catch(() => [])).find(l => l.id === line.id) || { ...line, country: '外部线路' };
    res.json({ ok: true, line: enriched, test });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/lines/:id', (req, res) => {
  if (!lineAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再删除）' });
  const list = Array.isArray(cfg.customLines) ? cfg.customLines : [];
  const removed = list.find(l => String(l.id) === req.params.id);
  const next = list.filter(l => String(l.id) !== req.params.id);
  if (next.length === list.length) return res.status(404).json({ error: '这条线路不存在' });
  cfg.customLines = next;
  if (removed && String(cfg.downloadLineId || '') === String(removed.id)) cfg.downloadLineId = 'local';
  if (removed && String(removed.id).startsWith('custom-seed-')) {
    const deleted = Array.isArray(cfg.deletedSeedCustomLineHosts) ? cfg.deletedSeedCustomLineHosts : [];
    if (!deleted.some(h => String(h).toLowerCase() === String(removed.host).toLowerCase()))
      cfg.deletedSeedCustomLineHosts = [...deleted, String(removed.host)];
  }
  saveCfg(); backupConfigToDb().catch(() => {});
  res.json({ ok: true });
});

// ---------- 配置页：Prisma 连接串 / 机器人 token 在这里填，存持久卷，不回显 ----------
app.get('/setup', async (req, res) => {
  let localBackups = [];
  try { localBackups = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.tgfsbak')).sort().reverse().slice(0, 14); } catch {}
  const setupLines = (await playLinesWithIp().catch(() => customLines())).filter(l => l.custom);
  const shHealth = shadowLedger.health();
  const shadowSlotsHtml = shHealth.slots.map(x => `<details class="foldslot"><summary><b>${esc(x.label)}</b> <small>${esc(x.accountHint || '')} 状态 ${esc(x.state)}${x.sameAsProduction ? '（就是生产库，轮换自动跳过）' : ''} 校验 ${x.verifyOk ? '通过' : '未通过/未导入'} 文件 ${(x.counts && x.counts.FileShare) ?? '-'} 上次同步 ${x.lastSyncAt ? esc(x.lastSyncAt.slice(0,16).replace('T',' ')) : '无'}${x.lastError ? ' ❌' + esc(x.lastError) : ''}</small></summary>
    <label><small>账号备注（如 example@gmail.com，只记账号不记密码）</small></label><input name="shHint_${x.id}" value="${esc(x.accountHint || '')}" autocomplete="off">
    <label><small>连接串（留空=不改；填 clear=清除本槽）</small></label><input type="password" name="shUrl_${x.id}" placeholder="postgres://…aivencloud.com…?sslmode=require" autocomplete="off">
    <button type="button" data-shact="save" data-slot="${x.id}" data-slotlabel="${esc(x.label)}">保存本槽</button><button type="button" data-shact="import" data-slot="${x.id}">同步校验本槽</button><button type="button" data-shact="check" data-slot="${x.id}">回放检查</button><button type="button" data-shact="promote" data-slot="${x.id}">切本槽为生产</button>
    <details><summary><small>自动填入（不用手填长串）：Aiven API</small></summary>
    <label><small>Aiven 项目名</small></label><input name="shProj_${x.id}" placeholder="如 example-111d" autocomplete="off">
    <label><small>Aiven 服务名</small></label><input name="shSvc_${x.id}" placeholder="如 pg-724b54b" autocomplete="off">
    <label><small>Aiven API token（只用一次取连接串，不保存）</small></label><input type="password" name="shTok_${x.id}" autocomplete="off">
    <button type="button" data-shact="aiven-fetch" data-slot="${x.id}" data-slotlabel="${esc(x.label)}" data-configured="${x.configured?1:0}">API 自动填入本槽</button></details></details>`).join('');
  const shConfigured = shHealth.slots.filter(x => x.configured).length;
  const shVerified = shHealth.slots.filter(x => x.verifyOk).length;
  const st = (ok, label) => `<div class="row"><span>${label}</span><span>${ok ? '✅ 已配置' : '❌ 未配置'}</span></div>`;
  res.send(page('配置', `<div class="topbar"><div class="brand"><img class="logo" src="${LOGO}" alt="极速影音中心"><span>极速影音中心<small>离线下载 · 高清播放 · 电视直播</small></span></div><nav class="nav"><a href="/">回首页</a></nav></div><div class="card">
    ${st(!!prisma, 'Prisma 数据库')}${st(!!BOT_TOKEN, '电报机器人')}${st(!!BOT_TOKEN_2, '第二入口机器人' + (BOT2_USERNAME ? ' @' + esc(BOT2_USERNAME) : '') + '（只发地址下载）')}${st(!!STORAGE_CHAT_ID, '分片存档：' + storageLabel())}${st(dualChannel(), '双频道备份：' + backupLabel())}${st(addressChannel(), '地址频道（只收地址）：' + addressLabel())}${st(panelSet(), '面板第二层锁：' + (panelSet() ? '已启用（登录后还要输第二层密码）' : '未启用（在下面设置）'))}${st(!!prisma, '生产账本：' + dbProviderOf(process.env.DATABASE_URL || cfg.databaseUrl || '') + (dbProviderOf(process.env.DATABASE_URL || cfg.databaseUrl || '') === 'aiven' ? '（Aiven 已是生产账本，影子同步已停）' : '（Aiven 只是影子，未切生产）'))}${st(shadowLedger.health().configured, 'Aiven 影子账本：' + shadowLedger.health().state + (shadowLedger.health().verifyOk ? '，校验通过' : ''))}${st(!!backupState.lastOkAt, '账本备份：' + (backupState.lastOkAt ? '上次 ' + backupState.lastOkAt.slice(0, 16).replace('T', ' ') + ' UTC' : '还没备过（开机后自动备）'))}
    ${prismaError ? `<p><small>❌ Prisma 没连上：${esc(prismaError)}</small></p>` : ''}
    <form id="f">
      <label><small>${adminSet() ? '管理密码（验证身份，只存哈希不存明文）' : '设置管理密码（至少4位，记住它）'}</small></label>
      <input type="password" name="adminPassword" required autocomplete="current-password">
      <label><small>🔑 改管理密码（可选，至少4位；填了就换新密码，旧登录自动失效要重新登录，旧备份仍用旧密码解。留空=不改）</small></label>
      <input type="password" name="newAdminPassword" placeholder="留空不改" autocomplete="new-password">
      <label><small>${dbProviderOf(process.env.DATABASE_URL || cfg.databaseUrl || '') === 'aiven' ? '生产账本连接串（当前 Aiven，留空=不改；切回 Supabase 用下面 Aiven 卡的回滚按钮，别手填长串）' : (WORKER_MODE ? '生产账本连接串（当前未接账本，留空=不改；下载线/测试线直接填主控生产 Aiven 串，管理密码一起填保存）' : '生产账本连接串（当前 Supabase，留空=不改；⚠️ Aiven 是影子账本，不要填这里，填下面影子卡）')}</small></label>
      <input type="password" name="databaseUrl" placeholder="postgres://…aivencloud.com…?sslmode=require" autocomplete="off">
      <label><small>机器人 BOT_TOKEN（@BotFather 给的，留空=不改）</small></label>
      <input type="password" name="botToken" placeholder="123456:ABC…" autocomplete="off">
      <label><small>第二入口机器人 BOT_TOKEN（可选，如 @xlooop_bot 在 @BotFather 里的 token；填了它也能私聊发磁力/电驴/迅雷/http 地址和种子排队下载，完成地址回它私聊；分片仍存主机器人频道。注意：每个机器人只能有一个 webhook，保存后它的 webhook 会改绑到这里，原来绑在别处的服务就收不到它的消息了，确认它没在别处用再填。留空=不改，填 clear=解除接入）</small></label>
      <input type="password" name="botToken2" placeholder="123456:ABC… 或 clear" autocomplete="off">
      <label><small>分片存档频道/群 chat id（负数 id，留空=不改；更简单：建频道后把机器人加为管理员，会自动切换，不用填这里）</small></label>
      <input name="storageChatId" placeholder="-1001234567890" autocomplete="off">
      <label><small>第二备份频道 chat id（防一个频道被封；留空=不改。更简单：再建一个私密频道把机器人加为管理员，会自动接为备份频道并后台镜像旧分片，不用填这里。两个频道自动删除都要关闭）</small></label>
      <input name="backupChatId" placeholder="-1001234567890" autocomplete="off">
      <label><small>地址频道 chat id（只收完成地址、不存分片；留空=不改。更简单：建私密频道起名带「地址」（如 ℡xlkkcccc机器人-地址）、把机器人${BOT_USERNAME ? ' @' + esc(BOT_USERNAME) : ''}（认准这个用户名，别加同名的其他机器人）加为管理员给发消息权限，会自动接通，不用填这里，也不会抢主/备份频道）</small></label>
      <input name="addressChatId" placeholder="-1001234567890" autocomplete="off">
      <label><small>🔒 面板第二层密码（更牢固：登录管理密码后，还要输这一层才能看见下载/播放/电视台；分享链接不受影响。设一个和管理密码不一样的，至少4位，记牢。留空=不改，填 clear=清除第二层）</small></label>
      <input type="password" name="panelPassword" placeholder="留空不改 / clear 清除" autocomplete="new-password">
      <label><small>🌐 对外域名（当前 ${esc(LINK_HOST)}；分享/播放/下载地址都按它现拼，账本只存短码。万一原域名被封，把新域名填这里保存，全站显示自动替换，不用改账本。留空=不改）</small></label>
      <input name="linkHost" placeholder="如 new.example.com（不用写 https://）" autocomplete="off">
      <label><small>🎬 独立影视站地址（当前 ${cfg.movieSiteUrl ? esc(cfg.movieSiteUrl) : '未填'}；入库完成立刻触发它自动匹配海报，留空=不改）</small></label>
      <input name="movieSiteUrl" placeholder="https://影视站域名" autocomplete="off">
      <label><small>🎬 影视站即时触发密钥（当前 ${cfg.movieRefreshKey ? '已填' : '未填'}；与影视站 /setup 的 REFRESH_KEY 填同一个，留空=不改）</small></label>
      <input type="password" name="movieRefreshKey" placeholder="留空不改" autocomplete="off">
      <label><small>☁️ cf-http 下载线密钥（Cloudflare Worker 内部接口密钥，与 Worker 的 CF_HTTP_KEY secret 填同一个；机器人/账本密钥不进 Worker。留空=不改）</small></label>
      <input type="password" name="cfHttpKey" placeholder="留空不改" autocomplete="off">
      <button>保存并重启生效</button>
    </form><p id="out"></p>
    <p><small>保存后会自动建表、自动把 webhook 绑到本域名。之后给机器人发文件，它就回分享链接。</small></p></div>
    <div class="card"><div class="sec"><span class="chip">🗄️</span>账本备份（防 Prisma 出事）</div>
    <p><small>每 12 小时自动把账本（文件/分片记录、离线任务、转码档、电视台）和机器人配置加密备份一份，存服务器持久卷并发送到备份频道。Prisma 被删时：新开一个 Prisma 库，把直连串填到上面保存（自动建表），再在这里上传频道里的备份文件恢复，只补缺失、不覆盖现有记录。备份用管理密码加密，<b>管理密码忘了备份解不开</b>，密码要记牢；频道里的备份文件别删。</small></p>
    <p><small id="bkst">${backupState.lastOkAt ? '上次备份：' + esc(backupState.lastFile || '') + '（' + esc(backupState.lastOkAt.slice(0, 16).replace('T', ' ')) + ' UTC）' : '还没备份过，开机 2 分钟后会自动备第一份，也可以现在手动备。'}</small></p>
    <form id="bkf">
      <label><small>管理密码（已登录可留空）</small></label>
      <input type="password" name="bkPassword" autocomplete="current-password">
      <button type="button" id="bknow">立即备份一份</button>
      <button type="button" id="mirrorNow">🪞 立即补分片镜像</button>
      <button type="button" id="bkdl">下载最新备份</button>
      <label><small>恢复（不用上传）：从服务器本地备份恢复，选一份点恢复（默认最新）</small></label>
      <select name="bkLocalFile">${localBackups.map((f, i) => `<option value="${esc(f)}">${esc(f)}${i === 0 ? '（最新）' : ''}</option>`).join('') || '<option value="">本地还没有备份</option>'}</select>
      <button type="button" id="bklocal">从服务器本地备份恢复</button>
      <label><small>或恢复：选择备份文件（.tgfsbak，从备份频道下载的那个）</small></label>
      <input type="file" name="bkFile" accept=".tgfsbak">
      <button type="button" id="bkrestore">上传并恢复账本</button>
    </form><p id="bkout"></p></div>
    <style>details.foldcard{padding:0}details.foldcard>summary{cursor:pointer;list-style:none;padding:18px;font-weight:800;display:flex;justify-content:space-between;gap:10px;align-items:center}details.foldcard>summary::-webkit-details-marker{display:none}details.foldcard>summary::after{content:'展开 ▾';font-size:13px;opacity:.75;white-space:nowrap}details.foldcard[open]>summary::after{content:'收起 ▴'}details.foldcard>.foldbody{padding:0 18px 18px}details.foldslot{border:1px solid rgba(140,190,255,.22);border-radius:12px;padding:10px 12px;margin-top:10px}details.foldslot>summary{cursor:pointer}</style>
    <details class="card foldcard" id="shadowCard"><summary><span>🪞 Aiven 多影子轮换（影子账本）</span><small>影子 ${shConfigured}/${shHealth.slots.length} 已配置 · ${shVerified} 校验通过</small></summary><div class="foldbody">
    <p><small>八个影子槽，🅰️A组影子1-4、🅱️B组影子5-8，主控每 ${shHealth.rotation.intervalHours} 小时轮换同步一个（只用本地账本备份，不拉生产），各 Aiven 账号分摊。每个影子都是整套完整副本，不是各存一点。槽1旧影子若就是生产库会自动跳过；新账号填空槽。连接串加密存、不回显。填法二选一：①展开「自动填入」填项目名+服务名+Aiven API token，主控自己取连接串（token 不保存）；②浏览器接管时由助手从 Aiven 控制台复制 Service URI 粘进本槽，你不用手填长串。切生产：先同步校验本槽，计数与生产一致才准切，不一致拒绝；切后各下载线/影视站要逐个换同一串。</small></p>
    <p><small><b>🧩 一键整合全部账本</b>：点一次，先整套备份（全部表+配置+流量，双频道），再把同一份完整版逐个同步进每个影子并校验，最后告诉你哪一槽是最新完整版。账本建再多也不用逐个备份凑，迁移时整套切最新完整版就行。</small></p>
    <form id="shf"><label><small>管理密码（顶部已填或已登录可留空，只认一个；切生产必须填）</small></label><input type="password" name="shPassword" autocomplete="current-password">
    <button type="button" data-shact="integrate">🧩 一键整合全部账本</button>
    <button type="button" data-shact="rotate-group" data-group="A">🔁 一键轮换🅰️A组（影子1-4）</button>
    <button type="button" data-shact="rotate-group" data-group="B">🔁 一键轮换🅱️B组（影子5-8）</button>
    ${shadowSlotsHtml}
    <button type="button" data-shact="rotate">立即轮换同步下一个</button>${cfg.prevDatabaseUrlEnc ? '<button type="button" id="shrollback">切回旧生产（回滚）</button>' : ''}</form><p id="shout"></p></div></details>
    <details class="card foldcard" id="linesCard"><summary><span>🌐 自定义外部线路（外部播放线路）</span><small>线路 ${setupLines.length} 条</small></summary><div class="foldbody">
    <p><small>把外部节点（比如 VPN 服务器上跑的反代）的域名加进来，保存后分享页和电视台的线路列表里就能切换，延迟真实实测。外部节点要先做好 HTTP 反代转发到源站 https://${LINK_HOST}（保留 Range 和路径，/ping、/p/、/tv/proxy 都要能通）；只有 VPN 没有反代是接不进来的。</small></p>
    <div id="clines">${setupLines.map(l => `<div class="row"><div>${flagImg(l.cc)}<b>${esc(l.name)}</b> <small>${esc(l.country)}${l.city ? ' · ' + esc(l.city) : ''}${l.ip ? ' · ' + esc(l.ip) : ''}</small><br><small>https://${esc(l.host)}${l.note ? ' · ' + esc(l.note) : ''}</small></div><button type="button" data-delline="${esc(l.id)}" data-linename="${esc(l.name)}" data-linehost="${esc(l.host)}">删除</button></div>`).join('') || '<p><small>还没有自定义线路，在下面添加。</small></p>'}</div>
    <form id="lf">
      <label><small>线路名称（如：香港VPN、日本节点）</small></label>
      <input name="lineName" placeholder="香港VPN" maxlength="20" required>
      <label><small>反代域名（如 line.example.com，要 https 能打开）</small></label>
      <input name="lineHost" placeholder="line.example.com" required autocomplete="off">
      <label><small>管理密码（顶部已填或已登录可留空，只认一个）</small></label>
      <input type="password" name="linePassword" autocomplete="current-password">
      <button>添加线路</button>
    </form><p id="lout"></p></div></details>
    <script>

    const shShow=sh=>{const list=(sh.slots||[sh]).map(x=>(x.state==='verified'?'✅':x.state==='error'||x.state==='verify-failed'?'❌':'⏳')+' '+x.label+' '+x.state+' 校验'+(x.verifyOk?'通过':'未通过')+' 文件'+((x.counts&&x.counts.FileShare)??'-')+(x.lastError?' 原因:'+x.lastError:'')).join('；');
      shout.textContent=list+'；轮换下个 '+(sh.rotation&&sh.rotation.nextSlotId||'无');};
    const shVal=n=>{const e=document.querySelector('[name="'+n+'"]');return e?e.value:'';};
    const adminPw=()=>shVal('adminPassword');
    const shPw=()=>shVal('shPassword')||adminPw();
    const shCall=async(action,slot,group)=>{shout.textContent='影子账本处理中…别重复点';
      try{
        const body={action,slot,group,adminPassword:shPw(),shadowDatabaseUrl:slot?shVal('shUrl_'+slot):'',accountHint:slot?shVal('shHint_'+slot):'',project:slot?shVal('shProj_'+slot):'',service:slot?shVal('shSvc_'+slot):'',aivenToken:slot?shVal('shTok_'+slot):''};
        const r=await fetch('/api/shadow-ledger',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        const txt=await r.text();let j={};try{j=JSON.parse(txt);}catch{}
        if(!j.ok){shout.textContent='❌ 影子账本失败（HTTP '+r.status+'）：'+(j.error||txt.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,200)||'服务器没返回原因');return;}
        if(j.msg)shout.textContent='✅ '+j.msg; else shShow(j.shadow);
        if(action==='import'||action==='rotate'||action==='rotate-group'||action==='integrate'){for(let i=0;i<400;i++){await new Promise(r2=>setTimeout(r2,3000));
          const r3=await fetch('/api/shadow-ledger',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'status',adminPassword:shPw()})});
          j=await r3.json().catch(()=>j);if(j.shadow)shShow(j.shadow);
          if(action==='integrate'&&j.integrate){const ig=j.integrate;
            if(ig.running){shout.textContent='🧩 一键整合进行中：'+ig.stage+'，已完成 '+(ig.results||[]).filter(x=>x.ok).length+' 个影子，别重复点';continue;}
            if(ig.finishedAt){const ok=(ig.results||[]).filter(x=>x.ok),bad=(ig.results||[]).filter(x=>!x.ok);
              shout.textContent='🧩 一键整合完成：整套备份 '+(ig.file||'')+'，'+ok.length+' 个影子校验通过'+(bad.length?'，失败：'+bad.map(x=>x.label+'（'+x.error+'）').join('；'):'')+(ig.newestComplete?'。最新完整版是'+ig.newestComplete.label+(ig.newestComplete.accountHint?'（'+ig.newestComplete.accountHint+'）':'')+'，迁移整套切它。':'。')+(ig.lastError?' ❌'+ig.lastError:'');break;}}
          if(action!=='integrate'&&(!j.shadow||!j.shadow.rotation||!j.shadow.rotation.busySlotId))break;}}
      }catch(e){shout.textContent='❌ 影子账本请求中断：'+e.message+'。后台可能还在跑，刷新页面看影子状态，别重复点。';}};
    const shSwitch=async(action,slot,label)=>{
      const pw=shPw()||prompt('输入管理密码（切换账本需要）')||'';
      if(!pw){shout.textContent='❌ 没填管理密码，已取消切换';return;}
      if(!confirm(label+'？切后主控生产账本随之切换并自动重启生效。各下载线和影视站还要逐个换同一条连接串，否则分叉。'))return;
      if(!confirm('再次确认：'+label+'？影子计数与生产不一致会被拒绝，不会硬切。'))return;
      shout.textContent=label+'处理中…别重复点';
      try{
        const r=await fetch('/api/shadow-ledger',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,slot,adminPassword:pw})});
        const txt=await r.text();let j={};try{j=JSON.parse(txt);}catch{}
        shout.textContent=j.ok?('✅ '+j.msg):('❌ '+label+'失败（HTTP '+r.status+'）：'+(j.error||txt.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,300)||'服务器没返回原因'));
      }catch(e){shout.textContent='❌ 请求中断：'+e.message+'。可能已保存并在重启，稍等刷新页面看生产账本是哪家，别重复点。';}};
    document.querySelectorAll('[data-shact]').forEach(btn=>{btn.onclick=()=>{const a=btn.dataset.shact,slot=btn.dataset.slot;
      if(a==='save'&&slot&&shVal('shUrl_'+slot).trim().toLowerCase()==='clear'&&!confirm('确定清除影子槽「'+(btn.dataset.slotlabel||slot)+'」吗？本槽连接串会被删掉、轮换不再同步它，不可恢复，要用得重新填连接串。'))return;
      if(a==='aiven-fetch'&&btn.dataset.configured==='1'&&!confirm('影子槽「'+(btn.dataset.slotlabel||slot)+'」已经配置了，API 自动填入会覆盖本槽现有连接串，确定覆盖吗？'))return;
      if(a==='rotate-group'){const g=btn.dataset.group;if(!confirm('一键轮换'+g+'组？本组4个清旧纳新，另一组留完整备份。'))return;if(!confirm('再次确认轮换'+g+'组？'))return;shCall(a,null,g);return;}
      if(a==='promote')shSwitch('promote',slot,'切本槽为生产账本');else shCall(a,slot);};});
    const shr=document.getElementById('shrollback');if(shr)shr.onclick=()=>shSwitch('rollback',null,'切回旧生产');
    const bkPw=()=>document.querySelector('[name=bkPassword]').value||adminPw();
    bknow.onclick=async()=>{bkout.textContent='备份中…（导出账本+双频道发送，遇限流会自动重试，可能要几分钟，别重复点）';
      try{
        const r=await fetch('/api/backup-now',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({adminPassword:bkPw()})});
        const txt=await r.text();let j={};try{j=JSON.parse(txt);}catch{}
        const ch=j.channels||{};
        const att=k=>(ch.attempts&&ch.attempts[k]>1?'（重试'+ch.attempts[k]+'次）':'');const chText='主频道'+(ch.primary?'✅'+att('primary'):'❌'+att('primary')+(ch.errors&&ch.errors.primary?'（'+ch.errors.primary+'）':''))+' 备份频道'+(ch.backup?'✅'+att('backup'):'❌'+att('backup')+(ch.errors&&ch.errors.backup?'（'+ch.errors.backup+'）':''));
        bkout.textContent=j.ok?('✅ 已备份 '+j.file+'，文件记录 '+(j.counts&&j.counts.FileShare)+' 条，'+chText)
          :('❌ 备份失败（HTTP '+r.status+'）：'+(j.error||txt.replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ').trim().slice(0,200)||'服务器没返回原因')+'。刷新页面看上次备份时间，刚更新过就是已备好、只是响应没回来。');
      }catch(e){bkout.textContent='❌ 备份请求中断：'+e.message+'。刷新页面看上次备份时间，刚更新过就是已备好；没更新再点一次。';}};
    mirrorNow.onclick=async()=>{bkout.textContent='分片镜像回填启动中…';
      try{
        const r=await fetch('/api/mirror-backfill',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({adminPassword:bkPw()})});
        const j=await r.json().catch(()=>({}));
        bkout.textContent=j.ok?('✅ '+(j.msg||'镜像回填已在跑，稍后刷新页面看')):('❌ '+(j.error||'启动失败'));
      }catch(e){bkout.textContent='❌ 请求中断：'+e.message;}};
    bkdl.onclick=async()=>{bkout.textContent='下载中…';
      const r=await fetch('/api/backup-download',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({adminPassword:bkPw()})});
      if(!r.ok){const j=await r.json().catch(()=>({}));bkout.textContent='❌ '+(j.error||'下载失败');return;}
      const blob=await r.blob();const a=document.createElement('a');
      a.href=URL.createObjectURL(blob);a.download=(r.headers.get('content-disposition')||'').split('filename=')[1]||'ledger-backup.tgfsbak';
      a.click();URL.revokeObjectURL(a.href);bkout.textContent='✅ 已下载，存好这个文件。';};
    bklocal.onclick=async()=>{const f=document.querySelector('[name=bkLocalFile]').value;
      if(!confirm('确定从服务器本地备份'+(f?' '+f:'')+'恢复账本吗？只补缺失记录和流量，不覆盖现有数据。'))return;
      bkout.textContent='恢复中…（批量补回，可能要等几十秒，别重复点）';
      try{
        const r=await fetch('/api/backup-restore-local',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({adminPassword:bkPw(),file:f})});
        const txt=await r.text();let j={};try{j=JSON.parse(txt);}catch{}
        bkout.textContent=j.ok?('✅ '+j.msg):('❌ 恢复失败（HTTP '+r.status+'）：'+(j.error||txt.replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ').trim().slice(0,200)||'服务器没返回原因')+'。恢复只补缺失、可重复点，再点一次即可。');
      }catch(e){bkout.textContent='❌ 恢复请求中断：'+e.message+'。可能已部分补回，恢复只补缺失、可重复点，再点一次即可。';}};
    bkrestore.onclick=async()=>{const f=document.querySelector('[name=bkFile]').files[0];
      if(!f){bkout.textContent='❌ 先选择备份文件';return;}
      if(!confirm('确定恢复账本吗？只补缺失记录，不覆盖现有数据。'))return;
      bkout.textContent='恢复中…（批量补回，可能要等几十秒，别重复点）';
      const fd=new FormData();fd.append('file',f);fd.append('adminPassword',bkPw());
      try{
        const r=await fetch('/api/backup-restore',{method:'POST',body:fd});
        const txt=await r.text();
        let j={};try{j=JSON.parse(txt);}catch{}
        bkout.textContent=j.ok?('✅ '+j.msg):('❌ 恢复失败（HTTP '+r.status+'）：'+(j.error||txt.replace(/<[^>]*>/g,' ').replace(/\\s+/g,' ').trim().slice(0,200)||'服务器没返回原因')+'。恢复只补缺失、可重复上传，再点一次即可。');
      }catch(e){bkout.textContent='❌ 恢复请求中断：'+e.message+'。可能已部分补回，恢复只补缺失、可重复上传，再点一次即可。';}};
    lf.onsubmit=async e=>{e.preventDefault();lout.textContent='添加并测试中…';
      const fd=new FormData(lf);
      const r=await fetch('/api/lines',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name:fd.get('lineName'),host:fd.get('lineHost'),adminPassword:fd.get('linePassword')||adminPw()})});
      const j=await r.json().catch(()=>({}));
      if(j.ok){lout.textContent='✅ 已添加线路「'+j.line.name+'」'+(j.test&&j.test.ok?('，测试连通（'+j.test.ms+'ms），去分享页/电视台就能切换'):'，但测试没连通：'+((j.test&&j.test.error)||'检查外部反代是否已转发到源站')+'。线路已保存，修好反代后不用重加');setTimeout(()=>location.reload(),1800);}
      else lout.textContent='❌ '+(j.error||'添加失败');};
    document.getElementById('clines').addEventListener('click',async e=>{
      const b=e.target.closest('[data-delline]');if(!b)return;
      if(!confirm('确定删除外部线路「'+b.dataset.linename+'」（'+(b.dataset.linehost||'')+'）吗？删了不可恢复，播放/电视台里这条线就没了，要用得重新添加。'))return;
      const pw=document.querySelector('[name=linePassword]').value||adminPw();
      const r=await fetch('/api/lines/'+encodeURIComponent(b.dataset.delline),{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({adminPassword:pw})});
      const j=await r.json().catch(()=>({}));
      lout.textContent=j.ok?'✅ 线路已删除':'❌ '+(j.error||'删除失败，在下面填管理密码再删');
      if(j.ok)setTimeout(()=>location.reload(),800);});
    f.onsubmit=async e=>{e.preventDefault();
    const body=Object.fromEntries(new FormData(f));
    const clears=[];
    if(String(body.botToken2||'').trim().toLowerCase()==='clear')clears.push('解除第二入口机器人接入（它的 webhook 会解绑，完成地址不再双发到它私聊）');
    if(String(body.panelPassword||'').trim().toLowerCase()==='clear')clears.push('清除面板第二层锁（之后只剩管理密码一层）');
    if(clears.length&&!confirm('确定要：'+clears.join('；')+'吗？清除后不可恢复，要用得重新设置。'))return;
    if(body.newAdminPassword&&!confirm('确定更换管理密码吗？旧登录自动失效要重新登录，旧备份仍用旧密码解、新备份用新密码解。'))return;
    out.textContent='保存中…';
    const r=await fetch('/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json().catch(()=>({}));
    out.textContent=j.ok?('✅ '+j.msg):('❌ '+(j.error||'保存失败'));}</script>`));
});

app.post('/setup', async (req, res) => {
  try {
    const b = req.body || {};
    // 面板第二层先校验再动任何配置，避免首次设置时管理密码写一半、面板密码被拒
    const panelActEarly = panelLock.panelPasswordAction(b.panelPassword);
    if (panelActEarly.action === 'set') {
      const problem = panelLock.panelPasswordProblem(panelActEarly.password, adminSet() ? ADMIN_PASSWORD_HASH : b.adminPassword);
      if (problem) return res.status(400).json({ error: problem });
    }
    if (adminSet()) {
      if (!passwordOk(b.adminPassword)) return res.status(401).json({ error: '管理密码不对' });
    } else {
      if (!b.adminPassword || String(b.adminPassword).length < 4)
        return res.status(400).json({ error: '先设置一个至少4位的管理密码' });
      ADMIN_PASSWORD_HASH = panelLock.hashAdminPassword(String(b.adminPassword));
      cfg.adminPasswordHash = ADMIN_PASSWORD_HASH; delete cfg.adminPassword;
    }
    let adminPwMsg = '';
    if (b.newAdminPassword) {
      if (String(b.newAdminPassword).length < 4)
        return res.status(400).json({ error: '新管理密码至少4位' });
      const oldKey = ADMIN_KEY();
      ADMIN_PASSWORD_HASH = panelLock.hashAdminPassword(String(b.newAdminPassword));
      cfg.adminPasswordHash = ADMIN_PASSWORD_HASH; delete cfg.adminPassword;
      rekeyAdminMaterial(oldKey, ADMIN_PASSWORD_HASH); // 影子/旧生产串换新钥，不解不开
      adminPwMsg = '管理密码已更换，旧登录已失效，重启后用新密码重新登录；旧备份仍用旧密码解、新备份用新密码解。';
    }
    if (b.databaseUrl) {
      const u = normalizeDatabaseUrl(b.databaseUrl);
      if (isAccelerateUrl(u))
        return res.status(400).json({ error: '这条是 prisma+postgres:// 开头的 Accelerate 连接串，本项目用不了。请回 Prisma Console → 数据库 → Connect / Connection Strings，复制 postgres://…@db.prisma.io:5432/…?sslmode=require 的直连串再填。' });
      if (!/^postgres(ql)?:\/\//.test(u))
        return res.status(400).json({ error: '连接串格式不对，应以 postgres:// 开头（直连串，含 @db.prisma.io:5432）' });
      if (dbProviderOf(u) === 'aiven' && !aivenProductionAllowed())
        return res.status(400).json({ error: '这是 Aiven 影子账本连接串，不能填生产格（会把生产切到空库）。请填到下面「Aiven 影子账本」卡，同步校验通过后点「切Aiven为生产账本」；生产格留空不改。' });
      // 保存前先真连一次，连不上当场报错，不让用户保存完才发现没连上
      try {
        const { PrismaClient } = require('@prisma/client');
        let lastErr = null;
        // 测试连接只占 1 个槽（别和正式池叠加把 Aiven 20 槽顶满）；华盛顿等远区首连
        // DNS/TLS 慢放宽 45 秒；连接满是瞬时状态，等几秒让旧连接释放后多重试几次。
        const testUrl = normalizeDatabaseUrl(b.databaseUrl, 1);
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt) await new Promise(r => setTimeout(r, /too many database connections|remaining connection slots/i.test(String(lastErr?.message || '')) ? 8000 : 1000));
          const test = new PrismaClient({ datasources: { db: { url: testUrl } } });
          try {
            await Promise.race([
              test.$queryRawUnsafe('SELECT 1'),
              new Promise((_, rej) => setTimeout(() => rej(new Error('连接超时（45秒）')), 45000)),
            ]);
            lastErr = null; break;
          } catch (e) {
            lastErr = e;
            if (!/too many database connections|remaining connection slots|连接超时/i.test(String(e.message || ''))) break;
          } finally { await test.$disconnect().catch(() => {}); }
        }
        if (lastErr) throw lastErr;
      } catch (e) {
        console.error('/setup 生产串连不上:', sanitizeDbError(e.message, u));
        return res.status(400).json({ error: '账本连不上：' + sanitizeDbError(e.message, u) + '。检查连接串是否复制完整（postgres://…?sslmode=require），再保存一次。' });
      }
      cfg.databaseUrl = u;
      // 手填非 Aiven 生产串=人工改生产，清转生产标志和旧回滚串，免得回滚按钮覆盖新串
      if (dbProviderOf(u) === 'aiven') cfg.allowAivenProduction = true;
      else { delete cfg.allowAivenProduction; delete cfg.prevDatabaseUrlEnc; }
    }
    if (b.botToken) {
      const t = String(b.botToken).trim();
      const me = await fetch(`https://api.telegram.org/bot${t}/getMe`).then(r => r.json()).catch(() => null);
      if (!me?.ok) return res.status(400).json({ error: 'BOT_TOKEN 验证失败，检查是否复制完整' });
      cfg.botToken = t; BOT_TOKEN = t;
      cfg.botUsername = me.result.username; BOT_USERNAME = me.result.username;
    }
    let bot2Msg = '';
    if (b.botToken2) {
      const t2 = String(b.botToken2).trim();
      if (t2.toLowerCase() === 'clear') {
        if (BOT_TOKEN_2) await tg2('deleteWebhook', {}).catch(() => null);
        BOT_TOKEN_2 = ''; BOT2_USERNAME = ''; webhook2BoundHost = ''; webhook2Diag.info = null;
        cfg.botToken2 = ''; cfg.bot2Username = '';
        bot2Msg = '第二入口机器人已解除接入，它的 webhook 已删。';
      } else {
        const me2 = await fetch(`https://api.telegram.org/bot${t2}/getMe`).then(r => r.json()).catch(() => null);
        if (!me2?.ok) return res.status(400).json({ error: '第二机器人 BOT_TOKEN 验证失败，检查是否复制完整（@BotFather 里对应机器人的 token）' });
        const conflict = bot2Conflict(BOT_TOKEN, BOT_USERNAME, t2, me2.result.username);
        if (conflict) return res.status(400).json({ error: conflict });
        // 接入前先看它现在绑在哪：绑在别处说明可能还在别的服务上用，保存会顶掉，明确报出来
        const prevHook = await tgWith(t2, 'getWebhookInfo', {}).catch(() => null);
        let prevHost = '';
        try { prevHost = new URL(prevHook?.result?.url || '').host; } catch {}
        BOT_TOKEN_2 = t2; BOT2_USERNAME = me2.result.username;
        cfg.botToken2 = t2; cfg.bot2Username = BOT2_USERNAME;
        if (!cfg.webhookSecret2 && !process.env.WEBHOOK_SECRET_2) cfg.webhookSecret2 = crypto.randomBytes(24).toString('hex');
        WEBHOOK_SECRET_2 = process.env.WEBHOOK_SECRET_2 || cfg.webhookSecret2;
        bot2Msg = `第二入口机器人 @${BOT2_USERNAME} 已接入：私聊它发下载地址/种子即可排队，完成地址回它私聊。`
          + (prevHost && prevHost !== (cfg.publicHost || req.headers.host)
            ? `注意：它原来 webhook 绑在 ${prevHost}，现在已改绑到这里，那边以后收不到它的消息。` : '');
      }
    }
    let storageMsg = '';
    if (b.storageChatId) {
      const id = String(b.storageChatId).trim();
      if (!/^-?\d+$/.test(id)) return res.status(400).json({ error: '存档 chat id 应为数字，频道/群是负数（如 -1001234567890）' });
      if (id.startsWith('-') && BOT_TOKEN) {
        const chat = await tg('getChat', { chat_id: id }).catch(() => null);
        if (!chat?.ok) return res.status(400).json({ error: '这个频道/群 id 查不到：先把机器人加为该频道管理员，再回来填' });
        const me = await tg('getMe', {}).catch(() => null);
        const member = me?.ok ? await tg('getChatMember', { chat_id: id, user_id: me.result.id }).catch(() => null) : null;
        if (!member?.ok || !['administrator', 'creator'].includes(member.result.status))
          return res.status(400).json({ error: '机器人还不是这个频道的管理员，先在频道里把机器人加为管理员（给发消息权限）' });
        STORAGE_CHAT_TITLE = chat.result.title || ''; STORAGE_CHAT_TYPE = chat.result.type || 'channel';
      } else { STORAGE_CHAT_TITLE = ''; STORAGE_CHAT_TYPE = 'private'; OWNER_CHAT_ID = id; }
      STORAGE_CHAT_ID = id; persistChatCfg();
      storageMsg = `分片存档已切换到${storageLabel()}。`;
    }
    if (b.backupChatId) {
      const id = String(b.backupChatId).trim();
      if (!/^-\d+$/.test(id)) return res.status(400).json({ error: '备份频道 chat id 应为负数（如 -1001234567890）' });
      if (id === String(STORAGE_CHAT_ID)) return res.status(400).json({ error: '备份频道不能和主存档频道是同一个，要建另一个频道' });
      if (!BOT_TOKEN) return res.status(400).json({ error: '先配置机器人，再填备份频道' });
      const chat = await tg('getChat', { chat_id: id }).catch(() => null);
      if (!chat?.ok) return res.status(400).json({ error: '这个备份频道 id 查不到：先把机器人加为该频道管理员，再回来填' });
      const me = await tg('getMe', {}).catch(() => null);
      const member = me?.ok ? await tg('getChatMember', { chat_id: id, user_id: me.result.id }).catch(() => null) : null;
      if (!member?.ok || !['administrator', 'creator'].includes(member.result.status))
        return res.status(400).json({ error: '机器人还不是备份频道的管理员，先在频道里把机器人加为管理员（给发消息权限）' });
      BACKUP_CHAT_ID = id; BACKUP_CHAT_TITLE = chat.result.title || ''; BACKUP_CHAT_TYPE = chat.result.type || 'channel';
      persistChatCfg();
      storageMsg += `双频道备份已接通${backupLabel()}，旧分片后台自动镜像。`;
      setTimeout(() => backfillMirror('setup').catch(() => {}), 3000);
    }
    if (b.addressChatId) {
      const id = String(b.addressChatId).trim();
      if (!/^-\d+$/.test(id)) return res.status(400).json({ error: '地址频道 chat id 应为负数（如 -1001234567890）' });
      if (id === String(STORAGE_CHAT_ID) || id === String(BACKUP_CHAT_ID))
        return res.status(400).json({ error: '地址频道不能和主存档/备份频道是同一个，要建另一个频道（起名带「地址」）' });
      if (!BOT_TOKEN) return res.status(400).json({ error: '先配置机器人，再填地址频道' });
      const chat = await tg('getChat', { chat_id: id }).catch(() => null);
      if (!chat?.ok) return res.status(400).json({ error: '这个地址频道 id 查不到：先把机器人加为该频道管理员，再回来填' });
      const me = await tg('getMe', {}).catch(() => null);
      const member = me?.ok ? await tg('getChatMember', { chat_id: id, user_id: me.result.id }).catch(() => null) : null;
      if (!member?.ok || !['administrator', 'creator'].includes(member.result.status))
        return res.status(400).json({ error: '机器人还不是地址频道的管理员，先在频道里把机器人加为管理员（给发消息权限）' });
      ADDRESS_CHAT_ID = id; ADDRESS_CHAT_TITLE = chat.result.title || ''; ADDRESS_CHAT_TYPE = chat.result.type || 'channel';
      persistChatCfg();
      storageMsg += `地址频道已接通${addressLabel()}，以后完成地址同步发这里（只地址不分片）。`;
      tgSend(ADDRESS_CHAT_ID, '🔗 地址频道已接通：以后下载/上传完成，播放/下载/分享地址会发到这里，只收地址、不存分片。在这里直接发下载地址（磁力/电驴/迅雷/http 直链）或种子文件，也会自动排队离线下载，完成地址回这里。').catch(() => {});
    }
    let panelMsg = '';
    const panelAct = panelLock.panelPasswordAction(b.panelPassword);
    if (panelAct.action === 'set') {
      const problem = panelLock.panelPasswordProblem(panelAct.password, ADMIN_PASSWORD_HASH);
      if (problem) return res.status(400).json({ error: problem });
      PANEL_PASSWORD_HASH = panelLock.hashPanelPassword(panelAct.password);
      cfg.panelPasswordHash = PANEL_PASSWORD_HASH;
      panelMsg = '面板第二层锁已启用：以后登录后还要输第二层密码才能进面板（本机已自动解锁，7 天内不用输；分享链接不受影响）。';
    } else if (panelAct.action === 'clear') {
      PANEL_PASSWORD_HASH = ''; cfg.panelPasswordHash = '';
      panelMsg = '面板第二层锁已清除，恢复只用管理密码登录。';
    }
    let linkMsg = '';
    if (b.linkHost) {
      const lh = normalizeLinkHost(b.linkHost);
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(lh))
        return res.status(400).json({ error: '对外域名格式不对，填如 new.example.com（不用写 https://）' });
      cfg.linkHost = lh; LINK_HOST = lh;
      if (BASE_URL && !process.env.BASE_URL) { BASE_URL = ''; delete cfg.baseUrl; }
      linkMsg = `对外域名已换成 ${lh}，分享/播放/下载地址显示已自动替换（账本短码不变）。`
        + (process.env.BASE_URL ? '注意：本机 BASE_URL 环境变量还压着旧地址，要同步改它。' : '');
    }
    if (b.movieSiteUrl) cfg.movieSiteUrl = String(b.movieSiteUrl).trim().replace(/\/+$/, '');
    if (b.movieRefreshKey) cfg.movieRefreshKey = String(b.movieRefreshKey).trim();
    if (b.cfHttpKey) cfg.cfHttpKey = String(b.cfHttpKey).trim();
    if (!cfg.webhookSecret && !process.env.WEBHOOK_SECRET) cfg.webhookSecret = crypto.randomBytes(24).toString('hex');
    WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || cfg.webhookSecret || '';
    // 本机域名先记住：这次 BOT_TOKEN 可能还没从 Prisma 恢复绑不了，重启恢复后靠它自动绑
    if (req.headers.host && req.headers.host.endsWith('.unikraft.app')) cfg.publicHost = req.headers.host;
    saveCfg();
    // 自动绑 webhook 到主控域名 LINK_HOST（yss），用当前 secret
    let hookMsg = '';
    if (BOT_TOKEN && webhookTargetHost()) {
      const j = await bindWebhook(webhookTargetHost());
      hookMsg = j?.ok ? 'webhook 已绑定。' : 'webhook 绑定失败：' + (j?.description || '');
    }
    if (BOT_TOKEN_2 && webhookTargetHost()) {
      const j2 = await bindWebhook2(webhookTargetHost());
      hookMsg += j2?.ok ? '第二机器人 webhook 已绑定。' : '第二机器人 webhook 绑定失败：' + (j2?.description || '');
    }
    hookMsg += bot2Msg + panelMsg + linkMsg + adminPwMsg;
    setAuthCookie(req, res); setUnlockCookie(req, res); // 刚设第二层别把自己锁在外面，本机直接解锁
    res.json({ ok: true, msg: `已保存，正在重启生效（约半分钟）。${storageMsg}${hookMsg}重启后刷新首页，配置状态应全绿。` });
    scheduleSetupRestart();
  } catch (e) { res.status(500).json({ error: e.message }); }
});



// ---------- 账本备份：手动备份 / 下载 / 恢复（管理密码或已登录） ----------
const backupAdminOk = req => (isAuthed(req) && isUnlockedReq(req)) || passwordOk(req.body?.adminPassword);
// ---------- Aiven 影子转生产 / 切回 Supabase（2026-12-21 Supabase egress 超额） ----------
// 只用已保存的影子串，用户不手填长串；影子校验通过且计数与生产一致才切，
// 旧生产串加密保留可一键回滚。切后影子与生产同库，shadow 同步/回放自动停。
async function productionCounts() {
  const counts = {};
  for (const t of ledgerBackup.TABLES) {
    const rows = await prisma.$queryRawUnsafe('SELECT count(*)::int AS n FROM "' + t + '"').catch(() => [{ n: 0 }]);
    counts[t] = Number(rows?.[0]?.n ?? 0);
  }
  return counts;
}
function aivenProductionUrl(raw) {
  const u = new URL(normalizeDatabaseUrl(raw));
  u.searchParams.set('connection_limit', String(DB_POOL_LIMIT));
  if (!u.searchParams.has('pool_timeout')) u.searchParams.set('pool_timeout', '10');
  if (!u.searchParams.has('sslmode')) u.searchParams.set('sslmode', 'require');
  return u.toString();
}
async function promoteShadowToProduction(slotId) {
  if (!prisma) throw new Error('生产账本未连接，不能切换');
  const curUrl = process.env.DATABASE_URL || cfg.databaseUrl || '';
  const shAll = shadowLedger.health();
  const sh = (shAll.slots || []).find(x => x.id === (slotId || 'slot1')) || shAll;
  if (sh.sameAsProduction) throw new Error('本槽就是当前生产库，不用切');
  if (sh.state !== 'verified' || !sh.verifyOk)
    throw new Error('影子账本还没校验通过（当前状态 ' + sh.state + '），先点「导入/同步快照并校验」通过后再切');
  const shadowUrl = shadowLedger.promotionUrl(slotId);
  if (!shadowUrl || dbProviderOf(shadowUrl) !== 'aiven')
    throw new Error('没找到已保存的 Aiven 影子连接串，先在影子卡保存并同步校验');
  const diff = countsDiff(sh.counts, await productionCounts());
  if (diff.length)
    throw new Error('影子计数与生产不一致，已拒绝切换：'
      + diff.map(d => d.table + ' 影子' + d.shadow + '/生产' + d.production).join('，')
      + '。先点账本备份「立即备份一份」，再「导入/同步快照并校验」，然后立刻切。');
  if (curUrl) cfg.prevDatabaseUrlEnc = encryptLedgerUrl(curUrl, ADMIN_KEY());
  cfg.databaseUrl = aivenProductionUrl(shadowUrl);
  cfg.allowAivenProduction = true;
  cfg.ledgerPromotedAt = new Date().toISOString();
  saveCfg();
  return '已切 Aiven 为生产账本，正在重启生效（约半分钟）。重启后刷新看生产账本=aiven；各下载线和影视站还要逐个换同一条 Aiven 连接串，否则分叉。Supabase 旧串已加密保留，可在本卡一键切回。';
}
async function rollbackToPrevProduction() {
  if (!cfg.prevDatabaseUrlEnc) throw new Error('没有保留的旧生产连接串，不能一键切回');
  let prev = '';
  try { prev = decryptLedgerUrl(cfg.prevDatabaseUrlEnc, ADMIN_KEY()); }
  catch { throw new Error('旧生产连接串解不开（管理密码可能变过），不能一键切回'); }
  if (!prev) throw new Error('保留的旧串为空，已拒绝切回');
  cfg.databaseUrl = normalizeDatabaseUrl(prev);
  delete cfg.allowAivenProduction;
  delete cfg.prevDatabaseUrlEnc;
  cfg.ledgerRolledBackAt = new Date().toISOString();
  saveCfg();
  return '已切回 Supabase，正在重启生效（约半分钟）。注意：Aiven 当生产期间的新数据不会自动回 Supabase；各下载线和影视站也要逐个换回 Supabase，否则分叉。';
}
app.post('/api/shadow-ledger', async (req, res) => {
  try {
    if (!backupAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再操作）' });
    if (PASSIVE) return res.status(400).json({ error: '影子账本只在主控跑' });
    const action = String(req.body?.action || '');
    if (action === 'promote' || action === 'rollback') {
      // 切换生产账本比普通影子操作严：必须显式填管理密码，已登录也不能免
      if (!passwordOk(req.body?.adminPassword))
        return res.status(401).json({ error: '切换账本需要填管理密码（在本卡管理密码格填，或弹窗输入）' });
      const msg = action === 'promote' ? await promoteShadowToProduction(req.body?.slot) : await rollbackToPrevProduction();
      res.json({ ok: true, msg, shadow: shadowLedger.health() });
      scheduleSetupRestart();
      return;
    }
    let shadow; const slot = String(req.body?.slot || 'slot1');
    if (action === 'save') {
      const v = String(req.body?.shadowDatabaseUrl || '').trim();
      if (!v) return res.status(400).json({ error: '先填本槽连接串，或展开自动填入用 Aiven API' });
      shadow = v.toLowerCase() === 'clear' ? await shadowLedger.clear(slot)
        : await shadowLedger.save(v, slot, { accountHint: req.body?.accountHint });
    } else if (action === 'aiven-fetch') shadow = await shadowLedger.saveFromAiven({ slotId: slot,
        project: req.body?.project, service: req.body?.service, token: req.body?.aivenToken, accountHint: req.body?.accountHint });
    else if (action === 'import') shadow = shadowLedger.startImport(slot);
    else if (action === 'rotate') { shadowLedger.rotateOnce().catch(() => {}); shadow = shadowLedger.health(); }
    else if (action === 'rotate-group') {
      const group = String(req.body?.group || '').toUpperCase();
      const slots = group === 'A' ? ['slot1', 'slot2', 'slot3', 'slot4']
        : group === 'B' ? ['slot5', 'slot6', 'slot7', 'slot8'] : [];
      if (!slots.length) return res.status(400).json({ error: '组不对' });
      const others = shadowLedger.health().slots
        .filter((s) => !slots.includes(s.id) && (s.state === 'verified' || s.state === 'connected'));
      if (others.length < 1)
        return res.status(400).json({ error: '另一组没有校验通过的完整备份，拒绝轮换' });
      (async () => { for (const s of slots) { try { await shadowLedger.importSnapshot(s); } catch {} } })();
      return res.json({ ok: true, msg: '一键轮换' + group + '组已启动：另一组留完整备份，逐个清旧纳新', shadow: shadowLedger.health() });
    }
    else if (action === 'integrate') {
      if (integrateState.running) return res.json({ ok: true, msg: '一键整合正在跑，等它跑完', shadow: shadowLedger.health(), integrate: integrateState });
      consolidateLedgers().catch(() => {});
      return res.json({ ok: true, msg: '一键整合已启动：先整套备份，再逐个影子同步校验', shadow: shadowLedger.health(), integrate: integrateState });
    }
    else if (action === 'status') shadow = shadowLedger.health();
    else if (action === 'check') shadow = await shadowLedger.replayCheck(slot);
    else return res.status(400).json({ error: '动作不对' });
    // 影子保存必须同步落账本再报成功：只靠5秒防抖+重试时重启会丢（2026-12-25 填好5槽重启没了）
    let configPersisted = null;
    if (action === 'save' || action === 'aiven-fetch') {
      try { await backupConfigToDb(); configPersisted = true; }
      catch (e) { configPersisted = false; console.error('影子配置同步落账本失败，将重试:', e.message); scheduleConfigBackup(); }
    }
    res.json({ ok: true, shadow, integrate: integrateState, configPersisted });
  } catch (e) { res.status(400).json({ error: sanitizeDbError(e.message, req.body?.shadowDatabaseUrl) }); }
});
app.post('/api/backup-now', async (req, res) => {
  try {
    if (!backupAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再备份）' });
    const r = await runLedgerBackup('manual');
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) { console.error('backup-now error:', e); res.status(500).json({ error: String((e && e.message) || e || '备份失败，未知错误') }); }
});
app.post('/api/mirror-backfill', async (req, res) => {
  if (!backupAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再操作）' });
  if (mirrorState.running) return res.json({ ok: true, running: true, mirror: mirrorState });
  backfillMirror('manual').catch(() => {});
  res.json({ ok: true, running: true, msg: '分片镜像回填已启动，后台逐片补，稍后刷新看结果' });
});
app.post('/api/backup-download', async (req, res) => {
  if (!backupAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再下载）' });
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.tgfsbak')).sort().reverse();
    if (!files.length) return res.status(404).json({ error: '还没有备份，先点「立即备份一份」' });
    res.setHeader('Content-Disposition', 'attachment; filename=' + files[0]);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(fs.readFileSync(path.join(BACKUP_DIR, files[0])));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
const uploadBackup = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 * 1024 } });
// 恢复共用：上传文件 / 服务器本地备份都走这里。只补缺失、不覆盖；
// 流量按日合并补回（旧主控备份灌新主控累加、重复恢复不重复计，见 traffic.mergeSnapshot）。
async function restoreLedgerFromBuffer(buf, sourceName, passwordInput) {
  // 新备份 v2 用哈希材料或管理密码都能解；旧备份 v1 必须填管理密码（明文已不存）
  const plain = ledgerBackup.decryptBackup(buf, passwordInput || ADMIN_KEY());
  const data = JSON.parse(plain.toString());
  await ensureTables(); // 新库先建表再灌记录
  const result = await ledgerBackup.importLedger(prisma, data);
  const sum = Object.entries(result).map(([t, r]) =>
    `${t} 补回 ${r.inserted}/${r.total}${r.missingTable ? '（表不存在已跳过）' : ''}${r.failed ? `（${r.failed} 行失败：${(r.errors || []).join('；')}）` : ''}`).join(' · ');
  let trafficMsg = '';
  if (data.traffic) {
    const m = traffic.mergeSnapshot(data.traffic, data.createdAt || sourceName || '');
    if (m.days) trafficMsg = `流量已合并补回 ${m.days} 天（新增下载 ${(m.addedRx / 1e9).toFixed(2)}GB / 上传 ${(m.addedTx / 1e9).toFixed(2)}GB）。`;
  }
  // 配置只在当前没配置机器人时才恢复，避免覆盖正在用的配置
  let cfgMsg = '';
  if (data.config && !BOT_TOKEN) {
    const saved = { ...data.config }; delete saved.publicHost; delete saved.baseUrl; delete saved.linkHost;
    if (saved.adminPassword && !saved.adminPasswordHash)
      saved.adminPasswordHash = panelLock.hashAdminPassword(String(saved.adminPassword)); // 旧备份明文当场转哈希
    delete saved.adminPassword;
    Object.assign(cfg, saved);
    if (panelLock.isAdminHash(cfg.adminPasswordHash)) ADMIN_PASSWORD_HASH = cfg.adminPasswordHash;
    BOT_TOKEN = saved.botToken || BOT_TOKEN;
    BOT_USERNAME = saved.botUsername || BOT_USERNAME;
    if (saved.botToken2 && saved.botToken2 !== BOT_TOKEN) BOT_TOKEN_2 = saved.botToken2;
    STORAGE_CHAT_ID = saved.storageChatId || STORAGE_CHAT_ID;
    BACKUP_CHAT_ID = saved.backupChatId || BACKUP_CHAT_ID;
    ADDRESS_CHAT_ID = saved.addressChatId || ADDRESS_CHAT_ID;
    OWNER_CHAT_ID = saved.ownerChatId || OWNER_CHAT_ID;
    try { saveCfg(); } catch {}
    cfgMsg = '机器人配置也已恢复，重启后生效。';
  }
  return { ok: true, result, msg: `账本恢复完成（备份于 ${data.createdAt || '未知时间'}${sourceName ? '，' + sourceName : ''}）：${sum}。${trafficMsg}${cfgMsg}刷新首页看记录回来没。` };
}
app.post('/api/backup-restore', uploadBackup.single('file'), async (req, res) => {
  try {
    if (!backupAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再恢复）' });
    if (!prisma) return res.status(400).json({ error: 'Prisma 还没连上：先把新库直连串填到上面保存建表，再来恢复' });
    if (!req.file) return res.status(400).json({ error: '先选择备份文件，或点「从服务器本地备份恢复」不用上传' });
    res.json(await restoreLedgerFromBuffer(req.file.buffer, '上传文件', req.body?.adminPassword));
  } catch (e) { console.error('backup-restore error:', e); res.status(400).json({ error: String((e && e.message) || e || '恢复失败，未知错误') }); }
});
// 从服务器本地备份恢复：备份本就存持久卷，不用下载再上传（IDX 接管点不到本地文件时用这个）。
// 可选 file=文件名（只认备份目录里的 .tgfsbak），不填用最新一份。
app.post('/api/backup-restore-local', async (req, res) => {
  try {
    if (!backupAdminOk(req)) return res.status(401).json({ error: '管理密码不对（或先登录首页再恢复）' });
    if (!prisma) return res.status(400).json({ error: 'Prisma 还没连上：先把新库直连串填到上面保存建表，再来恢复' });
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.tgfsbak')).sort().reverse();
    if (!files.length) return res.status(404).json({ error: '服务器本地还没有备份，先点「立即备份一份」，或上传频道里的备份文件恢复' });
    const want = path.basename(String(req.body?.file || ''));
    const name = want ? files.find(f => f === want) : files[0];
    if (!name) return res.status(404).json({ error: '本地没有这份备份：' + want });
    res.json(await restoreLedgerFromBuffer(fs.readFileSync(path.join(BACKUP_DIR, name)), '本地备份 ' + name, req.body?.adminPassword));
  } catch (e) { console.error('backup-restore-local error:', e); res.status(400).json({ error: String((e && e.message) || e || '恢复失败，未知错误') }); }
});

// ---------- 第二入口机器人 webhook（如 @xlooop_bot） ----------
// 只接私聊发地址/种子排队下载，完成/失败回它私聊（chatId 带 bot2: 前缀路由）。
// 不接频道/群、不碰存档角色：分片存档/双频道/地址频道只归主机器人管。
app.post('/webhook2', async (req, res) => {
  const unauthorized = !!(WEBHOOK_SECRET_2 && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET_2);
  recordUpdate(req.body, unauthorized, 'bot2');
  if (unauthorized) return res.status(401).send('unauthorized');
  res.send('ok');
  const msg = req.body?.message;
  if (!msg || !BOT_TOKEN_2) return;
  const chatId = msg.chat.id, text = (msg.text || '').trim();
  if (msg.chat.type === 'private' && String(BOT2_OWNER_CHAT_ID) !== String(chatId)) {
    BOT2_OWNER_CHAT_ID = chatId; cfg.bot2OwnerChatId = chatId;
    try { saveCfg(); } catch {}
    backupConfigToDb().catch(() => {});
  }
  const send2 = (t, replyTo) => tgSend(bot2ChatId(chatId), t, replyTo);
  try {
    const action = decideBot2Action(msg);
    if (action === 'start') {
      return void send2(`⚡ 极速影音中心（第二入口 @${BOT2_USERNAME || 'bot2'}）\n直接把 ed2k/磁力/迅雷/http/视频网站播放页地址发给我（YouTube/TikTok/Instagram/X/B站等，只公开无DRM），我离线下载好在这里回你播放/下载地址。\n也可以发 .torrent 种子文件。\n/offline 看离线任务\n文件/图片请发主机器人${BOT_USERNAME ? ' @' + BOT_USERNAME : ''}或用网页上传：${baseUrl(req)}`, msg.message_id);
    }
    if (action === 'offline') {
      const tasks = await offline.listTasks().catch(() => []);
      const st = { downloading: '⬇️ 下载中', queued: '⏳ 排队中', uploading: '📤 转存中', done: '✅ 完成', failed: '❌ 失败', cancelled: '🚫 已取消', paused: '⏸️ 已暂停' };
      return void send2(tasks.length ? tasks.slice(0, 10).map(t =>
        `${(t.workerId||t.assignedWorker)==='sin'?'新加坡第二线':(t.workerId||t.assignedWorker)==='vps-us'?'美国VPS第三线':(t.workerId||t.assignedWorker)==='idx-tw'?'idx路线-tw':(t.workerId||t.assignedWorker)==='idx-fr'?'idx路线-fr':(t.workerId||t.assignedWorker)==='vela-hk'?'香港线':(t.workerId||t.assignedWorker)==='cf-http'?'cf-http线':(t.workerId||t.assignedWorker)==='vps-film'?'🎬 影视VPS线':(t.workerId||t.assignedWorker)==='uk-test'?'旧金山线':(t.workerId||t.assignedWorker)==='idx'?'IDX试用线':'华盛顿原线'} · ${t.name}\n${st[t.status] || t.status}${t.progress > 0 ? ` · 已下 ${Math.round(t.progress)}%` : ''}${t.shareCode ? '\n▶️ 播放地址：' + playUrl(t.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(t.shareCode, req) + '\n🔗 分享页：' + shareUrl(t.shareCode, req) : ''}`).join('\n\n')
        : '还没有离线任务，把 ed2k/磁力/迅雷/http 地址发给我即可。', msg.message_id);
    }
    if (action === 'link') {
      const batch = await submitBatch(text, req, bot2ChatId(chatId));
      if (batch.total !== 1) return void send2(batchSummaryText(batch, '下好我回你下载地址。/offline 看进度。'), msg.message_id);
      const { task, duplicate, retried, alreadyDone, error, skippedOwn } = batch.results[0];
      if (skippedOwn) return void send2('⏭️ 这是自家播放/下载地址，不重复下载。', msg.message_id);
      if (error) return void send2('❌ ' + error, msg.message_id);
      return void send2(alreadyDone
        ? `✅ 这个地址已经下载完成了，不重复下载：${task.name}${task.shareCode ? '\n▶️ 播放地址：' + playUrl(task.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(task.shareCode, req) + '\n🔗 分享页：' + shareUrl(task.shareCode, req) : ''}`
        : duplicate ? `⏳ 这个已经在离线下载了：${task.name}，下好我回你下载地址。`
        : retried ? `⚡ 之前失败的任务已重新开始：${task.name}，已下部分续传。/offline 看进度。`
        : task.status === 'queued' ? `⏳ 已排队：${task.name}，前面任务完成自动开始（最多2个同时下载）。/offline 看进度。`
        : `⚡ 开始离线下载：${task.name}${task.size ? '（' + fmtSize(task.size) + '）' : ''}\n下好后自动转存，我在这里回你下载地址。/offline 看进度。`, msg.message_id);
    }
    if (action === 'torrent') {
      // 种子文件 file_id 属于第二机器人，必须用它的 token 取回
      const gf = await tg2('getFile', { file_id: msg.document.file_id }).catch(() => null);
      if (!gf?.ok || !gf.result.file_path) throw new Error('种子文件取回失败');
      const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN_2}/${gf.result.file_path}`);
      if (!r.ok) throw new Error('种子文件取回失败');
      const buf = Buffer.from(await r.arrayBuffer());
      const { task, duplicate, alreadyDone } = await offline.createTorrentTask(buf, msg.document.file_name, req, bot2ChatId(chatId));
      return void send2(alreadyDone
        ? `✅ 这个种子已经下载完成了，不重复下载：${task.name}${task.shareCode ? '\n▶️ 播放地址：' + playUrl(task.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(task.shareCode, req) + '\n🔗 分享页：' + shareUrl(task.shareCode, req) : ''}`
        : duplicate ? `⏳ 这个种子已经在离线下载了：${task.name}，下好我回你下载地址。`
        : task.status === 'queued' ? `⏳ 种子已排队：${task.name}，前面任务完成自动开始（最多2个同时下载）。/offline 看进度。`
        : `⚡ 开始离线下载种子：${task.name}${task.size ? '（' + fmtSize(task.size) + '）' : ''}\n下好后我在这里回你下载地址。/offline 看进度。`, msg.message_id);
    }
    if (action === 'file-guide') {
      return void send2(`文件/图片请发主机器人${BOT_USERNAME ? ' @' + BOT_USERNAME : ''}，或用网页分片上传：${baseUrl(req)}\n我这里只收下载地址（磁力/电驴/迅雷/http）和 .torrent 种子。`, msg.message_id);
    }
  } catch (e) {
    console.error('webhook2 error:', e);
    send2('❌ ' + sanitizeDbError(e.message, process.env.DATABASE_URL), msg.message_id).catch(() => {});
  }
});

// ---------- Telegram webhook ----------
app.post('/webhook', async (req, res) => {
  // 先记诊断再验 secret：secret 不对被 401 吞掉时 health 里也能看见，不会误判成帖子没到
  const unauthorized = !!(WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET);
  recordUpdate(req.body, unauthorized);
  if (unauthorized) return res.status(401).send('unauthorized');
  res.send('ok'); // 先回 200，避免电报重试
  try {
    // 机器人被加为频道管理员：第一个频道当主存档，第二个自动当备份频道
    // （旧逻辑新频道会抢占主存档，加第二频道反而顶掉主频道，必须按角色分）
    const mcm = req.body?.my_chat_member;
    if (mcm?.chat && ['channel', 'supergroup', 'group'].includes(mcm.chat.type)) {
      const status = mcm.new_chat_member?.status;
      const canPost = mcm.new_chat_member?.can_post_messages !== false;
      if (!OWNER_CHAT_ID && mcm.from?.id) OWNER_CHAT_ID = String(mcm.from.id);
      if (['administrator', 'creator'].includes(status) && canPost) {
        const role = decideChannelRole(
          { primaryId: STORAGE_CHAT_ID, primaryKind: storageKind(), backupId: BACKUP_CHAT_ID, addressId: ADDRESS_CHAT_ID },
          mcm.chat.id, mcm.chat.title);
        if (role === 'primary') {
          STORAGE_CHAT_TITLE = mcm.chat.title || STORAGE_CHAT_TITLE; STORAGE_CHAT_TYPE = mcm.chat.type;
          persistChatCfg();
        } else if (role === 'backup') {
          BACKUP_CHAT_TITLE = mcm.chat.title || BACKUP_CHAT_TITLE; BACKUP_CHAT_TYPE = mcm.chat.type;
          persistChatCfg();
        } else if (role === 'address') {
          ADDRESS_CHAT_TITLE = mcm.chat.title || ADDRESS_CHAT_TITLE; ADDRESS_CHAT_TYPE = mcm.chat.type;
          persistChatCfg();
        } else if (role === 'new-address') {
          ADDRESS_CHAT_ID = String(mcm.chat.id);
          ADDRESS_CHAT_TITLE = mcm.chat.title || ''; ADDRESS_CHAT_TYPE = mcm.chat.type;
          persistChatCfg();
          // 往地址频道发一条接通证明（也验证发布权限真的给了），私聊再报一次
          await tgSend(ADDRESS_CHAT_ID, '🔗 地址频道已接通：以后下载/上传完成，播放/下载/分享地址会发到这里，只收地址、不存分片。在这里直接发下载地址（磁力/电驴/迅雷/http 直链）或种子文件，也会自动排队离线下载，完成地址回这里。');
          if (notifyChatId() && String(notifyChatId()) !== String(ADDRESS_CHAT_ID))
            await tgSend(notifyChatId(), `🔗 地址频道已接通：${addressLabel()}。\n以后离线下载/网页上传/直发文件完成，地址除了发这里私聊，还会同步一份到地址频道（只地址不分片）。主频道和备份频道不受影响。`);
        } else if (role === 'new-primary') {
          STORAGE_CHAT_ID = String(mcm.chat.id);
          STORAGE_CHAT_TITLE = mcm.chat.title || ''; STORAGE_CHAT_TYPE = mcm.chat.type;
          persistChatCfg();
          if (notifyChatId())
            await tgSend(notifyChatId(), `✅ 分片存档已切换到频道《${STORAGE_CHAT_TITLE || '未命名'}》。\n以后分片只进频道，不再刷这里；这里只收到完整版的播放/下载链接。旧文件不受影响。\n想防频道被封，再建一个私密频道把我加为管理员，我会自动接为第二备份频道。`);
        } else if (role === 'new-backup') {
          BACKUP_CHAT_ID = String(mcm.chat.id);
          BACKUP_CHAT_TITLE = mcm.chat.title || ''; BACKUP_CHAT_TYPE = mcm.chat.type;
          persistChatCfg();
          if (notifyChatId())
            await tgSend(notifyChatId(), `🪞 双频道备份已接通：${backupLabel()}。\n以后每片分片主频道和备份频道各存一份，任一频道被封/删，另一个自动顶上继续播/下。旧分片正在后台自动镜像过去，补齐了我再告诉你。\n两个频道都别删、别清消息、自动删除保持关闭。`);
          setTimeout(() => backfillMirror('new-backup').catch(() => {}), 3000);
        } else if (notifyChatId()) {
          await tgSend(notifyChatId(), `ℹ️ 新频道《${mcm.chat.title || '未命名'}》没有接入，不会抢占现有存档（主：${storageLabel()}；${backupLabel()}；${addressLabel()}）。想接地址频道：频道名要带「地址」（如 ℡xlkkcccc机器人-地址），改名后把机器人移出再重新加为管理员即可。`);
        }
      } else if (['administrator', 'creator'].includes(status) && !canPost) {
        // 是管理员但没给发消息/发布权限：以前静默忽略，用户只看到没反应
        if (notifyChatId()) await tgSend(notifyChatId(),
          `⚠️ 频道《${mcm.chat.title || '未命名'}》把机器人加为管理员了，但没给「发消息/发布」权限，接不通。请在频道管理员设置里给机器人打开发布权限，改完把机器人移出再重新加为管理员。`);
      } else if (['member', 'restricted'].includes(status) && isAddressTitle(mcm.chat.title)) {
        if (notifyChatId()) await tgSend(notifyChatId(),
          `⚠️ 地址频道《${mcm.chat.title || '未命名'}》只把机器人加成了普通成员，接不通。请把机器人设为管理员并给「发消息/发布」权限。`);
      } else if (['left', 'kicked'].includes(status)) {
        const action = removalAction({ primaryId: STORAGE_CHAT_ID, backupId: BACKUP_CHAT_ID, addressId: ADDRESS_CHAT_ID }, mcm.chat.id);
        if (action === 'promote-backup') {
          STORAGE_CHAT_ID = BACKUP_CHAT_ID; STORAGE_CHAT_TITLE = BACKUP_CHAT_TITLE; STORAGE_CHAT_TYPE = BACKUP_CHAT_TYPE || 'channel';
          BACKUP_CHAT_ID = ''; BACKUP_CHAT_TITLE = ''; BACKUP_CHAT_TYPE = '';
          persistChatCfg();
          if (notifyChatId())
            await tgSend(notifyChatId(), `⚠️ 机器人已不在主存档频道里，已自动切换到${storageLabel()}继续存分片，旧文件靠备份分片照样能播/下。\n现在只剩一个频道了：尽快再建一个私密频道把我加为管理员，补回双频道备份。`);
        } else if (action === 'clear-backup') {
          BACKUP_CHAT_ID = ''; BACKUP_CHAT_TITLE = ''; BACKUP_CHAT_TYPE = '';
          persistChatCfg();
          if (notifyChatId())
            await tgSend(notifyChatId(), '⚠️ 机器人已不在备份频道里，双频道备份暂停，主频道照常存分片。再建一个私密频道把我加为管理员即可恢复双写，缺的镜像后台会自动补齐。');
        } else if (action === 'clear-address') {
          ADDRESS_CHAT_ID = ''; ADDRESS_CHAT_TITLE = ''; ADDRESS_CHAT_TYPE = '';
          persistChatCfg();
          if (notifyChatId())
            await tgSend(notifyChatId(), '⚠️ 机器人已不在地址频道里，地址同步暂停，完成地址照常发私聊。把机器人重新加为地址频道管理员（频道名带「地址」）即可恢复。');
        } else if (action === 'clear-primary') {
          STORAGE_CHAT_ID = OWNER_CHAT_ID || ''; STORAGE_CHAT_TITLE = ''; STORAGE_CHAT_TYPE = STORAGE_CHAT_ID ? 'private' : '';
          persistChatCfg();
          if (notifyChatId())
            await tgSend(notifyChatId(), '⚠️ 机器人已不在存档频道里，分片暂时改回存私聊。把机器人重新加为频道管理员即可自动切回。');
        }
      }
      return;
    }
    const msg = req.body?.message || req.body?.channel_post || req.body?.edited_channel_post;
    if (!msg) return;
    const isChannelPost = !!(req.body?.channel_post || req.body?.edited_channel_post);
    // 地址频道自动认领：频道在地址功能上线前就加好了机器人时，接通事件
    // 已被旧版吞掉。地址位空着时，未知频道（非主/非备份）发帖进来
    // （能收到 channel_post 说明机器人已是管理员），频道名带地址或帖子
    // 是下载地址/种子，就认领为地址频道并接着处理这条帖子。
    if (isChannelPost && !addressChannel()) {
      const adoptLink = queueLinksFromText(msg.text || msg.caption || '', ownHosts()).links[0];
      const adoptFile = extractFile(msg);
      const hasQueue = !!adoptLink || !!(adoptFile && /\.torrent$/i.test(adoptFile.fileName));
      if (shouldAdoptAddressChannel(
        { primaryId: STORAGE_CHAT_ID, backupId: BACKUP_CHAT_ID, addressId: ADDRESS_CHAT_ID },
        msg.chat.id, msg.chat.title, hasQueue)) {
        ADDRESS_CHAT_ID = String(msg.chat.id);
        ADDRESS_CHAT_TITLE = msg.chat.title || ''; ADDRESS_CHAT_TYPE = msg.chat.type;
        persistChatCfg();
        await tgSend(ADDRESS_CHAT_ID, '🔗 地址频道已接通：以后下载/上传完成，播放/下载/分享地址会发到这里，只收地址、不存分片。在这里直接发下载地址（磁力/电驴/迅雷/http 直链）或种子文件，也会自动排队离线下载，完成地址回这里。');
        if (notifyChatId() && String(notifyChatId()) !== String(ADDRESS_CHAT_ID))
          await tgSend(notifyChatId(), `🔗 地址频道已接通：${addressLabel()}。\n完成地址除了发这里私聊，还会同步一份到地址频道（只地址不分片）。主频道和备份频道不受影响。`);
      }
    }
    // 地址频道也能发地址排队下载：在频道里发下载地址/种子文件，自动进离线队列，
    // 完成地址回地址频道（同时照常发私聊）。机器人自己发的完成消息不算指令，防循环。
    if (isChannelPost && addressChannel() && String(msg.chat.id) === String(ADDRESS_CHAT_ID)) {
      const queueLinks = queueLinksFromText(msg.text || msg.caption || '', ownHosts());
      const chanFile = extractFile(msg);
      try {
        if (queueLinks.links.length) {
          const batch = await submitBatch(msg.text || msg.caption || '', req, null);
          if (batch.total !== 1) {
            await tgSend(ADDRESS_CHAT_ID, batchSummaryText(batch, '下好地址回这里。'), msg.message_id);
          } else {
          const { task, duplicate, retried, alreadyDone, error } = batch.results[0];
          if (error) throw new Error(error);
          await tgSend(ADDRESS_CHAT_ID, alreadyDone
            ? `✅ 这个地址已经下载完成了，不重复下载：${task.name}${task.shareCode ? '\n▶️ 播放地址：' + playUrl(task.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(task.shareCode, req) + '\n🔗 分享页：' + shareUrl(task.shareCode, req) : ''}`
            : duplicate ? `⏳ 这个已经在离线下载了：${task.name}，下好地址回这里。`
            : retried ? `⚡ 之前失败的任务已重新开始：${task.name}，已下部分续传，下好地址回这里。`
            : task.status === 'queued' ? `⏳ 已排队：${task.name}，前面任务完成自动开始（最多2个同时下载），下好地址回这里。`
            : `⚡ 开始离线下载：${task.name}${task.size ? '（' + fmtSize(task.size) + '）' : ''}，下好地址回这里。`, msg.message_id);
          }
        } else if (chanFile && /\.torrent$/i.test(chanFile.fileName)) {
          const up = await fetchTelegramFile({ telegramFileId: chanFile.fileId, chatId: msg.chat.id, messageId: msg.message_id });
          if (!up) throw new Error('种子文件取回失败');
          const buf = Buffer.from(await up.arrayBuffer());
          const { task, duplicate, alreadyDone } = await offline.createTorrentTask(buf, chanFile.fileName, req, null);
          await tgSend(ADDRESS_CHAT_ID, alreadyDone
            ? `✅ 这个种子已经下载完成了，不重复下载：${task.name}${task.shareCode ? '\n▶️ 播放地址：' + playUrl(task.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(task.shareCode, req) + '\n🔗 分享页：' + shareUrl(task.shareCode, req) : ''}`
            : duplicate ? `⏳ 这个种子已经在离线下载了：${task.name}，下好地址回这里。`
            : task.status === 'queued' ? `⏳ 种子已排队：${task.name}，前面任务完成自动开始（最多2个同时下载），下好地址回这里。`
            : `⚡ 开始离线下载种子：${task.name}${task.size ? '（' + fmtSize(task.size) + '）' : ''}，下好地址回这里。`, msg.message_id);
        }
        // 其他帖子（包括机器人自己的完成/接通消息）忽略，不当新文件处理
      } catch (e) {
        await tgSend(ADDRESS_CHAT_ID, '❌ ' + e.message, msg.message_id).catch(() => {});
      }
      return;
    }
    // 存档频道里的分片帖子不要当新文件处理（防重复入库/频道刷屏）
    if (isChannelPost && [String(STORAGE_CHAT_ID), String(BACKUP_CHAT_ID), String(ADDRESS_CHAT_ID)].includes(String(msg.chat.id))) return;
    const chatId = msg.chat.id, text = (msg.text || '').trim();
    if (msg.chat.type === 'private' && (OWNER_CHAT_ID !== String(chatId) || !STORAGE_CHAT_ID)) {
      OWNER_CHAT_ID = String(chatId);
      if (!STORAGE_CHAT_ID) { STORAGE_CHAT_ID = String(chatId); STORAGE_CHAT_TYPE = 'private'; }
      persistChatCfg();
    }
    if (text.startsWith('/start') || text.startsWith('/help')) {
      return void tgSend(chatId, `⚡ 极速影音中心\n离线下载 · 高清播放 · 电视直播\n✅ 存档会话已记下，网页上传也开通了。\n🗄️ 分片存档位置：${storageLabel()}${storageKind() === 'private' ? '（建个频道把我加为管理员，分片就改存频道，这里只留完整版链接）' : dualChannel() ? `\n🪞 双频道备份：${backupLabel()}，任一频道出事另一个自动顶上` : '\n🪞 还没接第二频道：再建一个私密频道把我加为管理员，自动双写防封'}${addressChannel() ? `\n🔗 地址频道：${addressLabel()}，完成地址同步发那里` : '\n🔗 还没接地址频道：建私密频道起名带「地址」（如 ℡xlkkcccc机器人-地址）把我加为管理员，完成地址会同步一份过去（只地址不分片）'}` + '\n\n直接把文件/图片/视频发给我，我回你分享链接。\n把 ed2k/磁力/迅雷/http/视频网站播放页地址发给我（YouTube/TikTok/Instagram/X/B站等，只公开无DRM），我离线下载好回你下载地址。\n/offline 看离线任务\n/list 看我分享过的文件\n/delete <代码> 删除一条分享', msg.message_id);
    }
    if (text.startsWith('/list')) {
      const rows = await store.listByUploader(msg.from?.id ?? chatId, 20);
      return void tgSend(chatId, rows.length
        ? rows.map(r => `${r.fileName}\n▶️ 播放地址：${playUrl(r.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(r.shortCode, req)}\n🔗 分享页：${shareUrl(r.shortCode, req)}`).join('\n\n')
        : '你还没有分享过文件，发个文件给我试试。', msg.message_id);
    }
    if (text.startsWith('/delete')) {
      const code = text.split(/\s+/)[1];
      const row = code && await store.byCode(code);
      if (!row) return void tgSend(chatId, '没找到这条分享。', msg.message_id);
      if (String(row.uploaderId) !== String(msg.from?.id ?? chatId))
        return void tgSend(chatId, '只能删自己分享的。', msg.message_id);
      await store.remove(code);
      return void tgSend(chatId, `已删除 ${row.fileName}`, msg.message_id);
    }
    if (text.startsWith('/offline')) {
      const tasks = await offline.listTasks().catch(() => []);
      const st = { downloading: '⬇️ 下载中', queued: '⏳ 排队中（前面完成自动开始）', uploading: '📤 转存中', done: '✅ 完成', failed: '❌ 失败', cancelled: '🚫 已取消', paused: '⏸️ 已暂停' };
      return void tgSend(chatId, tasks.length ? tasks.slice(0, 10).map(t =>
        `${(t.workerId||t.assignedWorker)==='sin'?'新加坡第二线':(t.workerId||t.assignedWorker)==='vps-us'?'美国VPS第三线':(t.workerId||t.assignedWorker)==='idx-tw'?'idx路线-tw':(t.workerId||t.assignedWorker)==='idx-fr'?'idx路线-fr':(t.workerId||t.assignedWorker)==='vela-hk'?'香港线':(t.workerId||t.assignedWorker)==='cf-http'?'cf-http线':(t.workerId||t.assignedWorker)==='vps-film'?'🎬 影视VPS线':(t.workerId||t.assignedWorker)==='uk-test'?'旧金山线':(t.workerId||t.assignedWorker)==='idx'?'IDX试用线':'华盛顿原线'} · ${t.kind === 'video' ? videoSite.sourceOf(t.link).icon + ' ' + videoSite.sourceOf(t.link).label + ' · ' : ''}${t.name}\n${t.status === 'downloading' && !(t.progress > 0) ? '🔎 找源/获取文件信息中（还没开始下文件）' : (st[t.status] || t.status) + (t.progress > 0 ? ` · 已下 ${Math.round(t.progress)}%` : '')}${t.mode === 'stream' ? ' · 边下边转存' : ''}${t.uploadedBytes > 0 ? ` · 已转存 ${fmtSize(t.uploadedBytes)}（${t.chunkCount || 0} 片）` : ''}${t.shareCode ? '\n▶️ 播放地址：' + playUrl(t.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(t.shareCode, req) + '\n🔗 分享页：' + shareUrl(t.shareCode, req) : ''}${t.error ? '\n' + t.error : ''}`).join('\n\n')
        : '还没有离线任务，把 ed2k/磁力/迅雷/http 地址发给我即可。', msg.message_id);
    }
    if (extractDownloadLinksDetailed(text, { ownHosts: ownHosts() }).links.length
        || extractDownloadLinksDetailed(text, { ownHosts: ownHosts() }).skippedOwn.length) {
      try {
        const batch = await submitBatch(text, req, chatId);
        if (batch.total !== 1) return void tgSend(chatId, batchSummaryText(batch, '下好我回你下载地址。/offline 看进度。'), msg.message_id);
        const { task, duplicate, retried, alreadyDone, error, skippedOwn } = batch.results[0];
        if (skippedOwn) return void tgSend(chatId, '⏭️ 这是自家播放/下载地址，不重复下载。', msg.message_id);
        if (error) return void tgSend(chatId, '❌ ' + error, msg.message_id);
        return void tgSend(chatId, alreadyDone
          ? `✅ 这个地址已经下载完成了，不重复下载，已自动剔除重复排队：${task.name}${task.shareCode ? '\n▶️ 播放地址：' + playUrl(task.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(task.shareCode, req) + '\n🔗 分享页：' + shareUrl(task.shareCode, req) : ''}`
          : duplicate
          ? `⏳ 这个已经在离线下载了：${task.name}，下好我回你下载地址。`
          : retried
            ? `⚡ 之前失败的任务已重新开始：${task.name}，已下部分续传。/offline 看进度。`
            : task.status === 'queued' ? `⏳ 已排队：${task.name}，前面任务完成自动开始（最多2个同时下载）。/offline 看进度。`
            : `⚡ 开始离线下载：${task.name}${task.size ? '（' + fmtSize(task.size) + '）' : ''}\n下好后自动转存电报，我在这里回你下载地址。/offline 看进度。`, msg.message_id);
      } catch (e) {
        return void tgSend(chatId, '❌ ' + e.message, msg.message_id);
      }
    }
    const file = extractFile(msg);
    if (file && /\.torrent$/i.test(file.fileName)) {
      try {
        const up = await fetchTelegramFile({ telegramFileId: file.fileId, chatId, messageId: msg.message_id });
        if (!up) throw new Error('种子文件取回失败');
        const buf = Buffer.from(await up.arrayBuffer());
        const { task, duplicate, alreadyDone } = await offline.createTorrentTask(buf, file.fileName, req, chatId);
        return void tgSend(chatId, alreadyDone
          ? `✅ 这个种子已经下载完成了，不重复下载：${task.name}${task.shareCode ? '\n▶️ 播放地址：' + playUrl(task.shareCode, req) + '\n⬇️ 下载地址：' + downloadUrl(task.shareCode, req) + '\n🔗 分享页：' + shareUrl(task.shareCode, req) : ''}`
          : duplicate ? `⏳ 这个种子已经在离线下载了：${task.name}，下好我回你下载地址。`
          : task.status === 'queued' ? `⏳ 种子已排队：${task.name}，前面任务完成自动开始（最多2个同时下载）。/offline 看进度。` : `⚡ 开始离线下载种子：${task.name}${task.size ? '（' + fmtSize(task.size) + '）' : ''}\n下好后自动转存电报，我在这里回你下载地址。/offline 看进度。`, msg.message_id);
      } catch (e) { return void tgSend(chatId, '❌ ' + e.message, msg.message_id); }
    }
    if (!file) return;
    // 直发文件也进双频道：原消息在私聊，复制一份到主频道、再镜像到备份频道，
    // 私聊删了/机器人换了也能靠频道原消息恢复；复制失败就退回旧的私聊记录。
    let botChunks = null;
    if (storageKind() === 'channel' && String(chatId) !== String(STORAGE_CHAT_ID)) {
      try {
        const primary = await copyChunkTo(chatId, msg.message_id, STORAGE_CHAT_ID);
        const rec = { fileId: primary.fileId || file.fileId, fileUniqueId: primary.fileUniqueId || file.fileUniqueId,
          chatId: primary.chatId, messageId: primary.messageId,
          size: file.sizeBytes != null ? Number(file.sizeBytes) : 0 };
        await mirrorToBackup(rec);
        botChunks = [rec];
      } catch (e) { console.error('直发文件复制到存档频道失败，退回私聊记录:', e.message); }
    } else if (BACKUP_CHAT_ID && String(chatId) !== String(BACKUP_CHAT_ID)) {
      const rec = { fileId: file.fileId, fileUniqueId: file.fileUniqueId,
        chatId: String(chatId), messageId: msg.message_id,
        size: file.sizeBytes != null ? Number(file.sizeBytes) : 0 };
      await mirrorToBackup(rec);
      if (rec.backup) botChunks = [rec];
    }
    const row = await saveShare({
      file, chatId: botChunks ? botChunks[0].chatId : chatId,
      messageId: botChunks ? botChunks[0].messageId : msg.message_id,
      uploaderId: msg.from?.id ?? chatId, caption: msg.caption, chunks: botChunks,
    });
    const tooBig = row.sizeBytes != null && Number(row.sizeBytes) > 20 * 1024 * 1024;
    const doneText = `📥 ${row.fileName}（${fmtSize(row.sizeBytes)}）\n▶️ 播放地址：${playUrl(row.shortCode, req)}\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}${tooBig ? '\n⚠️ 超过 20MB：电报不让 bot 下载这么大的直发文件，下载地址可能打不开。大文件请用网页分片上传：' + baseUrl(req) : ''}`;
    await tgSend(chatId, doneText, msg.message_id);
    await notifyAddressChannel(doneText, chatId);
  } catch (e) {
    console.error('webhook error:', e);
    // 出错也要回话，别让用户以为机器人没反应、没给下载地址
    const chatId = (req.body?.message || req.body?.channel_post)?.chat?.id;
    if (chatId) tgSend(chatId, `❌ 处理失败：${sanitizeDbError(e.message, process.env.DATABASE_URL)}\n${prisma ? '' : '提示：Prisma 数据库还没连上，请打开 ' + baseUrl(req) + '/setup 填直连串保存后再发一次。'}`).catch(() => {});
  }
});

// 启动自动建表：不依赖启动脚本的 prisma db push，填 pooled 串也能用
async function ensureTables() {
  if (!prisma) return;
  try {
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FileShare" (
      "id" TEXT NOT NULL, "shortCode" TEXT NOT NULL, "fileName" TEXT NOT NULL,
      "mimeType" TEXT, "sizeBytes" BIGINT, "telegramFileId" TEXT NOT NULL,
      "telegramFileUniqueId" TEXT, "chatId" TEXT, "messageId" INTEGER,
      "uploaderId" TEXT, "caption" TEXT, "downloads" INTEGER NOT NULL DEFAULT 0,
      "isPublic" BOOLEAN NOT NULL DEFAULT true, "expiresAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "FileShare_pkey" PRIMARY KEY ("id"))`);
    await prisma.$executeRawUnsafe('ALTER TABLE "FileShare" ADD COLUMN IF NOT EXISTS "chunks" TEXT');
    await prisma.$executeRawUnsafe('ALTER TABLE "FileShare" ADD COLUMN IF NOT EXISTS "downloadWorker" TEXT');
    await prisma.$executeRawUnsafe('CREATE UNIQUE INDEX IF NOT EXISTS "FileShare_shortCode_key" ON "FileShare"("shortCode")');
    await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "FileShare_createdAt_idx" ON "FileShare"("createdAt")');
    await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "FileShare_uploaderId_idx" ON "FileShare"("uploaderId")');
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS offline_tasks (
      id TEXT PRIMARY KEY, link TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
      size BIGINT, hash TEXT, status TEXT NOT NULL DEFAULT 'downloading',
      progress DOUBLE PRECISION NOT NULL DEFAULT 0, error TEXT DEFAULT '',
      share_code TEXT DEFAULT '', created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    // 边下边转存状态：模式/已转存字节/片数/分片记录/多文件进度，重启按已转存偏移续传
    for (const col of ['mode TEXT DEFAULT \'\'', 'uploaded_bytes BIGINT DEFAULT 0',
      'chunk_count INTEGER DEFAULT 0', 'chunks_json TEXT DEFAULT \'\'', 'stream_state TEXT DEFAULT \'\'',
      'assigned_worker TEXT DEFAULT \'\'', 'worker_id TEXT DEFAULT \'\'', 'speed_kbs DOUBLE PRECISION DEFAULT 0',
      'lease_until TIMESTAMP(3)', 'heartbeat_at TIMESTAMP(3)', "state_small TEXT DEFAULT ''"])
      await prisma.$executeRawUnsafe(`ALTER TABLE offline_tasks ADD COLUMN IF NOT EXISTS ${col}`);
    // 旧文件回填下载线路标记：按已完成任务的 share_code 对应 worker
    await prisma.$executeRawUnsafe(`UPDATE "FileShare" f SET "downloadWorker" = COALESCE(NULLIF(t.worker_id,''), NULLIF(t.assigned_worker,''))
      FROM offline_tasks t WHERE t.share_code = f."shortCode" AND f."downloadWorker" IS NULL
      AND COALESCE(NULLIF(t.worker_id,''), NULLIF(t.assigned_worker,'')) IS NOT NULL`).catch(() => {});
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS app_workers (
      worker_id TEXT PRIMARY KEY, mode TEXT DEFAULT '', active INTEGER DEFAULT 0,
      heartbeat_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    // 2026-12-26 面板任务读取慢:状态+时间索引,列表/计数/总速度不再全表扫排序
    await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS offline_tasks_status_created_idx ON offline_tasks(status, created_at)').catch(() => {});
    await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS offline_tasks_status_updated_idx ON offline_tasks(status, updated_at)').catch(() => {});
    // 分辨率档位（720/480 转码结果分片记录），重启不丢、生成中状态可恢复排队
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS file_variants (
      id TEXT PRIMARY KEY, share_code TEXT NOT NULL, quality INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', progress DOUBLE PRECISION NOT NULL DEFAULT 0,
      size BIGINT, chunks_json TEXT DEFAULT '', error TEXT DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (share_code, quality))`);
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS tv_channels (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
      logo TEXT DEFAULT '', group_name TEXT DEFAULT '未分组',
      favorite BOOLEAN DEFAULT FALSE, sort INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW())`);
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS tv_meta (key TEXT PRIMARY KEY, value TEXT)');
    await prisma.$queryRawUnsafe('SELECT 1 FROM "FileShare" LIMIT 1');
    prismaError = '';
    console.log('Prisma 已连上，表就绪');
  } catch (e) {
    prismaError = sanitizeDbError(e.message, process.env.DATABASE_URL);
    console.error('Prisma 建表/连接失败:', prismaError);
  }
}

// 配置备份进 Prisma：实例没挂卷、config.json 丢了时，重填 DATABASE_URL 即可恢复机器人配置。
// 新面板先填了机器人、频道还没恢复时，绝不能把账本里已有的频道配置覆盖成空；
// 当前为空的频道/会话字段一律保留账本旧值（用户明确改频道时当前非空，正常覆盖）。
// 影子槽并集合并：旧主控/旧 cfg 绝不能用更少更旧的槽覆盖新填的 5 槽（2026-12-25 实证）
function mergeShadowSlots(cur, saved) {
  const byId = new Map();
  for (const x of [...(Array.isArray(saved) ? saved : []), ...(Array.isArray(cur) ? cur : [])]) {
    if (!x?.id) continue;
    const old = byId.get(x.id);
    if (!old) { byId.set(x.id, x); continue; }
    const score = v => (v.enc ? 4 : 0) + (v.accountHint ? 2 : 0)
      + (v.label && !String(v.label).includes('（旧）') ? 1 : 0);
    const t = v => Date.parse(v.lastSyncAt || '') || 0;
    if (score(x) > score(old) || (score(x) === score(old) && t(x) >= t(old))) byId.set(x.id, x);
  }
  return [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}
function mergeSavedConfigForBackup(current, saved) {
  const out = { ...(current || {}) };
  for (const k of ['storageChatId','storageChatTitle','storageChatType','backupChatId','backupChatTitle','backupChatType',
    'addressChatId','addressChatTitle','addressChatType','ownerChatId','botToken2','bot2Username','bot2OwnerChatId','webhookSecret2',
    'movieSiteUrl','movieRefreshKey','cfHttpKey'])
    if (!out[k] && saved?.[k]) out[k] = saved[k];
  if ((!Array.isArray(out.customLines) || !out.customLines.length) && Array.isArray(saved?.customLines))
    out.customLines = saved.customLines;
  // 影子槽配置此前只存 cfg 文件，无卷重启就丢、账本里没有（2026-12-25 法国主控实证影子0/6）。
  // 当前为空时保留账本旧值，绝不拿空覆盖已配置影子。
  out.shadowSlots = mergeShadowSlots(out.shadowSlots, saved?.shadowSlots);
  const s1 = out.shadowSlots.find(x => x.id === 'slot1');
  if (s1?.enc) out.shadowDatabaseUrlEnc = s1.enc;
  for (const k of ['shadowRotateLast','shadowRotateAt','ledgerIntegrateLast','ledgerBackupLastOkAt','ledgerBackupLastFile','ledgerBackupCounts','ledgerBackupChannelOk','ledgerBackupChannels'])
    if (!out[k] && saved?.[k]) out[k] = saved[k];
  return out;
}
// 恢复合并线路：账本 saved 是用户改名后的权威版，同 host 必须压过种子预置的旧名
// （2026-12-25 实证：nexaclouds线改名后无卷重启，种子 Abasthan线2 先占 host，
// saved 同 host 被去重过滤，名称回退）。已删种子 host 且 saved 没有的当前线路剔除。
function mergeCustomLines(cur, saved, deletedHosts) {
  const savedList = (Array.isArray(saved) ? saved : []).filter(l => l && l.host && !isRetiredLine(l));
  const savedHosts = new Set(savedList.map(l => String(l.host).toLowerCase()));
  const deleted = new Set((deletedHosts || []).map(h => String(h).toLowerCase()));
  const kept = (Array.isArray(cur) ? cur : []).filter(l => l && l.host && !isRetiredLine(l)
    && !savedHosts.has(String(l.host).toLowerCase())
    && !deleted.has(String(l.host).toLowerCase()));
  return [...kept, ...savedList];
}
let backupConfigInFlight = null;
async function backupConfigToDb() {
  if (PASSIVE || !prisma || !BOT_TOKEN) return; // 第二线/待命不写配置备份，防覆盖华盛顿
  if (backupConfigInFlight) return backupConfigInFlight; // 单飞，防并发写互相覆盖/堵池
  backupConfigInFlight = (async () => {
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
  // 读旧配置失败绝不能当空配置写回：账本慢/池满时读失败曾把已填影子5槽覆盖没（2026-12-25）
  const rows = await prisma.$queryRawUnsafe("SELECT value FROM app_config WHERE key='config'");
  let saved = null; try { saved = rows?.[0]?.value ? JSON.parse(rows[0].value) : null; } catch {}
  const current = { botToken: BOT_TOKEN, storageChatId: STORAGE_CHAT_ID, ownerChatId: OWNER_CHAT_ID, storageChatTitle: STORAGE_CHAT_TITLE, storageChatType: STORAGE_CHAT_TYPE,
    backupChatId: BACKUP_CHAT_ID, backupChatTitle: BACKUP_CHAT_TITLE, backupChatType: BACKUP_CHAT_TYPE,
    addressChatId: ADDRESS_CHAT_ID, addressChatTitle: ADDRESS_CHAT_TITLE, addressChatType: ADDRESS_CHAT_TYPE,
    webhookSecret: WEBHOOK_SECRET, adminPasswordHash: ADMIN_PASSWORD_HASH, botUsername: BOT_USERNAME || '',
    botToken2: BOT_TOKEN_2 || '', bot2Username: BOT2_USERNAME || '', bot2OwnerChatId: BOT2_OWNER_CHAT_ID || '', webhookSecret2: WEBHOOK_SECRET_2 || '', customLines: cfg.customLines || [], downloadLineId: cfg.downloadLineId || 'local', downloadWorkerRoute: cfg.downloadWorkerRoute || 'auto',
    deletedSeedCustomLineHosts: cfg.deletedSeedCustomLineHosts || [], panelPasswordHash: PANEL_PASSWORD_HASH || '',
    shadowSlots: cfg.shadowSlots || [], shadowDatabaseUrlEnc: cfg.shadowDatabaseUrlEnc || '',
    shadowRotateLast: cfg.shadowRotateLast || null, shadowRotateAt: cfg.shadowRotateAt || null,
    ledgerIntegrateLast: cfg.ledgerIntegrateLast || null, ledgerBackupLastOkAt: cfg.ledgerBackupLastOkAt || backupState.lastOkAt || null, ledgerBackupLastFile: cfg.ledgerBackupLastFile || backupState.lastFile || null, ledgerBackupCounts: cfg.ledgerBackupCounts || backupState.lastCounts || null, ledgerBackupChannelOk: cfg.ledgerBackupChannelOk ?? backupState.channelOk ?? null, ledgerBackupChannels: cfg.ledgerBackupChannels || backupState.channels || null,
    movieSiteUrl: cfg.movieSiteUrl || '', movieRefreshKey: cfg.movieRefreshKey || '', cfHttpKey: cfg.cfHttpKey || '' };
  const backup = JSON.stringify(mergeSavedConfigForBackup(current, saved));
  await prisma.$executeRawUnsafe(
    'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2', 'config', backup);
  })().finally(() => { backupConfigInFlight = null; });
  return backupConfigInFlight;
}
let configSyncState = { ok: false, attempts: 0, lastError: null, restoredChannels: false };
async function syncConfigWithDb() {
  if (!prisma) return;
  configSyncState.attempts++;
  try {
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
    if (BOT_TOKEN) {
      // 卷丢了但 token 在环境变量时，先把 Prisma 备份里的自定义线路合并回来再备份，别覆盖没了
      const rows = await prisma.$queryRawUnsafe("SELECT value FROM app_config WHERE key='config'"); // 读失败抛错整轮重试，绝不当空配置
      const saved = rows?.[0]?.value ? JSON.parse(rows[0].value) : null;
      if (Array.isArray(saved?.deletedSeedCustomLineHosts)) {
        const cur = Array.isArray(cfg.deletedSeedCustomLineHosts) ? cfg.deletedSeedCustomLineHosts : [];
        cfg.deletedSeedCustomLineHosts = [...new Set([...cur, ...saved.deletedSeedCustomLineHosts])];
      }
      if (Array.isArray(saved?.customLines) && saved.customLines.length) {
        cfg.customLines = mergeCustomLines(cfg.customLines, saved.customLines, cfg.deletedSeedCustomLineHosts);
        try { saveCfg(); } catch {}
      }
      // 影子槽从账本恢复（enc 为管理密码派生加密串，账本里不落明文连接串）
      if (Array.isArray(saved?.shadowSlots) && saved.shadowSlots.length) {
        cfg.shadowSlots = mergeShadowSlots(cfg.shadowSlots, saved.shadowSlots);
        const s1 = cfg.shadowSlots.find(x => x.id === 'slot1');
        if (s1?.enc) cfg.shadowDatabaseUrlEnc = s1.enc;
        if (saved.shadowRotateLast) cfg.shadowRotateLast = saved.shadowRotateLast;
        if (saved.shadowRotateAt) cfg.shadowRotateAt = saved.shadowRotateAt;
        try { saveCfg(); } catch {}
        try { shadowLedger.reloadFromCfg(); } catch {}
      }
      // 影视站即时触发/cf-http 密钥也从账本恢复（2026-12-23：以前没进配置备份，实例重建就丢，海报只剩定时扫描）
      for (const k of ['ledgerBackupLastOkAt','ledgerBackupLastFile','ledgerBackupCounts','ledgerBackupChannelOk','ledgerBackupChannels']) if (saved?.[k]!=null && !cfg[k]) cfg[k]=saved[k];
      if (cfg.ledgerBackupLastOkAt && (!backupState.lastOkAt || cfg.ledgerBackupLastOkAt>backupState.lastOkAt)) { backupState.lastOkAt=cfg.ledgerBackupLastOkAt; backupState.lastFile=cfg.ledgerBackupLastFile||backupState.lastFile; backupState.lastCounts=cfg.ledgerBackupCounts||backupState.lastCounts; }
      for (const k of ['movieSiteUrl', 'movieRefreshKey', 'cfHttpKey'])
        if (!cfg[k] && saved?.[k]) { cfg[k] = saved[k]; try { saveCfg(); } catch {} }
      if (!cfg.downloadLineId && saved?.downloadLineId) cfg.downloadLineId = saved.downloadLineId;
      if (!cfg.downloadWorkerRoute && saved?.downloadWorkerRoute) cfg.downloadWorkerRoute = saved.downloadWorkerRoute;
      if (!PANEL_PASSWORD_HASH && panelLock.isPanelHash(saved?.panelPasswordHash)) {
        PANEL_PASSWORD_HASH = saved.panelPasswordHash; cfg.panelPasswordHash = PANEL_PASSWORD_HASH;
        try { saveCfg(); } catch {}
      }
      // 第二线只填了 DATABASE_URL+主 token：主分片频道/通知会话从账本恢复，否则 storageChat=false 转存不了
      if (!STORAGE_CHAT_ID && saved?.storageChatId) {
        STORAGE_CHAT_ID = saved.storageChatId; STORAGE_CHAT_TITLE = saved.storageChatTitle || '';
        STORAGE_CHAT_TYPE = saved.storageChatType || 'channel';
        cfg.storageChatId = STORAGE_CHAT_ID; cfg.storageChatTitle = STORAGE_CHAT_TITLE; cfg.storageChatType = STORAGE_CHAT_TYPE;
        try { saveCfg(); } catch {}
      }
      if (!OWNER_CHAT_ID && saved?.ownerChatId) { OWNER_CHAT_ID = saved.ownerChatId; cfg.ownerChatId = OWNER_CHAT_ID; try { saveCfg(); } catch {} }
      if (!BACKUP_CHAT_ID && saved?.backupChatId && String(saved.backupChatId) !== String(STORAGE_CHAT_ID)) {
        BACKUP_CHAT_ID = saved.backupChatId; BACKUP_CHAT_TITLE = saved.backupChatTitle || '';
        BACKUP_CHAT_TYPE = saved.backupChatType || 'channel';
        cfg.backupChatId = BACKUP_CHAT_ID; cfg.backupChatTitle = BACKUP_CHAT_TITLE; cfg.backupChatType = BACKUP_CHAT_TYPE;
        try { saveCfg(); } catch {}
      }
      if (!ADDRESS_CHAT_ID && saved?.addressChatId
        && String(saved.addressChatId) !== String(STORAGE_CHAT_ID)
        && String(saved.addressChatId) !== String(BACKUP_CHAT_ID)) {
        ADDRESS_CHAT_ID = saved.addressChatId; ADDRESS_CHAT_TITLE = saved.addressChatTitle || '';
        ADDRESS_CHAT_TYPE = saved.addressChatType || 'channel';
        cfg.addressChatId = ADDRESS_CHAT_ID; cfg.addressChatTitle = ADDRESS_CHAT_TITLE; cfg.addressChatType = ADDRESS_CHAT_TYPE;
        try { saveCfg(); } catch {}
      }
      if (!BOT_TOKEN_2 && saved?.botToken2 && saved.botToken2 !== BOT_TOKEN) {
        BOT_TOKEN_2 = saved.botToken2; BOT2_USERNAME = saved.bot2Username || '';
        BOT2_OWNER_CHAT_ID = BOT2_OWNER_CHAT_ID || saved.bot2OwnerChatId || '';
        WEBHOOK_SECRET_2 = WEBHOOK_SECRET_2 || saved.webhookSecret2 || '';
        cfg.botToken2 = BOT_TOKEN_2; cfg.bot2Username = BOT2_USERNAME; cfg.bot2OwnerChatId = BOT2_OWNER_CHAT_ID; cfg.webhookSecret2 = WEBHOOK_SECRET_2;
        try { saveCfg(); } catch {}
      }
      // 管理密码哈希以账本为准统一各实例派生材料；账本还是旧明文则当场转哈希，
      // 随后 backupConfigToDb 覆盖 app_config，明文从账本清除
      if (panelLock.isAdminHash(saved?.adminPasswordHash) && saved.adminPasswordHash !== ADMIN_PASSWORD_HASH) {
        const oldKey = ADMIN_KEY();
        ADMIN_PASSWORD_HASH = saved.adminPasswordHash; cfg.adminPasswordHash = ADMIN_PASSWORD_HASH;
        delete cfg.adminPassword; rekeyAdminMaterial(oldKey, ADMIN_PASSWORD_HASH);
        try { saveCfg(); } catch {}
      } else if (saved?.adminPassword && !adminSet()) {
        ADMIN_PASSWORD_HASH = panelLock.hashAdminPassword(String(saved.adminPassword));
        cfg.adminPasswordHash = ADMIN_PASSWORD_HASH; delete cfg.adminPassword;
        try { saveCfg(); } catch {}
      }
      ensureSeedCustomLine(); // 内含退役线路清理，备份回 Prisma 的是清理后的配置
      await backupConfigToDb();
      if (adminMigratedPendingBackup && !PASSIVE) {
        adminMigratedPendingBackup = false;
        setTimeout(() => runLedgerBackup('admin-hash-migration').catch(() => {}), 30000).unref?.();
      }
    } else {
      const rows = await prisma.$queryRawUnsafe("SELECT value FROM app_config WHERE key='config'");
      if (rows?.[0]?.value) {
        const saved = JSON.parse(rows[0].value);
        delete saved.publicHost; delete saved.baseUrl; delete saved.linkHost; // 域名是实例自己的，恢复旧域名会把 webhook 绑回旧实例
        BOT_TOKEN = saved.botToken || ''; STORAGE_CHAT_ID = saved.storageChatId || STORAGE_CHAT_ID;
        OWNER_CHAT_ID = saved.ownerChatId || OWNER_CHAT_ID;
        STORAGE_CHAT_TITLE = saved.storageChatTitle || STORAGE_CHAT_TITLE;
        STORAGE_CHAT_TYPE = saved.storageChatType || STORAGE_CHAT_TYPE;
        BACKUP_CHAT_ID = saved.backupChatId || BACKUP_CHAT_ID;
        BACKUP_CHAT_TITLE = saved.backupChatTitle || BACKUP_CHAT_TITLE;
        BACKUP_CHAT_TYPE = saved.backupChatType || BACKUP_CHAT_TYPE;
        ADDRESS_CHAT_ID = saved.addressChatId || ADDRESS_CHAT_ID;
        ADDRESS_CHAT_TITLE = saved.addressChatTitle || ADDRESS_CHAT_TITLE;
        ADDRESS_CHAT_TYPE = saved.addressChatType || ADDRESS_CHAT_TYPE;
        BOT_USERNAME = saved.botUsername || BOT_USERNAME;
        if (saved.botToken2 && saved.botToken2 !== BOT_TOKEN) {
          BOT_TOKEN_2 = saved.botToken2; BOT2_USERNAME = saved.bot2Username || '';
          WEBHOOK_SECRET_2 = saved.webhookSecret2 || WEBHOOK_SECRET_2;
        }
        WEBHOOK_SECRET = saved.webhookSecret || WEBHOOK_SECRET;
        if (panelLock.isAdminHash(saved.adminPasswordHash)) ADMIN_PASSWORD_HASH = saved.adminPasswordHash;
        else if (saved.adminPassword) ADMIN_PASSWORD_HASH = panelLock.hashAdminPassword(String(saved.adminPassword));
        delete saved.adminPassword; if (ADMIN_PASSWORD_HASH) saved.adminPasswordHash = ADMIN_PASSWORD_HASH;
        Object.assign(cfg, saved);
        PANEL_PASSWORD_HASH = panelLock.isPanelHash(cfg.panelPasswordHash) ? cfg.panelPasswordHash : '';
        ensureSeedCustomLine(); try { saveCfg(); } catch {}
        try { shadowLedger.reloadFromCfg(); } catch {}
        if (!PASSIVE) backupConfigToDb().catch(() => {}); // 清理后的配置写回 Prisma（第二线不写）
        console.log('已从 Prisma 恢复机器人配置');
      }
    }
    configSyncState.ok = true; configSyncState.lastError = null; prismaError = ''; // 同步成功证明账本已通，清掉启动时连接满的旧错误
    if (!PASSIVE) triggerMovieRefresh(); // 配置恢复后立刻补触发一次影视站采集，海报不用等定时扫描
    configSyncState.restoredChannels = !!(STORAGE_CHAT_ID && BACKUP_CHAT_ID);
  } catch (e) {
    configSyncState.ok = false;
    configSyncState.lastError = sanitizeDbError(e.message, process.env.DATABASE_URL);
    console.error('配置同步 Prisma 失败:', e.message);
    // 连接满/账本短暂不可用时启动恢复会失败；频道没恢复就低频重试，
    // 等各实例连接池降下来后自动补齐，不用用户手填频道 ID。
    if (configSyncState.attempts < 30) {
      const t = setTimeout(() => syncConfigWithDb().catch(() => {}), 60000);
      if (t.unref) t.unref();
    }
  }
}

if (require.main === module) {
  // 旧域名实例只做跳转；还没配置的实例（旧实例无卷、配置已丢）也别装离线引擎/绑 webhook 抢机器人，
  // 配置好保存重启后 hasConfig 为真，引擎和 webhook 才正常启动。
  const hasConfig = !!(cfg.databaseUrl || process.env.DATABASE_URL || BOT_TOKEN);
  // LISTEN_FIRST（2026-12-25 保存账本串后404实证）：先开端口再后台初始化。
  // 旧版 listen 在 boot 链 finally，ensureTables/配置恢复/offline.init（补发通知、
  // 装引擎、恢复任务）没跑完端口不开，Unikraft 网关直接 404「Service not found」，
  // 用户每次填完保存都像崩了。先监听：/ping /setup /health 立刻可达，初始化后台跑。
  const server = app.listen(PORT, () => console.log(`tg-file-share on :${PORT} prisma=${!!prisma} bot=${!!BOT_TOKEN} redirectOnly=${REDIRECT_ONLY} lineProxy=${!!LINE_PROXY_SECRET}`));
  if (LINE_PROXY_SECRET) lineProxyMod.attachConnectProxy(server, LINE_PROXY_SECRET);
  const boot = REDIRECT_ONLY ? Promise.resolve()
    : ensureTables().then(syncConfigWithDb)
      .then(() => PASSIVE ? null : bindWebhook(webhookTargetHost())) // 启动主动重绑 LINK_HOST 当前 secret 自愈；第二线绝不绑
      .then(() => PASSIVE ? null : bindWebhook2(webhookTargetHost()))
      .then(() => { refreshWebhookInfo().catch(() => {}); refreshWebhook2Info().catch(() => {});
        // 看门狗：webhook 被抢/host 不对/401 时自动绑回 LINK_HOST（第二线不参与）
        setInterval(async () => { await refreshWebhookInfo().catch(() => {}); await refreshWebhook2Info().catch(() => {});
          maybeHealWebhooks();
        }, 5 * 60 * 1000).unref?.(); }); // 主控低频：webhook看门狗5分钟
  boot.then(() => (REDIRECT_ONLY || !hasConfig)
      ? console.log('redirect-only/未配置：跳过离线引擎启动')
      : Promise.all([
          STANDBY ? Promise.resolve() : offline.init().catch(e => console.error('offline init:', e.message)),
          Promise.resolve().then(() => testLine.init()).catch(e => console.error('test-line init:', e.message)),
          TRANSCODE_HERE ? transcode.init().catch(e => console.error('transcode init:', e.message)) : Promise.resolve(),
          // 双频道回填：开机 90 秒后扫一轮，之后每 30 分钟补一轮缺的镜像
          PASSIVE ? Promise.resolve() : Promise.resolve().then(() => {
            setTimeout(() => backfillMirror('boot').catch(() => {}), 2 * 60000).unref?.(); // 主控低频：开机2分钟后再回填，错峰不抢下载/播放；部署后能尽快验证镜像
            setInterval(() => backfillMirror('periodic').catch(() => {}), 6 * 3600 * 1000).unref?.(); // 镜像回填降频：每轮拉 chunks，30分钟一轮太烧账本流量
            scheduleLedgerBackup();
            shadowLedger.init().then(() => {
              // 开机自愈：整合被重启打断、或有已配置但从未校验通过的影子（新槽填了没同步），
              // 延迟3分钟自动一键整合，不等6小时轮换、不靠人再点（2026-12-25 影子5卡住实证）
              const unverified = shadowLedger.health().slots
                .some(x => x.configured && !x.sameAsProduction && x.verifyOk === null);
              if (integrateInterrupted || unverified) {
                console.log('开机自动续跑一键整合 interrupted=' + integrateInterrupted + ' unverified=' + unverified);
                setTimeout(() => consolidateLedgers()
                  .then(r => console.log('开机自动整合结果 ok=' + r.ok + ' ' + (r.msg || r.error || '')))
                  .catch(e => console.error('开机自动整合失败:', e.message)), Math.max(BOOT_BACKUP_DELAY_MS, 20 * 60000)).unref?.(); // 整合错峰
              }
            }).catch(() => {});
          }),
        ]))
    .then(() => console.log('boot 初始化完成（端口已先开）'))
    .catch(e => console.error('boot 初始化失败（端口保持开，可进 /setup）:', e.message));
}
module.exports = { app, normalizeDatabaseUrl, DB_POOL_LIMIT, mergeSavedConfigForBackup, mergeShadowSlots, mergeCustomLines, webhookTargetHost, webhookHostAllowed, maybeHealWebhooks, extractFile, shortCode, fmtSize, parseChunks, CHUNK_BYTES, parseLink: offline.parseLink, OLD_HOST, NEW_HOST, LINK_HOST, baseUrl, shareUrl, downloadUrl, playUrl, normalizeCustomLine, playLines, ensureSeedCustomLine, purgeRetiredCustomLines, parseLineGeo, lineGeo, playLinesWithIp, downloadLine, downloadLines, downloadFetchUrl, dlFetchSig, dlFetchLineSig, getLineProxy };
