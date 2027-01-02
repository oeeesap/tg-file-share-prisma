'use strict';
/** 电视台播放流量估算（2027-01-02 用户批准）：
 * TV 直播流手机直连官方源/外部线路，不走组装线，主控数不到真字节。
 * 播放器每 ~30 秒上报一次小数字心跳（会话/频道/画质档/播放时长增量），
 * 主控按档位码率×时长估算，单独标「电视估算」，绝不混进真流量总数。
 * 五周期（今日/本周/本月/本年/累计，北京时间）只增不减，状态存账本
 * app_config 'traffic-tv-estimate'，跨重启不丢；主控只收小数字不走字节。
 * 防刷：会话 id + 序号严格递增（重放/重复丢弃），单次增量上限 45 秒，
 * 且不超过距上次接受的墙钟时长+5 秒宽限；会话 2 小时过期、最多留 200 个。 */
const { dayKey, weekStartKey, addDays } = require('./traffic');

// 估算码率（bit/s）：1080p 档 5Mbps、720p 档 2.5Mbps、其他 1.2Mbps。
// 4K 源按 1080 档计（低估不虚报，面板口径里写明）。
const TV_ESTIMATE_RATES = { '1080': 5000000, '720': 2500000, other: 1200000 };
const MAX_DELTA_SEC = 45; // 单次心跳最多记 45 秒（上报周期 30 秒，留抖动余量）
const SESSION_TTL_MS = 2 * 3600e3;
const MAX_SESSIONS = 200;
const CONFIG_KEY = 'traffic-tv-estimate';

function qualityTier(input = {}) {
  const h = Number(input.height) || 0;
  if (h >= 900) return '1080';
  if (h >= 600) return '720';
  if (h > 0) return 'other';
  const q = String(input.quality || '').toLowerCase();
  if (/1080|4k|2160|高清|hd/.test(q)) return '1080';
  if (/720/.test(q)) return '720';
  return 'other';
}

function emptyState() { return { days: {}, cumulative: 0, sessions: {} }; }
function sanitizeState(raw) {
  const st = emptyState();
  if (!raw || typeof raw !== 'object') return st;
  for (const [k, v] of Object.entries(raw.days || {}))
    if (/^\d{4}-\d{2}-\d{2}$/.test(k) && Number(v) > 0) st.days[k] = Number(v);
  st.cumulative = Math.max(0, Number(raw.cumulative) || 0);
  for (const [id, s] of Object.entries(raw.sessions || {}))
    if (s && typeof s === 'object')
      st.sessions[id] = { seq: Math.max(0, Number(s.seq) || 0), at: Math.max(0, Number(s.at) || 0) };
  return st;
}

/** 纯函数：把一次心跳记进 state。返回 {accepted, bytes, reason?}，不改入参以外的东西。 */
function applyHeartbeat(state, input = {}, now = Date.now()) {
  const st = sanitizeState(state);
  const sessionId = String(input.sessionId || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) return { state: st, accepted: false, bytes: 0, reason: 'bad-session' };
  const seq = Math.floor(Number(input.seq));
  if (!Number.isFinite(seq) || seq < 1) return { state: st, accepted: false, bytes: 0, reason: 'bad-seq' };
  const prev = st.sessions[sessionId];
  if (prev && seq <= prev.seq) return { state: st, accepted: false, bytes: 0, reason: 'duplicate' };
  let delta = Number(input.deltaSec);
  if (!Number.isFinite(delta) || delta <= 0) return { state: st, accepted: false, bytes: 0, reason: 'bad-delta' };
  delta = Math.min(delta, MAX_DELTA_SEC);
  // 墙钟上限：两次心跳之间真实流逝多久，最多记多久+5 秒宽限，防连发刷量
  if (prev && prev.at > 0) delta = Math.min(delta, Math.max(0, (now - prev.at) / 1000) + 5);
  if (delta <= 0) return { state: st, accepted: false, bytes: 0, reason: 'too-fast' };
  const tier = qualityTier(input);
  const bytes = Math.round(delta * TV_ESTIMATE_RATES[tier] / 8);
  const k = dayKey(now);
  st.days[k] = (Number(st.days[k]) || 0) + bytes;
  st.cumulative += bytes; // 累计只增不减，不随 400 天修剪消失
  const cutoff = addDays(k, -400);
  for (const key of Object.keys(st.days)) if (key < cutoff) delete st.days[key];
  st.sessions[sessionId] = { seq, at: now };
  // 会话清理：过期删、超量删最旧，防状态无限膨胀
  for (const [id, s] of Object.entries(st.sessions))
    if (now - s.at > SESSION_TTL_MS) delete st.sessions[id];
  const ids = Object.keys(st.sessions);
  if (ids.length > MAX_SESSIONS)
    ids.sort((a, b) => st.sessions[a].at - st.sessions[b].at)
      .slice(0, ids.length - MAX_SESSIONS).forEach(id => delete st.sessions[id]);
  return { state: st, accepted: true, bytes, tier, deltaSec: delta };
}

/** 纯函数：五周期汇总（北京时间，周一起算），累计不小于本年。 */
function summarize(state, now = Date.now()) {
  const st = sanitizeState(state);
  const today = dayKey(now);
  const sumFrom = from => {
    let s = 0;
    for (let k = from; k <= today; k = addDays(k, 1)) s += Number(st.days[k]) || 0;
    return s;
  };
  const year = sumFrom(today.slice(0, 4) + '-01-01');
  return {
    today: Number(st.days[today]) || 0,
    week: sumFrom(weekStartKey(now)),
    month: sumFrom(today.slice(0, 8) + '01'),
    year,
    cumulative: Math.max(st.cumulative, year),
    rates: { ...TV_ESTIMATE_RATES },
    estimate: true,
  };
}

/** 账本持久化存储：每次接受心跳读-改-写 app_config 一行（30 秒一跳、小数字，
 * 不占主控流量）；进程内串行化防并发互踩。无账本时退化为内存（本地调试）。 */
function createTvEstimateStore({ getPrisma } = {}) {
  let mem = emptyState();
  let cache = { at: 0, state: null };
  let chain = Promise.resolve();
  async function load() {
    const prisma = getPrisma && getPrisma();
    if (!prisma) return mem;
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
    const rows = await prisma.$queryRawUnsafe('SELECT value FROM app_config WHERE key=$1', CONFIG_KEY);
    const raw = rows?.[0]?.value ? JSON.parse(rows[0].value) : null;
    // 账本与内存取大合并（累计/每日桶只增不减，恢复/多实例写入不回退）
    const fromDb = sanitizeState(raw);
    for (const [k, v] of Object.entries(mem.days)) fromDb.days[k] = Math.max(Number(fromDb.days[k]) || 0, v);
    fromDb.cumulative = Math.max(fromDb.cumulative, mem.cumulative);
    for (const [id, s] of Object.entries(mem.sessions))
      if (!fromDb.sessions[id] || s.seq > fromDb.sessions[id].seq) fromDb.sessions[id] = s;
    return fromDb;
  }
  async function save(state) {
    mem = state;
    cache = { at: Date.now(), state };
    const prisma = getPrisma && getPrisma();
    if (!prisma) return;
    await prisma.$executeRawUnsafe(
      'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      CONFIG_KEY, JSON.stringify(state));
  }
  function record(input, now = Date.now()) {
    const run = chain.then(async () => {
      const state = await load();
      const r = applyHeartbeat(state, input, now);
      if (r.accepted) await save(r.state);
      else { mem = r.state; cache = { at: Date.now(), state: r.state }; }
      return { ok: true, accepted: r.accepted, bytes: r.bytes, reason: r.reason || null,
        tvEstimate: summarize(r.state, now) };
    });
    chain = run.catch(() => {});
    return run;
  }
  async function summary(now = Date.now()) {
    if (cache.state && Date.now() - cache.at < 10000) return summarize(cache.state, now);
    try {
      const state = await load();
      mem = state; cache = { at: Date.now(), state };
      return summarize(state, now);
    } catch { return summarize(mem, now); }
  }
  return { record, summary };
}

module.exports = { TV_ESTIMATE_RATES, MAX_DELTA_SEC, CONFIG_KEY,
  qualityTier, applyHeartbeat, summarize, createTvEstimateStore };
