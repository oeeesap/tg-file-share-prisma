'use strict';
// 新下载线配对领配置（device-code 式）：新线机器生成 8 位 code 轮询
// /api/pair-claim，本地用签名 token 调 /api/pair-approve 批准后，机器
// 一次性领走整套 cfg。code 10 分钟过期、领后立即删除，不落盘。
const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_CODE_RE = /^[A-Z0-9]{8}$/;

function createPairStore(opts = {}) {
  const ttlMs = opts.ttlMs || PAIR_TTL_MS;
  const now = opts.now || (() => Date.now());
  const maxEntries = opts.maxEntries || 1000;
  const entries = new Map(); // code -> { approved, exp }
  const hits = new Map(); // ip -> { count, windowStart }

  function sweep() {
    const t = now();
    for (const [code, e] of entries) if (e.exp <= t) entries.delete(code);
    for (const [ip, h] of hits) if (t - h.windowStart >= 60000) hits.delete(ip);
  }
  // 同 IP 每分钟限次（机器 5 秒一轮 = 12 次/分钟，60 次足够且挡爆破）
  function allowIp(ip, limit = 60) {
    sweep();
    const t = now();
    const h = hits.get(ip);
    if (!h || t - h.windowStart >= 60000) { hits.set(ip, { count: 1, windowStart: t }); return true; }
    h.count += 1;
    return h.count <= limit;
  }
  // 轮询：未批准/不存在/过期都只回 pending（不泄露 code 是否存在）；
  // 已批准返回 'approved' 并立即删除（一次性）。
  function claim(code) {
    sweep();
    if (!PAIR_CODE_RE.test(String(code || ''))) return 'pending';
    const e = entries.get(code);
    if (!e) {
      if (entries.size >= maxEntries) return 'pending';
      entries.set(code, { approved: false, exp: now() + ttlMs });
      return 'pending';
    }
    if (!e.approved) return 'pending';
    entries.delete(code);
    return 'approved';
  }
  function approve(code) {
    sweep();
    if (!PAIR_CODE_RE.test(String(code || ''))) return false;
    if (!entries.has(code) && entries.size >= maxEntries) return false;
    entries.set(code, { approved: true, exp: now() + ttlMs });
    return true;
  }
  return { claim, approve, allowIp, _size: () => entries.size };
}

module.exports = { createPairStore, PAIR_TTL_MS, PAIR_CODE_RE };
