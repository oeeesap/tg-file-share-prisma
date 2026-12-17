'use strict';
/** 服务器流量监测：采样 /proc/net/dev 网卡累计计数（非 lo），增量按北京时间记入每日桶。
 *  持久化到 DATA_DIR/traffic.json，重启不丢；网卡计数清零（容器重启）时以当前值计增量。
 *  首次采样只建基线，不把开机以来历史算进今天。 */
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

function createTraffic({ dataDir, readNetDev, nowFn } = {}) {
  const file = path.join(dataDir || '/data', 'traffic.json');
  const read = readNetDev || (() => parseNetDev(fs.readFileSync('/proc/net/dev', 'utf8')));
  const now = nowFn || Date.now;
  let state = { last: null, days: {}, since: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') state = { last: raw.last || null, days: raw.days || {}, since: raw.since || null };
  } catch {}
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {}
  }
  function sample() {
    let cur = null;
    try { cur = read(); } catch {}
    if (!cur) return summary();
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
  function sumRange(fromKey, toKey) {
    let rx = 0, tx = 0;
    for (let k = fromKey; k <= toKey; k = addDays(k, 1)) {
      const d = state.days[k];
      if (d) { rx += d.rx || 0; tx += d.tx || 0; }
    }
    return { rx, tx, total: rx + tx };
  }
  function summary() {
    const t = now();
    const today = dayKey(t);
    return {
      since: state.since,
      today: sumRange(today, today),
      week: sumRange(weekStartKey(t), today),
      month: sumRange(today.slice(0, 8) + '01', today),
      last7: sumRange(addDays(today, -6), today),
      last30: sumRange(addDays(today, -29), today),
    };
  }
  return { sample, summary, _state: () => state };
}

module.exports = { createTraffic, parseNetDev, dayKey, weekStartKey, addDays };
