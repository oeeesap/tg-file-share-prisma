'use strict';
/**
 * 面板第二层锁：管理密码登录之外，再加一层独立面板密码。
 * - 面板密码由用户在 /setup 自己设置，代码里不写死；只存 scrypt 哈希（盐+哈希），不存明文。
 * - 解锁 cookie 用 HMAC 签名（密钥=面板哈希+管理密码），改面板密码/管理密码后旧 cookie 自动失效。
 * - 没设面板密码时行为与旧版完全一致（不锁）；分享链接 /s /d /p 不走这里，不受影响。
 * - 忘了面板密码：用管理密码进 /setup 重设或清除（管理密码是最高权限，不会把自己锁死）。
 */
const crypto = require('crypto');

const UNLOCK_COOKIE = 'tgfs_unlock';
const UNLOCK_TTL_MS = 7 * 24 * 3600 * 1000; // 解锁记 7 天（比登录 30 天短，更牢固又不用天天输）

function hashPanelPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function isPanelHash(v) {
  return typeof v === 'string' && /^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/.test(v);
}
function verifyPanelPassword(pw, stored) {
  if (!pw || !isPanelHash(stored)) return false;
  const [, salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(String(pw), salt, 32);
  const expect = Buffer.from(hash, 'hex');
  return calc.length === expect.length && crypto.timingSafeEqual(calc, expect);
}
// 面板密码校验规则：至少 4 位，且不能和当前管理密码相同（相同就等于没加层）
function panelPasswordProblem(pw, adminPassword) {
  const p = String(pw || '');
  if (p.length < 4) return '面板密码至少 4 位';
  // adminPassword 可传明文（首次设置）或已存哈希（2026-12-23 起管理密码只存哈希）
  const same = isPanelHash(adminPassword) ? verifyPanelPassword(p, adminPassword)
    : (adminPassword && p === String(adminPassword));
  if (same) return '面板密码不能和管理密码相同，要设一个不一样的才算第二层';
  return '';
}
// 第一层管理密码与第二层同一套 scrypt 哈希（2026-12-23 用户批准：不再明文落盘）。
// 哈希串本身作派生材料：HMAC/备份加密/连接串加密都用它，登录仍须输原密码校验；
// 拿到哈希不能反推密码登录（但能解备份/伪造签名，见记事本说明）。
const hashAdminPassword = hashPanelPassword;
const verifyAdminPassword = verifyPanelPassword;
const isAdminHash = isPanelHash;
// cfg 迁移：有哈希用哈希；只有旧明文（cfg 或环境变量）则转哈希并清明文。
// 返回 {hash, migrated, oldPlain}，oldPlain 只供迁移时换钥重加密旧密文，用完即弃不落盘。
function migrateAdminPassword(cfg, envPlain) {
  if (isPanelHash(cfg.adminPasswordHash)) {
    const hadPlain = !!cfg.adminPassword;
    delete cfg.adminPassword;
    return { hash: cfg.adminPasswordHash, migrated: hadPlain, oldPlain: '' };
  }
  const plain = cfg.adminPassword || envPlain || '';
  if (!plain) return { hash: '', migrated: false, oldPlain: '' };
  cfg.adminPasswordHash = hashPanelPassword(plain);
  delete cfg.adminPassword;
  return { hash: cfg.adminPasswordHash, migrated: true, oldPlain: String(plain) };
}
function unlockToken(panelHash, adminPassword, exp) {
  const sig = crypto.createHmac('sha256', String(panelHash) + '|' + String(adminPassword || ''))
    .update('tgfs-unlock:' + exp).digest('hex');
  return exp + '.' + sig;
}
function isUnlocked(cookieHeader, panelHash, adminPassword, now = Date.now()) {
  if (!isPanelHash(panelHash)) return true; // 没设第二层 = 不锁（旧行为）
  const raw = String(cookieHeader || '').split(';').map(s => s.trim())
    .find(s => s.startsWith(UNLOCK_COOKIE + '='));
  if (!raw) return false;
  let val; try { val = decodeURIComponent(raw.slice(UNLOCK_COOKIE.length + 1)); } catch { return false; }
  const [exp, sig] = val.split('.');
  if (!exp || !sig || !(Number(exp) > now)) return false;
  const expect = unlockToken(panelHash, adminPassword, exp).split('.')[1];
  const a = Buffer.from(sig), b = Buffer.from(expect);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// 访问判定：authed=管理密码登录态，panelSet=已设第二层，unlocked=已解锁
// 返回 ok / login（先登录）/ unlock（已登录但要输第二层）
function decideAccess({ authed, panelSet, unlocked }) {
  if (!authed) return 'login';
  if (panelSet && !unlocked) return 'unlock';
  return 'ok';
}
// /setup 提交的面板密码动作：留空=不改，clear=清除，其余=设置/更换
function panelPasswordAction(input) {
  const v = String(input ?? '').trim();
  if (!v) return { action: 'keep' };
  if (v.toLowerCase() === 'clear') return { action: 'clear' };
  return { action: 'set', password: v };
}

module.exports = { UNLOCK_COOKIE, UNLOCK_TTL_MS, hashPanelPassword, isPanelHash,
  verifyPanelPassword, panelPasswordProblem, unlockToken, isUnlocked, decideAccess, panelPasswordAction,
  hashAdminPassword, verifyAdminPassword, isAdminHash, migrateAdminPassword };
