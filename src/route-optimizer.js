'use strict';
/**
 * 外部播放路线优化策略（离线逻辑，未部署）
 * 主机禁播不变：主控只回签名跳转，字节走外部组装线；
 * 所有优化都不能把字节拉回主控（流量守卫），不能切走用户锁定线。
 *
 * 1) 快速起播 planPrewarm(ctx)：点播放前预检/预热
 *    - 预检签名有效期（快过期先刷新，别跳转后 403 再绕回来）
 *    - 预热选定组装线（HEAD/小 Range 探活，唤醒休眠线）
 *    - 首分片预取：只预取首个 4MB 分片的头部 Range（如 0-1MB），
 *      播放器真正请求时命中缓存；预取走组装线不走主控
 * 2) Range 失败重试 decideRangeRetry(ctx)：
 *    - 网络抖/5xx/超时：同线退避重试 2 次 -> 换组装线重试（未锁定才换）
 *    - 锁定线：只同线重试+提示，永不自动切走
 *    - 解码错误：不重试不换线，交 codec-policy 分流
 *    - 416/404 分片不存在：不重试，报分片缺失（重试没用）
 * 3) 延迟选线 pickLine(lines, opts)：真实延迟 EWMA + 滞回
 *    - 锁定线绝对优先；当前线除非比最快慢 >40% 且持续，不乱跳
 *    - 探活间隔与剔除：连续失败 3 次剔除，恢复探活成功再加回
 * 4) moov/faststart 检查 checkFaststart(boxes)：
 *    - moov 在 mdat 之前 = faststart 起播快；之后 = 起播慢，
 *      入库标记、兼容档转码时顺手 faststart（-movflags +faststart），
 *      原画档提示起播慢原因，不假装线路问题
 * 5) 组装取分片抖动 assemblyFetchPolicy：
 *    - 单分片超时 8s、重试 2 次退避 300/900ms、并发上限按线 cap
 *    - 重试只走组装线之间，不回退主控本地组装（除非全挂的既有兜底）
 */
function planPrewarm(ctx) {
  const c = ctx || {};
  const steps = [];
  if (c.signExpiresInS != null && c.signExpiresInS < 120) steps.push({ step: 'refresh-signature', reason: 'expires-soon' });
  if (c.lineSleeping) steps.push({ step: 'wake-line', method: 'HEAD', reason: 'sleeping-line' });
  steps.push({ step: 'probe-line', method: 'range', range: 'bytes=0-1023', timeoutMs: 3000 });
  steps.push({ step: 'prefetch-first-chunk-head', range: 'bytes=0-1048575', via: 'assembly-line', reason: 'fast-start' });
  return { steps, viaMainController: false };
}

function decideRangeRetry(ctx) {
  const c = ctx || {};
  const attempt = c.attempt || 0;
  if (c.errorKind === 'decode') return { action: 'codec-policy', retry: false, switchLine: false };
  if (c.status === 416 || c.status === 404) return { action: 'report-missing-chunk', retry: false, switchLine: false };
  if (attempt < 2) return { action: 'retry-same-line', retry: true, switchLine: false, backoffMs: attempt === 0 ? 300 : 900 };
  if (c.userLockedLine) return { action: 'prompt-locked-line-unstable', retry: false, switchLine: false,
    message: '锁定线路不稳定，可手动换线或稍后再试' };
  if (attempt < 4) return { action: 'retry-other-assembly-line', retry: true, switchLine: true, backoffMs: 500 };
  return { action: 'fail', retry: false, switchLine: false, message: '组装线重试仍失败，请稍后再试' };
}

function pickLine(lines, opts) {
  const o = opts || {};
  const alive = (lines || []).filter(l => l && l.online !== false && (l.failStreak || 0) < 3);
  if (o.lockedLineId) {
    const locked = (lines || []).find(l => l.id === o.lockedLineId);
    return { line: locked || null, reason: 'user-locked', switch: false };
  }
  if (!alive.length) return { line: null, reason: 'none-alive', switch: false };
  const score = l => (l.ewmaMs != null ? l.ewmaMs : (l.latencyMs != null ? l.latencyMs : 9999));
  const sorted = [...alive].sort((a, b) => score(a) - score(b));
  const best = sorted[0];
  const cur = alive.find(l => l.id === o.currentLineId);
  if (cur && cur.id !== best.id) {
    // 滞回：当前线慢不到 40% 不跳，防来回换线
    if (score(cur) <= score(best) * 1.4) return { line: cur, reason: 'hysteresis-keep', switch: false };
  }
  return { line: best, reason: cur && cur.id === best.id ? 'already-best' : 'fastest', switch: !!(cur && cur.id !== best.id) };
}

function checkFaststart(boxes) {
  const names = (boxes || []).map(b => String(b.type || b).toLowerCase());
  const moov = names.indexOf('moov');
  const mdat = names.indexOf('mdat');
  if (moov < 0) return { faststart: false, known: false, hint: '未探测到 moov，入库 ffprobe 时补查' };
  if (mdat < 0 || moov < mdat) return { faststart: true, known: true, hint: null };
  return { faststart: false, known: true,
    hint: '索引(moov)在文件尾部，起播需先拉尾部，起播慢；兼容档转码时做 faststart' };
}

const ASSEMBLY_POLICY = {
  chunkTimeoutMs: 8000, retries: 2, backoffMs: [300, 900],
  concurrency: 'per-line-cap', fallbackToMain: 'only-when-all-assembly-down',
};

module.exports = { planPrewarm, decideRangeRetry, pickLine, checkFaststart, ASSEMBLY_POLICY };
