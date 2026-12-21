// cf-http 下载线：Cloudflare Workers 只接 http/https 直链。
// 边下边切 4MB 分片，逐片回传主控内部接口，由主控存电报频道+记账本+发完成通知。
// 本 Worker 不持机器人 token / 账本连接串，只持与主控共享的 CF_HTTP_KEY（secret 注入）。
// 部署：wrangler deploy + wrangler secret put CF_HTTP_KEY，vars 填 MAIN_BASE（主控域名）。
// Cron 每分钟触发：领任务（cap 2，主控侧控制）-> Range 从已存偏移续传 ->
// 每轮最多 MAX_CHUNKS_PER_RUN 片（默认 20 片=80MB，子请求数远低于免费版上限），
// 没下完下一分钟 cron 从账本偏移接着下，断点不丢、不重复存片。

const CHUNK = 4 * 1024 * 1024;

export function fileNameOf(task, headers) {
  const cd = headers.get('content-disposition') || '';
  const m = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
  if (m) { try { return decodeURIComponent(m[1].trim()); } catch { return m[1].trim(); } }
  return task.name || 'download';
}

export function isBlockedHost(link) {
  try {
    const u = new URL(link);
    if (!/^https?:$/.test(u.protocol)) return true;
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')
      || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h === '::1';
  } catch { return true; }
}

export function extOf(name, link) {
  const s = String(name || '');
  const m = s.match(/\.([a-z0-9]{1,8})$/i);
  if (m) return m[1].toLowerCase();
  try { const p = new URL(link).pathname; const m2 = p.match(/\.([a-z0-9]{1,8})$/i); return m2 ? m2[1].toLowerCase() : ''; }
  catch { return ''; }
}
export function looksHtml(buf) {
  // 跳过 BOM/空白后以 <!doctype html 或 <html 开头 = 网页不是文件
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
  while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++;
  const head = new TextDecoder().decode(buf.subarray(i, i + 64)).toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head');
}

const FILE_EXTS = ['mp4', 'mkv', 'avi', 'mov', 'webm', 'mp3', 'flac', 'wav', 'm4a',
  'zip', 'rar', '7z', 'tar', 'gz', 'pdf', 'epub', 'iso', 'dmg', 'exe', 'apk',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'srt', 'ass', 'ts', 'm2ts', 'wmv', 'flv'];
export function extractFileLink(html, baseUrl, wantExt) {
  // 文件分享页（页面里嵌视频+下载按钮）提取真实直链，只认文件型链接，
  // 不跟普通网页链接。找不到返回 null，上层判失败回 idx 线。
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

async function readPageText(r, firstChunk, existingReader) {
  // 分享页最多读 2MB 解析直链，超了截断（直链一般在前面）
  const reader = existingReader || r.body.getReader();
  const parts = firstChunk ? [firstChunk] : [];
  let len = firstChunk ? firstChunk.length : 0;
  for (;;) {
    if (len >= 2 * 1024 * 1024) { try { await reader.cancel(); } catch {} break; }
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); len += value.length;
  }
  const all = new Uint8Array(len);
  let p = 0; for (const x of parts) { all.set(x.subarray(0, Math.min(x.length, len - p)), p); p += x.length; if (p >= len) break; }
  return new TextDecoder().decode(all);
}

async function mainApi(env, path, opts = {}) {
  const r = await fetch(env.MAIN_BASE.replace(/\/+$/, '') + path, {
    ...opts,
    headers: { 'x-cf-http-key': env.CF_HTTP_KEY, ...(opts.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

async function postChunk(env, task, offset, buf, total, name, speedKbs, contentType) {
  let lastErr;
  for (let a = 0; a < 3; a++) {
    try {
      const r = await mainApi(env, '/api/cf-http/chunk', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-task-id': task.id, 'x-offset': String(offset),
          'x-total-size': total ? String(total) : '',
          'x-file-name': encodeURIComponent(name || ''),
          'x-speed-kbs': String(Math.max(0, Math.round(speedKbs || 0))),
          'x-source-content-type': String(contentType || ''),
        },
        body: buf,
      });
      if (r.status === 200) return r.body;
      if (r.status === 409 && Number.isFinite(r.body.expectedOffset)) return r.body; // 偏移对齐信号
      lastErr = new Error('主控回传分片失败 ' + r.status + ' ' + (r.body.error || ''));
    } catch (e) { lastErr = e; }
    await new Promise(r => setTimeout(r, 2000 * (a + 1)));
  }
  throw lastErr;
}

export async function processTask(env, task, fetchImpl = fetch) {
  const maxChunks = Math.max(1, Number(env.MAX_CHUNKS_PER_RUN) || 20);
  const deadline = Date.now() + (Number(env.RUN_BUDGET_MS) || 50000);
  let offset = Number(task.offset) || 0;
  let total = Number(task.size) || null;
  let name = task.name || 'download';
  let sent = 0;
  let link = task.link;
  let extracted = false; // 分享页只解析一层，防套娃循环
  for (let round = 0; round < 6; round++) {
    if (isBlockedHost(link) && env.ALLOW_PRIVATE_SOURCE !== '1') throw new Error('地址不允许 cf-http 线下载'); // ALLOW_PRIVATE_SOURCE 仅本地测试用，生产不要设
    // identity：不让源站 gzip/br。Workers fetch 会自动解压并去掉
    // Content-Encoding/Content-Length，解压后字节与 Range 偏移对不上，
    // 续传拼接必坏。宁可回 idx 线（aria2 处理压缩正确）。
    const headers = { 'Accept-Encoding': 'identity' };
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    const r = await fetchImpl(link, { headers, redirect: 'follow' });
    if (r.status === 416 && total && offset >= total) break;
    if (r.status !== 200 && r.status !== 206)
      throw new Error('直链返回 ' + r.status + '，回队列换 idx 线');
    if (offset > 0 && r.status === 200)
      throw new Error('源站不支持 Range 续传，回队列换 idx 线');
    name = fileNameOf(task, r.headers);
    const ext = extOf(name, link);
    const ctype = (r.headers.get('content-type') || '').toLowerCase();
    // HTML 页（实测分享页被当文件下出 2.72kB 网页）：先解析页面提取
    // 真实文件直链（下载按钮/视频源）再下；提取不到判失败回 idx 线，
    // 绝不把 HTML 当完成。已存分片时不解析（拼接必坏）。
    if (/text\/html|application\/xhtml/.test(ctype) && ext !== 'html' && ext !== 'htm') {
      if (offset > 0 || extracted)
        throw new Error('源站返回 HTML 页（疑似拦截/登录页），回队列换 idx 线');
      const page = await readPageText(r);
      const real = extractFileLink(page, r.url || link, ext);
      if (!real)
        throw new Error('HTML 分享页里没找到文件直链，回队列换 idx 线');
      extracted = true; link = real; total = Number(task.size) || null;
      continue;
    }
    const encoding = (r.headers.get('content-encoding') || '').toLowerCase();
    if (encoding && encoding !== 'identity')
      throw new Error('源站仍返回 ' + encoding + ' 压缩，偏移不可信，回队列换 idx 线');
    const len = Number(r.headers.get('content-length')) || null;
    if (len === 0) throw new Error('源站返回空文件，回队列换 idx 线');
    let rangeTotal = null;
    if (r.status === 206) {
      const crm = (r.headers.get('content-range') || '')
        .match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
      if (!crm) throw new Error('206 无 Content-Range，无法校验偏移，回队列换 idx 线');
      if (Number(crm[1]) !== offset)
        throw new Error(`Range 起点对不上（要 ${offset} 给 ${crm[1]}），回队列换 idx 线`);
      if (crm[3] !== '*') rangeTotal = Number(crm[3]);
      if (len && Number(crm[2]) - Number(crm[1]) + 1 !== len)
        throw new Error('Content-Range 与 Content-Length 对不上，回队列换 idx 线');
    }
    const respTotal = rangeTotal || (len ? (r.status === 206 ? offset + len : len) : null);
    // 无长度可验（chunked 或被解压去掉长度头）：截断/解压都测不出，不冒险
    if (!respTotal && !total)
      throw new Error('源站不给文件长度，无法校验完整性，回队列换 idx 线');
    if (respTotal && total && respTotal !== total)
      throw new Error(`文件大小对不上（账本 ${total} 源站 ${respTotal}，疑似错误页/文件已变），回队列换 idx 线`);
    if (respTotal) total = respTotal;
    const reader = r.body.getReader();
    let parts = [], partsLen = 0, realign = false, received = 0, sniffed = offset > 0, restart = false;
    const startedAt = Date.now(); let runBytes = 0;
    const flush = async (buf) => {
      const secs = Math.max(1, (Date.now() - startedAt) / 1000);
      const res = await postChunk(env, task, offset, buf, total, name, runBytes / secs / 1024, ctype);
      if (Number.isFinite(res.expectedOffset) && res.expectedOffset !== offset + buf.length) {
        offset = res.expectedOffset; realign = true; return;
      }
      offset += buf.length; runBytes += buf.length; sent++;
    };
    for (;;) {
      if (sent >= maxChunks || Date.now() > deadline) {
        try { await reader.cancel(); } catch {}
        return { done: false, offset, total, sent }; // 下一分钟 cron 续传
      }
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      // 实收超过声明长度 = 解压/源站撒谎，存下去必坏，立刻停
      if (len && received > len) {
        try { await reader.cancel(); } catch {}
        throw new Error('实收字节超过 Content-Length（疑似解压/源站异常），回队列换 idx 线');
      }
      if (!sniffed) {
        sniffed = true;
        // content-type 伪装 octet-stream 的 HTML 页，首字节嗅探兜底：
        // 同样先解析分享页提取直链，提取不到判失败回 idx 线
        if (ext !== 'html' && ext !== 'htm' && looksHtml(value)) {
          if (extracted) throw new Error('源站返回 HTML 页内容（疑似拦截/登录页），回队列换 idx 线');
          const page = await readPageText(r, value, reader);
          const real = extractFileLink(page, r.url || link, ext);
          if (!real) throw new Error('HTML 分享页里没找到文件直链，回队列换 idx 线');
          extracted = true; link = real; total = Number(task.size) || null;
          restart = true; break;
        }
      }
      parts.push(value); partsLen += value.length;
      while (partsLen >= CHUNK) {
        const all = new Uint8Array(partsLen);
        let p = 0; for (const x of parts) { all.set(x, p); p += x.length; }
        await flush(all.subarray(0, CHUNK));
        const rest = all.subarray(CHUNK);
        parts = rest.length ? [rest] : []; partsLen = rest.length;
        if (realign) break;
      }
      if (realign) { try { await reader.cancel(); } catch {} break; }
    }
    if (restart) continue; // 分享页提取到直链，换直链重新下
    if (realign) continue; // 按主控期望偏移重新 Range
    // 流提前结束（截断）：尾片先不存，判失败回 idx 线按已存偏移续传
    if (len && received !== len)
      throw new Error(`源站提前断开（声明 ${len} 实收 ${received}），回队列换 idx 线`);
    if (partsLen > 0) await flush((() => {
      const all = new Uint8Array(partsLen);
      let p = 0; for (const x of parts) { all.set(x, p); p += x.length; }
      return all;
    })());
    if (realign) continue;
    break; // 源站流读完
  }
  if (!total) total = offset;
  if (offset !== total)
    throw new Error(`下载不完整（已存 ${offset} / 共 ${total}），回队列换 idx 线`);
  const fin = await mainApi(env, '/api/cf-http/finish', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: task.id, totalSize: total, name }),
  });
  if (fin.status !== 200) throw new Error('主控收尾失败 ' + fin.status + ' ' + (fin.body.error || ''));
  return { done: true, offset, total, sent, shareCode: fin.body.shareCode };
}

export async function runOnce(env) {
  if (!env.MAIN_BASE || !env.CF_HTTP_KEY) return { error: 'MAIN_BASE/CF_HTTP_KEY 未配置' };
  const tasks = [];
  for (let i = 0; i < 2; i++) { // cap 2，主控侧再校验
    const r = await mainApi(env, '/api/cf-http/claim', { method: 'POST' });
    if (r.status !== 200) return { error: '领任务失败 ' + r.status };
    if (!r.body.task) break;
    tasks.push(r.body.task);
  }
  const results = await Promise.all(tasks.map(async task => {
    try { return { id: task.id, ...(await processTask(env, task)) }; }
    catch (e) {
      // 失败回队列换 idx 线（分片保留），不删任务
      await mainApi(env, '/api/cf-http/fail', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, error: String(e.message || e).slice(0, 200) }),
      }).catch(() => {});
      return { id: task.id, error: String(e.message || e) };
    }
  }));
  return { claimed: tasks.length, results };
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(runOnce(env)); },
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/ping') return Response.json({ ok: true, line: 'cf-http' });
    // 根路径伪装普通小站，不暴露下载线用途
    return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Green Trails</title></head>'
      + '<body style="font-family:system-ui;max-width:640px;margin:64px auto;padding:0 20px;color:#234">'
      + '<h1>Green Trails</h1><p>Notes on forests, wildlife and quiet paths. Protect what cannot speak for itself.</p>'
      + '</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};
