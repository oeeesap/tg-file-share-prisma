'use strict';
/**
 * HTML 分享页解析（2026-12-22 实测）：分享页地址（如 .../f/q6sjq3ej6）
 * 页面里嵌视频+下载按钮，任何线直接下都会把 2.7kB HTML 当文件下坏
 * （cf 线下出网页、华盛顿/idx 线转存大小对不上失败重试）。
 * 统一在分配/探源阶段识别：探一下源站，是 HTML 就提取真实文件直链
 * 改写任务地址再分线（cf/idx 都受益）；提取不到明确失败，不当文件下。
 * 主控低频：只探「像分享页」的地址（路径无已知文件扩展名），带文件
 * 扩展名的直链不探、不拖慢批量；探源只读页面（上限 2MB）或首片嗅探。
 */

const FILE_EXTS = ['mp4', 'mkv', 'avi', 'mov', 'webm', 'mp3', 'flac', 'wav', 'm4a',
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'pdf', 'epub', 'iso', 'dmg', 'exe', 'apk',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'srt', 'ass', 'ts', 'm2ts', 'wmv', 'flv', 'bin'];

function extOf(name, link) {
  const s = String(name || '');
  const m = s.match(/\.([a-z0-9]{1,8})$/i);
  if (m) return m[1].toLowerCase();
  try {
    const p = new URL(link).pathname;
    const m2 = p.match(/\.([a-z0-9]{1,8})$/i);
    return m2 ? m2[1].toLowerCase() : '';
  } catch { return ''; }
}

/** 像分享页才探：http/https 且路径扩展名不是已知文件类型（无扩展名、
 *  .php/.html 等）。真直链 .mp4/.zip 直接分线，不探源拖慢批量。 */
function isSharePageCandidate(link) {
  let u;
  try { u = new URL(String(link || '')); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const ext = extOf('', link);
  return !FILE_EXTS.includes(ext);
}

function isBlockedHost(link) {
  try {
    const u = new URL(link);
    if (!/^https?:$/.test(u.protocol)) return true;
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')
      || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h === '::1' || h === '[::1]';
  } catch { return true; }
}

function looksHtml(buf) {
  if (!buf || !buf.length) return false;
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
  while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++;
  const head = Buffer.from(buf.subarray(i, i + 64)).toString('utf8').toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head');
}

/** 分享页提取真实文件直链：下载按钮 <a download>、<video>/<source src>、
 *  og:video、JSON 里的 url，按扩展名/下载路径打分，只认文件型链接，
 *  不跟普通网页链接。找不到返回 null。 */
function extractFileLink(html, baseUrl, wantExt) {
  const text = String(html || '');
  const cands = [];
  const push = (raw, score) => {
    if (!raw) return;
    let u = String(raw).replace(/&amp;/g, '&').replace(/\\\//g, '/').trim();
    if (!u || /^(javascript|data|blob|mailto):/i.test(u)) return;
    try { u = new URL(u, baseUrl).href; } catch { return; }
    if (!/^https?:/i.test(u) || u === baseUrl) return;
    const ext = extOf('', u);
    if (ext === 'html' || ext === 'htm') return;
    let s = score;
    if (wantExt && ext === wantExt) s += 50;
    if (FILE_EXTS.includes(ext)) s += 20;
    if (/\/download\b|[?&]download\b/i.test(u)) s += 15;
    if (!FILE_EXTS.includes(ext) && !/\/download\b|[?&]download\b/i.test(u)) return;
    cands.push({ u, s });
  };
  for (const m of text.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi))
    push(m[1], /\bdownload\b/i.test(m[0]) ? 40 : 10);
  for (const m of text.matchAll(/<(?:video|source)\b[^>]*src\s*=\s*["']([^"']+)["']/gi))
    push(m[1], 30);
  for (const m of text.matchAll(/<meta\b[^>]*(?:og:video(?::url)?|twitter:player:stream)[^>]*content\s*=\s*["']([^"']+)["']/gi))
    push(m[1], 30);
  for (const m of text.matchAll(/["'](?:url|src|downloadUrl|fileUrl)["']\s*:\s*["'](https?:[^"']+)["']/gi))
    push(m[1], 20);
  cands.sort((a, b) => b.s - a.s);
  return cands.length ? cands[0].u : null;
}

/** 页面里写的真实文件名（如 @tieuholy_96x=0c7ea8.mp4），提取直链无名时用 */
function fileNameInPage(html, ext) {
  const text = String(html || '');
  const exts = ext ? [ext] : FILE_EXTS;
  for (const e of exts) {
    const m = text.match(new RegExp('([\\w@.\\-\\u4e00-\\u9fff]+\\.' + e + ')\\b', 'i'));
    if (m) return m[1];
  }
  return '';
}

const PAGE_CAP = 2 * 1024 * 1024;
async function readBodyCapped(r, cap, firstChunk, reader) {
  const rd = reader || (r.body && r.body.getReader());
  if (!rd) return firstChunk ? Buffer.from(firstChunk) : Buffer.alloc(0);
  const parts = firstChunk ? [Buffer.from(firstChunk)] : [];
  let len = firstChunk ? firstChunk.length : 0;
  for (;;) {
    if (len >= cap) { try { await rd.cancel(); } catch {} break; }
    const { done, value } = await rd.read();
    if (done) break;
    parts.push(Buffer.from(value)); len += value.length;
  }
  return Buffer.concat(parts).subarray(0, cap);
}

/**
 * 探源解析分享页。返回：
 *  { resolved:true, link, name, from }        HTML 页提取到直链，改写地址
 *  { resolved:false, htmlNoLink:true, error } HTML 页但没文件直链，明确失败
 *  { resolved:false }                          不是 HTML / 探不动，按原地址分线
 * 探源网络错误/非 200 不判死（换线取源可能就通，引擎侧还有校验兜底），
 * 只有确认是 HTML 且提取不到直链才明确失败，绝不把网页当文件下。
 */
async function resolveSharePage(link, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs = Number(opts.timeoutMs) || 6000;
  if (!isSharePageCandidate(link)) return { resolved: false };
  if (isBlockedHost(link) && !opts.allowPrivate) return { resolved: false };
  let r;
  try {
    r = await fetchImpl(link, {
      redirect: 'follow',
      headers: { Range: 'bytes=0-65535', 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { return { resolved: false }; }
  if (!r || (r.status !== 200 && r.status !== 206)) {
    try { if (r && r.body) await r.body.cancel(); } catch {}
    return { resolved: false };
  }
  const ctype = String((r.headers && r.headers.get('content-type')) || '').toLowerCase();
  const finalUrl = r.url || link;
  let first = null, reader = null;
  const isHtmlType = /text\/html|application\/xhtml/.test(ctype);
  if (!isHtmlType) {
    // content-type 伪装 octet-stream 的 HTML 页，首片嗅探兜底
    try {
      reader = r.body && r.body.getReader();
      if (reader) {
        const { done, value } = await reader.read();
        if (!done && value) first = Buffer.from(value);
      }
    } catch { return { resolved: false }; }
    if (!first || !looksHtml(first)) {
      try { if (reader) await reader.cancel(); } catch {}
      // 不是 HTML：真文件/下载端点，原地址分线；顺带带回文件名/大小
      const cd = String((r.headers && r.headers.get('content-disposition')) || '');
      const m = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
      let size = null;
      const cr = String((r.headers && r.headers.get('content-range')) || '')
        .match(/bytes\s+\d+-\d+\/(\d+)/i);
      if (cr) size = Number(cr[1]) || null;
      else if (r.status === 200) size = Number(r.headers.get('content-length')) || null;
      return { resolved: false, name: m ? safeDecodeName(m[1].trim()) : '', size };
    }
  }
  // 确认 HTML：读完整页面（上限 2MB）提取直链。Range 只给了前 64k 且
  // 页面更大时重新整页拉一次，免得下载按钮在页面后半段漏掉。
  let pageBuf;
  try {
    pageBuf = await readBodyCapped(r, PAGE_CAP, first, reader);
    const total = Number(String((r.headers && r.headers.get('content-range')) || '')
      .match(/bytes\s+\d+-\d+\/(\d+)/i)?.[1]) || null;
    if (r.status === 206 && total && total > pageBuf.length && total <= PAGE_CAP * 4) {
      const r2 = await fetchImpl(finalUrl, {
        redirect: 'follow', headers: { 'Accept-Encoding': 'identity' },
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      if (r2 && (r2.status === 200 || r2.status === 206))
        pageBuf = await readBodyCapped(r2, PAGE_CAP);
    }
  } catch { return { resolved: false }; }
  const html = pageBuf.toString('utf8');
  const wantExt = extOf(opts.name || '', '');
  const real = extractFileLink(html, finalUrl, wantExt);
  if (!real) {
    return { resolved: false, htmlNoLink: true,
      error: '这是 HTML 分享页，页面里没找到文件直链（可能要登录/验证或页面已失效），不当文件下载' };
  }
  const ext = extOf('', real);
  let name = '';
  try {
    const base = decodeURIComponent(new URL(real).pathname.split('/').filter(Boolean).pop() || '');
    if (ext && base.toLowerCase().endsWith('.' + ext)) name = base;
  } catch {}
  if (!name) name = fileNameInPage(html, ext);
  return { resolved: true, link: real, name, from: link };
}
const safeDecodeName = s => { try { return decodeURIComponent(s); } catch { return s; } };

module.exports = { FILE_EXTS, extOf, isSharePageCandidate, isBlockedHost,
  looksHtml, extractFileLink, fileNameInPage, resolveSharePage };
