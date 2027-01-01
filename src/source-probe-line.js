'use strict';
// 测源线（用户 2026-12-31）：专职探源不下载。测通 -> 下载线优先；
// 2027-01-01 用户再定死：5分钟内3次无效、零进度/零分片/无分享自动删清历史，不死循环；
// 有进度/分片/分享绝不删，3次没源只放行。
// 本模块只做纯判定，执行（探源/删/分线）由 offline.js 接入，便于回归。
const PROBE_WINDOW_MS = 5 * 60 * 1000;
const PROBE_MAX_ATTEMPTS = 3;
const PROBE_ATTEMPT_MS = 60 * 1000; // 单次探源上限，3 次落在 5 分钟内

function zeroProgress(t) {
  return !(Number(t && t.progress) > 0) && !(Number(t && t.uploadedBytes) > 0)
    && !(Number(t && t.chunkCount) > 0) && !(t && (t.shareCode || t.share_code));
}
function probeStateOf(t) {
  try {
    const st = typeof t.streamState === 'string' ? JSON.parse(t.streamState || '{}') : (t.streamState || {});
    return st.sourceProbeLine || null;
  } catch { return null; }
}
const REPROBE_MS = 60 * 1000; // 已放行地址隔1分钟轮测下一轮，测源永不停
function probeTier(t, now = Date.now()) { // 0=新地址 1=紫色队尾/已放行轮测 2=红色失败重测
  if (t && t.status === 'failed') return 2;
  const sp = probeStateOf(t);
  if (sp && sp.phase === 'probe-exhausted') return 1;
  try { const st = typeof t.streamState === 'string' ? JSON.parse(t.streamState || '{}') : (t.streamState || {});
    if (st.queueDemotion) return 1; } catch {}
  return 0;
}
function isProbeCandidate(t, now = Date.now()) {
  // 排队地址全先过测源；测完放行的也不停：隔1分钟继续轮测下一条，
  // 轮测中仍是已放行状态，下载线照常能接，不堵队（2027-01-01 用户：继续下一个测源中）
  if (!t || !['queued','failed'].includes(t.status)) return false; // 没新地址从红色紫色拿重测
  if (t.shareCode || t.share_code) return false; // 已有分享不重测
  const sp = probeStateOf(t);
  if (sp && ['verified','verified-waiting'].includes(sp.phase) && t.status === 'queued') return false;
  if (sp && Number(sp.probingAt) && now - Number(sp.probingAt) < 75000 && sp.reprobing) return false;
  if (sp && sp.phase === 'probing' && now - (Number(sp.probingAt)||0) < 75000) return false;
  if (t.status === 'failed') return !(sp && Number(sp.nextAt) > now);
  if (sp && sp.phase === 'probe-exhausted')
    return now >= Math.max(Number(sp.nextAt)||0, (Number(sp.lastAt)||0) + REPROBE_MS);
  if (sp && Number(sp.nextAt) > now) return false;
  return true;
}
// 测源先挑：未测/测源中的零进度新任务下载线不许抢；测通、3次没源放行、
// 有进度/重启恢复照常下。测源线若久无动作(30分钟)自动放行防堵死队列。
function needsProbeFirst(t, now = Date.now()) {
  // 没测通9条下载线不准抢（用户2027-01-01定死，无超时放行）
  if (!t || t.status !== 'queued') return false;
  const sp = probeStateOf(t);
  if (sp && ['verified','verified-waiting','probe-exhausted'].includes(sp.phase)) return false;
  try { const st = typeof t.streamState === 'string' ? JSON.parse(t.streamState || '{}') : (t.streamState || {});
    if (st.sourceProbe && st.sourceProbe.phase === 'rotate-queued') return false; // 已在下载线找源轮换中，不回测源堵队
  } catch {}
  return true;
}
// 记录一次探源结果，返回下一步动作：
// verified=扔下载线优先 / retry=再测 / delete=删清历史 / skip=不碰
function recordProbeResult(t, ok, now = Date.now(), speedKbs = 0) {
  if (!t) return { action: 'skip', reason: '无任务' };
  const prev = probeStateOf(t) || {};
  if (ok) return { action: 'verified', state: { phase: 'verified-waiting', attempts: Number(prev.attempts) || 0, verifiedAt: now, queuedAt: now, speedKbs: Math.round(Number(speedKbs)||0) } };
  if (prev.phase === 'probe-exhausted' || t.status === 'failed') // 轮测/红色重测没通：不删不复活，隔段时间再轮，先测下一条
    return { action: 'exhausted', state: { ...prev, phase: 'probe-exhausted', reprobing: false, probingAt: 0, lastAt: now, nextAt: now + (t.status === 'failed' ? 600000 : 120000), cycles: (Number(prev.cycles)||0) + 1 } };
  const firstAt = Number(prev.firstAt) && now - Number(prev.firstAt) <= PROBE_WINDOW_MS
    ? Number(prev.firstAt) : now;
  const attempts = (firstAt === Number(prev.firstAt) ? Number(prev.attempts) || 0 : 0) + 1;
  const state = { phase: 'probing', attempts, firstAt, lastAt: now };
  if (attempts >= PROBE_MAX_ATTEMPTS)
    // 自动删先搁置（用户2027-01-01：现在都是误删，稳定后再开）：3次没源只放行，绝不删
    return { action: 'exhausted', state: { ...state, phase: 'probe-exhausted' } };
  const nextAt = now + 20000; // 间隔拉开，先测别的
  return { action: 'retry', state: { ...state, nextAt }, nextAt };
}
module.exports = { PROBE_WINDOW_MS, PROBE_MAX_ATTEMPTS, PROBE_ATTEMPT_MS,
  zeroProgress, probeStateOf, isProbeCandidate, needsProbeFirst, recordProbeResult, AUTO_DELETE: false };

const PROBE_WORKER='idx-ts-probe', PROBE_DOWNLOAD_WORKER='idx-ts-download';
// 测源执行线（2027-01-01）：IDX 出口挡 P2P 且无 aria2，磁力测不出速度（已测85测通0）；
// 改由 P2P 正常线香港线 vela-hk（UDP通、aria2在）主测，idx-ts-probe 只在香港线离线时接替。
const PROBE_EXECUTORS=['vela-hk','idx-ts-probe'];
const isProbeExecutor=id=>PROBE_EXECUTORS.includes(String(id||''));
module.exports.PROBE_EXECUTORS=PROBE_EXECUTORS;module.exports.isProbeExecutor=isProbeExecutor;
// 电驴测源判定（2027-01-01 修假测通）：只看本任务在 downloads 输出里的段落，
// 必须有源正在发送或真实速度>0 才算测通；旧版看全表任意 downloading/sources
// 就判通，测速0的白色地址扔给下载线卡2片不动。
function ed2kProbeVerdict(out, hash, name) {
  const lines = String(out || '').split('\n');
  const idx = lines.findIndex(l => (hash && l.toLowerCase().includes(String(hash).toLowerCase()))
    || (name && l.includes(name)));
  if (idx < 0) return { ok: false, speedKbs: 0, sending: 0, sources: 0 };
  const seg = lines.slice(idx, idx + 3).join(' ');
  const src = seg.match(/(\d+)\s*\/\s*(\d+)(?!\s*%)/);
  const sp = seg.match(/([\d.]+)\s*(KB|MB|KiB|MiB)\/s/i)
    || seg.match(/speed\s*[:=]\s*([\d.]+)\s*(KB|MB|B)/i);
  const speedKbs = sp ? Math.round(Number(sp[1]) * (/MB|MiB/i.test(sp[2]) ? 1024 : /^B$/i.test(sp[2]) ? 1 / 1024 : 1)) : 0;
  const sending = src ? Number(src[1]) : 0;
  return { ok: sending > 0 || speedKbs > 0, speedKbs, sending, sources: src ? Number(src[2]) : 0 };
}
// 待命构成：排队里多少已测通/已放行/等重试，面板显示免得看着像没反应
function probeSkipCounts(tasks, now = Date.now()) {
  const c = { queued: 0, verified: 0, exhausted: 0, waiting: 0 };
  for (const t of tasks || []) {
    if (!t || t.status !== 'queued') continue;
    c.queued++;
    const sp = probeStateOf(t);
    if (sp && ['verified', 'verified-waiting'].includes(sp.phase)) c.verified++;
    else if (sp && sp.phase === 'probe-exhausted') c.exhausted++;
    else if (!isProbeCandidate(t, now)) c.waiting++;
  }
  return c;
}
module.exports.ed2kProbeVerdict = ed2kProbeVerdict;
module.exports.probeTier = probeTier; module.exports.REPROBE_MS = REPROBE_MS;
module.exports.probeSkipCounts = probeSkipCounts;
const isVerifiedWaiting=t=>{const sp=probeStateOf(t);return !!sp&&['verified','verified-waiting'].includes(sp.phase);};
module.exports.PROBE_WORKER=PROBE_WORKER;module.exports.PROBE_DOWNLOAD_WORKER=PROBE_DOWNLOAD_WORKER;module.exports.isVerifiedWaiting=isVerifiedWaiting;

// 白色磁力/电驴/种子优先 P2P 线（用户 2027-01-01：白色磁力也优先香港线，别让 IDX 接）。
// IDX 出口挡 P2P，接了速度低、当前片凑不齐、分片不动；香港等 P2P 线先接，
// IDX 在测通 10 分钟仍没 P2P 线接时正常接（用户2027-01-01：60分钟太久，10条线太闲），香港优先但不让线闲着。
const WHITE_P2P_WORKERS = ['vela-hk', 'vps-film', 'uk-test', 'vps-us'];
const WHITE_P2P_IDX_FALLBACK_MS = 3*60*1000; // 用户2027-01-01改：白色快源香港先下，3分钟没接IDX再接（IDX接白色0速实测）
function whiteP2pBlockedForWorker(t, workerId, now = Date.now()) {
  if (!t || !['magnet-bt', 'ed2k', 'torrent'].includes(t.kind)) return false;
  if (!isVerifiedWaiting(t)) return false;
  if (WHITE_P2P_WORKERS.includes(String(workerId || ''))) return false;
  const verifiedAt = Number(probeStateOf(t)?.verifiedAt) || 0;
  if (!verifiedAt) return WHITE_P2P_IDX_FALLBACK_MS > 0;
  return now - verifiedAt < WHITE_P2P_IDX_FALLBACK_MS;
}
module.exports.WHITE_P2P_WORKERS = WHITE_P2P_WORKERS;
module.exports.WHITE_P2P_IDX_FALLBACK_MS = WHITE_P2P_IDX_FALLBACK_MS;
module.exports.whiteP2pBlockedForWorker = whiteP2pBlockedForWorker;
