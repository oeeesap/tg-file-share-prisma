'use strict';
/** 播放组装线（方案A试点，2026-12-28 用户批准离线先做）：
 *  外部播放线是反代回主控，主控从电报取分片再吐出，播放字节在主控双计
 *  （实测主控 6.61GB/天超 5GB 线）。组装线=已配对领过配置的自有线路，
 *  本来就有账本+机器人配置，不新增凭据暴露；主控 /p/ 只回带签名的 302
 *  跳转（几 KB），播放字节改走组装线，不再过主控。
 *  模式：off=旧行为；pilot=仅 ?asm=1 时跳转（试点验收）；on=全部跳转。
 *  签名 HMAC-SHA256，密钥与 dl-fetch 线路签名同源（LINE_PROXY_SECRET，
 *  没配则管理密码派生），绑 code+q+exp，7 天有效，防组装线被当开放代理。 */
const crypto = require('crypto');

const ASM_TTL_MS = 7 * 24 * 3600 * 1000;

function asmSig(secret, code, q, exp) {
  if (!secret) return '';
  return crypto.createHmac('sha256', String(secret))
    .update('play-asm:' + exp + ':' + code + ':' + (Number(q) || 0)).digest('hex');
}
function verifyAsmSig(secret, code, q, exp, sig, now = Date.now()) {
  exp = Number(exp) || 0;
  if (!secret || !exp || exp < now || !sig) return false;
  const want = asmSig(secret, code, q, exp);
  const a = Buffer.from(String(sig)), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/** 主控侧：该不该把这次 /p/ 跳到组装线。已带 asig 的请求不跳（防环）。 */
function shouldRedirect({ mode, asmParam, hasSig, assemblerUrl }) {
  if (!assemblerUrl || hasSig) return false;
  if (mode === 'on') return true;
  if (mode === 'pilot') return String(asmParam || '') === '1';
  return false;
}
function assemblerRedirectUrl({ assemblerUrl, code, q, secret, now = Date.now() }) {
  const base = String(assemblerUrl || '').replace(/\/$/, '');
  const exp = now + ASM_TTL_MS;
  const qs = new URLSearchParams({ exp: String(exp), asig: asmSig(secret, code, q, exp) });
  if (Number(q)) qs.set('q', String(Number(q)));
  return base + '/p/' + encodeURIComponent(code) + '?' + qs.toString();
}
module.exports = { ASM_TTL_MS, asmSig, verifyAsmSig, shouldRedirect, assemblerRedirectUrl };
