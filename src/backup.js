'use strict';
/**
 * Prisma 账本预防备份（防 Prisma 被删/账号出事，账本没了分片对不上号）
 * - 定期把全部账本表（FileShare 分片记录 / offline_tasks / file_variants /
 *   tv_channels / tv_meta）+ 机器人配置导出，gzip 后用管理密码 AES-256-GCM 加密
 *   （scrypt 派生密钥），存持久卷 /data/backups/ 并发一份到备份频道（+主频道兜底）。
 * - 备份文件里含机器人 token 等配置，所以必须加密；管理密码忘了备份也解不开，
 *   这点要在面板和通知里说清。恢复时在 /setup 上传备份文件+填管理密码即可，
 *   只补缺失记录（ON CONFLICT DO NOTHING），不覆盖现有数据，可重复恢复。
 */
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const { withStatementTimeout } = require('./db-guard');

const MAGIC = 'TGFSBK1';
// dedupe_log/dedupe_counter 一并备份/同步（2026-12-21：切Aiven前补上，
// 否则剔除计数切过去清零，违反所有数据不能随便清除）
// app_config 一并备份/同步（2026-12-22 用户：备份整套数据全部整合到齐，
// 含 test_line/test_line_route/config，实例被删恢复后测试线与配置不丢）
const TABLES = ['FileShare', 'offline_tasks', 'file_variants', 'tv_channels', 'tv_meta', 'dedupe_log', 'dedupe_counter', 'app_config'];
const q = name => '"' + String(name).replace(/"/g, '""') + '"';

// 行值序列化：BigInt/Date 显式打标，恢复时按列类型转回
function encodeValue(v) {
  if (typeof v === 'bigint') return { $bigint: v.toString() };
  if (v instanceof Date) return { $date: v.toISOString() };
  return v === undefined ? null : v;
}
function encodeRows(rows) {
  return (rows || []).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encodeValue(v)])));
}

// v2（2026-12-23 管理密码哈希化）：自动备份时服务器只有哈希没有明文。
// 头里带哈希的盐；密钥 = sha256('tgfs-backup-v2' + scrypt(管理密码,盐))。
// 恢复时输管理密码派生同一材料即可解；服务器自动恢复/影子导入传已存哈希也能解。
// v1 旧备份（scrypt(明文密码,随机盐)）解密路径不变，恢复时填管理密码照常解。
function backupKeyV2(hashBytes) {
  return crypto.createHash('sha256').update('tgfs-backup-v2\0').update(hashBytes).digest();
}
function encryptBackupWithHash(plainBuf, storedHash) {
  const m = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(String(storedHash || ''));
  if (!m) throw new Error('还没设管理密码，备份没法加密：先在 /setup 设管理密码');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKeyV2(Buffer.from(m[2], 'hex')), iv);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(plainBuf)), cipher.final()]);
  const header = Buffer.from(JSON.stringify({ magic: MAGIC, v: 2, kdf: 'scrypt-hash', salt: m[1],
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') }) + '\n');
  return Buffer.concat([header, body]);
}
function encryptBackup(plainBuf, password) {
  if (!password) throw new Error('还没设管理密码，备份没法加密：先在 /setup 设管理密码');
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(String(password), salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(plainBuf)), cipher.final()]);
  const header = Buffer.from(JSON.stringify({ magic: MAGIC, v: 1, kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') }) + '\n');
  return Buffer.concat([header, body]);
}
function decryptBackup(buf, password) {
  const nl = buf.indexOf(0x0a);
  if (nl < 0) throw new Error('不是账本备份文件');
  let h; try { h = JSON.parse(buf.subarray(0, nl).toString()); } catch { throw new Error('不是账本备份文件'); }
  if (h.magic !== MAGIC) throw new Error('不是账本备份文件');
  let key;
  if (h.v === 2) {
    // password 可为管理密码明文（恢复时用户填）或已存哈希串（自动恢复/影子导入）
    const m = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(String(password || ''));
    const hashBytes = m ? Buffer.from(m[2], 'hex')
      : crypto.scryptSync(String(password || ''), String(h.salt || ''), 32);
    key = backupKeyV2(hashBytes);
  } else {
    if (/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(password || '')))
      throw new Error('这是旧格式备份，要在恢复时填管理密码才能解（哈希解不开旧备份）');
    key = crypto.scryptSync(String(password || ''), Buffer.from(h.salt, 'base64'), 32);
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(h.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(h.tag, 'base64'));
  let gz;
  try { gz = Buffer.concat([decipher.update(buf.subarray(nl + 1)), decipher.final()]); }
  catch { throw new Error('管理密码不对，备份解不开（备份是用备份时的管理密码加密的）'); }
  return zlib.gunzipSync(gz);
}

/** 导出全部账本表。prisma 缺表时该表记空，不让一张表拖垮整份备份。 */
async function exportLedger(prisma, extra = {}) {
  const tables = {};
  for (const t of TABLES) {
    if (extra.onProgress) extra.onProgress(t, 0);
    // 分页导出（2026-12-28 实测整表 SELECT * 在 Aiven 慢查询下卡死/超时吞空）：
    // 每批 100 行按 ctid 稳定排序，单查询小而快，不占池太久。
    const rows = [];
    const PAGE = (t === 'FileShare' || t === 'offline_tasks') ? 50 : 200;
    let consecutiveTimeouts = 0;
    try {
      let offset = 0;
      while (true) {
        let batch;
        try {
          // 防堵定稿：每批30秒 statement_timeout 真取消，连接回池
          batch = await withStatementTimeout(prisma, extra.batchTimeoutMs || 30000, 60000,
            tx => tx.$queryRawUnsafe(`SELECT * FROM ${q(t)} ORDER BY ctid LIMIT ${PAGE} OFFSET ${offset}`));
          consecutiveTimeouts = 0;
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (/statement timeout|canceling statement/i.test(msg)) {
            consecutiveTimeouts++;
            if (consecutiveTimeouts >= 2)
              throw new Error(`账本导出熔断：${t} 连续2批超时，不生成半份备份`);
            continue; // 重试同一批
          }
          throw e;
        }
        for (const r of batch) rows.push(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encodeValue(v)])));
        if (extra.onProgress) extra.onProgress(t, rows.length);
        await new Promise(r => setImmediate(r)); // 每页让出，health/panel 优先
        if (batch.length < PAGE) break;
        offset += PAGE;
      }
    } catch (e) {
      console.error('账本备份导出表失败', t, String((e && e.message) || e).slice(0, 300));
      if (t === 'FileShare' || t === 'offline_tasks') throw e;
    }
    tables[t] = rows;
  }
  // 核心表全空 = 导出失败（2026-12-28 实测事务超时把每张表吞成空还照发频道），
  // 宁可报错重试也不能生成一份空备份冒充成功。
  if (!tables.FileShare.length && !tables.offline_tasks.length)
    throw new Error('账本导出为空（FileShare/offline_tasks 均为 0），拒绝生成空备份');
  return {
    app: 'tg-file-share-prisma', kind: 'ledger-backup', version: 1,
    createdAt: new Date().toISOString(),
    counts: Object.fromEntries(TABLES.map(t => [t, tables[t].length])),
    tables, config: extra.config || null, traffic: extra.traffic || null,
  };
}

// 按目标库列类型把备份值转成可绑定的参数；备份里多出的列忽略，缺的列走默认值
function coerceValue(v, dataType) {
  if (v === null || v === undefined) return null;
  if (v && typeof v === 'object' && '$bigint' in v)
    return dataType === 'bigint' ? BigInt(v.$bigint) : Number(v.$bigint);
  if (v && typeof v === 'object' && '$date' in v) return new Date(v.$date);
  if (dataType === 'boolean') return !!v;
  if (['integer', 'smallint', 'bigint', 'double precision', 'real', 'numeric'].includes(dataType))
    return dataType === 'bigint' ? BigInt(Math.trunc(Number(v))) : Number(v);
  if (dataType && dataType.includes('timestamp')) return new Date(v);
  return typeof v === 'object' ? JSON.stringify(v) : v;
}

const errText = e => String((e && e.message) || e || '未知错误').replace(/\s+/g, ' ').slice(0, 300);

/** 恢复：只补缺失（ON CONFLICT DO NOTHING），不覆盖现有记录，可重复跑。
 *  返回每表 {total, inserted, failed, errors}。表不存在时跳过并报 missing。
 *  批量多行 INSERT：逐行插入经跨区 pooler 每行一个往返，几百行会拖到
 *  代理超时、响应丢失（前端只看到「恢复失败」）。按列组合分组、限制
 *  每批行数/参数量/体积；批失败时退回逐行，坏行单独计数报原因，
 *  不让一行拖垮整表/整份恢复。 */
async function importLedger(prisma, data) {
  if (!data || data.kind !== 'ledger-backup' || !data.tables) throw new Error('备份内容不对');
  const result = {};
  for (const t of TABLES) {
    const rows = Array.isArray(data.tables[t]) ? data.tables[t] : [];
    const cols = await prisma.$queryRawUnsafe(
      'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2',
      'public', t).catch(e => { throw new Error(`查 ${t} 表结构失败：${errText(e)}`); });
    if (!cols.length) { result[t] = { total: rows.length, inserted: 0, failed: 0, missingTable: true }; continue; }
    const typeOf = Object.fromEntries(cols.map(c => [c.column_name, c.data_type]));
    let inserted = 0, failed = 0;
    const errors = [];
    const noteFail = (row, e) => {
      failed++;
      if (errors.length < 3) errors.push(`${row.id || row.key || row.shortCode || '?'}: ${errText(e)}`);
    };
    // 同列组合分组后分批
    const groups = new Map();
    for (const row of rows) {
      const keys = Object.keys(row).filter(k => k in typeOf);
      if (!keys.length) { noteFail(row, new Error('没有可写入的列')); continue; }
      const gk = keys.join('\x00');
      if (!groups.has(gk)) groups.set(gk, { keys, rows: [] });
      groups.get(gk).rows.push(row);
    }
    for (const { keys, rows: grows } of groups.values()) {
      let batch = [], batchBytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        const cur = batch; batch = []; batchBytes = 0;
        const params = [];
        const tuples = cur.map(row => '(' + keys.map(k => { params.push(coerceValue(row[k], typeOf[k])); return '$' + params.length; }).join(',') + ')');
        const sql = `INSERT INTO ${q(t)} (${keys.map(q).join(',')}) VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING`;
        try {
          inserted += Number(await prisma.$executeRawUnsafe(sql, ...params)) || 0;
        } catch (batchErr) {
          if (cur.length === 1) { noteFail(cur[0], batchErr); return; }
          // 整批失败退回逐行，定位坏行，其余照常补回
          for (const row of cur) {
            const one = `INSERT INTO ${q(t)} (${keys.map(q).join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT DO NOTHING`;
            try { inserted += Number(await prisma.$executeRawUnsafe(one, ...keys.map(k => coerceValue(row[k], typeOf[k])))) || 0; }
            catch (e) { noteFail(row, e); }
          }
        }
      };
      for (const row of grows) {
        const approx = JSON.stringify(row).length;
        if (batch.length && (batch.length >= 50 || (batch.length + 1) * keys.length > 4000 || batchBytes + approx > 512 * 1024))
          await flush();
        batch.push(row); batchBytes += approx;
      }
      await flush();
    }
    result[t] = { total: rows.length, inserted, failed, ...(errors.length ? { errors } : {}) };
  }
  // 剔除计数恢复只增不减：目标已有计数行时 ON CONFLICT DO NOTHING 会把
  // 备份里更大的总数丢掉，单独按最大值合并（计数不能清零/倒退）
  const counterRows = Array.isArray(data.tables.dedupe_counter) ? data.tables.dedupe_counter : [];
  for (const r of counterRows) {
    const n = Number(r && r.n && typeof r.n === 'object' && '$bigint' in r.n ? r.n.$bigint : r && r.n) || 0;
    if (n > 0) await prisma.$executeRawUnsafe(
      `INSERT INTO dedupe_counter(id,n) VALUES(1,$1)
       ON CONFLICT(id) DO UPDATE SET n=GREATEST(dedupe_counter.n, EXCLUDED.n)`, BigInt(n)).catch(() => {});
  }
  return result;
}

/** 是否该备份：距上次成功 >= intervalMs，或从没备份过。纯函数方便测。 */
function backupDue(lastOkAt, now, intervalMs) {
  if (!lastOkAt) return true;
  const t = Date.parse(lastOkAt);
  return !Number.isFinite(t) || now - t >= intervalMs;
}
/** 保留最近 keep 份，返回要删的文件名（按名字里的时间戳排序，新在前）。 */
function pruneList(names, keep) {
  return [...names].sort().reverse().slice(keep);
}
function backupFileName(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  // 文件名用北京时间，频道里一眼看懂是哪天的备份
  const bj = new Date(date.getTime() + 8 * 3600000);
  return `ledger-backup-${bj.getUTCFullYear()}${p(bj.getUTCMonth() + 1)}${p(bj.getUTCDate())}-${p(bj.getUTCHours())}${p(bj.getUTCMinutes())}.tgfsbak`;
}


/** 解析 Telegram 429 retry_after（秒）：响应体 parameters.retry_after 优先，其次文案 retry after N。 */
function parseRetryAfter(json, text) {
  const v = Number(json && json.parameters && json.parameters.retry_after);
  if (Number.isFinite(v) && v > 0) return v;
  const m = String(text || (json && json.description) || '').match(/retry after\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}
/**
 * 逐目标发送重试：sendFn(attempt) 返回 {ok, messageId, error, retryAfterSec} 或抛错。
 * 429 按 retry_after+1 秒等（封顶60s），其他错误指数退避 2/4/8…封顶60s；
 * 最多 maxAttempts 次、总等待封顶 maxWaitMs。sleep 可注入方便测。
 */
async function sendWithRetry(sendFn, opts = {}) {
  const maxAttempts = opts.maxAttempts || 6;
  const maxWaitMs = opts.maxWaitMs ?? 300000;
  const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  let waited = 0, last = { ok: false, error: '未发送' };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try { last = await sendFn(attempt) || { ok: false, error: '无响应' }; }
    catch (e) { last = { ok: false, error: String((e && e.message) || e), retryAfterSec: parseRetryAfter(null, e && e.message) }; }
    last.attempts = attempt;
    if (last.ok || attempt === maxAttempts) return last;
    const waitMs = last.retryAfterSec
      ? Math.min(60000, (Number(last.retryAfterSec) + 1) * 1000)
      : Math.min(60000, 2000 * 2 ** (attempt - 1));
    if (waited + waitMs > maxWaitMs) return last;
    waited += waitMs;
    await sleep(waitMs);
  }
  return last;
}


function verifyBackup(buf, hashMaterial, opts = {}) {
  const out = { ok: false, v: null, size: buf ? buf.length : 0,
    sha256: buf ? crypto.createHash('sha256').update(buf).digest('hex') : null,
    createdAt: null, counts: null, checks: {}, error: '' };
  try {
    if (!buf || !buf.length) throw new Error('备份文件为空');
    if (buf.length > (opts.maxBytes || 64 * 1024 * 1024)) throw new Error('备份文件异常过大，拒绝校验');
    const nl = buf.indexOf(0x0a);
    const h = JSON.parse(buf.subarray(0, nl).toString());
    out.v = h.v ?? null;
    out.checks.header = h.magic === MAGIC && !!h.iv && !!h.tag;
    if (!out.checks.header) throw new Error('文件头不对（magic/iv/tag）');
    if (h.v !== 2) { // v1 需管理密码明文，主控只有哈希：如实报，不算损坏
      out.error = '旧格式 v1 备份，主控哈希解不开，需恢复时填管理密码';
      out.checks.needsPassword = true;
      return out;
    }
    // GCM tag 校验在此完成：密文被改/截断/哈希不对都会抛错
    const plain = decryptBackup(buf, hashMaterial);
    let data;
    try { data = JSON.parse(plain.toString()); } finally { plain.fill(0); }
    out.checks.decrypt = true;
    out.createdAt = data.createdAt || null;
    out.checks.kind = data.app === 'tg-file-share-prisma' && data.kind === 'ledger-backup';
    out.checks.createdAt = Number.isFinite(Date.parse(data.createdAt || ''));
    const counts = {};
    let tablesOk = !!data.tables;
    for (const t of TABLES) {
      const rows = data.tables && data.tables[t];
      if (!Array.isArray(rows)) { tablesOk = false; counts[t] = null; }
      else counts[t] = rows.length;
    }
    out.counts = counts;
    out.checks.tables = tablesOk;
    out.checks.countsMatch = tablesOk && TABLES.every(t => data.counts && data.counts[t] === counts[t]);
    out.checks.coreNonEmpty = counts.FileShare > 0 || counts.offline_tasks > 0;
    // 只报有没有，不报内容
    out.checks.hasConfig = !!(data.config && data.config.botToken && data.config.adminPasswordHash);
    out.checks.hasTraffic = !!data.traffic;
    if (opts.expectedCounts)
      out.checks.expectedCounts = TABLES.every(t => opts.expectedCounts[t] === counts[t]);
    if (opts.expectedSha256) out.checks.shaMatch = opts.expectedSha256 === out.sha256;
    out.ok = Object.values(out.checks).every(Boolean);
    if (!out.ok) out.error = '校验未过: ' + Object.entries(out.checks).filter(([, v]) => !v).map(([k]) => k).join(',');
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 200);
  }
  return out;
}


// ---- 异步版（2027-01-02 假死修复）：gzip/gunzip 走 zlib 线程池，不堵
// 事件循环；格式与同步版字节兼容（同 header/iv/tag 结构），旧 verify/
// 恢复/分卷拼齐路径照常解。JSON 大对象分表 stringify 并让出事件循环。
const gzipAsync = buf => new Promise((res, rej) => zlib.gzip(buf, (e, b) => e ? rej(e) : res(b)));
const gunzipAsync = buf => new Promise((res, rej) => zlib.gunzip(buf, (e, b) => e ? rej(e) : res(b)));
const yieldLoop = () => new Promise(r => setImmediate(r));
async function stringifyBackupData(data) {
  const parts = ['{'];
  const keys = Object.keys(data);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (i) parts.push(',');
    if (k === 'tables' && data.tables) {
      parts.push('"tables":{');
      const ts = Object.keys(data.tables);
      for (let j = 0; j < ts.length; j++) {
        if (j) parts.push(',');
        const rows = data.tables[ts[j]];
        if (!Array.isArray(rows)) { parts.push(JSON.stringify(ts[j]) + ':' + JSON.stringify(rows)); continue; }
        parts.push(JSON.stringify(ts[j]) + ':[');
        for (let r = 0; r < rows.length; r += 100) {
          if (r) parts.push(',');
          parts.push(rows.slice(r, r + 100).map(x => JSON.stringify(x)).join(','));
          await yieldLoop();
        }
        parts.push(']');
      }
      parts.push('}');
    } else parts.push(JSON.stringify(k) + ':' + JSON.stringify(data[k]));
    await yieldLoop();
  }
  parts.push('}');
  return Buffer.from(parts.join(''));
}
async function encryptBackupWithHashAsync(plainBuf, storedHash) {
  const m = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(String(storedHash || ''));
  if (!m) throw new Error('还没设管理密码，备份没法加密：先在 /setup 设管理密码');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKeyV2(Buffer.from(m[2], 'hex')), iv);
  const gz = await gzipAsync(plainBuf);
  const encParts = [];
  for (let i = 0; i < gz.length; i += 4 * 1024 * 1024) { encParts.push(cipher.update(gz.subarray(i, i + 4 * 1024 * 1024))); await yieldLoop(); }
  encParts.push(cipher.final());
  const body = Buffer.concat(encParts);
  const header = Buffer.from(JSON.stringify({ magic: MAGIC, v: 2, kdf: 'scrypt-hash', salt: m[1],
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') }) + '\n');
  return Buffer.concat([header, body]);
}
async function decryptBackupAsync(buf, password) {
  const nl = buf.indexOf(0x0a);
  if (nl < 0) throw new Error('不是账本备份文件');
  let h; try { h = JSON.parse(buf.subarray(0, nl).toString()); } catch { throw new Error('不是账本备份文件'); }
  if (h.magic !== MAGIC) throw new Error('不是账本备份文件');
  let key;
  if (h.v === 2) {
    const m = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(String(password || ''));
    const hashBytes = m ? Buffer.from(m[2], 'hex')
      : await new Promise((res, rej) => crypto.scrypt(String(password || ''), String(h.salt || ''), 32, (e, k) => e ? rej(e) : res(k)));
    key = backupKeyV2(hashBytes);
  } else {
    if (/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(password || '')))
      throw new Error('这是旧格式备份，要在恢复时填管理密码才能解（哈希解不开旧备份）');
    key = await new Promise((res, rej) => crypto.scrypt(String(password || ''), Buffer.from(h.salt, 'base64'), 32, (e, k) => e ? rej(e) : res(k)));
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(h.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(h.tag, 'base64'));
  let gz;
  try { const decParts = []; const bodyBuf = buf.subarray(nl + 1);
    for (let i = 0; i < bodyBuf.length; i += 4 * 1024 * 1024) { decParts.push(decipher.update(bodyBuf.subarray(i, i + 4 * 1024 * 1024))); await yieldLoop(); }
    decParts.push(decipher.final()); gz = Buffer.concat(decParts); }
  catch { throw new Error('管理密码不对，备份解不开（备份是用备份时的管理密码加密的）'); }
  return gunzipAsync(gz);
}
// 发送前轻校验：刚生成的数据 counts 已知，只验 header/sha/GCM 解密+gunzip
// 能通，不全量 JSON.parse（那是假死同步段之一）；完整校验走 verifyBackupAsync。
async function sha256Chunked(buf) { const h = crypto.createHash('sha256');
  for (let i = 0; i < buf.length; i += 4 * 1024 * 1024) { h.update(buf.subarray(i, i + 4 * 1024 * 1024)); await yieldLoop(); }
  return h.digest('hex'); }
async function verifyBackupLightAsync(buf, hashMaterial, expectedCounts) {
  const out = { ok: false, size: buf ? buf.length : 0,
    sha256: buf ? await sha256Chunked(buf) : null,
    counts: expectedCounts || null, checks: {}, error: '' };
  try {
    if (!buf || !buf.length) throw new Error('备份文件为空');
    const nl = buf.indexOf(0x0a);
    const h = JSON.parse(buf.subarray(0, nl).toString());
    out.checks.header = h.magic === MAGIC && h.v === 2 && !!h.iv && !!h.tag;
    if (!out.checks.header) throw new Error('文件头不对（magic/v/iv/tag）');
    const plain = await decryptBackupAsync(buf, hashMaterial);
    out.checks.decrypt = plain.length > 0;
    out.checks.coreNonEmpty = !expectedCounts || expectedCounts.FileShare > 0 || expectedCounts.offline_tasks > 0;
    plain.fill(0);
    out.ok = Object.values(out.checks).every(Boolean);
    if (!out.ok) out.error = '轻校验未过: ' + Object.entries(out.checks).filter(([, v]) => !v).map(([k]) => k).join(',');
  } catch (e) { out.error = String((e && e.message) || e).slice(0, 200); }
  return out;
}
async function verifyBackupAsync(buf, hashMaterial, opts = {}) {
  const out = { ok: false, v: null, size: buf ? buf.length : 0,
    sha256: buf ? await sha256Chunked(buf) : null,
    createdAt: null, counts: null, checks: {}, error: '' };
  try {
    if (!buf || !buf.length) throw new Error('备份文件为空');
    if (buf.length > (opts.maxBytes || 64 * 1024 * 1024)) throw new Error('备份文件异常过大，拒绝校验');
    const nl = buf.indexOf(0x0a);
    const h = JSON.parse(buf.subarray(0, nl).toString());
    out.v = h.v ?? null;
    out.checks.header = h.magic === MAGIC && !!h.iv && !!h.tag;
    if (!out.checks.header) throw new Error('文件头不对（magic/iv/tag）');
    if (h.v !== 2) { out.error = '旧格式 v1 备份，主控哈希解不开，需恢复时填管理密码';
      out.checks.needsPassword = true; return out; }
    const plain = await decryptBackupAsync(buf, hashMaterial);
    await yieldLoop();
    let data;
    try { data = JSON.parse(plain.toString()); } finally { plain.fill(0); }
    out.checks.decrypt = true;
    out.createdAt = data.createdAt || null;
    out.checks.kind = data.app === 'tg-file-share-prisma' && data.kind === 'ledger-backup';
    out.checks.createdAt = Number.isFinite(Date.parse(data.createdAt || ''));
    const counts = {}; let tablesOk = !!data.tables;
    for (const t of TABLES) {
      const rows = data.tables && data.tables[t];
      if (!Array.isArray(rows)) { tablesOk = false; counts[t] = null; } else counts[t] = rows.length;
    }
    out.counts = counts; out.checks.tables = tablesOk;
    out.checks.countsMatch = tablesOk && TABLES.every(t => data.counts && data.counts[t] === counts[t]);
    out.checks.coreNonEmpty = counts.FileShare > 0 || counts.offline_tasks > 0;
    out.checks.hasConfig = !!(data.config && data.config.botToken && data.config.adminPasswordHash);
    out.checks.hasTraffic = !!data.traffic;
    if (opts.expectedCounts) out.checks.expectedCounts = TABLES.every(t => opts.expectedCounts[t] === counts[t]);
    if (opts.expectedSha256) out.checks.shaMatch = opts.expectedSha256 === out.sha256;
    out.ok = Object.values(out.checks).every(Boolean);
    if (!out.ok) out.error = '校验未过: ' + Object.entries(out.checks).filter(([, v]) => !v).map(([k]) => k).join(',');
  } catch (e) { out.error = String((e && e.message) || e).slice(0, 200); }
  return out;
}

// ---- 流式版（2027-01-02 到期备份仍假死修复）：旧路径 data对象+parts.join
// 大字符串+plain+gz+enc+buf+verify plain 多份 54-172MB 拷贝同驻内存，
// GC/CPU 饱和 health 0字节。流式：逐行 stringify→gzip→cipher→临时文件，
// header(tag) 后拼，全程只驻一行/一块；格式与旧版完全一致。
async function* backupJsonChunks(data) {
  yield '{';
  const keys = Object.keys(data);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (i) yield ',';
    if (k === 'tables' && data.tables) {
      yield '"tables":{';
      const ts = Object.keys(data.tables);
      for (let j = 0; j < ts.length; j++) {
        if (j) yield ',';
        const rows = data.tables[ts[j]];
        if (!Array.isArray(rows)) { yield JSON.stringify(ts[j]) + ':' + JSON.stringify(rows); continue; }
        yield JSON.stringify(ts[j]) + ':[';
        for (let r = 0; r < rows.length; r++) {
          if (r) yield ',';
          yield JSON.stringify(rows[r]);
          if (r % 20 === 19) await yieldLoop();
        }
        yield ']';
      }
      yield '}';
    } else yield JSON.stringify(k) + ':' + JSON.stringify(data[k]);
    await yieldLoop();
  }
  yield '}';
}
async function encryptBackupDataToFileAsync(data, storedHash, filePath) {
  const m = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(String(storedHash || ''));
  if (!m) throw new Error('还没设管理密码，备份没法加密：先在 /setup 设管理密码');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKeyV2(Buffer.from(m[2], 'hex')), iv);
  const bodyPath = filePath + '.body.tmp';
  await pipeline(Readable.from(backupJsonChunks(data)), zlib.createGzip(), cipher,
    fs.createWriteStream(bodyPath, { mode: 0o600 }));
  const header = Buffer.from(JSON.stringify({ magic: MAGIC, v: 2, kdf: 'scrypt-hash', salt: m[1],
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') }) + '\n');
  const hash = crypto.createHash('sha256'); hash.update(header);
  let size = header.length;
  const tap = new Transform({ transform(chunk, enc, cb) { hash.update(chunk); size += chunk.length; cb(null, chunk); } });
  const out = fs.createWriteStream(filePath, { mode: 0o600 });
  out.write(header);
  await pipeline(fs.createReadStream(bodyPath), tap, out);
  await fs.promises.unlink(bodyPath).catch(() => {});
  return { size, sha256: hash.digest('hex') };
}
// 流式轻校验：decipher→gunzip→计数丢弃，不驻 plain；sha 流式算。
async function verifyBackupFileLightAsync(filePath, hashMaterial, expectedCounts) {
  const out = { ok: false, size: 0, sha256: null, counts: expectedCounts || null, checks: {}, error: '' };
  try {
    const fd = await fs.promises.open(filePath, 'r');
    const head = Buffer.alloc(4096);
    const { bytesRead } = await fd.read(head, 0, 4096, 0);
    await fd.close();
    const nl = head.indexOf(0x0a);
    if (nl < 0 || nl >= bytesRead) throw new Error('文件头不对');
    const h = JSON.parse(head.subarray(0, nl).toString());
    out.checks.header = h.magic === MAGIC && h.v === 2 && !!h.iv && !!h.tag;
    if (!out.checks.header) throw new Error('文件头不对（magic/v/iv/tag）');
    const mm = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(String(hashMaterial || ''));
    const hashBytes = mm ? Buffer.from(mm[2], 'hex')
      : await new Promise((res, rej) => crypto.scrypt(String(hashMaterial || ''), String(h.salt || ''), 32, (e, k) => e ? rej(e) : res(k)));
    const decipher = crypto.createDecipheriv('aes-256-gcm', backupKeyV2(hashBytes), Buffer.from(h.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(h.tag, 'base64'));
    const hash = crypto.createHash('sha256'); hash.update(head.subarray(0, nl + 1));
    let plainBytes = 0;
    const tapHash = new Transform({ transform(c, e, cb) { hash.update(c); out.size += c.length; cb(null, c); } });
    const sink = new Transform({ transform(c, e, cb) { plainBytes += c.length; cb(); } });
    out.size = nl + 1;
    await pipeline(fs.createReadStream(filePath, { start: nl + 1 }), tapHash, decipher, zlib.createGunzip(), sink);
    out.sha256 = hash.digest('hex');
    out.checks.decrypt = plainBytes > 0;
    out.checks.coreNonEmpty = !expectedCounts || expectedCounts.FileShare > 0 || expectedCounts.offline_tasks > 0;
    out.ok = Object.values(out.checks).every(Boolean);
    if (!out.ok) out.error = '轻校验未过: ' + Object.entries(out.checks).filter(([, v]) => !v).map(([k]) => k).join(',');
  } catch (e) { out.error = String((e && e.message) || e).slice(0, 200); }
  return out;
}

module.exports = { encryptBackupDataToFileAsync, verifyBackupFileLightAsync, sha256Chunked, verifyBackup, verifyBackupAsync, verifyBackupLightAsync, encryptBackupWithHashAsync, decryptBackupAsync, stringifyBackupData, encryptBackupWithHash, parseRetryAfter, sendWithRetry, MAGIC, TABLES, encryptBackup, decryptBackup, exportLedger, importLedger, backupDue, pruneList, backupFileName, encodeRows, coerceValue };
