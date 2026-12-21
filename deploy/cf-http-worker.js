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

async function mainApi(env, path, opts = {}) {
  const r = await fetch(env.MAIN_BASE.replace(/\/+$/, '') + path, {
    ...opts,
    headers: { 'x-cf-http-key': env.CF_HTTP_KEY, ...(opts.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

async function postChunk(env, task, offset, buf, total, name, speedKbs) {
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
  for (let round = 0; round < 4; round++) {
    if (isBlockedHost(task.link) && env.ALLOW_PRIVATE_SOURCE !== '1') throw new Error('地址不允许 cf-http 线下载'); // ALLOW_PRIVATE_SOURCE 仅本地测试用，生产不要设
    const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
    const r = await fetchImpl(task.link, { headers, redirect: 'follow' });
    if (r.status === 416 && total && offset >= total) break;
    if (!r.ok) throw new Error('直链返回 ' + r.status);
    if (offset > 0 && r.status === 200)
      throw new Error('源站不支持 Range 续传，回队列换 idx 线');
    name = fileNameOf(task, r.headers);
    const len = Number(r.headers.get('content-length')) || null;
    if (len) total = r.status === 206 ? offset + len : len;
    const cr = (r.headers.get('content-range') || '').match(/\/(\d+)\s*$/);
    if (cr) total = Number(cr[1]);
    const reader = r.body.getReader();
    let parts = [], partsLen = 0, realign = false;
    const startedAt = Date.now(); let runBytes = 0;
    const flush = async (buf) => {
      const secs = Math.max(1, (Date.now() - startedAt) / 1000);
      const res = await postChunk(env, task, offset, buf, total, name, runBytes / secs / 1024);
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
    if (realign) continue; // 按主控期望偏移重新 Range
    if (partsLen > 0) await flush((() => {
      const all = new Uint8Array(partsLen);
      let p = 0; for (const x of parts) { all.set(x, p); p += x.length; }
      return all;
    })());
    if (realign) continue;
    break; // 源站流读完
  }
  if (!total) total = offset;
  if (offset < total) return { done: false, offset, total, sent };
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
