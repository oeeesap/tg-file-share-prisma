'use strict';
/**
 * 主控账本防堵（2026-12-28 19:50 重启后堵 35 分钟实证）：
 * 无卷重启本地无备份 → 开机 2 分钟整表导出 + 启动期一堆查库定时器并发抢
 * 3 连接池，Promise.race 超时不取消底层查询，超时查询仍占池、新查询排队
 * 超时重发，自我堵死（tasks={}、各线心跳写不进账本、流量冻结）。
 * 本模块三件：重查询并发闸（最多 2，等待超时放行防死锁）、开机补备份
 * 延迟+守卫判断、启动错峰偏移。心跳/完成通知/claim 等轻查询不走闸。
 */

// 重查询并发闸：同时最多 max 条；排队超过 waitMs 直接放行（宁可多一条
// 查询也不能让面板/备份死等，闸是防堵不是限流铁律）。
function createHeavyGate({ max = 2, waitMs = 20000 } = {}) {
  let running = 0;
  const queue = [];
  function acquire(waitOverride) {
    if (running < max) { running++; return Promise.resolve(true); }
    return new Promise(resolve => {
      const item = { resolve, timer: null };
      item.timer = setTimeout(() => {
        const i = queue.indexOf(item);
        if (i >= 0) queue.splice(i, 1);
        resolve(false); // 等太久放行，不占名额
      }, waitOverride || waitMs);
      if (item.timer.unref) item.timer.unref();
      queue.push(item);
    });
  }
  function release(tookSlot) {
    if (!tookSlot) return;
    running = Math.max(0, running - 1);
    const next = queue.shift();
    if (next) { clearTimeout(next.timer); running++; next.resolve(true); }
  }
  async function run(fn, waitOverride) {
    const took = await acquire(waitOverride);
    try { return await fn(); } finally { release(took); }
  }
  async function runExclusive(fn, waitOverride) { // 等不到名额延后，不放行堵池
    const took = await acquire(waitOverride);
    if (!took) return null;
    try { return await fn(); } finally { release(took); }
  }
  return { run, runExclusive, state: () => ({ running, queued: queue.length, max }) };
}

// 开机补备份延迟：启动后 15–30 分钟随机错峰，不再开机 2 分钟整表导出。
function bootBackupDelayMs(rand = Math.random) {
  return Math.round((15 + rand() * 15) * 60000);
}

/**
 * 自动备份 tick 该不该跑（纯判断，可测）：
 * - 本地有备份且未到 12 小时周期 → 不跑
 * - 开机补备份（本地无文件但未到期）：开机年龄 < 延迟 → 等；流量守卫
 *   level≥1 → 等守卫降（影子同步本就暂停，不强求本地文件；频道里
 *   上一份备份还在，数据安全）
 * - 已到期（≥12 小时）：守卫 level≥1 且距上次成功 <24 小时 → 延后到
 *   下个 tick；≥24 小时没成功过 → 守卫再高也跑（备份永不砍）
 * 手动备份/一键整合不走这里，照旧立即跑。
 */
function autoBackupDecision({ hasLocal, lastOkAt, now, intervalMs, bootAgeMs, bootDelayMs, guardLevel, channelOk }) {
  const last = lastOkAt ? Date.parse(lastOkAt) : NaN;
  const sinceLast = Number.isFinite(last) ? now - last : Infinity;
  const due = sinceLast >= intervalMs;
  if (hasLocal && !due) return { run: false, reason: 'not-due' };
  // 断假死循环（2027-01-02）：无卷主控重启丢本地文件，但频道分卷备份已
  // 确认送达且未到期时绝不 boot-fill 整表导出（导出同步段曾堵死事件循环
  // 半小时一假死自循环）；频道可分卷拼齐回取，本地文件非唯一来源。
  // 到期或频道未确认才补，备份永不砍。
  if (!due && channelOk) return { run: false, reason: 'not-due-channel-ok' };
  if (!due && bootAgeMs < bootDelayMs) return { run: false, reason: 'boot-delay' };
  if (guardLevel >= 1 && sinceLast < 24 * 3600000) return { run: false, reason: 'traffic-guard' };
  return { run: true, reason: due ? 'due' : 'boot-fill' };
}

// 启动错峰（毫秒）：面板预热/流量汇总/流量账本同步首次执行错开，
// 不再开机 12 秒全挤一起抢池。面板首次打开仍可按需触发刷新。
const BOOT_STAGGER_MS = { panelWarm: 45000, trafficAll: 90000, trafficLedger: 150000 };

/**
 * 重查询真取消：交互事务里 SET LOCAL statement_timeout，超时由 Postgres
 * 取消语句本身、连接立刻回池，不再靠 race 干等 socket_timeout。
 * fn 收到事务客户端（$queryRawUnsafe 等照旧可用）。prisma 无 $transaction
 * （测试假件）时直跑 fn。txTimeoutMs 是事务总时长上限，须大于单语句上限。
 */
async function withStatementTimeout(prisma, statementMs, txTimeoutMs, fn) {
  if (!prisma || typeof prisma.$transaction !== 'function') return fn(prisma);
  return prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.max(1000, Math.trunc(statementMs))}`);
    return fn(tx);
  }, { maxWait: 15000, timeout: Math.max(txTimeoutMs || 0, statementMs + 30000) });
}

module.exports = { createHeavyGate, bootBackupDelayMs, autoBackupDecision, BOOT_STAGGER_MS, withStatementTimeout };
