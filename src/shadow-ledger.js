'use strict';
/** Aiven 影子账本：只导入/只读回放，不切生产、不写生产。
 * 连接串由管理员在 /setup 填，AES-256-GCM(scrypt(管理密码)) 加密存持久卷 cfg，
 * 不回显、不进日志/GitHub。连接池固定 2；Aiven max_connections=20，多实例共用。 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ledgerBackup = require('./backup');

const POOL_LIMIT = 2;
const TABLES = ledgerBackup.TABLES;
const PK = { FileShare: 'id', offline_tasks: 'id', file_variants: 'id', tv_channels: 'id', tv_meta: 'key', dedupe_log: 'id', dedupe_counter: 'id' };
const q = n => '"' + String(n).replace(/"/g, '""') + '"';

function normalizeUrl(raw) {
  let u = String(raw || '').trim().replace(/^(SHADOW_DATABASE_URL|DATABASE_URL)\s*=\s*/i, '').trim();
  if ((u.startsWith('"') && u.endsWith('"')) || (u.startsWith("'") && u.endsWith("'"))) u = u.slice(1, -1).trim();
  return u;
}
function urlFingerprint(raw) {
  const u = new URL(normalizeUrl(raw));
  return [u.protocol, u.hostname.toLowerCase(), u.port || '5432', decodeURIComponent(u.pathname), decodeURIComponent(u.username)].join('|');
}
function assertShadowUrl(raw, productionUrl) {
  const u = normalizeUrl(raw);
  if (!/^postgres(ql)?:\/\//i.test(u)) throw new Error('影子连接串格式不对，应以 postgres:// 开头');
  let parsed; try { parsed = new URL(u); } catch { throw new Error('影子连接串解析不了，检查是否复制完整'); }
  if (!parsed.hostname || !parsed.username || !parsed.password) throw new Error('影子连接串不完整（缺主机/用户/密码）');
  if (productionUrl && urlFingerprint(u) === urlFingerprint(productionUrl))
    throw new Error('影子库不能和生产库是同一个，已拒绝');
  return u;
}
function sameDatabaseUrl(a, b) {
  try { return !!a && !!b && urlFingerprint(a) === urlFingerprint(b); } catch { return false; }
}
// 影子转生产前计数比对：返回不一致的表清单（空数组=一致），不一致就拒绝切换
function countsDiff(shadowCounts, productionCounts) {
  const diff = [];
  for (const t of TABLES) {
    const sh = Number(shadowCounts?.[t]), pr = Number(productionCounts?.[t]);
    if (!Number.isFinite(sh) || !Number.isFinite(pr) || sh !== pr)
      diff.push({ table: t, shadow: Number.isFinite(sh) ? sh : null, production: Number.isFinite(pr) ? pr : null });
  }
  return diff;
}
function withPoolLimit(raw, limit = POOL_LIMIT) {
  const u = new URL(normalizeUrl(raw));
  u.searchParams.set('connection_limit', String(Math.max(1, Math.min(2, Number(limit) || POOL_LIMIT))));
  u.searchParams.set('pool_timeout', '10');
  if (!u.searchParams.get('sslmode')) u.searchParams.set('sslmode', 'require');
  return u.toString();
}
function encryptUrl(url, password) {
  if (!password) throw new Error('先设管理密码，影子连接串才能加密保存');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(String(password), salt, 32);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(String(url), 'utf8'), c.final()]);
  return JSON.stringify({ v: 1, kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'), body: body.toString('base64') });
}
function decryptUrl(enc, password) {
  const h = JSON.parse(String(enc || ''));
  const key = crypto.scryptSync(String(password || ''), Buffer.from(h.salt, 'base64'), 32);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(h.iv, 'base64'));
  d.setAuthTag(Buffer.from(h.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(h.body, 'base64')), d.final()]).toString('utf8');
}
const sanitize = (msg, url) => String(msg || '').split(url || '\0').join('[影子连接串]')
  .replace(/postgres(ql)?:\/\/\S+/gi, '[影子连接串]').slice(0, 300);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
function chunkStats(rows, field) {
  let chunks = 0, bytes = 0; const parts = [];
  for (const r of rows || []) {
    let arr = []; try { arr = JSON.parse(r[field] || '[]'); } catch {}
    if (!Array.isArray(arr)) arr = [];
    chunks += arr.length;
    for (const c of arr) { bytes += Number(c.size || 0) || 0; parts.push(`${r.shortCode || r.share_code || r.id}:${c.messageId || ''}:${c.size || ''}`); }
  }
  return { chunks, bytes, hash: sha(parts.sort().join('\n')) };
}
function summarizeTables(tables) {
  const shares = tables.FileShare || [], tasks = tables.offline_tasks || [];
  return {
    counts: Object.fromEntries(TABLES.map(t => [t, (tables[t] || []).length])),
    shareCodeHash: sha(shares.map(r => r.shortCode).sort().join('\n')),
    shareChunks: chunkStats(shares, 'chunks'),
    taskChunks: chunkStats(tasks, 'chunks_json'),
    taskStatus: tasks.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {}),
  };
}
async function ensureShadowTables(db) {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS "FileShare" ("id" TEXT NOT NULL,"shortCode" TEXT NOT NULL,"fileName" TEXT NOT NULL,"mimeType" TEXT,"sizeBytes" BIGINT,"telegramFileId" TEXT NOT NULL,"telegramFileUniqueId" TEXT,"chatId" TEXT,"messageId" INTEGER,"uploaderId" TEXT,"caption" TEXT,"downloads" INTEGER NOT NULL DEFAULT 0,"isPublic" BOOLEAN NOT NULL DEFAULT true,"expiresAt" TIMESTAMP(3),"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"chunks" TEXT,"downloadWorker" TEXT,CONSTRAINT "FileShare_pkey" PRIMARY KEY ("id"))`,
    'CREATE UNIQUE INDEX IF NOT EXISTS "FileShare_shortCode_key" ON "FileShare"("shortCode")',
    `CREATE TABLE IF NOT EXISTS offline_tasks (id TEXT PRIMARY KEY,link TEXT NOT NULL,kind TEXT NOT NULL,name TEXT NOT NULL,size BIGINT,hash TEXT,status TEXT NOT NULL DEFAULT 'downloading',progress DOUBLE PRECISION NOT NULL DEFAULT 0,error TEXT DEFAULT '',share_code TEXT DEFAULT '',created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,mode TEXT DEFAULT '',uploaded_bytes BIGINT DEFAULT 0,chunk_count INTEGER DEFAULT 0,chunks_json TEXT DEFAULT '',stream_state TEXT DEFAULT '',assigned_worker TEXT DEFAULT '',worker_id TEXT DEFAULT '',speed_kbs DOUBLE PRECISION DEFAULT 0,lease_until TIMESTAMP(3),heartbeat_at TIMESTAMP(3))`,
    `CREATE TABLE IF NOT EXISTS file_variants (id TEXT PRIMARY KEY,share_code TEXT NOT NULL,quality INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'queued',progress DOUBLE PRECISION NOT NULL DEFAULT 0,size BIGINT,chunks_json TEXT DEFAULT '',error TEXT DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(share_code,quality))`,
    `CREATE TABLE IF NOT EXISTS tv_channels (id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL,logo TEXT DEFAULT '',group_name TEXT DEFAULT '未分组',favorite BOOLEAN DEFAULT FALSE,sort INT DEFAULT 0,created_at TIMESTAMPTZ DEFAULT NOW())`,
    'CREATE TABLE IF NOT EXISTS tv_meta (key TEXT PRIMARY KEY,value TEXT)',
    `CREATE TABLE IF NOT EXISTS dedupe_log (id TEXT PRIMARY KEY,name TEXT DEFAULT '',keeper_name TEXT DEFAULT '',keeper_status TEXT DEFAULT '',reason TEXT DEFAULT '',via TEXT DEFAULT '',worker_id TEXT DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
    'CREATE INDEX IF NOT EXISTS dedupe_log_created_idx ON dedupe_log(created_at DESC)',
    `CREATE TABLE IF NOT EXISTS dedupe_counter (id INTEGER PRIMARY KEY,n BIGINT NOT NULL DEFAULT 0)`,
    // 列名必须与 src/shard-lock.js 一致（owner，不是 owner_id）：影子切生产后
    // 锁表直接沿用，列名不一致会 column "owner" does not exist（2026-12-22）
    `CREATE TABLE IF NOT EXISTS shard_locks (lock_key TEXT PRIMARY KEY,owner TEXT,expires_at TIMESTAMP(3) NOT NULL,updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    'ALTER TABLE shard_locks ADD COLUMN IF NOT EXISTS owner TEXT',
  ];
  for (const sql of ddl) await db.$executeRawUnsafe(sql);
}
// 影子同步：批量 upsert + 删除影子多余行（只动影子库；调用前已校验 != 生产）
// 逐行 upsert 跨区每行一个往返，575 行实测约 3 分钟，超过代理超时后页面只显示
// 「失败」而后台其实还在跑（2026-12-20 实测最终校验通过）。改多行批量，
// 按列组合分组，限制批行数/参数量/体积；批失败退回逐行定位坏行。
async function syncSnapshot(db, data, onProgress) {
  await ensureShadowTables(db);
  const result = {};
  const totalRows = TABLES.reduce((n, t) => n + (Array.isArray(data.tables?.[t]) ? data.tables[t].length : 0), 0);
  let doneRows = 0;
  const progress = (table) => { if (onProgress) onProgress({ table, doneRows, totalRows }); };
  for (const t of TABLES) {
    const rows = Array.isArray(data.tables?.[t]) ? data.tables[t] : [];
    const cols = await db.$queryRawUnsafe(
      'SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', 'public', t);
    const typeOf = Object.fromEntries(cols.map(c => [c.column_name, c.data_type]));
    let upserted = 0, failed = 0; const errors = [];
    const noteFail = (row, e) => { failed++; if (errors.length < 3) errors.push(String(e.message || e).slice(0, 160)); };
    const groups = new Map();
    for (const row of rows) {
      const keys = Object.keys(row).filter(k => k in typeOf);
      if (!keys.length || !keys.includes(PK[t])) { noteFail(row, new Error('缺少主键列')); doneRows++; continue; }
      const gk = keys.join('\x00');
      if (!groups.has(gk)) groups.set(gk, { keys, rows: [] });
      groups.get(gk).rows.push(row);
    }
    for (const { keys, rows: grows } of groups.values()) {
      const updates = keys.filter(k => k !== PK[t]);
      const conflict = ` ON CONFLICT (${q(PK[t])}) DO ${updates.length ? 'UPDATE SET ' + updates.map(k => `${q(k)}=EXCLUDED.${q(k)}`).join(',') : 'NOTHING'}`;
      let batch = [], batchBytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        const cur = batch; batch = []; batchBytes = 0;
        const params = [];
        const tuples = cur.map(row => '(' + keys.map(k => { params.push(ledgerBackup.coerceValue(row[k], typeOf[k])); return '$' + params.length; }).join(',') + ')');
        try {
          await db.$executeRawUnsafe(`INSERT INTO ${q(t)} (${keys.map(q).join(',')}) VALUES ${tuples.join(',')}${conflict}`, ...params);
          upserted += cur.length;
        } catch (batchErr) {
          if (cur.length === 1) noteFail(cur[0], batchErr);
          else for (const row of cur) {
            try {
              await db.$executeRawUnsafe(`INSERT INTO ${q(t)} (${keys.map(q).join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})${conflict}`,
                ...keys.map(k => ledgerBackup.coerceValue(row[k], typeOf[k])));
              upserted++;
            } catch (e) { noteFail(row, e); }
          }
        }
        doneRows += cur.length; progress(t);
      };
      for (const row of grows) {
        const approx = JSON.stringify(row).length;
        if (batch.length && (batch.length >= 25 || (batch.length + 1) * keys.length > 4000 || batchBytes + approx > 512 * 1024)) await flush();
        batch.push(row); batchBytes += approx;
      }
      await flush();
    }
    const ids = rows.map(r => r[PK[t]]).filter(v => v != null).map(String);
    let pruned = 0;
    if (ids.length) pruned = Number(await db.$executeRawUnsafe(
      `DELETE FROM ${q(t)} WHERE ${q(PK[t])}::text <> ALL($1::text[])`, ids)) || 0;
    else pruned = Number(await db.$executeRawUnsafe(`DELETE FROM ${q(t)}`)) || 0;
    result[t] = { total: rows.length, upserted, pruned, failed, ...(errors.length ? { errors } : {}) };
    progress(t);
  }
  return result;
}
async function readTables(db) {
  const tables = {};
  for (const t of TABLES) tables[t] = ledgerBackup.encodeRows(await db.$queryRawUnsafe(`SELECT * FROM ${q(t)}`).catch(() => []));
  // encodeRows 打标后 chunks 仍是字符串；summarize 需要原样，解开标
  for (const t of TABLES) tables[t] = tables[t].map(r => Object.fromEntries(Object.entries(r).map(([k, v]) =>
    [k, v && typeof v === 'object' && '$bigint' in v ? v.$bigint : v && typeof v === 'object' && '$date' in v ? v.$date : v])));
  return tables;
}

function createShadowLedger(deps) {
  const { getProductionPrisma, getProductionUrl, getAdminPassword, cfg, saveCfg, backupDir, passive, getTrafficSnapshot } = deps;
  const state = { configured: false, sameAsProduction: false, state: 'unconfigured', poolLimit: POOL_LIMIT, startedAt: null,
    lastSyncAt: cfg.shadowLastSyncAt || null, lastCheckAt: null, lastOkAt: null, checks: 0, failures: 0,
    lastLatencyMs: null, p95LatencyMs: null, counts: cfg.shadowCounts || null, verify: cfg.shadowVerify || null,
    source: cfg.shadowSource || null, lastError: cfg.shadowLastError || '', progress: null, importStartedAt: null, importElapsedS: null,
    trafficInShadow: !!cfg.shadowTrafficAt, trafficAt: cfg.shadowTrafficAt || null };
  let db = null, url = '', timer = null, syncTimer = null, busy = false;
  const latencies = [];
  function persist() {
    cfg.shadowLastSyncAt = state.lastSyncAt; cfg.shadowCounts = state.counts;
    cfg.shadowVerify = state.verify; cfg.shadowSource = state.source; cfg.shadowLastError = state.lastError;
    cfg.shadowTrafficAt = state.trafficAt;
    try { saveCfg(); } catch {}
  }
  async function connect(raw) {
    const checked = assertShadowUrl(raw, getProductionUrl());
    const pooled = withPoolLimit(checked);
    const { PrismaClient } = require('@prisma/client');
    const client = new PrismaClient({ datasources: { db: { url: pooled } } });
    try {
      await Promise.race([client.$queryRawUnsafe('SELECT 1'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('影子库连接超时（15秒）')), 15000))]);
    } catch (e) { await client.$disconnect().catch(() => {}); throw new Error('影子库连不上：' + sanitize(e.message, checked)); }
    if (db) await db.$disconnect().catch(() => {});
    db = client; url = checked; state.configured = true; state.state = 'connected';
    state.startedAt = state.startedAt || new Date().toISOString(); state.lastError = '';
    return true;
  }
  async function save(raw) {
    const checked = assertShadowUrl(raw, getProductionUrl());
    await connect(checked);
    cfg.shadowDatabaseUrlEnc = encryptUrl(checked, getAdminPassword());
    state.source = 'setup-encrypted'; persist(); startTimers();
    return health();
  }
  async function clear() {
    if (timer) clearInterval(timer); if (syncTimer) clearInterval(syncTimer);
    timer = syncTimer = null;
    if (db) await db.$disconnect().catch(() => {});
    db = null; url = ''; delete cfg.shadowDatabaseUrlEnc;
    Object.assign(state, { configured: false, sameAsProduction: false, state: 'unconfigured', lastError: '' }); persist();
    return health();
  }
  async function snapshotFromLocalBackup() {
    try {
      const files = fs.readdirSync(backupDir).filter(f => f.endsWith('.tgfsbak')).sort().reverse();
      if (!files.length) return null;
      const plain = ledgerBackup.decryptBackup(fs.readFileSync(path.join(backupDir, files[0])), getAdminPassword());
      const data = JSON.parse(plain.toString());
      return { data, source: 'local-backup:' + files[0] };
    } catch (e) { return { error: '本地账本备份解不开：' + sanitize(e.message, '') }; }
  }
  async function importSnapshot() {
    if (state.sameAsProduction || sameDatabaseUrl(url, getProductionUrl())) {
      state.sameAsProduction = true; state.state = 'production'; return health();
    }
    if (!db) throw new Error('先在 /setup 保存影子连接串');
    if (busy) throw new Error('影子同步正在跑');
    busy = true; state.state = 'syncing'; state.lastError = ''; state.progress = { stage: 'snapshot', doneRows: 0, totalRows: null };
    state.importStartedAt = new Date().toISOString(); const importT0 = Date.now();
    try {
      let snap = await snapshotFromLocalBackup();
      if (snap?.error) throw new Error(snap.error + '（不自动改拉生产，防烧流量）');
      if (!snap) {
        const prod = getProductionPrisma();
        if (!prod) throw new Error('生产账本未连接且没有本地备份');
        snap = { data: await ledgerBackup.exportLedger(prod), source: 'production-snapshot-once' };
      }
      delete snap.data.config; // 影子库不存机器人 token/配置
      const expected = summarizeTables(snap.data.tables);
      state.progress = { stage: 'sync', table: null, doneRows: 0, totalRows: null };
      const result = await syncSnapshot(db, snap.data, pr => { state.progress = { stage: 'sync', ...pr }; });
      state.progress = { stage: 'verify', doneRows: state.progress?.doneRows || null, totalRows: state.progress?.totalRows || null };
      const actual = summarizeTables(await readTables(db));
      const ok = JSON.stringify(expected.counts) === JSON.stringify(actual.counts)
        && expected.shareCodeHash === actual.shareCodeHash
        && expected.shareChunks.hash === actual.shareChunks.hash
        && expected.taskChunks.hash === actual.taskChunks.hash;
      // 流量数字也存影子（用户 2026-12-21：就是个数字不占内存）：写 tv_meta 专用键，
      // 在校验计数之后写，免得 tv_meta 多一行把校验判不一致；下次同步 prune 会先删再重写。
      const trafficSnap = snap.data.traffic || (getTrafficSnapshot ? getTrafficSnapshot() : null);
      if (trafficSnap) {
        await db.$executeRawUnsafe('INSERT INTO tv_meta (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
          '__traffic_snapshot', JSON.stringify(trafficSnap));
        state.trafficInShadow = true; state.trafficAt = new Date().toISOString();
      }
      state.lastSyncAt = new Date().toISOString(); state.counts = actual.counts;
      state.verify = { ok, at: state.lastSyncAt, expected, actual, result };
      state.source = snap.source; state.state = ok ? 'verified' : 'verify-failed';
      state.importElapsedS = Math.round((Date.now() - importT0) / 1000); state.progress = { stage: 'done', doneRows: state.progress?.totalRows || null, totalRows: state.progress?.totalRows || null };
      state.lastError = ok ? '' : '影子校验不一致，看 health.shadowLedger.verify';
      persist();
      return health();
    } catch (e) {
      state.state = 'error'; state.failures++; state.importElapsedS = Math.round((Date.now() - importT0) / 1000);
      state.lastError = sanitize(e.message, url); persist(); console.error('影子账本导入失败:', state.lastError); throw new Error(state.lastError);
    } finally { busy = false; }
  }
  async function replayCheck() {
    if (state.sameAsProduction || sameDatabaseUrl(url, getProductionUrl())) {
      state.sameAsProduction = true; state.state = 'production'; return health();
    }
    if (!db || busy) return health();
    const t0 = Date.now();
    try {
      // 只读回放真实节奏的轻量查询：队列计数/排队快照/分享列表/单码/电视台
      await db.$queryRawUnsafe("SELECT status,count(*)::int AS n FROM offline_tasks GROUP BY status");
      await db.$queryRawUnsafe("SELECT id,status,progress,share_code FROM offline_tasks WHERE status IN ('queued','downloading','uploading') ORDER BY created_at LIMIT 200");
      await db.$queryRawUnsafe('SELECT "shortCode","fileName","sizeBytes" FROM "FileShare" ORDER BY "createdAt" DESC LIMIT 200');
      await db.$queryRawUnsafe('SELECT "shortCode",length(COALESCE(chunks,\'\'))::int AS chunk_bytes FROM "FileShare" ORDER BY "createdAt" DESC LIMIT 1');
      await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM tv_channels');
      const ms = Date.now() - t0;
      latencies.push(ms); if (latencies.length > 288) latencies.shift();
      const sorted = [...latencies].sort((a, b) => a - b);
      state.checks++; state.lastLatencyMs = ms;
      state.p95LatencyMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      state.lastCheckAt = state.lastOkAt = new Date().toISOString();
      if (state.state === 'connected' || state.state === 'error') state.state = state.verify?.ok ? 'verified' : 'replaying';
      state.lastError = '';
    } catch (e) {
      state.checks++; state.failures++; state.lastCheckAt = new Date().toISOString();
      state.state = 'error'; state.lastError = sanitize(e.message, url);
    }
    return health();
  }
  function startTimers() {
    if (passive || timer) return;
    timer = setInterval(() => replayCheck().catch(() => {}), 15 * 60 * 1000); timer.unref?.(); // 主控低频：影子只读回放15分钟
    // 增量/快照同步默认不自动全量拉生产（防 Supabase egress）；只做只读回放保活。
    // 需要追平时管理员在 /setup 点“导入/同步快照”（优先本地备份，不烧生产流量）。
  }
  async function init() {
    if (passive) return health();
    try {
      let raw = '', src = '';
      if (process.env.SHADOW_DATABASE_URL) { raw = process.env.SHADOW_DATABASE_URL; src = 'env'; }
      else if (cfg.shadowDatabaseUrlEnc) { raw = decryptUrl(cfg.shadowDatabaseUrlEnc, getAdminPassword()); src = 'setup-encrypted'; }
      else return health();
      // 影子已转生产（2026-12-21 切 Aiven）：同库就停同步/回放，别自己刷自己
      if (sameDatabaseUrl(raw, getProductionUrl())) {
        state.configured = true; state.sameAsProduction = true; state.state = 'production';
        state.source = src; state.lastError = ''; url = normalizeUrl(raw);
        return health();
      }
      await connect(raw); state.source = src;
      await ensureShadowTables(db); startTimers(); replayCheck().catch(() => {});
    } catch (e) { state.configured = true; state.state = 'error'; state.lastError = sanitize(e.message, url); }
    return health();
  }
  // 转生产时取已保存的影子串（只给服务端内部用，绝不回显到页面/health）
  function promotionUrl() {
    if (url) return url;
    if (process.env.SHADOW_DATABASE_URL) return normalizeUrl(process.env.SHADOW_DATABASE_URL);
    if (cfg.shadowDatabaseUrlEnc) return decryptUrl(cfg.shadowDatabaseUrlEnc, getAdminPassword());
    return '';
  }
  function health() {
    return { configured: state.configured, sameAsProduction: state.sameAsProduction, state: state.state, poolLimit: state.poolLimit,
      poolBudget: 'each<=2,aiven-max20', startedAt: state.startedAt,
      lastSyncAt: state.lastSyncAt, lastCheckAt: state.lastCheckAt, lastOkAt: state.lastOkAt,
      checks: state.checks, failures: state.failures, lastLatencyMs: state.lastLatencyMs,
      p95LatencyMs: state.p95LatencyMs, counts: state.counts,
      verifyOk: state.verify ? !!state.verify.ok : null, source: state.source, progress: state.progress,
      importStartedAt: state.importStartedAt, importElapsedS: state.importElapsedS, lastError: state.lastError || null,
      trafficInShadow: state.trafficInShadow, trafficAt: state.trafficAt };
  }
  function startImport() {
    if (state.sameAsProduction || sameDatabaseUrl(url, getProductionUrl())) {
      state.sameAsProduction = true; state.state = 'production'; return health();
    }
    if (!db) throw new Error('先在 /setup 保存影子连接串');
    if (busy) return health();
    // 后台跑：导入可能几十秒到几分钟，HTTP 请求等到底会被代理超时打断，
    // 页面只看到「失败」而后台其实成功。立即返回，页面轮询 status 看进度/结果。
    importSnapshot().catch(() => {});
    return health();
  }
  return { init, save, clear, importSnapshot, startImport, replayCheck, health, promotionUrl };
}

module.exports = { POOL_LIMIT, normalizeUrl, assertShadowUrl, sameDatabaseUrl, countsDiff, withPoolLimit, encryptUrl, decryptUrl,
  summarizeTables, ensureShadowTables, syncSnapshot, createShadowLedger };
