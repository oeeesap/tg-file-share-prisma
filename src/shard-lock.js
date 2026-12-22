'use strict';
/**
 * 补分片单 owner 锁（用户 2026-12-20 重要指令）：
 * 一条线补了，不能同样 2 条线去补同一个分片；已补好的另一线识别并跳过。
 * 同一文件同一分片（镜像回填/缺口补片/转码/海报）只能一个 owner 在补，
 * 另一线不得同时补；失败/过期后才可由另一线顺序接管，不并行。
 *
 * 实现：账本 Postgres shard_locks 表原子抢占（INSERT ON CONFLICT 带过期条件），
 * owner 带进程随机后缀，重启新旧进程重叠也不会同名误认。无账本时内存兜底
 * （本地测试/单机）。抢不到 = 别人正在补，本线跳过或等待顺序接管，
 * 绝不并行补同一片。锁有 TTL + 心跳续租，owner 崩了过期自动可接管。
 */
const crypto = require('crypto');

const sharedMem = new Map(); // 无账本兜底：同进程多实例共享，模拟账本锁
function createShardLock({ getPrisma, ownerId } = {}) {
  const lineId = String(ownerId || 'line');
  const owner = lineId + ':' + process.pid + ':'
    + crypto.randomBytes(4).toString('hex');
  const mem = sharedMem;
  let tableReady = false;

  async function ensureTable(prisma) {
    if (tableReady) return;
    // Aiven 先做影子账本时 ensureShadowTables 建的 shard_locks 是 owner_id 列，
    // 切生产后本模块要 owner 列（2026-12-22 实测 column "owner" does not exist，
    // 暂停自动入队扫描被锁报错拖死）。启动自愈：补 owner 列、owner_id 回填、
    // owner_id 去 NOT NULL（否则只写 owner 的 INSERT 也会失败）。
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS shard_locks (
      lock_key TEXT PRIMARY KEY, owner TEXT,
      expires_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await prisma.$executeRawUnsafe(
      'ALTER TABLE shard_locks ADD COLUMN IF NOT EXISTS owner TEXT');
    await prisma.$executeRawUnsafe(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name='shard_locks' AND column_name='owner_id') THEN
        UPDATE shard_locks SET owner = COALESCE(owner, owner_id);
        ALTER TABLE shard_locks ALTER COLUMN owner_id DROP NOT NULL;
      END IF;
    END $$`);
    tableReady = true;
  }

  /** 抢锁。true=本线是 owner 可以补；false=已有人在补（同进程另一执行也算），
   *  跳过/等待顺序接管。续租走 renew，不能用 claim 冒充。 */
  async function claim(key, ttlMs = 5 * 60 * 1000) {
    const prisma = getPrisma && getPrisma();
    if (!prisma) {
      const cur = mem.get(key);
      if (cur && cur.expiresAt > Date.now() && !cur.owner.startsWith(lineId + ':')) return false;
      mem.set(key, { owner, expiresAt: Date.now() + ttlMs });
      return true;
    }
    await ensureTable(prisma);
    const rows = await prisma.$queryRawUnsafe(
      `INSERT INTO shard_locks (lock_key, owner, expires_at, updated_at)
       VALUES ($1, $2, now() + ($3::int * INTERVAL '1 millisecond'), now())
       ON CONFLICT (lock_key) DO UPDATE
         SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at, updated_at = now()
         WHERE shard_locks.expires_at < now() OR shard_locks.owner LIKE $4
       RETURNING owner`, key, owner, Math.round(ttlMs), lineId + ':%');
    return !!(rows && rows.length && rows[0].owner === owner);
  }

  /** owner 心跳续租（长补片防过期被接管）。 */
  async function renew(key, ttlMs = 5 * 60 * 1000) {
    const prisma = getPrisma && getPrisma();
    if (!prisma) {
      const cur = mem.get(key);
      if (!cur || cur.owner !== owner) return false;
      cur.expiresAt = Date.now() + ttlMs;
      return true;
    }
    const n = await prisma.$executeRawUnsafe(
      `UPDATE shard_locks SET expires_at = now() + ($3::int * INTERVAL '1 millisecond'),
         updated_at = now() WHERE lock_key=$1 AND owner=$2`,
      key, owner, Math.round(ttlMs)).catch(() => 0);
    return Number(n) > 0;
  }

  async function release(key) {
    const prisma = getPrisma && getPrisma();
    if (!prisma) {
      const cur = mem.get(key);
      if (cur && cur.owner === owner) mem.delete(key);
      return;
    }
    await prisma.$executeRawUnsafe(
      'DELETE FROM shard_locks WHERE lock_key=$1 AND owner=$2', key, owner).catch(() => {});
  }

  /**
   * 持锁执行。抢不到返回 {skipped:true} 不执行 fn（另一线正在补同一片）。
   * fn 抛错也释放锁，另一线随后可顺序接管；已补好的由调用方查记录跳过。
   */
  async function withLock(key, ttlMs, fn) {
    if (!await claim(key, ttlMs)) return { skipped: true };
    const beat = setInterval(() => { renew(key, ttlMs).catch(() => {}); },
      Math.max(5000, Math.floor(ttlMs / 3)));
    beat.unref?.();
    try {
      return { skipped: false, result: await fn() };
    } finally {
      clearInterval(beat);
      await release(key);
    }
  }

  return { claim, renew, release, withLock, owner, _mem: mem };
}

/** 同进程同 key 并发只执行一次（海报转存入口用）：后来者共享同一结果，
 *  失败清掉，后续请求可重试接管。 */
function singleFlight(map, key, fn) {
  if (map.has(key)) return map.get(key);
  const p = (async () => fn())();
  map.set(key, p);
  p.catch(() => {}).finally(() => { if (map.get(key) === p) map.delete(key); });
  return p;
}

module.exports = { createShardLock, singleFlight };
