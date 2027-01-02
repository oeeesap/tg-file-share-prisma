'use strict';
// Railway 等无卷组装线启动拉配置：只填一个引导变量 BOOTSTRAP_CFG，
// 格式 <https://主控/api/bootstrap-cfg>|<Ed25519签名token>（也兼容旧
// BOOTSTRAP_URL + BOOTSTRAP_TOKEN 两变量）。启动脚本先跑本文件：
// 签名拉 cfg -> 原子写 DATA_DIR 缓存（600）-> 写 bootstrap.env 供
// shell source（DATABASE_URL 在 prisma/server 启动前可用）。
// 拉不到用缓存；都没时不阻塞，服务以伪装页+/ping 先起来等配置。
// cfg 含连接串/token，绝不打日志，只报字段名缺失。
const fs = require('fs');
const path = require('path');

const REQUIRED = ['databaseUrl', 'botToken', 'storageChatId', 'playAsmSecret'];

function parseBootstrapCfg(env = process.env) {
  const one = String(env.BOOTSTRAP_CFG || '').trim();
  if (one) {
    const i = one.lastIndexOf('|');
    if (i > 0) return { url: one.slice(0, i).trim(), token: one.slice(i + 1).trim() };
  }
  if (env.BOOTSTRAP_URL && env.BOOTSTRAP_TOKEN)
    return { url: String(env.BOOTSTRAP_URL).trim(), token: String(env.BOOTSTRAP_TOKEN).trim() };
  return null;
}

function missingFields(cfg) {
  if (!cfg || typeof cfg !== 'object') return REQUIRED.slice();
  return REQUIRED.filter(k => !String(cfg[k] || '').trim());
}

function shellQuote(v) {
  return "'" + String(v).replace(/'/g, "'\\''") + "'";
}

// cfg -> 启动 env（只组装必需项；BASE_URL 不设，避免抢 webhook）
function envFromCfg(cfg) {
  const out = {};
  if (cfg.databaseUrl) out.DATABASE_URL = cfg.databaseUrl;
  if (cfg.botToken) out.BOT_TOKEN = cfg.botToken;
  if (cfg.storageChatId) out.TG_STORAGE_CHAT_ID = cfg.storageChatId;
  if (cfg.playAsmSecret) out.PLAY_ASM_SECRET = cfg.playAsmSecret;
  if (cfg.webhookSecret) out.WEBHOOK_SECRET = cfg.webhookSecret;
  return out;
}

function writeCache(dataDir, cfg) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'tg-file-share-config.json');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  const envFile = path.join(dataDir, 'bootstrap.env');
  const lines = Object.entries(envFromCfg(cfg)).map(([k, v]) => `export ${k}=${shellQuote(v)}`);
  fs.writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o600 });
  try { fs.chmodSync(envFile, 0o600); } catch {}
  return file;
}

function readCache(dataDir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'tg-file-share-config.json'), 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : null;
  } catch { return null; }
}

async function pullOnce({ url, token }, fetchImpl = fetch) {
  const r = await fetchImpl(url, {
    method: 'POST',
    headers: { 'x-bootstrap-token': token, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const cfg = await r.json();
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('bad cfg');
  return cfg;
}

async function bootstrapPull(opts = {}) {
  const env = opts.env || process.env;
  const dataDir = opts.dataDir || env.DATA_DIR || '/data';
  const log = opts.log || console.log;
  const target = parseBootstrapCfg(env);
  if (target && /^https:\/\//i.test(target.url)) {
    const tries = opts.tries || 5;
    for (let i = 1; i <= tries; i++) {
      try {
        const cfg = await pullOnce(target, opts.fetchImpl);
        writeCache(dataDir, cfg);
        const miss = missingFields(cfg);
        log('bootstrap cfg pulled' + (miss.length ? ' (missing: ' + miss.join(',') + ')' : ''));
        return { ok: true, source: 'pull', missing: miss };
      } catch (e) {
        log(`bootstrap cfg pull failed (${i}/${tries}): ${String(e && e.message || e).slice(0, 80)}`);
        if (i < tries && !opts.noSleep) await new Promise(r => setTimeout(r, 5000));
      }
    }
  } else if (target) {
    log('bootstrap cfg url must be https, skipped');
  }
  const cached = readCache(dataDir);
  if (cached) {
    writeCache(dataDir, cached); // 刷新 bootstrap.env
    log('bootstrap cfg from cache');
    return { ok: true, source: 'cache', missing: missingFields(cached) };
  }
  log('bootstrap cfg unavailable, starting without config (disguise/ping only)');
  return { ok: false, source: 'none', missing: REQUIRED.slice() };
}

if (require.main === module) {
  bootstrapPull().then(() => process.exit(0)).catch(() => process.exit(0));
}

module.exports = { parseBootstrapCfg, missingFields, envFromCfg, shellQuote, writeCache, readCache, bootstrapPull, REQUIRED };
