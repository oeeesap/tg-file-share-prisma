// 备用面板（Appwrite Function，只读账本版）
// 环境变量：DATABASE_URL（Aiven 生产串）、PANEL_PASSWORD（面板密码）
// 根路径伪装小站；/panel 输密码看任务/分享/线路心跳。只读，不写账本。
const { Client } = require('pg');
const crypto = require('crypto');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = n => { n = Number(n || 0); if (!n) return ''; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? 2 : 0) + ' ' + u[i]; };
const fmtTime = t => t ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '';

const shell = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:linear-gradient(160deg,#0a1f3d,#0d3b4c 60%,#0a5c4a);color:#eaf6ff;min-height:100vh}
.wrap{max-width:860px;margin:0 auto;padding:28px 18px 60px}h1{font-size:26px;margin:8px 0 4px}.sub{opacity:.75;font-size:14px}
.card{position:relative;background:linear-gradient(165deg,rgba(255,255,255,.13),rgba(255,255,255,.05));border:1px solid rgba(255,255,255,.18);border-radius:20px;padding:20px;margin-top:20px;backdrop-filter:blur(14px);box-shadow:0 18px 44px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.22);overflow:hidden}
.card::before{content:"";position:absolute;inset:0 0 auto 0;height:4px;background:var(--accent,#7cc4ff)}
.card h3{margin:2px 0 12px;font-size:17px;letter-spacing:.04em;display:flex;align-items:center;gap:9px}
.card h3::before{content:"";width:11px;height:11px;border-radius:50%;background:var(--accent);box-shadow:0 0 12px var(--accent)}
.c-blue{--accent:#4da3ff}.c-green{--accent:#2ee6a8}.c-purple{--accent:#b45cff}.c-gold{--accent:#ffb02e}
.pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.2)}
.st-downloading,.st-uploading{color:#9fe8c0}.st-queued{color:#d3b3ff}.st-failed{color:#ffb3b3}.st-done{color:#ffe1a8}
.num{background:linear-gradient(180deg,#fff,#bfe0ff);-webkit-background-clip:text;background-clip:text;color:transparent}
tr:hover td{background:rgba(255,255,255,.05)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px}.num{font-size:28px;font-weight:700}.lab{opacity:.75;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:8px 6px;border-bottom:1px solid rgba(255,255,255,.12);text-align:left;word-break:break-all}
input{padding:12px;border-radius:10px;border:1px solid rgba(255,255,255,.3);background:rgba(0,0,0,.25);color:#fff;width:min(320px,80%)}
button{padding:12px 22px;border:0;border-radius:10px;background:#1db954;color:#fff;font-size:15px;cursor:pointer}
.dots{display:flex;gap:14px;margin:18px 0}.dots i{width:16px;height:16px;border-radius:50%;display:block;box-shadow:0 0 14px currentColor;animation:b 1.2s infinite alternate}
@keyframes b{from{transform:translateY(0)}to{transform:translateY(-7px)}}
a{color:#9fe8c0}.err{color:#ffb3b3}</style></head><body><div class="wrap">${body}</div></body></html>`;

const disguise = shell('Aqua Verde — Protect Our Water', `
<div class="dots"><i style="background:#ff4d4d;color:#ff4d4d"></i><i style="background:#ff9f2e;color:#ff9f2e;animation-delay:.15s"></i><i style="background:#2ee66b;color:#2ee66b;animation-delay:.3s"></i><i style="background:#b45cff;color:#b45cff;animation-delay:.45s"></i></div>
<h1>Aqua Verde</h1><p class="sub">Protect Our Water · Schützen wir unser Wasser · Protégeons notre eau</p>
<div class="card"><p>Clean rivers, living oceans, and a future for the next generation.</p>
<p>Saubere Flüsse, lebendige Ozeane und eine Zukunft für die nächste Generation.</p>
<p>Des rivières propres, des océans vivants et un avenir pour la prochaine génération.</p>
<p style="text-align:right"><a href="/panel">Members</a></p></div>`);

const loginPage = err => shell('备用面板', `
<h1>备用面板</h1><p class="sub">主控不在时，这里只读看账本。</p>
<div class="card"><form method="POST" action="/panel">
<input type="password" name="password" placeholder="面板密码" autocomplete="current-password">
<button type="submit">进入</button></form>
${err ? `<p class="err">${esc(err)}</p>` : ''}</div>`);

function errOf(t){ if(t.error) return String(t.error).slice(0,160);
  try{ const st=JSON.parse(t.stream_state||'{}'); const ar=st.autoRetry||{}; return String(ar.lastError||'').slice(0,160);}catch{return ''} }
async function panelData() {
  const connStr = String(process.env.DATABASE_URL || '').replace(/^prisma\+/, '').replace(/([?&])sslmode=[^&]*/g, '$1').replace(/[?&]$/, '').replace('?&', '?'); // sslmode=require 会被 pg 按 verify-full 校验 Aiven 证书而挂，剥掉后用下方 ssl 配置
  const client = new Client({ connectionString: connStr, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, query_timeout: 20000 });
  await client.connect();
  try {
    const counts = (await client.query(`SELECT status, COUNT(*)::int AS n FROM offline_tasks GROUP BY status`)).rows;
    const shares = (await client.query(`SELECT "shortCode","fileName","sizeBytes","downloadWorker","createdAt" FROM "FileShare" ORDER BY "createdAt" DESC LIMIT 30`)).rows;
    const workers = (await client.query(`SELECT worker_id, mode, active, heartbeat_at FROM app_workers ORDER BY heartbeat_at DESC LIMIT 30`).catch(() => ({ rows: [] }))).rows;
    const tasks = (await client.query(`SELECT name, kind, status, progress, assigned_worker, created_at, error, stream_state FROM offline_tasks WHERE status IN ('queued','downloading','uploading','failed') ORDER BY created_at DESC LIMIT 30`).catch(() => ({ rows: [] }))).rows;
    const total = (await client.query(`SELECT COUNT(*)::int AS n FROM "FileShare"`)).rows[0].n;
    return { counts, shares, workers, tasks, total };
  } finally { await client.end().catch(() => {}); }
}

module.exports = async ({ req, res, log, error }) => {
  const path = req.path || '/';
  if (path === '/ping') return res.text('ok');
  if (path !== '/panel') return res.send(disguise, 200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (req.method !== 'POST') return res.send(loginPage(''), 200, { 'Content-Type': 'text/html; charset=utf-8' });
  const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
  const want = String(process.env.PANEL_PASSWORD || '');
  const got = String(body.password || '');
  if (!want || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))
    return res.send(loginPage('密码不对'), 401, { 'Content-Type': 'text/html; charset=utf-8' });
  if (!process.env.DATABASE_URL)
    return res.send(shell('备用面板', '<h1>备用面板</h1><div class="card"><p class="err">还没填 DATABASE_URL 环境变量。</p></div>'), 503, { 'Content-Type': 'text/html; charset=utf-8' });
  try {
    const d = await Promise.race([panelData(), new Promise((_, rej) => setTimeout(() => rej(new Error('账本连接超时（20秒），稍后再试')), 20000))]);
    const byStatus = Object.fromEntries(d.counts.map(r => [r.status, r.n]));
    const stat = (lab, n) => `<div><div class="num">${n ?? 0}</div><div class="lab">${lab}</div></div>`;
    const html = shell('备用面板', `
<div class="dots"><i style="background:#ff4d4d;color:#ff4d4d"></i><i style="background:#ff9f2e;color:#ff9f2e;animation-delay:.15s"></i><i style="background:#2ee66b;color:#2ee66b;animation-delay:.3s"></i><i style="background:#b45cff;color:#b45cff;animation-delay:.45s"></i></div><h1>备用面板 · 只读</h1><p class="sub">账本直读 · ${esc(fmtTime(Date.now()))}（北京时间）</p>
<div class="card c-blue"><h3>总览</h3><div class="grid">
${stat('分享总数', d.total)}${stat('下载中', (byStatus.downloading || 0) + (byStatus.uploading || 0))}
${stat('排队', byStatus.queued)}${stat('已完成', byStatus.done)}${stat('失败', byStatus.failed)}
</div></div>
<div class="card c-green"><h3>线路心跳</h3><table><tr><th>线路</th><th>模式</th><th>活跃</th><th>最后心跳</th></tr>
${d.workers.map(w => `<tr><td>${esc(w.worker_id)}</td><td>${esc(w.mode)}</td><td>${w.active ?? ''}</td><td>${esc(fmtTime(w.heartbeat_at))}</td></tr>`).join('') || '<tr><td colspan="4">暂无</td></tr>'}
</table></div>
<div class="card c-purple"><h3>进行中 / 失败任务</h3><table><tr><th>名称</th><th>状态</th><th>进度</th><th>线路</th><th>错误原因</th></tr>
${d.tasks.map(t => `<tr><td>${esc(t.name || t.kind)}</td><td><span class="pill st-${esc(t.status)}">${esc(t.status)}</span></td><td>${t.progress != null ? Math.round(Number(t.progress)) + '%' : ''}</td><td>${esc(t.assigned_worker || '')}</td><td style="color:#ffb3b3;font-size:12px;max-width:220px">${esc(errOf(t))}</td></tr>`).join('') || '<tr><td colspan="4">暂无</td></tr>'}
</table></div>
<div class="card c-gold"><h3>最近分享</h3><table><tr><th>文件</th><th>大小</th><th>线路</th><th>时间</th></tr>
${d.shares.map(s => `<tr><td>${esc(s.fileName)}</td><td>${esc(fmtSize(s.sizeBytes))}</td><td>${esc(s.downloadWorker || '')}</td><td>${esc(fmtTime(s.createdAt))}</td></tr>`).join('')}
</table></div>`);
    return res.send(html, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  } catch (e) {
    error(String(e && e.message || e));
    return res.send(shell('备用面板', `<h1>备用面板</h1><div class="card"><p class="err">账本读不到：${esc(String(e && e.message || e).slice(0, 160))}</p></div>`), 502, { 'Content-Type': 'text/html; charset=utf-8' });
  }
};
