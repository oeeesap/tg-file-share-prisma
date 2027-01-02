'use strict';
/** Aiven 影子账本：只导入/只读回放，不切生产、不写生产。
 * 连接串由管理员在 /setup 填，AES-256-GCM(scrypt(管理密码哈希材料)) 加密存持久卷 cfg，
 * 不回显、不进日志/GitHub。连接池固定 2；Aiven max_connections=20，多实例共用。 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ledgerBackup = require('./backup');

const POOL_LIMIT = 2;
const TABLES = ledgerBackup.TABLES;
const PK = { FileShare: 'id', offline_tasks: 'id', file_variants: 'id', tv_channels: 'id', tv_meta: 'key', dedupe_log: 'id', dedupe_counter: 'id', app_config: 'key' };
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
  if (!u.searchParams.has('socket_timeout')) u.searchParams.set('socket_timeout', '60'); // 影子同步整表拷贝慢,给60秒但防挂死占池
  if (!u.searchParams.has('connect_timeout')) u.searchParams.set('connect_timeout', '10');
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
    `CREATE TABLE IF NOT EXISTS offline_tasks (id TEXT PRIMARY KEY,link TEXT NOT NULL,kind TEXT NOT NULL,name TEXT NOT NULL,size BIGINT,hash TEXT,status TEXT NOT NULL DEFAULT 'downloading',progress DOUBLE PRECISION NOT NULL DEFAULT 0,error TEXT DEFAULT '',share_code TEXT DEFAULT '',created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,mode TEXT DEFAULT '',uploaded_bytes BIGINT DEFAULT 0,chunk_count INTEGER DEFAULT 0,chunks_json TEXT DEFAULT '',stream_state TEXT DEFAULT '',assigned_worker TEXT DEFAULT '',worker_id TEXT DEFAULT '',speed_kbs DOUBLE PRECISION DEFAULT 0,lease_until TIMESTAMP(3),heartbeat_at TIMESTAMP(3),state_small TEXT DEFAULT '')`,
    'ALTER TABLE offline_tasks ADD COLUMN IF NOT EXISTS state_small TEXT DEFAULT \'\'',
    `CREATE TABLE IF NOT EXISTS file_variants (id TEXT PRIMARY KEY,share_code TEXT NOT NULL,quality INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'queued',progress DOUBLE PRECISION NOT NULL DEFAULT 0,size BIGINT,chunks_json TEXT DEFAULT '',error TEXT DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(share_code,quality))`,
    `CREATE TABLE IF NOT EXISTS tv_channels (id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL,logo TEXT DEFAULT '',group_name TEXT DEFAULT '未分组',favorite BOOLEAN DEFAULT FALSE,sort INT DEFAULT 0,created_at TIMESTAMPTZ DEFAULT NOW())`,
    'CREATE TABLE IF NOT EXISTS tv_meta (key TEXT PRIMARY KEY,value TEXT)',
    `CREATE TABLE IF NOT EXISTS dedupe_log (id TEXT PRIMARY KEY,name TEXT DEFAULT '',keeper_name TEXT DEFAULT '',keeper_status TEXT DEFAULT '',reason TEXT DEFAULT '',via TEXT DEFAULT '',worker_id TEXT DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
    'CREATE INDEX IF NOT EXISTS dedupe_log_created_idx ON dedupe_log(created_at DESC)',
    'CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY,value TEXT)',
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


// 多影子槽（2026-12-22 用户思路：多建 Aiven 账号，主控定时轮换分摊）
// 槽1=旧单影子（现已转生产则自动跳过），槽2/3=新 Aiven 影子。
const SLOT_DEFS = [
  { id: 'slot1', label: '🅰️A组·影子1', group: 'A' },
  { id: 'slot2', label: '🅰️A组·影子2', group: 'A' },
  { id: 'slot3', label: '🅰️A组·影子3', group: 'A' },
  { id: 'slot4', label: '🅰️A组·影子4', group: 'A' },
  { id: 'slot5', label: '🅱️B组·影子5', group: 'B' },
  { id: 'slot6', label: '🅱️B组·影子6', group: 'B' },
  { id: 'slot7', label: '🅱️B组·影子7', group: 'B' },
  { id: 'slot8', label: '🅱️B组·影子8', group: 'B' },
];
function pickNextSlot(slots, lastId) {
  const usable = (slots || []).filter(x => x && x.configured && !x.sameAsProduction);
  if (!usable.length) return null;
  const i = usable.findIndex(x => x.id === lastId);
  return usable[(i + 1) % usable.length];
}
// Aiven API 自动填入：服务端用一次性 token 取 service_uri，token 不落盘。
function extractAivenUri(json) {
  const svc = json?.service || json || {};
  const uri = svc.service_uri || svc.connection_info?.pg?.[0] || svc.connection_info?.postgres?.[0] || '';
  return typeof uri === 'string' ? uri : '';
}
async function fetchAivenUri({ project, service, token }, fetchImpl = fetch) {
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/i.test(String(project||'')) || !/^[a-z0-9][a-z0-9-]{1,60}$/i.test(String(service||'')))
    throw new Error('Aiven 项目名/服务名格式不对');
  if (!token) throw new Error('填 Aiven API token（只用一次，不保存）');
  const r = await fetchImpl('https://api.aiven.io/v1/project/' + encodeURIComponent(project) + '/service/' + encodeURIComponent(service),
    { headers: { Authorization: 'aivenv1 ' + token }, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Aiven API 返回 HTTP ' + r.status + '，检查 token/项目/服务名');
  const uri = extractAivenUri(j);
  if (!uri) throw new Error('Aiven API 没返回连接串');
  return uri;
}

function createShadowLedger(deps) {
  const { getProductionPrisma, getProductionUrl, getAdminKeyMaterial, cfg, saveCfg, backupDir, passive, getTrafficSnapshot, onPersist, shouldPauseAuto } = deps;
  // cfg.shadowSlots: [{id,label,accountHint,enc,lastSyncAt,counts,verifyOk,source,lastError,trafficAt}]
  // 旧 cfg.shadowDatabaseUrlEnc 自动迁为 slot1；连接串只加密存，不回显。
  if (!Array.isArray(cfg.shadowSlots)) cfg.shadowSlots = [];
  if (cfg.shadowDatabaseUrlEnc && !cfg.shadowSlots.some(x => x.id === 'slot1'))
    cfg.shadowSlots.unshift({ id: 'slot1', label: '影子1（旧）', enc: cfg.shadowDatabaseUrlEnc,
      lastSyncAt: cfg.shadowLastSyncAt || null, counts: cfg.shadowCounts || null,
      verifyOk: cfg.shadowVerify ? !!cfg.shadowVerify.ok : null, source: cfg.shadowSource || null,
      lastError: cfg.shadowLastError || '', trafficAt: cfg.shadowTrafficAt || null });
  const slots = SLOT_DEFS.map(def => {
    const saved = cfg.shadowSlots.find(x => x.id === def.id) || {};
    return { ...def, label: def.label, accountHint: saved.accountHint || '',
      enc: saved.enc || '', db: null, url: '', configured: !!saved.enc, sameAsProduction: false,
      state: saved.enc ? 'configured' : 'unconfigured', startedAt: null,
      lastSyncAt: saved.lastSyncAt || null, lastCheckAt: null, lastOkAt: null, checks: 0, failures: 0,
      lastLatencyMs: null, p95LatencyMs: null, counts: saved.counts || null,
      verify: saved.verifyOk == null ? null : { ok: !!saved.verifyOk }, source: saved.source || null,
      lastError: saved.lastError || '', progress: null, importStartedAt: null, importElapsedS: null,
      trafficInShadow: !!saved.trafficAt, trafficAt: saved.trafficAt || null, latencies: [] };
  });
  const rotation = { lastSlotId: cfg.shadowRotateLast || null, lastRotateAt: cfg.shadowRotateAt || null,
    intervalHours: Math.max(1, Number(process.env.SHADOW_ROTATE_HOURS || 6)), nextSlotId: null };
  let timer = null, rotateTimer = null, busySlotId = null;
  const byId = id => slots.find(x => x.id === (id || 'slot1')) || slots[0];
  function persist() {
    cfg.shadowSlots = slots.filter(x => x.enc || x.accountHint).map(x => ({ id: x.id, label: x.label,
      accountHint: x.accountHint, enc: x.enc, lastSyncAt: x.lastSyncAt, counts: x.counts,
      verifyOk: x.verify ? !!x.verify.ok : null, source: x.source, lastError: x.lastError, trafficAt: x.trafficAt }));
    cfg.shadowRotateLast = rotation.lastSlotId; cfg.shadowRotateAt = rotation.lastRotateAt;
    const s1 = slots[0];
    cfg.shadowLastSyncAt = s1.lastSyncAt; cfg.shadowCounts = s1.counts; cfg.shadowSource = s1.source;
    cfg.shadowLastError = s1.lastError; cfg.shadowTrafficAt = s1.trafficAt;
    try { saveCfg(); } catch {}
    // 影子配置实时同步账本 app_config：无卷实例重启丢 cfg 时靠账本恢复（2026-12-25）
    try { onPersist && onPersist(); } catch {}
  }
  async function connect(slot, raw) {
    const checked = assertShadowUrl(raw, getProductionUrl());
    const { PrismaClient } = require('@prisma/client');
    const client = new PrismaClient({ datasources: { db: { url: withPoolLimit(checked) } } });
    try {
      await Promise.race([client.$queryRawUnsafe('SELECT 1'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('影子库连接超时（15秒）')), 15000))]);
    } catch (e) { await client.$disconnect().catch(() => {}); throw new Error('影子库连不上：' + sanitize(e.message, checked)); }
    if (slot.db) await slot.db.$disconnect().catch(() => {});
    slot.db = client; slot.url = checked; slot.configured = true; slot.sameAsProduction = false;
    slot.state = 'connected'; slot.startedAt = slot.startedAt || new Date().toISOString(); slot.lastError = '';
    return true;
  }
  async function ensureConnected(slot) {
    if (slot.sameAsProduction || sameDatabaseUrl(slot.url, getProductionUrl())) {
      slot.sameAsProduction = true; slot.state = 'production'; return false;
    }
    if (slot.db) return true;
    let raw = slot.url;
    if (!raw && slot.enc) raw = decryptUrl(slot.enc, getAdminKeyMaterial());
    if (!raw) throw new Error('先在 /setup 保存' + slot.label + '连接串');
    if (sameDatabaseUrl(raw, getProductionUrl())) {
      slot.configured = true; slot.sameAsProduction = true; slot.state = 'production'; slot.url = normalizeUrl(raw); return false;
    }
    await connect(slot, raw); return true;
  }
  async function save(raw, slotId, meta = {}) {
    const slot = byId(slotId);
    if (meta.label) slot.label = String(meta.label).slice(0, 40);
    if (meta.accountHint != null) slot.accountHint = String(meta.accountHint).slice(0, 80);
    const checked = assertShadowUrl(raw, getProductionUrl());
    // 防两槽填同一库（轮换分摊就失去意义）
    for (const o of slots) if (o !== slot && o.url && sameDatabaseUrl(checked, o.url))
      throw new Error('这个库已填在' + o.label + '，别重复填');
    await connect(slot, checked);
    slot.enc = encryptUrl(checked, getAdminKeyMaterial());
    if (slot.id === 'slot1') cfg.shadowDatabaseUrlEnc = slot.enc;
    slot.source = meta.source || 'setup-encrypted'; persist(); startTimers();
    return health();
  }
  async function saveFromAiven({ slotId, project, service, token, label, accountHint }) {
    const uri = await fetchAivenUri({ project, service, token }); // token 用完即弃，不落盘/日志
    return save(uri, slotId, { label, accountHint, source: 'aiven-api' });
  }
  async function clear(slotId) {
    const slot = byId(slotId);
    if (slot.db) await slot.db.$disconnect().catch(() => {});
    Object.assign(slot, { db: null, url: '', enc: '', configured: false, sameAsProduction: false, state: 'unconfigured', lastError: '' });
    if (slot.id === 'slot1') delete cfg.shadowDatabaseUrlEnc;
    persist(); return health();
  }
  async function snapshotFromLocalBackup() {
    try {
      const files = fs.readdirSync(backupDir).filter(f => f.endsWith('.tgfsbak')).sort().reverse();
      if (!files.length) return null;
      const plain = await ledgerBackup.decryptBackupAsync(await fs.promises.readFile(path.join(backupDir, files[0])), getAdminKeyMaterial()); await new Promise(r => setImmediate(r));
      return { data: JSON.parse(plain.toString()), source: 'local-backup:' + files[0] };
    } catch (e) {
      // 无卷主控重启后 /tmp/data/backups 不存在是常态，不是备份损坏：
      // 返回 null 走「没有本地备份」分支（自动轮换跳过/手动拉生产），别报解不开卡死影子。
      if (e.code === 'ENOENT') return null;
      return { error: '本地账本备份解不开：' + sanitize(e.message, '') };
    }
  }
  async function importSnapshot(slotId, opts = {}) {
    const slot = byId(slotId);
    if (!(await ensureConnected(slot))) return health();
    if (busySlotId) throw new Error('影子同步正在跑（' + busySlotId + '）');
    busySlotId = slot.id; slot.state = 'syncing'; slot.lastError = '';
    slot.progress = { stage: 'snapshot', doneRows: 0, totalRows: null };
    slot.importStartedAt = new Date().toISOString(); const t0 = Date.now();
    // 同步超时看门狗：跨区查询无超时曾让 busy 锁无限占用、其他槽全等（整合每槽等10分钟）。
    // 超时断开该槽连接让查询报错退出，下次 ensureConnected 自动重连。默认25分钟。
    const importTimeoutMs = Math.max(60000, Number(process.env.SHADOW_IMPORT_TIMEOUT_MS || 25 * 60000));
    const watchdog = setTimeout(() => {
      console.error('影子同步超时断开', slot.id, Math.round(importTimeoutMs / 60000) + '分钟');
      const db = slot.db; slot.db = null;
      if (db) db.$disconnect().catch(() => {});
    }, importTimeoutMs);
    watchdog.unref?.();
    try {
      let snap = await snapshotFromLocalBackup();
      if (snap?.error) throw new Error(snap.error + '（不自动改拉生产，防烧流量）');
      if (!snap) {
        if (opts.auto) throw new Error('没有本地备份，自动轮换跳过（不拉生产防烧流量）');
        const prod = getProductionPrisma();
        if (!prod) throw new Error('生产账本未连接且没有本地备份');
        snap = { data: await ledgerBackup.exportLedger(prod), source: 'production-snapshot-once' };
      }
      delete snap.data.config;
      const expected = summarizeTables(snap.data.tables);
      slot.progress = { stage: 'sync', table: null, doneRows: 0, totalRows: null };
      const result = await syncSnapshot(slot.db, snap.data, pr => { slot.progress = { stage: 'sync', ...pr }; });
      slot.progress = { stage: 'verify', doneRows: slot.progress?.doneRows || null, totalRows: slot.progress?.totalRows || null };
      const actual = summarizeTables(await readTables(slot.db));
      const ok = JSON.stringify(expected.counts) === JSON.stringify(actual.counts)
        && expected.shareCodeHash === actual.shareCodeHash
        && expected.shareChunks.hash === actual.shareChunks.hash
        && expected.taskChunks.hash === actual.taskChunks.hash;
      const trafficSnap = snap.data.traffic || (getTrafficSnapshot ? getTrafficSnapshot() : null);
      if (trafficSnap) {
        await slot.db.$executeRawUnsafe('INSERT INTO tv_meta (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value',
          '__traffic_snapshot', JSON.stringify(trafficSnap));
        slot.trafficInShadow = true; slot.trafficAt = new Date().toISOString();
      }
      slot.lastSyncAt = new Date().toISOString(); slot.counts = actual.counts;
      slot.verify = { ok, at: slot.lastSyncAt, expected, actual, result };
      slot.source = snap.source; slot.state = ok ? 'verified' : 'verify-failed';
      slot.importElapsedS = Math.round((Date.now() - t0) / 1000);
      slot.progress = { stage: 'done', doneRows: slot.progress?.totalRows || null, totalRows: slot.progress?.totalRows || null };
      slot.lastError = ok ? '' : '影子校验不一致，看 health.shadowLedger.slots';
      persist(); return health();
    } catch (e) {
      slot.state = 'error'; slot.failures++; slot.importElapsedS = Math.round((Date.now() - t0) / 1000);
      slot.lastError = sanitize(e.message, slot.url); persist();
      console.error('影子账本导入失败', slot.id, slot.lastError); throw new Error(slot.lastError);
    } finally { clearTimeout(watchdog); busySlotId = null; }
  }
  async function replayCheck(slotId) {
    const slot = slotId ? byId(slotId) : pickNextSlot(slots, rotation.lastSlotId) || slots[0];
    try { if (!(await ensureConnected(slot))) return health(); } catch { return health(); }
    if (!slot.db || busySlotId) return health();
    const t0 = Date.now();
    try {
      await slot.db.$queryRawUnsafe("SELECT status,count(*)::int AS n FROM offline_tasks GROUP BY status");
      await slot.db.$queryRawUnsafe("SELECT id,status,progress,share_code FROM offline_tasks WHERE status IN ('queued','downloading','uploading') ORDER BY created_at LIMIT 200");
      await slot.db.$queryRawUnsafe('SELECT "shortCode","fileName","sizeBytes" FROM "FileShare" ORDER BY "createdAt" DESC LIMIT 200');
      await slot.db.$queryRawUnsafe('SELECT count(*)::int AS n FROM tv_channels');
      const ms = Date.now() - t0;
      slot.latencies.push(ms); if (slot.latencies.length > 288) slot.latencies.shift();
      const sorted = [...slot.latencies].sort((a, b) => a - b);
      slot.checks++; slot.lastLatencyMs = ms;
      slot.p95LatencyMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      slot.lastCheckAt = slot.lastOkAt = new Date().toISOString();
      if (slot.state === 'connected' || slot.state === 'error') slot.state = slot.verify?.ok ? 'verified' : 'replaying';
      slot.lastError = '';
    } catch (e) {
      slot.checks++; slot.failures++; slot.lastCheckAt = new Date().toISOString();
      slot.state = 'error'; slot.lastError = sanitize(e.message, slot.url);
    }
    return health();
  }
  // 定时轮换：每 intervalHours 只同步下一个影子（分摊各 Aiven 账号），
  // 只用本地备份快照，不拉生产；失败记该槽、下一轮换下一个，不卡死。
  async function rotateOnce() {
    if (passive || busySlotId) return health();
    if (deps.shouldDeferHeavy && deps.shouldDeferHeavy()) return health(); // 与备份/整合互斥
    if (shouldPauseAuto && shouldPauseAuto()) return health();
    const slot = pickNextSlot(slots, rotation.lastSlotId);
    if (!slot) return health();
    // 失败不跳槽（2027-01-02）：成功后才推进 lastSlotId，失败下轮重试同槽，
    // 不再先推进导致滞后66-105小时。A/B 规则不变。
    try { await importSnapshot(slot.id, { auto: true });
      rotation.lastSlotId = slot.id; rotation.lastRotateAt = new Date().toISOString(); persist();
    } catch { rotation.lastRotateAt = new Date().toISOString(); persist(); }
    return health();
  }
  // A/B 自动故障轮换（用户 2026-12-27 定）：一组半数以上异常/校验不过，另一组有校验通过
  // 完整备份时，自动把异常组逐个清旧纳新；另一组无完整备份绝不触发；同组 6 小时冷却。
  const autoFailover = { lastAt: {}, lastGroup: null, lastReason: '' };
  async function autoFailoverCheck() {
    if (passive || busySlotId) return health();
    if (deps.shouldDeferHeavy && deps.shouldDeferHeavy()) return health();
    if (shouldPauseAuto && shouldPauseAuto()) return health();
    for (const g of ['A', 'B']) {
      const mine = slots.filter(s => s.group === g && s.configured && !s.sameAsProduction);
      const other = slots.filter(s => s.group !== g && s.configured && !s.sameAsProduction);
      if (!mine.length || !other.some(s => s.state === 'verified' || s.state === 'connected')) continue;
      const bad = mine.filter(s => s.state === 'error' || (s.verify && s.verify.ok === false));
      if (bad.length < Math.ceil(mine.length / 2)) continue;
      if (Date.now() - (autoFailover.lastAt[g] || 0) < 6 * 3600 * 1000) continue;
      autoFailover.lastAt[g] = Date.now(); autoFailover.lastGroup = g;
      autoFailover.lastReason = g + '组异常' + bad.length + '/' + mine.length + '，另一组有完整备份，自动轮换';
      for (const s of mine) { try { await importSnapshot(s.id, { auto: true }); } catch {} }
      break;
    }
    return health();
  }
  function startTimers() {
    if (passive) return;
    if (!timer) { timer = setInterval(() => replayCheck().catch(() => {}), 15 * 60 * 1000); const failoverTimer = setInterval(() => autoFailoverCheck().catch(() => {}), 60 * 60 * 1000); failoverTimer.unref?.(); timer.unref?.(); }
    if (!rotateTimer) {
      rotateTimer = setInterval(() => rotateOnce().catch(() => {}), rotation.intervalHours * 3600 * 1000);
      rotateTimer.unref?.();
    }
  }
  async function init() {
    if (passive) return health();
    for (const slot of slots) {
      try {
        let raw = '';
        if (slot.id === 'slot1' && process.env.SHADOW_DATABASE_URL) { raw = process.env.SHADOW_DATABASE_URL; slot.source = 'env'; }
        else if (slot.enc) raw = decryptUrl(slot.enc, getAdminKeyMaterial());
        else continue;
        slot.configured = true;
        if (sameDatabaseUrl(raw, getProductionUrl())) {
          slot.sameAsProduction = true; slot.state = 'production'; slot.url = normalizeUrl(raw); slot.lastError = ''; continue;
        }
        await connect(slot, raw); await ensureShadowTables(slot.db);
      } catch (e) { slot.configured = true; slot.state = 'error'; slot.lastError = sanitize(e.message, slot.url); }
    }
    startTimers(); replayCheck().catch(() => {});
    // 开机后若距上次轮换已超间隔，延迟 10 分钟补一轮（错开启动高峰）
    const last = rotation.lastRotateAt ? Date.parse(rotation.lastRotateAt) : 0;
    if (pickNextSlot(slots, rotation.lastSlotId) && Date.now() - last > rotation.intervalHours * 3600 * 1000)
      setTimeout(() => rotateOnce().catch(() => {}), 10 * 60 * 1000).unref?.();
    return health();
  }
  // cfg 在模块创建后才从账本恢复影子槽时，把 cfg.shadowSlots 灌回内存槽位
  function reloadFromCfg() {
    let changed = false;
    for (const slot of slots) {
      const saved = (Array.isArray(cfg.shadowSlots) ? cfg.shadowSlots : []).find(x => x.id === slot.id);
      if (!saved || !saved.enc) continue;
      if (slot.enc === saved.enc && slot.state !== 'error') continue;
      if (slot.enc && slot.state === 'connected' && (Date.parse(saved.lastSyncAt||'')||0) < (Date.parse(slot.lastSyncAt||'')||0)) continue;
      Object.assign(slot, { label: slot.label, accountHint: saved.accountHint || '',
        enc: saved.enc, configured: true, state: 'configured',
        lastSyncAt: saved.lastSyncAt || null, counts: saved.counts || null,
        verify: saved.verifyOk == null ? null : { ok: !!saved.verifyOk },
        source: saved.source || null, lastError: saved.lastError || '', trafficAt: saved.trafficAt || null,
        trafficInShadow: !!saved.trafficAt });
      changed = true;
    }
    if (cfg.shadowRotateLast) rotation.lastSlotId = cfg.shadowRotateLast;
    if (cfg.shadowRotateAt) rotation.lastRotateAt = cfg.shadowRotateAt;
    if (changed) { startTimers(); init().catch(() => {}); } // 灌回后真连接，不只标 configured
    return health();
  }
  function promotionUrl(slotId) {
    const slot = byId(slotId);
    if (slot.url) return slot.url;
    if (slot.id === 'slot1' && process.env.SHADOW_DATABASE_URL) return normalizeUrl(process.env.SHADOW_DATABASE_URL);
    if (slot.enc) return decryptUrl(slot.enc, getAdminKeyMaterial());
    return '';
  }
  function slotHealth(x) {
    return { id: x.id, label: x.label, accountHint: x.accountHint || null, configured: x.configured,
      sameAsProduction: x.sameAsProduction, state: x.state, poolLimit: POOL_LIMIT, startedAt: x.startedAt,
      lastSyncAt: x.lastSyncAt, lastCheckAt: x.lastCheckAt, lastOkAt: x.lastOkAt, checks: x.checks,
      failures: x.failures, lastLatencyMs: x.lastLatencyMs, p95LatencyMs: x.p95LatencyMs, counts: x.counts,
      verifyOk: x.verify ? !!x.verify.ok : null, source: x.source, progress: x.progress,
      importStartedAt: x.importStartedAt, importElapsedS: x.importElapsedS, lastError: x.lastError || null,
      trafficInShadow: x.trafficInShadow, trafficAt: x.trafficAt };
  }
  function health() {
    const list = slots.map(slotHealth);
    const primary = list.find(x => x.configured && !x.sameAsProduction) || list[0];
    const next = pickNextSlot(slots, rotation.lastSlotId);
    return { ...primary, poolBudget: 'each<=2,separate-aiven-accounts',
      slots: list, autoFailover, rotation: { ...rotation, nextSlotId: next ? next.id : null, busySlotId } };
  }
  function startImport(slotId) {
    const slot = byId(slotId);
    if (slot.sameAsProduction) return health();
    if (!slot.enc && !slot.db) throw new Error('先在 /setup 保存' + slot.label + '连接串');
    if (busySlotId) return health();
    importSnapshot(slot.id).catch(() => {});
    return health();
  }
  return { init, save, saveFromAiven, clear, importSnapshot, startImport, replayCheck, rotateOnce, health, promotionUrl, reloadFromCfg };
}

module.exports = { POOL_LIMIT, normalizeUrl, assertShadowUrl, sameDatabaseUrl, countsDiff, withPoolLimit, encryptUrl, decryptUrl,
  summarizeTables, ensureShadowTables, syncSnapshot, createShadowLedger, SLOT_DEFS, pickNextSlot, extractAivenUri, fetchAivenUri };
