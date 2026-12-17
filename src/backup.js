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

const MAGIC = 'TGFSBK1';
const TABLES = ['FileShare', 'offline_tasks', 'file_variants', 'tv_channels', 'tv_meta'];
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
  const key = crypto.scryptSync(String(password || ''), Buffer.from(h.salt, 'base64'), 32);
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
    tables[t] = encodeRows(await prisma.$queryRawUnsafe(`SELECT * FROM ${q(t)}`).catch(() => []));
  }
  return {
    app: 'tg-file-share-prisma', kind: 'ledger-backup', version: 1,
    createdAt: new Date().toISOString(),
    counts: Object.fromEntries(TABLES.map(t => [t, tables[t].length])),
    tables, config: extra.config || null,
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

/** 恢复：只补缺失（ON CONFLICT DO NOTHING），不覆盖现有记录，可重复跑。
 *  返回每表 {total, inserted}。表不存在时跳过并报 missing（先在新库打开一次面板建表）。 */
async function importLedger(prisma, data) {
  if (!data || data.kind !== 'ledger-backup' || !data.tables) throw new Error('备份内容不对');
  const result = {};
  for (const t of TABLES) {
    const rows = Array.isArray(data.tables[t]) ? data.tables[t] : [];
    const cols = await prisma.$queryRawUnsafe(
      'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2',
      'public', t).catch(() => []);
    if (!cols.length) { result[t] = { total: rows.length, inserted: 0, missingTable: true }; continue; }
    const typeOf = Object.fromEntries(cols.map(c => [c.column_name, c.data_type]));
    let inserted = 0;
    for (const row of rows) {
      const keys = Object.keys(row).filter(k => k in typeOf);
      if (!keys.length) continue;
      const sql = `INSERT INTO ${q(t)} (${keys.map(q).join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT DO NOTHING`;
      const n = await prisma.$executeRawUnsafe(sql, ...keys.map(k => coerceValue(row[k], typeOf[k])));
      inserted += Number(n) || 0;
    }
    result[t] = { total: rows.length, inserted };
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

module.exports = { MAGIC, TABLES, encryptBackup, decryptBackup, exportLedger, importLedger, backupDue, pruneList, backupFileName, encodeRows, coerceValue };
