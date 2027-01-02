'use strict';
/** 播放组装线（方案A试点，2026-12-28 用户批准离线先做）：
 *  外部播放线是反代回主控，主控从电报取分片再吐出，播放字节在主控双计
 *  （实测主控 6.61GB/天超 5GB 线）。组装线=已配对领过配置的自有线路，
 *  本来就有账本+机器人配置，不新增凭据暴露；主控 /p/ 只回带签名的 302
 *  跳转（几 KB），播放字节改走组装线，不再过主控。
 *  模式：off=旧行为；pilot=仅 ?asm=1 时跳转（试点验收）；on=全部跳转。
 *  签名 HMAC-SHA256，密钥与 dl-fetch 线路签名同源（LINE_PROXY_SECRET，
 *  没配则管理密码派生），绑 code+q+exp，7 天有效，防组装线被当开放代理。
 *  多线（2026-12-28 用户批准 was+sin+idx 三线分担）：PLAY_ASSEMBLER_URLS
 *  逗号多地址（或 cfg.playAssemblerUrls），兼容旧单 URL；按 code+q 哈希
 *  稳定选线（同片同档位永远同一条线，Range/拖动不跨线乱跳），主控探活
 *  剔除挂掉的线、全挂回退本地组装（接线在 server.js）。 */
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
/** 解析组装线地址表：逗号多地址，兼容旧单 URL；去空格/空项/尾斜杠/重复。
 *  优先级：多地址（env > cfg）> 旧单 URL（env > cfg）。取第一个非空来源，
 *  不合并——切到多线时旧单 URL 里残留的线不会被偷偷加回来。
 *  cfg.playAssemblerUrls 填数组也认。 */
function parseAssemblerUrls(envUrls, envUrl, cfgUrls, cfgUrl) {
  for (const src of [envUrls, cfgUrls, envUrl, cfgUrl]) {
    const parts = (Array.isArray(src) ? src : [src])
      .flatMap(v => String(v || '').split(','))
      .map(v => v.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    if (parts.length) return [...new Set(parts)];
  }
  return [];
}
/** 按 code+q 哈希稳定选线：同一片同一档位永远落同一条（播放中途
 *  Range 请求不跨线）；不同 code 自然分摊到各线。无可用线回 ''。 */
function pickAssembler(urls, code, q) {
  const list = (Array.isArray(urls) ? urls : []).filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  const h = crypto.createHash('sha256')
    .update(String(code || '') + ':' + (Number(q) || 0)).digest();
  return list[h.readUInt32BE(0) % list.length];
}
/** 主控侧：该不该把这次 /p/ 跳到组装线。已带 asig 的请求不跳（防环）。
 *  assemblerUrls 数组（多线）与旧 assemblerUrl 单值都认。 */
function shouldRedirect({ mode, asmParam, hasSig, assemblerUrl, assemblerUrls }) {
  const hasLine = (Array.isArray(assemblerUrls) && assemblerUrls.some(Boolean))
    || !!assemblerUrl;
  if (!hasLine || hasSig) return false;
  if (mode === 'on') return true;
  if (mode === 'pilot') return String(asmParam || '') === '1';
  return false;
}
/** 这台是不是组装线：下载线 + ASSEMBLER=1，或 idx 线（2026-12-28：
 *  idx 是旧 bash 进程在跑、改启动脚本不生效，靠 30 分钟自动拉代码重启
 *  node 生效，故代码里按 WORKER_ID 认；idx-fr/idx-tw 不受影响）。 */
function isAssemblerWorker({ workerMode, assemblerEnv, workerId } = {}) {
  if (!workerMode) return false;
  return assemblerEnv === '1' || assemblerEnv === 1 || assemblerEnv === true
    || String(workerId || '') === 'idx';
}
function assemblerRedirectUrl({ assemblerUrl, code, q, secret, now = Date.now() }) {
  const base = String(assemblerUrl || '').replace(/\/+$/, '');
  const exp = now + ASM_TTL_MS;
  const qs = new URLSearchParams({ exp: String(exp), asig: asmSig(secret, code, q, exp) });
  if (Number(q)) qs.set('q', String(Number(q)));
  return base + '/p/' + encodeURIComponent(code) + '?' + qs.toString();
}
/** 播放跨域头（2026-12-28 备用影视站实证）：播放器 video 带
 *  crossorigin=anonymous，外部线 302 跳组装线时浏览器要求重定向响应
 *  本身也带 Access-Control-Allow-Origin，否则拦成 media could not be
 *  loaded。302/403/404/206 全走同一套头，与本地组装原有写法一致。 */
const PLAY_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*', // 跨线路播放+WebAudio 接管不被静音
  'Timing-Allow-Origin': '*', // 详细统计实测连接速度（资源计时）
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};
function applyPlayCors(res) {
  for (const [k, v] of Object.entries(PLAY_CORS_HEADERS)) res.setHeader(k, v);
  return res;
}
/** 面板组装线显示（2027-01-02）：名称与部署方对版、不带邮箱头；
 *  playByLine 键 uk-test-was/uk-test-sin/idx/railway-nl 对应四线。 */
function assemblerDisplay(lines, playByLine) {
  const meta = url => {
    const u = String(url || '');
    if (/railway\.app/i.test(u)) return { id: 'railway-nl', name: 'Railway 荷兰组装线' };
    if (/\.was\.unikraft\.app/i.test(u)) return { id: 'uk-test-was', name: 'Unikraft 华盛顿组装线 was' };
    if (/\.sin\.unikraft\.app/i.test(u)) return { id: 'uk-test-sin', name: 'Unikraft 新加坡组装线 sin' };
    if (/cloudworkstations\.dev/i.test(u)) return { id: 'idx', name: 'IDX 组装线 idx' };
    let host = u; try { host = new URL(u).hostname; } catch {}
    return { id: host, name: '组装线 ' + host };
  };
  return (Array.isArray(lines) ? lines : []).map(l => {
    const m = meta(l && l.url);
    const play = (playByLine || {})[m.id] || {};
    return { id: m.id, name: m.name, healthy: !!(l && l.healthy),
      todayPlay: Number(play.today) || 0, cumulativePlay: Number(play.cumulative) || 0 };
  });
}
/** 组装线探活裁定（2027-01-02 荷兰线实证）：/ping 只证明进程活着，
 *  账本连接槽满时 ping 200 但 /p/ 查库失败回 404，整线播不了。
 *  探活必须打 /asm-health 真查 DB：200 且 db===true 才健康；
 *  503/db:false = DB 不通，立即剔除不选（不等连续 2 次）。 */
function assemblerProbeVerdict(status, body) {
  if (status === 200 && body && body.ok === true && body.db === true)
    return { healthy: true, dbDown: false };
  const dbDown = !!(status === 503 || (body && body.db === false));
  return { healthy: false, dbDown };
}
module.exports = { ASM_TTL_MS, asmSig, verifyAsmSig, shouldRedirect, assemblerRedirectUrl,
  parseAssemblerUrls, pickAssembler, isAssemblerWorker, PLAY_CORS_HEADERS, applyPlayCors,
  assemblerDisplay, assemblerProbeVerdict };
