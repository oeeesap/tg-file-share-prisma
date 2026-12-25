#!/usr/bin/env node
// Build the obfuscated panel bundle: esbuild bundle+minify, scrub identifiers,
// encrypt sensitive string literals, split into 12 parts, sign a SHA256
// manifest with Ed25519. Private key stays local (never in repo/chat):
//   ~/.local/share/panel-lite/signing-key.pem  (mode 600, generated once)
// Public key is embedded into panel/start.sh (the bootstrap trust anchor)
// and passed to panel/verify.js via BUNDLE_PUBKEY_B64 at boot.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = process.env.PANEL_BUNDLE_OUT || path.join(os.homedir(), 'workspace/projects/panel-lite-bundle');
const PANEL = path.join(OUT, 'panel');
const KEY_DIR = path.join(os.homedir(), '.local/share/panel-lite');
const KEY_FILE = path.join(KEY_DIR, 'signing-key.pem');

// --- string encryption (build-time) ---
// Key split into three arrays; runtime decoder XORs them back together.
// This raises the bar for casual string scanning only: anyone running the
// bundle can recover strings. It is obfuscation, not secrecy.
const K1 = [0x5a, 0x11, 0xc3, 0x07, 0x9e, 0x42, 0x6d, 0x18];
const K2 = [0x03, 0x77, 0x2b, 0xd0, 0x51, 0x8a, 0x04, 0xbe];
const K3 = [0x29, 0x40, 0x96, 0x1f, 0x63, 0xdc, 0x35, 0x80];
const KEY = K1.map((b, i) => b ^ K2[i] ^ K3[i]);
function encStr(s) {
  const buf = Buffer.from(s, 'utf8');
  for (let i = 0; i < buf.length; i++) buf[i] ^= KEY[i % KEY.length];
  return buf.toString('base64');
}
const DECODER = `var __dk=[${K1}].map(function(b,i){return b^[${K2}][i]^[${K3}][i]});`
  + 'function __d(s){var b=Buffer.from(s,"base64");for(var i=0;i<b.length;i++)b[i]^=__dk[i%__dk.length];return b.toString("utf8")}\n';
const SENSITIVE = /^(\/(api|webhook2?|setup|panel|unlock|health|ping)(\/|$|\?)|https?:\/\/api\.telegram)/i;
const KEYWORD = /(webhook|botToken|movieRefresh|cfHttp|secret|adminPassword|refresh-key)/i;
// Encrypt only real JS string literals, located via the acorn AST.
// A regex over minified code also matched quoted text inside template
// literals (panel HTML: href="/setup", <input name="adminPassword">),
// turning it into literal __d("...") in the rendered page and breaking
// links/forms (2026-12-23). Template quasi text is never a Literal node,
// so AST ranges leave rendered HTML untouched; ${...} expressions and
// route strings still encrypt. Object keys / import sources are skipped:
// replacing those with a call would be invalid syntax.
function encryptStrings(code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-ast-'));
  const file = path.join(tmp, 'bundle.js');
  fs.writeFileSync(file, code);
  let ast;
  try {
    const json = execFileSync('npx', ['-y', 'acorn', '--ecma2024', file],
      { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
    ast = JSON.parse(json);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const hits = [];
  (function walk(node, parent, key) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const c of node) walk(c, parent, key); return; }
    if (node.type === 'Literal' && typeof node.value === 'string'
      && (node.raw[0] === '"' || node.raw[0] === "'")) {
      const s = node.value;
      const isKey = parent && !parent.computed && parent.key === node
        && ['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent.type);
      const isSource = parent && parent.source === node;
      const isDirective = parent && parent.type === 'ExpressionStatement' && parent.directive;
      if (!isKey && !isSource && !isDirective
        && s.length >= 2 && s.length <= 120
        && /^[A-Za-z0-9_\/.\-:?=&%+]+$/.test(s)
        && (SENSITIVE.test(s) || KEYWORD.test(s))) {
        hits.push(node);
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'start' || k === 'end') continue;
      walk(node[k], node, k);
    }
  })(ast, null, null);
  hits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const node of hits) {
    out = out.slice(0, node.start) + `__d("${encStr(node.value)}")` + out.slice(node.end);
  }
  return { code: out, count: hits.length };
}

function scrub(code) {
  return code
    .replace(/[a-z0-9-]+\.xccde\.nyc\.mn/gi, 'example.com')
    .replace(/xccde/gi, 'example')
    .replace(/xlkkcccc/gi, 'example')
    .replace(/xlkk/gi, 'example')
    .replace(/ysdd/gi, 'example');
}

function loadOrCreateKey() {
  fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(KEY_FILE)) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log('generated new Ed25519 signing key at', KEY_FILE);
  }
  const priv = crypto.createPrivateKey(fs.readFileSync(KEY_FILE, 'utf8'));
  const pubDer = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' });
  return { priv, pubB64: pubDer.toString('base64') };
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-bundle-'));
  const rawFile = path.join(tmp, 'bundle.js');
  execFileSync('npx', ['-y', 'esbuild', 'src/server.js', '--bundle', '--minify',
    '--platform=node', '--format=cjs',
    '--external:@prisma/client', '--external:express', '--external:multer',
    '--external:webtorrent', `--outfile=${rawFile}`],
    { cwd: ROOT, stdio: 'inherit' });
  let code = fs.readFileSync(rawFile, 'utf8');
  code = scrub(code);
  const enc = encryptStrings(code);
  code = DECODER + enc.code;
  for (const bad of ['xccde', 'xlkk', 'ysdd']) {
    if (new RegExp(bad, 'i').test(code)) throw new Error(`scrub failed: ${bad} remains`);
  }
  // Regression guard (2026-12-23): a __d() call must never land in rendered
  // HTML attribute text; that breaks panel links/forms on the phone.
  if (/(href|name|action|src|onclick)=__d\(/.test(code)) {
    throw new Error('string encryption leaked into HTML attribute text');
  }
  fs.mkdirSync(path.join(PANEL, 'app'), { recursive: true });
  const parts = 12;
  const size = Math.ceil(code.length / parts);
  const files = {};
  for (let i = 0; i < parts; i++) {
    const name = `app/part${String(i).padStart(2, '0')}.js`;
    const chunk = code.slice(i * size, (i + 1) * size);
    fs.writeFileSync(path.join(PANEL, name), chunk);
    files[name] = crypto.createHash('sha256').update(chunk).digest('hex');
  }
  // syntax check the reassembled bundle
  const joined = path.join(tmp, 'joined.js');
  fs.writeFileSync(joined, code);
  execFileSync(process.execPath, ['--check', joined]);

  const { priv, pubB64 } = loadOrCreateKey();
  fs.writeFileSync(path.join(PANEL, 'package.json'),
    JSON.stringify({ name: 'web-panel-lite', private: true, version: '1.0.0', main: 'app/main.js', engines: { node: '>=20' }, dependencies: { '@prisma/client': '^6.0.0', express: '^4.21.2', multer: '^2.5.0' } }) + '\n');
  fs.writeFileSync(path.join(PANEL, 'verify.js'), VERIFY_JS);
  fs.writeFileSync(path.join(PANEL, 'start.sh'), startSh(pubB64));
  for (const name of ['package.json', 'verify.js', 'start.sh']) {
    files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(PANEL, name))).digest('hex');
  }
  const version = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    + '-' + crypto.createHash('sha256').update(code).digest('hex').slice(0, 8);
  const manifest = JSON.stringify({ version, algo: 'ed25519', files }, null, 2) + '\n';
  fs.writeFileSync(path.join(PANEL, 'manifest.json'), manifest);
  const sig = crypto.sign(null, Buffer.from(manifest), priv);
  fs.writeFileSync(path.join(PANEL, 'manifest.sig'), sig.toString('base64') + '\n');
  console.log(`bundle ${version}: ${code.length} bytes, ${enc.count} strings encrypted, signed manifest (${Object.keys(files).length} files) -> ${PANEL}`);
}

const VERIFY_JS = `// Verify bundle manifest signature + per-file SHA256 before boot.
// Public key comes from BUNDLE_PUBKEY_B64 (embedded in start.sh, the
// bootstrap trust anchor). Usage: node verify.js <panelDir>
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const dir = process.argv[2] || __dirname;
try {
  const pubB64 = process.env.BUNDLE_PUBKEY_B64 || '';
  if (!pubB64) throw new Error('missing BUNDLE_PUBKEY_B64');
  const manifestRaw = fs.readFileSync(path.join(dir, 'manifest.json'));
  const sig = Buffer.from(fs.readFileSync(path.join(dir, 'manifest.sig'), 'utf8').trim(), 'base64');
  const pub = crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), type: 'spki', format: 'der' });
  if (!crypto.verify(null, manifestRaw, pub, sig)) throw new Error('manifest signature invalid');
  const manifest = JSON.parse(manifestRaw.toString('utf8'));
  for (const [name, want] of Object.entries(manifest.files)) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex');
    if (got !== want) throw new Error('hash mismatch: ' + name);
  }
  console.log(JSON.stringify({ ok: true, version: manifest.version }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
  process.exit(1);
}
`;

function startSh(pubB64) {
  return `#!/bin/bash
# Bootstrap: fetch bundle, verify Ed25519-signed manifest, keep previous
# version on any failure. Public key below is the trust anchor.
set -u
export DATA_DIR="\${DATA_DIR:-/data}"
export BUNDLE_PUBKEY_B64="${pubB64}"
REPO_TARBALL="https://codeload.github.com/oeeesap/nav-item-cf-v2/tar.gz/refs/heads/panel-lite"
mkdir -p "$DATA_DIR" "$DATA_DIR/panel"
if [ ! -x "$DATA_DIR/node/bin/node" ]; then
  cd "$DATA_DIR" && curl -fsSL https://nodejs.org/dist/v20.19.5/node-v20.19.5-linux-x64.tar.gz -o node.tgz && tar -xzf node.tgz && rm -rf "$DATA_DIR/node" && mv node-v20.19.5-linux-x64 "$DATA_DIR/node" && rm -f node.tgz
fi
export PATH="$DATA_DIR/node/bin:$PATH"
STAGE="$DATA_DIR/.stage"
# /data only 1GB: free space first (old prev bundle + npm cache), and extract
# only panel/ from the repo tarball (whole repo filled the disk 2026-12-23).
rm -rf "$STAGE" "$DATA_DIR/panel-prev" "$DATA_DIR/.npm-cache" && mkdir -p "$STAGE"
export SIGNATURE_OK=0
if curl -fsSL "$REPO_TARBALL" -o "$STAGE/panel.tgz" && tar -xzf "$STAGE/panel.tgz" -C "$STAGE" --wildcards '*/panel/*' && rm -f "$STAGE/panel.tgz"; then
  SRC="$(find "$STAGE" -maxdepth 2 -type d -name panel | head -1)"
  if [ -n "$SRC" ] && node "$SRC/verify.js" "$SRC" > "$STAGE/verify.json"; then
    export SIGNATURE_OK=1
    export BUNDLE_VERSION="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$STAGE/verify.json")"
    [ -d "$DATA_DIR/panel/app" ] && cp -r "$DATA_DIR/panel/app" "$DATA_DIR/panel-prev-app" 2>/dev/null || true
    rm -rf "$DATA_DIR/panel/app" "$DATA_DIR/panel/prisma"
    cp -r "$SRC/app" "$SRC/prisma" "$DATA_DIR/panel/"
    cp "$SRC/package.json" "$SRC/manifest.json" "$SRC/manifest.sig" "$SRC/verify.js" "$DATA_DIR/panel/"
    echo "bundle $BUNDLE_VERSION signature ok"
  else
    echo "bundle verification failed, keeping previous version" >&2
    cat "$STAGE/verify.json" 2>/dev/null >&2 || true
  fi
else
  echo "bundle download failed, keeping previous version" >&2
fi
rm -rf "$STAGE"
cd "$DATA_DIR/panel"
if [ ! -f app/main.js ] && [ -f app/part00.js ]; then cat app/part*.js > app/main.js; fi
if [ "$SIGNATURE_OK" = "1" ]; then cat app/part*.js > app/main.js; fi
if [ ! -f app/main.js ]; then echo "no runnable bundle" >&2; sleep 30; exit 1; fi
export NODE_OPTIONS=--max-old-space-size=320 npm_config_cache="$DATA_DIR/.npm-cache"
PKG_HASH="$(sha256sum package.json | cut -d' ' -f1)"
if [ ! -d node_modules ] || [ "$(cat .deps-hash 2>/dev/null)" != "$PKG_HASH" ]; then
  npm install --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
  npm install prisma@^6 --no-save --ignore-scripts --no-audit --no-fund --loglevel=error
  echo "$PKG_HASH" > .deps-hash
fi
SCHEMA_HASH="$(sha256sum prisma/schema.prisma | cut -d' ' -f1)"
if [ ! -d node_modules/.prisma/client ] || [ "$(cat .prisma-hash 2>/dev/null)" != "$SCHEMA_HASH" ]; then
  npx prisma generate
  echo "$SCHEMA_HASH" > .prisma-hash
fi
rm -rf "$DATA_DIR/node/include" "$DATA_DIR/node/share" "$DATA_DIR/node/lib/node_modules/corepack" 2>/dev/null || true
export PORT="\${PORT:-3000}" RESTART_ON_SETUP=1 ALLOW_AIVEN_PRODUCTION=1 STANDBY="\${STANDBY:-1}" WORKER_ID="\${WORKER_ID:-panel}"
# 无卷实例（DATA_DIR 在临时盘）重启丢配置：启动前从旧主控拉 cfg。
# 已有 cfg 不覆盖；拉取失败不阻塞启动（/setup 仍可手动填）。
CFG_FILE="$DATA_DIR/tg-file-share-config.json"
if [ -n "\${BOOTSTRAP_TOKEN:-}" ] && [ ! -s "$CFG_FILE" ]; then
  # 主地址可能指向自己（生产重启时域名后端就是本机，拉不到），
  # 每轮依次试 BOOTSTRAP_URL 与 BOOTSTRAP_FALLBACK_URL（备用主控直连）。
  # POST 必须带请求体：部分网关对无体 POST 回 411。
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pulled=""
    for BURL in "\${BOOTSTRAP_URL:-}" "\${BOOTSTRAP_FALLBACK_URL:-}"; do
      [ -n "$BURL" ] || continue
      if curl -fsS -m 20 -X POST -H "x-bootstrap-token: $BOOTSTRAP_TOKEN" -H 'Content-Type: application/json' -d '{}' "$BURL" -o "$CFG_FILE.tmp" \
        && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$CFG_FILE.tmp" 2>/dev/null; then
        chmod 600 "$CFG_FILE.tmp" && mv "$CFG_FILE.tmp" "$CFG_FILE"
        echo "bootstrap cfg pulled"
        pulled=1
        break
      fi
      rm -f "$CFG_FILE.tmp"
    done
    [ -n "$pulled" ] && break
    echo "bootstrap cfg pull failed ($i/10), retry in 15s" >&2
    sleep 15
  done
fi
while true; do
  # Never run prisma db push here: bundled schema is a subset and db push
  # prompts to drop production tables, hanging the boot.
  node --max-old-space-size=640 app/main.js
  code=$?
  if [ "$code" = "42" ]; then continue; fi
  sleep 5
done
`;
}

if (require.main === module) main();
module.exports = { encryptStrings, encStr, DECODER, scrub };
