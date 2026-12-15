'use strict';
/**
 * 离线下载：兼容各种地址
 * - ed2k://|file|... 电驴 -> aMule (amuled) 下载
 * - magnet:?xt=urn:ed2k:... -> aMule；magnet:?xt=urn:btih:... 磁力 -> aria2
 * - http:// https:// ftp:// 直链 -> aria2（没有 aria2 时 fetch 兜底）
 * - thunder:// 迅雷、qqdl:// QQ旋风、flashget:// 快车 -> 解码后按上面分流（可嵌套）
 * 下载完成后自动分片转存电报、存 Prisma、机器人回下载地址。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const MIME_BY_EXT = {
  mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo', mov: 'video/quicktime',
  mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  txt: 'text/plain', apk: 'application/vnd.android.package-archive',
};
const mimeOf = name => MIME_BY_EXT[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
const b64decode = s => {
  s = String(s).trim().replace(/\s/g, '');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
};

/** 解析各种地址，返回 {kind:'ed2k'|'magnet-bt'|'http', url, name, size, hash} 或抛错 */
function parseLink(raw, depth = 0) {
  const link = String(raw || '').trim();
  if (!link) throw new Error('地址是空的');
  if (depth > 3) throw new Error('地址嵌套太深，解不开');
  const lower = link.toLowerCase();
  // 迅雷 thunder://base64(AA + 真地址 + ZZ)
  if (lower.startsWith('thunder://')) {
    let inner = b64decode(link.slice(10));
    inner = inner.replace(/^AA/, '').replace(/ZZ$/, '');
    if (!inner) throw new Error('迅雷地址解码失败，检查是否复制完整');
    return parseLink(inner, depth + 1);
  }
  // QQ旋风 qqdl://base64(真地址)
  if (lower.startsWith('qqdl://')) return parseLink(b64decode(link.slice(7)), depth + 1);
  // 快车 flashget://base64([FLASHGET]真地址[FLASHGET])，后面可能跟 & 参数
  if (lower.startsWith('flashget://')) {
    let inner = b64decode(link.slice(11).split('&')[0]);
    inner = inner.replace(/\[FLASHGET\]/gi, '');
    return parseLink(inner, depth + 1);
  }
  // 电驴 ed2k://|file|文件名|大小|hash|...|/
  if (lower.startsWith('ed2k://')) {
    const parts = link.split('|');
    if ((parts[1] || '').toLowerCase() !== 'file' || parts.length < 5)
      throw new Error('只支持 ed2k 文件地址（ed2k://|file|文件名|大小|hash|/），服务器地址不能下载');
    const name = safeDecode(parts[2] || 'file');
    const size = Number(parts[3]);
    const hash = String(parts[4] || '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('ed2k 地址里的 hash 不对，检查是否复制完整');
    return { kind: 'ed2k', url: link, name, size: Number.isFinite(size) && size > 0 ? size : null, hash };
  }
  // 磁力 magnet:?xt=urn:btih:... / urn:ed2k:...
  if (lower.startsWith('magnet:?')) {
    const q = new URLSearchParams(link.slice(8));
    const xts = q.getAll('xt').join(' ').toLowerCase();
    const name = safeDecode(q.get('dn') || 'magnet-download');
    const size = Number(q.get('xl')) || null;
    const ed2kHash = (xts.match(/urn:ed2k:([0-9a-f]{32})/) || [])[1];
    if (ed2kHash && !xts.includes('urn:btih:'))
      return { kind: 'ed2k', url: link, name, size, hash: ed2kHash };
    if (xts.includes('urn:btih:'))
      return { kind: 'magnet-bt', url: link, name, size, hash: (xts.match(/urn:btih:([a-z0-9]+)/) || [])[1] || null };
    throw new Error('磁力地址里没有 btih/ed2k hash，检查是否复制完整');
  }
  // http/https/ftp 直链
  if (/^(https?|ftp):\/\//i.test(link)) {
    let name = 'download';
    try {
      const u = new URL(link);
      name = safeDecode(path.basename(u.pathname)) || u.hostname;
    } catch { throw new Error('直链地址格式不对'); }
    return { kind: 'http', url: link, name, size: null, hash: null };
  }
  throw new Error('不认识这个地址。支持：ed2k 电驴、magnet 磁力、http/https/ftp 直链、thunder 迅雷、qqdl、flashget 快车');
}

module.exports = function createOffline(deps) {
  const { DATA_DIR, MAX_MB, CHUNK_BYTES, fmtSize, cleanShareName, saveShare,
    sendChunkToTelegram, notifyStorageAddress, tgSend, downloadUrl, shareUrl, cfg, saveCfg } = deps;
  const getPrisma = deps.getPrisma;
  const ready = deps.ready; // () => {ok, error}
  const DIR = path.join(DATA_DIR, 'offline');
  const INCOMING = path.join(DIR, 'incoming');
  const TEMP = path.join(DIR, 'temp');
  const AMULE_DIR = path.join(DIR, '.aMule');
  const state = { amule: false, amuleRunning: false, aria2: false, error: '' };
  const memTasks = new Map();
  const running = new Map(); // id -> child process (aria2/fetch)
  let amuleProc = null;
  let amuleStarting = null;

  const hasBin = name => ['/usr/bin/', '/usr/local/bin/', '/bin/'].some(p => fs.existsSync(p + name));

  // ---------- 任务存储：Prisma offline_tasks 表，没有库时内存 ----------
  const taskStore = {
    async create(t) {
      const prisma = getPrisma();
      if (prisma) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO offline_tasks (id,link,kind,name,size,hash,status,progress,error,share_code,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,'','',NOW(),NOW())`,
          t.id, t.link, t.kind, t.name, t.size != null ? BigInt(t.size) : null, t.hash || '', t.status);
      } else memTasks.set(t.id, { ...t, progress: 0, error: '', shareCode: '', createdAt: new Date() });
      return t;
    },
    async list(limit = 30) {
      const prisma = getPrisma();
      if (prisma) {
        const rows = await prisma.$queryRawUnsafe(
          'SELECT * FROM offline_tasks ORDER BY created_at DESC LIMIT $1', limit).catch(() => []);
        return rows.map(r => ({ id: r.id, link: r.link, kind: r.kind, name: r.name,
          size: r.size != null ? Number(r.size) : null, hash: r.hash, status: r.status,
          progress: Number(r.progress || 0), error: r.error || '', shareCode: r.share_code || '',
          createdAt: r.created_at }));
      }
      return [...memTasks.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    },
    async update(id, patch) {
      const prisma = getPrisma();
      if (prisma) {
        const cols = { status: 'status', progress: 'progress', error: 'error', shareCode: 'share_code', name: 'name' };
        for (const [k, v] of Object.entries(patch)) {
          if (!cols[k]) continue;
          await prisma.$executeRawUnsafe(
            `UPDATE offline_tasks SET ${cols[k]}=$1, updated_at=NOW() WHERE id=$2`, v, id).catch(() => {});
        }
      } else { const t = memTasks.get(id); if (t) Object.assign(t, patch); }
    },
    async remove(id) {
      const prisma = getPrisma();
      if (prisma) await prisma.$executeRawUnsafe('DELETE FROM offline_tasks WHERE id=$1', id).catch(() => {});
      memTasks.delete(id);
    },
  };

  // ---------- aMule（电驴引擎） ----------
  function amulePassword() {
    if (!cfg.amulePassword) { cfg.amulePassword = crypto.randomBytes(12).toString('hex'); try { saveCfg(); } catch {} }
    return cfg.amulePassword;
  }
  function amuleCmd(cmd, timeout = 30000) {
    return new Promise(resolve => {
      execFile('amulecmd', ['-h', '127.0.0.1', '-p', '4712', '-P', amulePassword(), '-c', cmd],
        { timeout }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') }));
    });
  }
  async function fetchToFile(url, dest) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) return false;
      fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
      return fs.statSync(dest).size > 0;
    } catch { return false; }
  }
  async function ensureAmule() {
    state.amule = hasBin('amuled') && hasBin('amulecmd');
    if (!state.amule) { state.error = '电驴引擎 aMule 没装上（实例重启时自动安装，装失败看日志）'; return false; }
    if (amuleProc && !amuleProc.killed) return true;
    if (amuleStarting) return amuleStarting;
    amuleStarting = (async () => {
      fs.mkdirSync(INCOMING, { recursive: true });
      fs.mkdirSync(TEMP, { recursive: true });
      fs.mkdirSync(AMULE_DIR, { recursive: true });
      const ecMd5 = crypto.createHash('md5').update(amulePassword()).digest('hex');
      const conf = `[eMule]
Nick=tg-file-share
IncomingDir=${INCOMING}
TempDir=${TEMP}
Port=4662
UDPPort=4672
MaxUpload=100
MaxDownload=0
SlotAllocation=2
CheckDiskspace=1
MinFreeDiskSpace=100
ConnectToKad=1
ConnectToED2K=1
AutoConnect=1
Reconnect=1
[ExternalConnect]
AcceptExternalConnections=1
ECPort=4712
ECPassword=${ecMd5}
[WebServer]
Enabled=0
`;
      fs.writeFileSync(path.join(AMULE_DIR, 'amule.conf'), conf);
      // 服务器列表 + Kad 节点，没有就下载（下不到也不挡启动）
      if (!fs.existsSync(path.join(AMULE_DIR, 'server.met')))
        await fetchToFile('https://upd.emule-security.org/server.met', path.join(AMULE_DIR, 'server.met'));
      if (!fs.existsSync(path.join(AMULE_DIR, 'nodes.dat')))
        await fetchToFile('https://upd.emule-security.org/nodes.dat', path.join(AMULE_DIR, 'nodes.dat'));
      amuleProc = spawn('amuled', ['--config-dir=' + AMULE_DIR], { stdio: ['ignore', 'pipe', 'pipe'] });
      amuleProc.stdout.on('data', d => process.stdout.write('[amuled] ' + d));
      amuleProc.stderr.on('data', d => process.stderr.write('[amuled] ' + d));
      amuleProc.on('exit', code => { console.error('amuled 退出', code); amuleProc = null; state.amuleRunning = false; });
      // 等 EC 端口能连
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 2000));
        const s = await amuleCmd('status', 10000);
        if (s.ok && !/failed|refused|error/i.test(s.out)) {
          state.amuleRunning = true; state.error = '';
          amuleCmd('connect ed2k').catch(() => {});
          amuleCmd('connect kad').catch(() => {});
          return true;
        }
      }
      state.error = 'aMule 启动了但连不上控制端口，等一会再试';
      return false;
    })().finally(() => { amuleStarting = null; });
    return amuleStarting;
  }

  // ---------- 下载完成 -> 分片转存电报 ----------
  async function uploadLocalFile(filePath, fileName, req) {
    const stat = fs.statSync(filePath);
    const chunks = [];
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(CHUNK_BYTES);
      let pos = 0;
      while (pos < stat.size || (stat.size === 0 && pos === 0)) {
        const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, pos);
        if (n <= 0 && stat.size > 0) break;
        chunks.push(await sendChunkToTelegram(buf.subarray(0, n), cleanShareName(fileName), 'application/octet-stream'));
        pos += n;
        if (n === 0) break;
      }
    } finally { fs.closeSync(fd); }
    const row = await saveShare({
      file: { fileId: chunks[0].fileId, fileUniqueId: chunks[0].fileUniqueId,
        fileName: cleanShareName(fileName), mimeType: mimeOf(fileName), sizeBytes: BigInt(stat.size) },
      chatId: chunks[0].chatId, messageId: chunks[0].messageId, uploaderId: 'offline', chunks,
    });
    notifyStorageAddress(row, req).catch(() => {});
    return row;
  }
  async function finishTask(task, files, req) {
    await taskStore.update(task.id, { status: 'uploading', progress: 100 });
    let first = null;
    for (const f of files) {
      const row = await uploadLocalFile(f.path, f.name, req);
      if (!first) first = row;
      try { fs.unlinkSync(f.path); } catch {}
    }
    await taskStore.update(task.id, { status: 'done', progress: 100, shareCode: first.shortCode, error: '' });
    return first;
  }
  async function failTask(task, msg, chatId) {
    await taskStore.update(task.id, { status: 'failed', error: String(msg).slice(0, 300) });
    if (chatId) tgSend(chatId, `❌ 离线下载失败：${task.name}\n${String(msg).slice(0, 200)}`).catch(() => {});
  }

  // ---------- aria2 / fetch（磁力、直链） ----------
  function runAria2(task, req, chatId) {
    const dir = path.join(INCOMING, task.id);
    fs.mkdirSync(dir, { recursive: true });
    const args = ['--dir=' + dir, '--seed-time=0', '--max-connection-per-server=8', '--split=8',
      '--min-split-size=1M', '--continue=true', '--auto-file-renaming=false',
      '--summary-interval=5', '--console-log-level=warn', '--bt-stop-timeout=3600', task.link];
    if (task.kind === 'http') args.splice(args.length - 1, 0, '--out=' + task.name.replace(/[\\/]/g, '_'));
    const child = spawn('aria2c', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    running.set(task.id, child);
    let tail = '';
    child.stdout.on('data', d => {
      tail = (tail + d).slice(-4000);
      const m = tail.match(/\((\d+(?:\.\d+)?)%\)/g);
      if (m) taskStore.update(task.id, { progress: Math.min(99, Number(m[m.length - 1].match(/[\d.]+/)[0])) }).catch(() => {});
    });
    child.stderr.on('data', d => { tail = (tail + d).slice(-4000); });
    child.on('exit', async code => {
      running.delete(task.id);
      try {
        if (code !== 0) throw new Error('aria2 下载失败（退出码 ' + code + '）' + tail.slice(-200));
        const files = [];
        const walk = d => fs.readdirSync(d, { withFileTypes: true }).forEach(e => {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (!e.name.endsWith('.aria2') && fs.statSync(p).size > 0) files.push({ path: p, name: e.name });
        });
        walk(dir);
        if (!files.length) throw new Error('下载完了但没找到文件');
        const total = files.reduce((a, f) => a + fs.statSync(f.path).size, 0);
        if (total > MAX_MB * 1024 * 1024) throw new Error('文件超过上限 ' + MAX_MB + 'MB');
        const row = await finishTask(task, files, req);
        if (chatId) tgSend(chatId, `✅ 离线下载完成：${row.fileName}（${fmtSize(row.sizeBytes)}）\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}`).catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) { failTask(task, e.message, chatId); }
    });
  }
  async function runFetch(task, req, chatId) {
    // 没有 aria2 时 http 直链兜底
    const dir = path.join(INCOMING, task.id);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, task.name.replace(/[\\/]/g, '_'));
    try {
      const r = await fetch(task.link, { redirect: 'follow' });
      if (!r.ok) throw new Error('直链返回 ' + r.status);
      const total = Number(r.headers.get('content-length')) || task.size || 0;
      if (total > MAX_MB * 1024 * 1024) throw new Error('文件超过上限 ' + MAX_MB + 'MB');
      const ws = fs.createWriteStream(dest);
      let got = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        if (got > MAX_MB * 1024 * 1024) { ws.destroy(); throw new Error('文件超过上限 ' + MAX_MB + 'MB'); }
        if (!ws.write(Buffer.from(value))) await new Promise(r2 => ws.once('drain', r2));
        if (total) taskStore.update(task.id, { progress: Math.min(99, Math.round(got / total * 100)) }).catch(() => {});
      }
      await new Promise(r2 => ws.end(r2));
      const row = await finishTask(task, [{ path: dest, name: task.name }], req);
      if (chatId) tgSend(chatId, `✅ 离线下载完成：${row.fileName}\n⬇️ 下载地址：${downloadUrl(row.shortCode, req)}\n🔗 分享页：${shareUrl(row.shortCode, req)}`).catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) { failTask(task, e.message, chatId); }
  }

  // ---------- 创建任务 ----------
  async function createTask(rawLink, req, chatId) {
    const parsed = parseLink(rawLink);
    if (parsed.size && parsed.size > MAX_MB * 1024 * 1024)
      throw new Error(`文件 ${fmtSize(parsed.size)} 超过上限 ${MAX_MB}MB`);
    const r = ready();
    if (!r.ok) throw new Error(r.error);
    const existing = (await taskStore.list(50)).find(t =>
      t.hash && parsed.hash && t.hash === parsed.hash && ['downloading', 'uploading', 'queued'].includes(t.status));
    if (existing) return { task: existing, duplicate: true };
    const task = { id: crypto.randomUUID(), link: parsed.url, kind: parsed.kind,
      name: cleanShareName(parsed.name), size: parsed.size, hash: parsed.hash || '', status: 'downloading' };
    await taskStore.create(task);
    startTask(task, req, chatId).catch(e => failTask(task, e.message, chatId));
    return { task };
  }
  async function startTask(task, req, chatId) {
    if (task.kind === 'ed2k') {
      if (!(await ensureAmule())) throw new Error(state.error || '电驴引擎没起来');
      const res = await amuleCmd('add ' + task.link);
      if (!res.ok) throw new Error('aMule 添加失败：' + res.out.slice(0, 200));
      await taskStore.update(task.id, { status: 'downloading', error: '' });
    } else if (hasBin('aria2c')) {
      state.aria2 = true;
      runAria2(task, req, chatId);
    } else if (task.kind === 'http' && /^https?:/i.test(task.link)) {
      runFetch(task, req, chatId);
    } else {
      throw new Error('磁力/ftp 需要 aria2 引擎，实例重启时自动安装，装失败看日志');
    }
  }

  // ---------- 轮询电驴进度/完成 ----------
  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const tasks = (await taskStore.list(50)).filter(t => t.kind === 'ed2k' && ['downloading', 'queued'].includes(t.status));
      if (!tasks.length) return;
      if (!(await ensureAmule())) return;
      const show = await amuleCmd('show dl');
      for (const task of tasks) {
        // 完成：Incoming 里有同名文件且大小对得上
        let dest = path.join(INCOMING, task.name);
        if (!(fs.existsSync(dest) && (!task.size || fs.statSync(dest).size === task.size))) {
          // aMule 可能改文件名（特殊字符），按大小在 Incoming 里找
          const hit = task.size && fs.readdirSync(INCOMING)
            .map(n => path.join(INCOMING, n))
            .find(f => { try { return fs.statSync(f).isFile() && fs.statSync(f).size === task.size; } catch { return false; } });
          if (hit) dest = hit;
        }
        if (fs.existsSync(dest) && (!task.size || fs.statSync(dest).size === task.size)) {
          try {
            const row = await finishTask(task, [{ path: dest, name: task.name }], null);
            amuleCmd('cancel ' + task.hash).catch(() => {}); // 移除共享，省磁盘/流量
            console.log('离线完成', task.name, row.shortCode);
          } catch (e) { await failTask(task, '转存电报失败：' + e.message); }
          continue;
        }
        // 进度：从 show dl 输出里找含 hash 或文件名的段落
        const lines = show.out.split('\n');
        const idx = lines.findIndex(l => (task.hash && l.toLowerCase().includes(task.hash)) || l.includes(task.name));
        if (idx >= 0) {
          const seg = lines.slice(idx, idx + 3).join(' ');
          const pct = seg.match(/(\d+(?:\.\d+)?)\s*%/);
          if (pct) await taskStore.update(task.id, { progress: Math.min(99, Number(pct[1])) });
        }
      }
    } catch (e) { console.error('offline poll:', e.message); }
    finally { polling = false; }
  }

  async function init() {
    state.amule = hasBin('amuled') && hasBin('amulecmd');
    state.aria2 = hasBin('aria2c');
    fs.mkdirSync(INCOMING, { recursive: true });
    // 恢复未完成任务
    const tasks = await taskStore.list(50).catch(() => []);
    for (const t of tasks.filter(t => ['downloading', 'queued'].includes(t.status))) {
      if (t.kind === 'ed2k') { if (await ensureAmule()) amuleCmd('add ' + t.link).catch(() => {}); }
      else startTask(t, null, null).catch(e => failTask(t, e.message));
    }
    setInterval(poll, 30000);
    poll().catch(() => {});
  }

  async function cancelTask(id) {
    const tasks = await taskStore.list(50);
    const t = tasks.find(x => x.id === id);
    if (!t) return false;
    const child = running.get(id);
    if (child) { child.kill(); running.delete(id); }
    if (t.kind === 'ed2k' && t.hash && state.amuleRunning) await amuleCmd('cancel ' + t.hash).catch(() => {});
    await taskStore.remove(id);
    fs.rmSync(path.join(INCOMING, id), { recursive: true, force: true });
    return true;
  }

  return { parseLink, createTask, listTasks: () => taskStore.list(30), cancelTask, init,
    health: () => ({ amule: state.amule, amuleRunning: state.amuleRunning, aria2: state.aria2, error: state.error || undefined }) };
};
