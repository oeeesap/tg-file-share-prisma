'use strict';
/** 服务器流量监测：采样 /proc/net/dev 网卡累计计数（非 lo），增量按北京时间记入每日桶。
 *  持久化到 DATA_DIR/traffic.json，重启不丢；网卡计数清零（容器重启）时以当前值计增量。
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
  let state = { last: null, days: {}, since: null, mergedTraffic: {} };
  // 主文件损坏/丢失时回退 .bak，计数绝不因重启清零（用户规则：所有数据不能随便清除）
  for (const f of [file, file + '.bak']) {
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (raw && typeof raw === 'object' && raw.days) {
        state = { last: raw.last || null, days: raw.days || {}, since: raw.since || null,
          mergedTraffic: raw.mergedTraffic || {} };
        break;
      }
    } catch {}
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
    const drx = cur.rx >= state.last.rx ? cur.rx - state.last.rx : cur.rx;
    const dtx = cur.tx >= state.last.tx ? cur.tx - state.last.tx : cur.tx;
    if (drx || dtx) {
      const k = dayKey(t);
      const d = state.days[k] || (state.days[k] = { rx: 0, tx: 0 });
      d.rx += drx; d.tx += dtx;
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
  function sumRange(fromKey, toKey) {
    let rx = 0, tx = 0;
    const routes = { local: { rx: 0, tx: 0 }, vps: { rx: 0, tx: 0 }, builtin: { rx: 0, tx: 0 } };
    const lines = {};
    for (let k = fromKey; k <= toKey; k = addDays(k, 1)) {
      const d = state.days[k];
      if (!d) continue;
      rx += d.rx || 0; tx += d.tx || 0;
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
    return { rx, tx, total: rx + tx, routes, lines: lineList };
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
    return {
      since: state.since, persistedAt, persistError,
      caps: CAPS, lineStatus,
      today: todaySum,
      week: sumRange(weekStartKey(t), today),
      month: monthSum,
      last7: sumRange(addDays(today, -6), today),
      last30: sumRange(addDays(today, -29), today),
    };
  }
  // 备份用快照：每日桶+起始时间，进账本备份一起加密存频道/持久卷
  function snapshot() {
    return { since: state.since, days: JSON.parse(JSON.stringify(state.days || {})) };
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
    if (snap.since && (!state.since || Number(snap.since) < Number(state.since))) state.since = snap.since;
    if (dayCount) save();
    return { days: dayCount, addedRx, addedTx, mode: sameLineage ? 'max' : 'add' };
  }
  return { sample, summary, record, snapshot, mergeSnapshot, _state: () => state };
}

module.exports = { createTraffic, parseNetDev, dayKey, weekStartKey, addDays, classifyRoute };
