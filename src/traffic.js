'use strict';
/** 服务器流量监测：采样 /proc/net/dev 网卡累计计数（非 lo），增量按北京时间记入每日桶。
 *  持久化到 DATA_DIR/traffic.json，重启不丢；网卡计数变小（容器/接口增减）只重置基线不计增量，
 *  防把主机开机以来累计整份灌进今日（2026-12-30 影视VPS误算626GB）。
 *  首次采样只建基线，不把开机以来历史算进今天。
 *  另按请求入口自动识别流量来源（当前服务器直达 / 外部VPS线路 / 自带线路）：
 *  播放·电视·下载请求带线路标记（via），或按转发域名/Host/Referer 匹配线路域名；
 *  识别到的字节是网卡总量的一部分（经线路的流量同时经过源站），不重复加。
 *  网卡总量减已识别 = 当前服务器其他流量（找源下载、转存电报等）。 */
const fs = require('fs');
const path = require('path');

function parseNetDev(text) {
  let rx = 0, tx = 0, found = false;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*([^:\s]+):\s*(.+)$/);
    if (!m || m[1] === 'lo') continue;
    const nums = m[2].trim().split(/\s+/).map(Number);
    if (nums.length < 16 || !Number.isFinite(nums[0]) || !Number.isFinite(nums[8])) continue;
    rx += nums[0]; tx += nums[8]; found = true;
  }
  return found ? { rx, tx } : null;
}

// 北京时间日期键 YYYY-MM-DD（UTC+8，无夏令时）
function dayKey(now = Date.now()) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
}
function addDays(key, n) {
  const d = new Date(key + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// 本周一（北京时间，周一起算）
function weekStartKey(now = Date.now()) {
  const key = dayKey(now);
  const dow = new Date(key + 'T00:00:00Z').getUTCDay(); // 0=周日
  return addDays(key, -((dow + 6) % 7));
}

const normHost = h => String(h || '').trim().toLowerCase()
  .replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.$/, '');
const hostOfUrl = u => { try { return normHost(new URL(String(u || '')).hostname); } catch { return ''; } };
/** 自动识别一条请求走的哪条线路：
 *  via=线路 id（播放/电视/下载请求自带标记，最准）优先；
 *  其次转发域名（x-tgfs-via-host / x-forwarded-host）、Host、Referer 域名匹配线路域名；
 *  都对不上 = 当前服务器直达。custom 线路归外部VPS，builtin 非 was 归自带线路。 */
function classifyRoute(input = {}, lines = {}) {
  const custom = Array.isArray(lines.custom) ? lines.custom : [];
  const builtin = Array.isArray(lines.builtin) ? lines.builtin : [];
  const via = String(input.via || '').trim();
  if (via) {
    const c = custom.find(l => String(l.id) === via);
    if (c) return { kind: 'vps', id: String(c.id), name: String(c.name || '外部VPS线路') };
    const b = builtin.find(l => String(l.id) === via);
    if (b) return b.id === 'was'
      ? { kind: 'local', id: 'was', name: '当前服务器' }
      : { kind: 'builtin', id: String(b.id), name: String(b.name || '自带线路') };
  }
  const hosts = [input.viaHost, input.forwardedHost, input.host, hostOfUrl(input.referer)]
    .map(normHost).filter(Boolean);
  for (const h of hosts) {
    const c = custom.find(l => normHost(l.host) === h);
    if (c) return { kind: 'vps', id: String(c.id), name: String(c.name || '外部VPS线路') };
    const b = builtin.find(l => l.host && normHost(l.host) === h);
    if (b) return { kind: 'builtin', id: String(b.id), name: String(b.name || '自带线路') };
  }
  return { kind: 'local', id: 'was', name: '当前服务器' };
}

function createTraffic({ dataDir, readNetDev, nowFn, caps } = {}) {
  // 外部线路软上限（防大流量输出触发平台风控）：默认每线日 20GB / 月 300GB，可调
  const CAPS = {
    dailyBytes: Number(caps?.dailyBytes) > 0 ? Number(caps.dailyBytes) : 20e9,
    monthlyBytes: Number(caps?.monthlyBytes) > 0 ? Number(caps.monthlyBytes) : 300e9,
    // 单线日上限覆盖（如旧金山线 5GB，2026-12-22 用户定，防大流量连累主控实例）
    lineDailyBytes: (caps && caps.lineDailyBytes && typeof caps.lineDailyBytes === 'object')
      ? Object.fromEntries(Object.entries(caps.lineDailyBytes)
          .filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)])) : {},
  };
  const file = path.join(dataDir || '/data', 'traffic.json');
  const read = readNetDev || (() => parseNetDev(fs.readFileSync('/proc/net/dev', 'utf8')));
  const now = nowFn || Date.now;
  let state = { last: null, days: {}, since: null, mergedTraffic: {}, cumulative: null, playCumulative: null };
  // 主文件损坏/丢失时回退 .bak，计数绝不因重启清零（用户规则：所有数据不能随便清除）
  for (const f of [file, file + '.bak']) {
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (raw && typeof raw === 'object' && raw.days) {
        state = { last: raw.last || null, days: raw.days || {}, since: raw.since || null,
          mergedTraffic: raw.mergedTraffic || {}, cumulative: raw.cumulative || null, playCumulative: raw.playCumulative ?? null };
        break;
      }
    } catch {}
  }
  // 累计总计永不清零（用户2027-01-01定死）：独立计数器只增不减，不随月/年/400天修剪消失；
  // 老状态没计数器时用现存每日桶总和起算，之后增量累加。
  if (!state.cumulative || !Number.isFinite(state.cumulative.rx) || !Number.isFinite(state.cumulative.tx)) {
    let rx = 0, tx = 0;
    for (const d of Object.values(state.days || {})) { rx += Number(d && d.rx) || 0; tx += Number(d && d.tx) || 0; }
    state.cumulative = { rx, tx };
  }
  // 外部播放字节单独记账（用户2027-01-01）：组装线数自己吐出的播放字节，
  // 已含在网卡总量里，只做分项显示不重复加总数；累计同样只增不减。
  if (!Number.isFinite(state.playCumulative)) {
    let pb = 0;
    for (const d of Object.values(state.days || {})) pb += Number(d && d.playBytes) || 0;
    state.playCumulative = pb;
  }
  let lastSaveAt = 0, saveDirty = false, persistError = null, persistedAt = null, saveTimer = null;
  function save() {
    lastSaveAt = now(); saveDirty = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const data = JSON.stringify(state);
      for (const target of [file, file + '.bak']) {
        const tmp = target + '.tmp';
        const fd = fs.openSync(tmp, 'w', 0o600);
        try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, target);
      }
      try { const dfd = fs.openSync(path.dirname(file), 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch {}
      persistError = null; persistedAt = now();
    } catch (e) { persistError = String(e && e.message || e).slice(0, 160); }
  }
  let lastSampleAt = 0;
  function sample() {
    let cur = null;
    try { cur = read(); } catch {}
    if (!cur) return summary();
    // 主控低频：网卡计数没变就不重复 fsync 落盘（health 频繁打也不写盘，计数不丢）
    if (state.last && cur.rx === state.last.rx && cur.tx === state.last.tx) return summary();
    lastSampleAt = now();
    const t = now();
    if (!state.last) {
      state.last = { rx: cur.rx, tx: cur.tx, at: t };
      if (!state.since) state.since = t;
      save();
      return summary();
    }
    const drx = cur.rx >= state.last.rx ? cur.rx - state.last.rx : 0;
    const dtx = cur.tx >= state.last.tx ? cur.tx - state.last.tx : 0;
    if (drx || dtx) {
      const k = dayKey(t);
      const d = state.days[k] || (state.days[k] = { rx: 0, tx: 0 });
      d.rx += drx; d.tx += dtx;
      state.cumulative.rx += drx; state.cumulative.tx += dtx; // 累计只增不减
      // 只留最近 400 天
      const cutoff = addDays(k, -400);
      for (const key of Object.keys(state.days)) if (key < cutoff) delete state.days[key];
    }
    state.last = { rx: cur.rx, tx: cur.tx, at: t };
    save();
    return summary();
  }
  // 记录一条已识别来源的请求字节（rx=请求体，tx=响应体）；落盘节流，sample 每分钟也会存
  function record(route, rx, tx) {
    rx = Math.max(0, Number(rx) || 0); tx = Math.max(0, Number(tx) || 0);
    if (!rx && !tx) return;
    const kind = ['local', 'vps', 'builtin'].includes(route?.kind) ? route.kind : 'local';
    const k = dayKey(now());
    const d = state.days[k] || (state.days[k] = { rx: 0, tx: 0 });
    if (!d.routes) d.routes = {};
    const r = d.routes[kind] || (d.routes[kind] = { rx: 0, tx: 0 });
    r.rx += rx; r.tx += tx;
    if (kind !== 'local' && route.id) {
      if (!d.lines) d.lines = {};
      const l = d.lines[route.id] || (d.lines[route.id] = { name: route.name || route.id, kind, rx: 0, tx: 0 });
      l.name = route.name || l.name; l.kind = kind; l.rx += rx; l.tx += tx;
    }
    // 外部线路分线计数同样落盘：节流 1 秒 + 定时补刷，重启不回退不串线
    if (now() - lastSaveAt >= 1000) save();
    else if (!saveTimer) { saveTimer = setTimeout(() => { saveTimer = null; if (saveDirty) save(); }, 1100); saveTimer.unref?.(); }
    saveDirty = true;
  }
  function recordPlay(bytes) {
    bytes = Math.max(0, Number(bytes) || 0);
    if (!bytes) return;
    const k = dayKey(now());
    const d = state.days[k] || (state.days[k] = { rx: 0, tx: 0 });
    d.playBytes = (Number(d.playBytes) || 0) + bytes;
    state.playCumulative += bytes;
    if (now() - lastSaveAt >= 1000) save();
    else if (!saveTimer) { saveTimer = setTimeout(() => { saveTimer = null; if (saveDirty) save(); }, 1100); saveTimer.unref?.(); }
    saveDirty = true;
  }
  function sumRange(fromKey, toKey) {
    let rx = 0, tx = 0, playBytes = 0;
    const routes = { local: { rx: 0, tx: 0 }, vps: { rx: 0, tx: 0 }, builtin: { rx: 0, tx: 0 } };
    const lines = {};
    for (let k = fromKey; k <= toKey; k = addDays(k, 1)) {
      const d = state.days[k];
      if (!d) continue;
      rx += d.rx || 0; tx += d.tx || 0; playBytes += Number(d.playBytes) || 0;
      for (const kind of Object.keys(routes)) {
        const r = d.routes?.[kind];
        if (r) { routes[kind].rx += r.rx || 0; routes[kind].tx += r.tx || 0; }
      }
      for (const [id, l] of Object.entries(d.lines || {})) {
        const x = lines[id] || (lines[id] = { id, name: l.name || id, kind: l.kind || 'vps', rx: 0, tx: 0 });
        x.name = l.name || x.name; x.rx += l.rx || 0; x.tx += l.tx || 0;
      }
    }
    for (const kind of Object.keys(routes)) routes[kind].total = routes[kind].rx + routes[kind].tx;
    const identifiedRx = routes.local.rx + routes.vps.rx + routes.builtin.rx;
    const identifiedTx = routes.local.tx + routes.vps.tx + routes.builtin.tx;
    // 其他 = 网卡总量 - 已识别（找源/转存/协议开销等）；采样时差可能短暂为负，钳到 0
    routes.other = { rx: Math.max(0, rx - identifiedRx), tx: Math.max(0, tx - identifiedTx) };
    routes.other.total = routes.other.rx + routes.other.tx;
    routes.identified = { rx: identifiedRx, tx: identifiedTx, total: identifiedRx + identifiedTx };
    const lineList = Object.values(lines)
      .map(l => ({ ...l, total: l.rx + l.tx }))
      .sort((a, b) => b.total - a.total);
    return { rx, tx, total: rx + tx, playBytes, routes, lines: lineList };
  }
  function summary() {
    const t = now();
    const today = dayKey(t);
    const todaySum = sumRange(today, today);
    const monthSum = sumRange(today.slice(0, 8) + '01', today);
    // 每条外部线路今日/本月用量与上限占比：warn>=80% 告警，over>=100% 自动选线降优先级
    const byId = new Map();
    for (const l of todaySum.lines) byId.set(l.id, { id: l.id, name: l.name, kind: l.kind, todayRx: l.rx, todayTx: l.tx, todayTotal: l.total, monthRx: 0, monthTx: 0, monthTotal: 0 });
    for (const l of monthSum.lines) {
      const x = byId.get(l.id) || { id: l.id, name: l.name, kind: l.kind, todayRx: 0, todayTx: 0, todayTotal: 0 };
      x.monthRx = l.rx; x.monthTx = l.tx; x.monthTotal = l.total; byId.set(l.id, x);
    }
    const lineStatus = [...byId.values()].map(x => {
      const dailyCapBytes = CAPS.lineDailyBytes[x.id] || CAPS.dailyBytes;
      const dailyPct = Math.round(x.todayTotal / dailyCapBytes * 1000) / 10;
      const monthlyPct = Math.round(x.monthTotal / CAPS.monthlyBytes * 1000) / 10;
      const level = (dailyPct >= 100 || monthlyPct >= 100) ? 'over'
        : (dailyPct >= 80 || monthlyPct >= 80) ? 'warn' : 'ok';
      return { ...x, dailyCapBytes, dailyPct, monthlyPct, level };
    }).sort((a, b) => Math.max(b.dailyPct, b.monthlyPct) - Math.max(a.dailyPct, a.monthlyPct));
    const weekSum = sumRange(weekStartKey(t), today);
    const yearSum = sumRange(today.slice(0, 4) + '-01-01', today);
    return {
      since: state.since, persistedAt, persistError,
      play: { today: todaySum.playBytes || 0, week: weekSum.playBytes || 0,
        month: monthSum.playBytes || 0, year: yearSum.playBytes || 0,
        cumulative: state.playCumulative },
      caps: CAPS, lineStatus,
      today: todaySum,
      week: weekSum,
      month: monthSum,
      year: yearSum, // 年度总流量（用户2027-01-01）
      cumulative: { rx: state.cumulative.rx, tx: state.cumulative.tx, total: state.cumulative.rx + state.cumulative.tx, lines: [] },
      last7: sumRange(addDays(today, -6), today),
      last30: sumRange(addDays(today, -29), today),
    };
  }
  // 备份用快照：每日桶+起始时间，进账本备份一起加密存频道/持久卷
  function snapshot() {
    return { since: state.since, days: JSON.parse(JSON.stringify(state.days || {})), cumulative: { ...state.cumulative }, playCumulative: state.playCumulative };
  }
  /** 从备份合并流量（主控迁移/恢复时补回旧流量，绝不清零现有）：
   *  - 同一统计源（since 相同，如恢复自己更新的备份）：按日取较大值；
   *  - 不同统计源（旧主控备份灌进新主控）：按日累加，但记录每个来源
   *    已贡献量，重复恢复同一份/更新的同源备份只补增量，不重复计。
   *  routes/lines 分账同样合并。返回 {days, addedRx, addedTx, mode}。 */
  function mergeSnapshot(snap, sourceId) {
    const days = snap && typeof snap === 'object' ? snap.days : null;
    if (!days || typeof days !== 'object') return { days: 0, addedRx: 0, addedTx: 0, mode: 'none' };
    const lineage = String(snap.since || sourceId || 'unknown');
    const sameLineage = !!(state.since && snap.since && String(state.since) === String(snap.since));
    if (!state.mergedTraffic) state.mergedTraffic = {};
    const contrib = sameLineage ? null
      : (state.mergedTraffic[lineage] || (state.mergedTraffic[lineage] = {}));
    let addedRx = 0, addedTx = 0, dayCount = 0;
    const mergeBucket = (target, src, seen) => {
      for (const k of ['rx', 'tx']) {
        const v = Math.max(0, Number(src && src[k]) || 0);
        if (sameLineage) {
          if (v > (target[k] || 0)) { if (target === curDay) { if (k === 'rx') addedRx += v - (target[k] || 0); else addedTx += v - (target[k] || 0); } target[k] = v; }
        } else {
          const prev = Math.max(0, Number(seen && seen[k]) || 0);
          const delta = Math.max(0, v - prev);
          if (delta) { target[k] = (target[k] || 0) + delta; if (target === curDay) { if (k === 'rx') addedRx += delta; else addedTx += delta; } }
          if (seen) seen[k] = Math.max(prev, v);
        }
      }
    };
    let curDay = null;
    for (const [key, srcDay] of Object.entries(days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !srcDay || typeof srcDay !== 'object') continue;
      dayCount++;
      const day = state.days[key] || (state.days[key] = { rx: 0, tx: 0 });
      curDay = day;
      const seenDay = contrib ? (contrib[key] || (contrib[key] = { rx: 0, tx: 0 })) : null;
      mergeBucket(day, srcDay, seenDay);
      { const pv = Math.max(0, Number(srcDay.playBytes) || 0);
        if (sameLineage) day.playBytes = Math.max(Number(day.playBytes) || 0, pv);
        else { const prev = Math.max(0, Number(seenDay && seenDay.playBytes) || 0);
          if (pv > prev) day.playBytes = (Number(day.playBytes) || 0) + (pv - prev);
          if (seenDay) seenDay.playBytes = Math.max(prev, pv); } }
      if (srcDay.routes && typeof srcDay.routes === 'object') {
        if (!day.routes) day.routes = {};
        if (seenDay && !seenDay.routes) seenDay.routes = {};
        for (const [kind, r] of Object.entries(srcDay.routes)) {
          if (!['local', 'vps', 'builtin'].includes(kind) || !r) continue;
          const t = day.routes[kind] || (day.routes[kind] = { rx: 0, tx: 0 });
          const seen = seenDay ? (seenDay.routes[kind] || (seenDay.routes[kind] = { rx: 0, tx: 0 })) : null;
          mergeBucket(t, r, seen);
        }
      }
      if (srcDay.lines && typeof srcDay.lines === 'object') {
        if (!day.lines) day.lines = {};
        if (seenDay && !seenDay.lines) seenDay.lines = {};
        for (const [id, l] of Object.entries(srcDay.lines)) {
          if (!l || typeof l !== 'object') continue;
          const t = day.lines[id] || (day.lines[id] = { name: l.name || id, kind: l.kind || 'vps', rx: 0, tx: 0 });
          if (l.name) t.name = l.name;
          const seen = seenDay ? (seenDay.lines[id] || (seenDay.lines[id] = { rx: 0, tx: 0 })) : null;
          mergeBucket(t, l, seen);
        }
      }
    }
    curDay = null;
    // 累计只增不减：取现有/快照/合并后每日桶三者最大，恢复备份绝不把累计弄小
    { let rx = 0, tx = 0;
      for (const d of Object.values(state.days || {})) { rx += Number(d && d.rx) || 0; tx += Number(d && d.tx) || 0; }
      state.cumulative.rx = Math.max(state.cumulative.rx, Number(snap.cumulative && snap.cumulative.rx) || 0, rx);
      state.cumulative.tx = Math.max(state.cumulative.tx, Number(snap.cumulative && snap.cumulative.tx) || 0, tx);
      let pb = 0;
      for (const d of Object.values(state.days || {})) pb += Number(d && d.playBytes) || 0;
      state.playCumulative = Math.max(state.playCumulative, Number(snap.playCumulative) || 0, pb); }
    if (snap.since && (!state.since || Number(snap.since) < Number(state.since))) state.since = snap.since;
    if (dayCount) save();
    return { days: dayCount, addedRx, addedTx, mode: sameLineage ? 'max' : 'add' };
  }
  return { sample, summary, record, recordPlay, snapshot, mergeSnapshot, _state: () => state };
}

// 全线路汇总（2026-12-23 用户指出流量卡只算当前服务器、今天不止这么点）：
// 每条线只报自己本机网卡（下=下载文件，上=分片上传电报，两者都计，
// 同一文件经线下载+上传约 2 倍）；主控把各线心跳上报的今日/本周/本月
// 相加，不重复计。cf-http 是 Worker 没网卡，它的字节记在主控 routes.lines
// 里（不在主控网卡总量内），单独并入不双计。
const LINE_NAMES = {
  panel: '主控本机', was: 'IDX老主控', idx: 'idx线',
  'idx-fr': 'idx-fr线', 'vela-hk': '香港线', 'idx-tw': 'idx-tw线',
  'uk-test': '旧金山线', 'vps-film': '影视VPS',
  'cf-http': 'cf-http线', 'vps-us': '美国VPS',
  'uk-test-sin': '新加坡测试线', 'uk-test-was': '华盛顿测试线', sin: '新加坡线',
  'idx-ts-probe': '🛰️测源专线', 'idx-ts-download': '888新增下载线',
};
const num = v => Math.max(0, Number(v) || 0);
function periodOf(x) {
  const rx = num(x && x.rx), tx = num(x && x.tx);
  return { rx, tx, total: rx + tx };
}
/** local=本机 summary()，rows=app_workers 心跳行
 *  [{worker_id, mode, heartbeat_at, traffic:{at,day,today,week,month}}]。
 *  opts: {localId, now}。上报过期（at 早于该周期起点）不计入该周期，
 *  防离线线旧数字冒充今日；今日有心跳/在线的线都列出，离线标注。 */
function aggregateTraffic(local, rows, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const localId = String(opts.localId || 'panel');
  const todayKey = dayKey(now);
  const dayStart = Date.parse(todayKey + 'T00:00:00+08:00');
  const weekStart = Date.parse(weekStartKey(now) + 'T00:00:00+08:00');
  const monthStart = Date.parse(todayKey.slice(0, 8) + '01T00:00:00+08:00');
  const yearStart = Date.parse(todayKey.slice(0, 4) + '-01-01T00:00:00+08:00');
  const starts = { today: dayStart, week: weekStart, month: monthStart, year: yearStart };
  const lines = [];
  const seen = new Set();
  let orphanYear = { rx: 0, tx: 0 }; // 本年有流量但本月没心跳的旧线：不列行，年度总数不丢（用户2027-01-01）
  let orphanCum = { rx: 0, tx: 0 }; // 累计同理：旧线消失累计也不能清零/变小
  const play = { today: 0, week: 0, month: 0, year: 0, cumulative: 0 }; // 外部播放分项（已含在网卡总量，不重复加）
  const playByLine = {}; // 每线播放五周期，主控地板按线取大防重启清零（2027-01-02）
  const addPlay = (src, onlyCum) => { if (!src || typeof src !== 'object') return;
    for (const p of ['today', 'week', 'month', 'year', 'cumulative'])
      if (!onlyCum || p === 'cumulative') play[p] += Math.max(0, Number(src[p]) || 0); };
  addPlay(local && local.play);
  if (local && local.play) playByLine[localId] = { ...local.play };
  const pushLine = (id, src, extra = {}) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const line = { id, name: LINE_NAMES[id] || id, ...extra };
    for (const p of ['today', 'week', 'month', 'year', 'cumulative']) line[p] = periodOf(src && src[p]);
    lines.push(line);
  };
  // 本机一行（cap0 主控应很小；老主控 was 本机即它自己网卡）
  pushLine(localId, local, { local: true, online: true, heartbeatAt: now, mode: 'primary' });
  for (const r of Array.isArray(rows) ? rows : []) {
    const id = String((r && (r.worker_id || r.workerId || r.id)) || '');
    if (!id || id === localId || id === 'cf-http') continue; // cf 无网卡，下面单独并入
    const hb = r.heartbeat_at ? new Date(r.heartbeat_at).getTime()
      : Number(r.heartbeatAt) || 0;
    const rep = (r.traffic && typeof r.traffic === 'object') ? r.traffic : null;
    const at = rep ? Number(rep.at) || hb : 0;
    // 本月内没心跳的旧线不列（已删/长期离线），免得面板堆死线；但本年流量并入年度总数，不随月度消失
    if (!hb || hb < monthStart) {
      if (rep && at >= yearStart) { const y = periodOf(rep.year || rep.month); orphanYear.rx += y.rx; orphanYear.tx += y.tx; }
      if (rep) { const c = periodOf(rep.cumulative || rep.year || rep.month); orphanCum.rx += c.rx; orphanCum.tx += c.tx; addPlay(rep.play, true); if (rep.play) playByLine[id] = { cumulative: Math.max(0, Number(rep.play.cumulative) || 0) }; }
      continue;
    }
    const src = {};
    for (const p of ['today', 'week', 'month', 'year'])
      src[p] = (rep && at >= starts[p] && (p !== 'today' || rep.day === todayKey)) ? rep[p] : null;
    if (!src.year && rep && at >= yearStart) src.year = rep.month; // 老代码线还没上报year，先用本月兜底不让年度变小
    src.cumulative = rep ? (rep.cumulative || rep.year || rep.month) : null; // 累计不看周期起点，老线用年/本月兜底
    if (rep && rep.play) { const pp = {};
      for (const p of ['today', 'week', 'month', 'year'])
        pp[p] = (at >= starts[p] && (p !== 'today' || rep.day === todayKey)) ? rep.play[p] : 0;
      pp.cumulative = rep.play.cumulative; addPlay(pp); playByLine[id] = { ...pp }; }
    pushLine(id, src, {
      online: now - hb < 5 * 60e3, heartbeatAt: hb,
      mode: String(r.mode || ''), reported: !!rep,
      capped: String(r.mode || '').includes('traffic-capped'), probe: (rep && rep.probe) || null,
    });
  }
  // cf-http 无网卡上报：用本机 routes.lines 里的 cf 字节（今日/本月）
  if (!seen.has('cf-http')) {
    const lt = (local && local.today && local.today.lines || []).find(l => l.id === 'cf-http');
    const lw = (local && local.week && local.week.lines || []).find(l => l.id === 'cf-http');
    const lm = (local && local.month && local.month.lines || []).find(l => l.id === 'cf-http');
    const row = (Array.isArray(rows) ? rows : [])
      .find(r => String(r && (r.worker_id || r.workerId || r.id)) === 'cf-http');
    const hb = row && row.heartbeat_at ? new Date(row.heartbeat_at).getTime() : 0;
    const ly = (local && local.year && local.year.lines || []).find(l => l.id === 'cf-http');
    if (lt || lw || lm || hb >= monthStart) pushLine('cf-http', { today: lt, week: lw, month: lm, year: ly, cumulative: ly }, {
        online: hb ? now - hb < 5 * 60e3 : false, heartbeatAt: hb || null,
        mode: 'cf-http', reported: !!(lt || lm),
      });
  }
  const sum = p => lines.reduce((a, l) => ({
    rx: a.rx + l[p].rx, tx: a.tx + l[p].tx, total: a.total + l[p].total,
  }), { rx: 0, tx: 0, total: 0 });
  // 测源执行在香港线（P2P正常），状态合并显示到青色测源专线行；香港优先、测源中优先、最新优先
  const __probes=lines.filter(l=>l.probe).map(l=>l.probe)
    .sort((x,y)=>((x.executor==='vela-hk'?0:1)-(y.executor==='vela-hk'?0:1))||((x.idle?1:0)-(y.idle?1:0))||((Number(y.at)||0)-(Number(x.at)||0)));
  const __probeRow=lines.find(l=>l.id==='idx-ts-probe');
  if(__probeRow&&__probes.length){ __probeRow.probe=__probes[0]; if(now-(Number(__probes[0].at)||0)<5*60e3) __probeRow.online=true; }
  // 测源专线独一无二：永远钉在各线路最前（用户2027-01-01定），其余按流量
  lines.sort((a, b) => ((a.id === 'idx-ts-probe' ? 0 : 1) - (b.id === 'idx-ts-probe' ? 0 : 1))
    || (b.today.total - a.today.total)
    || (b.month.total - a.month.total) || a.id.localeCompare(b.id));
  return {
    aggregate: true, at: now, day: todayKey,
    since: local ? local.since : null,
    caps: local ? local.caps : null,
    lineStatus: local ? local.lineStatus : [],
    today: sum('today'), week: sum('week'), month: sum('month'),
    year: (() => { const y = sum('year'); return { rx: y.rx + orphanYear.rx, tx: y.tx + orphanYear.tx, total: y.total + orphanYear.rx + orphanYear.tx }; })(),
    // 累计兜底不小于任一周期（跨年时本周含去年尾巴、各线历史未补齐前累计不能比本周还小）
    cumulative: (() => { const c = sum('cumulative');
      let rx = c.rx + orphanCum.rx, tx = c.tx + orphanCum.tx;
      for (const p of ['today', 'week', 'month', 'year']) { const x = sum(p); rx = Math.max(rx, x.rx); tx = Math.max(tx, x.tx); }
      return { rx, tx, total: rx + tx }; })(),
    lines, play, playByLine,
    local: local ? { today: periodOf(local.today), week: periodOf(local.week), month: periodOf(local.month), year: periodOf(local.year), cumulative: periodOf(local.cumulative || local.year) } : null,
  };
}


/** 外部播放地板（2027-01-02 用户:今天用了很多外部播放面板仅2048字节）：
 * 组装线无卷重启/旧代码未报 play 时今日数会掉回近0。主控按线存五周期最大值
 * （周期键变化自动换新周期），汇总取 max(上报,地板)，只增不减不清零。
 * stored={lines:{id:{today:{k,v},week:{k,v},month:{k,v},year:{k,v},cumulative:v}}} */
function applyPlayFloor(body, stored, now = Date.now()) {
  const keys = { today: dayKey(now), week: weekStartKey(now),
    month: dayKey(now).slice(0, 8), year: dayKey(now).slice(0, 4) };
  const out = { lines: {} };
  const prev = (stored && stored.lines) || {};
  const ids = new Set([...Object.keys(prev), ...Object.keys(body.playByLine || {})]);
  const play = { today: 0, week: 0, month: 0, year: 0, cumulative: 0 };
  for (const id of ids) {
    const rep = (body.playByLine || {})[id] || {};
    const old = prev[id] || {};
    const line = {};
    for (const p of ['today', 'week', 'month', 'year']) {
      const oldV = old[p] && old[p].k === keys[p] ? Math.max(0, Number(old[p].v) || 0) : 0;
      const v = Math.max(oldV, Math.max(0, Number(rep[p]) || 0));
      line[p] = { k: keys[p], v }; play[p] += v;
    }
    line.cumulative = Math.max(Math.max(0, Number(old.cumulative) || 0),
      Math.max(0, Number(rep.cumulative) || 0), line.year.v);
    play.cumulative += line.cumulative;
    out.lines[id] = line;
  }
  play.cumulative = Math.max(play.cumulative, play.year, play.today);
  body.play = play;
  return out;
}

module.exports = { applyPlayFloor, createTraffic, parseNetDev, dayKey, weekStartKey, addDays, classifyRoute, aggregateTraffic, LINE_NAMES };
