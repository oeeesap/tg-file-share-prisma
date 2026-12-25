'use strict';
// 无卷实例启动配置拉取的验签：旧主控 POST /api/bootstrap-cfg 只认
// Ed25519 签名 token，私钥只在本地 ~/.local/share/panel-lite/，
// 这里嵌入的只是对应公钥（与 bundle manifest 同一信任锚）。
// token 格式：base64url(payloadJson).base64url(ed25519Sig)
// 签名对象：第一个 segment 的 ASCII 字节（JWT 式），payload {aud,exp}。
const crypto = require('crypto');

const BOOTSTRAP_PUBKEY_B64 = 'MCowBQYDK2VwAyEAT4iPkCe/O9fdtbLdJUEJkSjWkO250Wc3GKbRujoX0cc=';
const BOOTSTRAP_AUD = 'panel-main';

function verifyBootstrapToken(token, opts = {}) {
  const nowSec = opts.nowSec != null ? opts.nowSec : Math.floor(Date.now() / 1000);
  const pubB64 = opts.pubkeyB64 || BOOTSTRAP_PUBKEY_B64;
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 512) return { ok: false };
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload || payload.aud !== BOOTSTRAP_AUD) return { ok: false };
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) return { ok: false };
    const pub = crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), type: 'spki', format: 'der' });
    const sig = Buffer.from(parts[1], 'base64url');
    if (!crypto.verify(null, Buffer.from(parts[0], 'ascii'), pub, sig)) return { ok: false };
    return { ok: true, exp: payload.exp };
  } catch { return { ok: false }; }
}

module.exports = { verifyBootstrapToken, BOOTSTRAP_PUBKEY_B64, BOOTSTRAP_AUD };
