'use strict';
// 测源线（用户 2026-12-31）：专职探源不下载。测通 -> 下载线优先；
// 2027-01-01 停自动删：IDX 出口弱易误判，3次没源只放行下载线自己找源，绝不删。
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
function isProbeCandidate(t, now = Date.now()) {
  if (!t || t.status !== 'queued' || !zeroProgress(t)) return false;
  const sp = probeStateOf(t);
  if (sp && ['verified','verified-waiting','probe-exhausted'].includes(sp.phase)) return false;
  if (sp && Number(sp.nextAt) > now) return false; // 重试间隔内先测下一条，不堵队
  return true;
}
// 测源先挑：未测/测源中的零进度新任务下载线不许抢；测通、3次没源放行、
// 有进度/重启恢复照常下。测源线若久无动作(30分钟)自动放行防堵死队列。
function needsProbeFirst(t, now = Date.now()) {
  if (!t || t.status !== 'queued' || !zeroProgress(t)) return false;
  const sp = probeStateOf(t);
  if (sp && ['verified','verified-waiting','probe-exhausted'].includes(sp.phase)) return false;
  const last = Number(sp && sp.lastAt) || new Date(t.createdAt || 0).getTime() || 0;
  if (last && now - last > 30 * 60 * 1000) return false;
  return true;
}
// 记录一次探源结果，返回下一步动作：
// verified=扔下载线优先 / retry=再测 / delete=删清历史 / skip=不碰
function recordProbeResult(t, ok, now = Date.now()) {
  if (!t || !zeroProgress(t)) return { action: 'skip', reason: '有进度/分片/分享，绝不删' };
  const prev = probeStateOf(t) || {};
  if (ok) return { action: 'verified', state: { phase: 'verified-waiting', attempts: Number(prev.attempts) || 0, verifiedAt: now, queuedAt: now } };
  const firstAt = Number(prev.firstAt) && now - Number(prev.firstAt) <= PROBE_WINDOW_MS
    ? Number(prev.firstAt) : now;
  const attempts = (firstAt === Number(prev.firstAt) ? Number(prev.attempts) || 0 : 0) + 1;
  const state = { phase: 'probing', attempts, firstAt, lastAt: now };
  if (attempts >= PROBE_MAX_ATTEMPTS)
    return { action: 'exhausted', state: { ...state, phase: 'probe-exhausted' } }; // 停自动删，放行下载
  const nextAt = now + 20000; // 间隔拉开，先测别的
  return { action: 'retry', state: { ...state, nextAt }, nextAt };
}
module.exports = { PROBE_WINDOW_MS, PROBE_MAX_ATTEMPTS, PROBE_ATTEMPT_MS,
  zeroProgress, probeStateOf, isProbeCandidate, needsProbeFirst, recordProbeResult, AUTO_DELETE: false };

const PROBE_WORKER='idx-ts-probe', PROBE_DOWNLOAD_WORKER='idx-ts-download';
const isVerifiedWaiting=t=>{const sp=probeStateOf(t);return !!sp&&['verified','verified-waiting'].includes(sp.phase);};
module.exports.PROBE_WORKER=PROBE_WORKER;module.exports.PROBE_DOWNLOAD_WORKER=PROBE_DOWNLOAD_WORKER;module.exports.isVerifiedWaiting=isVerifiedWaiting;
