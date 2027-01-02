#!/usr/bin/env node
// Build obfuscated standby film-site bundle (same scheme as panel bundle):
// esbuild bundle+minify, scrub identifiers, AST string encryption, split
// into parts, Ed25519-signed manifest. Output: ~/workspace/projects/film-lite-bundle/film
const fs = require('fs'); const path = require('path'); const os = require('os');
const crypto = require('crypto'); const { execFileSync } = require('child_process');
const { encryptStrings, DECODER, scrub } = require('./build-panel-bundle');
const ROOT = path.join(__dirname, '..');
const OUT = process.env.FILM_BUNDLE_OUT || path.join(os.homedir(), 'workspace/projects/film-lite-bundle');
const FILM = path.join(OUT, 'film');
const KEY_FILE = path.join(os.homedir(), '.local/share/panel-lite/signing-key.pem');

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'film-bundle-'));
  const rawFile = path.join(tmp, 'bundle.js');
  execFileSync('npx', ['-y', 'esbuild', 'movie-site/src/server.js', '--bundle', '--minify',
    '--platform=node', '--format=cjs', '--external:pg', `--outfile=${rawFile}`],
    { cwd: ROOT, stdio: 'inherit' });
  let code = scrub(fs.readFileSync(rawFile, 'utf8'));
  const enc = encryptStrings(code);
  code = DECODER + enc.code;
  for (const bad of ['xccde', 'xlkk', 'ysdd']) {
    if (new RegExp(bad, 'i').test(code)) throw new Error(`scrub failed: ${bad} remains`);
  }
  if (/(href|name|action|src|onclick)=__d\(/.test(code)) throw new Error('string encryption leaked into HTML');
  fs.mkdirSync(path.join(FILM, 'app'), { recursive: true });
  const parts = 8, size = Math.ceil(code.length / parts), files = {};
  for (let i = 0; i < parts; i++) {
    const name = `app/part${String(i).padStart(2, '0')}.js`;
    const chunk = code.slice(i * size, (i + 1) * size);
    fs.writeFileSync(path.join(FILM, name), chunk);
    files[name] = crypto.createHash('sha256').update(chunk).digest('hex');
  }
  const joined = path.join(tmp, 'joined.js'); fs.writeFileSync(joined, code);
  execFileSync(process.execPath, ['--check', joined]);
  const priv = crypto.createPrivateKey(fs.readFileSync(KEY_FILE, 'utf8'));
  const pubB64 = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).toString('base64');
  fs.writeFileSync(path.join(FILM, 'package.json'), JSON.stringify({
    name: 'web-film-lite', private: true, version: '1.0.0', main: 'app/main.js',
    engines: { node: '>=20' }, dependencies: { pg: '^8.13.0', 'video.js': '^8.0.0' } }) + '\n');
  // reuse panel verify.js verbatim
  const panelVerify = path.join(os.homedir(), 'workspace/projects/panel-lite-bundle/panel/verify.js');
  fs.copyFileSync(panelVerify, path.join(FILM, 'verify.js'));
  fs.writeFileSync(path.join(FILM, 'start.sh'), startSh(pubB64));
  // hevc vendor assets (fs-read at runtime, not bundled): ship under film/src/vendor/hevc
  const vendorSrc = path.join(ROOT, 'movie-site/src/vendor/hevc');
  const vendorDst = path.join(FILM, 'src/vendor/hevc');
  fs.mkdirSync(vendorDst, { recursive: true });
  for (const name of fs.readdirSync(vendorSrc)) {
    fs.copyFileSync(path.join(vendorSrc, name), path.join(vendorDst, name));
    files[`src/vendor/hevc/${name}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(vendorDst, name))).digest('hex');
  }
  for (const name of ['package.json', 'verify.js', 'start.sh'])
    files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(FILM, name))).digest('hex');
  const version = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    + '-' + crypto.createHash('sha256').update(code).digest('hex').slice(0, 8);
  const manifest = JSON.stringify({ version, algo: 'ed25519', files }, null, 2) + '\n';
  fs.writeFileSync(path.join(FILM, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(FILM, 'manifest.sig'),
    crypto.sign(null, Buffer.from(manifest), priv).toString('base64') + '\n');
  console.log(`film bundle ${version}: ${code.length} bytes, ${enc.count} strings encrypted -> ${FILM}`);
}
function startSh(pubB64) {
  return `#!/bin/bash
set -u
export DATA_DIR="\${DATA_DIR:-/data}"
export BUNDLE_PUBKEY_B64="${pubB64}"
REPO_TARBALL="https://codeload.github.com/oeeesap/nav-item-cf-v2/tar.gz/refs/heads/panel-lite"
mkdir -p "$DATA_DIR" "$DATA_DIR/film"
if [ ! -x "$DATA_DIR/node/bin/node" ]; then
  cd "$DATA_DIR" && curl -fsSL https://nodejs.org/dist/v20.19.5/node-v20.19.5-linux-x64.tar.gz -o node.tgz && tar -xzf node.tgz && rm -rf "$DATA_DIR/node" && mv node-v20.19.5-linux-x64 "$DATA_DIR/node" && rm -f node.tgz
fi
export PATH="$DATA_DIR/node/bin:$PATH"
STAGE="$DATA_DIR/.stage-film"
rm -rf "$STAGE" "$DATA_DIR/.npm-cache-film" && mkdir -p "$STAGE"
export SIGNATURE_OK=0
if curl -fsSL "$REPO_TARBALL" -o "$STAGE/b.tgz" && tar -xzf "$STAGE/b.tgz" -C "$STAGE" --wildcards '*/film/*' && rm -f "$STAGE/b.tgz"; then
  SRC="$(find "$STAGE" -maxdepth 2 -type d -name film | head -1)"
  if [ -n "$SRC" ] && node "$SRC/verify.js" "$SRC" > "$STAGE/verify.json"; then
    export SIGNATURE_OK=1
    export BUNDLE_VERSION="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$STAGE/verify.json")"
    rm -rf "$DATA_DIR/film/app"
    cp -r "$SRC/app" "$DATA_DIR/film/"
    cp "$SRC/package.json" "$SRC/manifest.json" "$SRC/manifest.sig" "$SRC/verify.js" "$DATA_DIR/film/"
    rm -rf "$DATA_DIR/film/src" && cp -r "$SRC/src" "$DATA_DIR/film/"
    echo "film bundle $BUNDLE_VERSION signature ok"
  else echo "film bundle verification failed, keeping previous" >&2; fi
else echo "film bundle download failed, keeping previous" >&2; fi
rm -rf "$STAGE"
cd "$DATA_DIR/film"
if [ "$SIGNATURE_OK" = "1" ] || [ ! -f app/main.js ]; then cat app/part*.js > app/main.js; fi
if [ ! -f app/main.js ]; then echo "no runnable bundle" >&2; sleep 30; exit 1; fi
export npm_config_cache="$DATA_DIR/.npm-cache-film"
PKG_HASH="$(sha256sum package.json | cut -d' ' -f1)"
if [ ! -d node_modules ] || [ "$(cat .deps-hash 2>/dev/null)" != "$PKG_HASH" ]; then
  npm install --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
  echo "$PKG_HASH" > .deps-hash
fi
rm -rf "$DATA_DIR/node/include" "$DATA_DIR/node/share" "$DATA_DIR/node/lib/node_modules/corepack" 2>/dev/null || true
export PORT="\${PORT:-3000}" STANDBY_FILM=1 DATA_DIR="$DATA_DIR/film-data"
mkdir -p "$DATA_DIR"
while true; do
  node --max-old-space-size=256 app/main.js
  code=$?
  if [ "$code" = "42" ]; then continue; fi
  sleep 5
done
`;
}
if (require.main === module) main();
