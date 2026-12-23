#!/usr/bin/env node
// Panel bundle signature + string-encryption test.
// Builds nothing; verifies the already-built bundle in panel-lite-bundle:
// 1) verify.js passes with the pubkey embedded in start.sh
// 2) flipping one byte in a part makes verify.js fail
// 3) string decoder round-trips and sensitive literals are encrypted
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const assert = require('assert');
const { encryptStrings, DECODER } = require('./build-panel-bundle');

const PANEL = path.join(os.homedir(), 'workspace/projects/panel-lite-bundle/panel');
const start = fs.readFileSync(path.join(PANEL, 'start.sh'), 'utf8');
const pub = (start.match(/BUNDLE_PUBKEY_B64="([^"]+)"/) || [])[1];
assert(pub, 'pubkey embedded in start.sh');
const env = { ...process.env, BUNDLE_PUBKEY_B64: pub };

const ok = execFileSync(process.execPath, [path.join(PANEL, 'verify.js'), PANEL], { env, encoding: 'utf8' });
assert(JSON.parse(ok).ok === true, 'valid bundle verifies: ' + ok);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-tamper-'));
fs.cpSync(PANEL, tmp, { recursive: true });
const part = path.join(tmp, 'app/part03.js');
const buf = fs.readFileSync(part);
buf[10] = buf[10] ^ 0xff;
fs.writeFileSync(part, buf);
const bad = spawnSync(process.execPath, [path.join(tmp, 'verify.js'), tmp], { env, encoding: 'utf8' });
assert(bad.status === 1 && JSON.parse(bad.stdout).ok === false, 'tampered bundle rejected: ' + bad.stdout);

const { code, count } = encryptStrings('app.post("/api/offline/rescue",h);x="/webhook";y="hello world";z="webhookSecret"');
assert(count === 3, 'encrypted 3 sensitive literals, got ' + count);
assert(!code.includes('/api/offline'), 'plaintext path gone');
const round = eval(DECODER + '(__d("' + code.match(/__d\("([^"]+)"\)/)[1] + '"))');
assert.strictEqual(round, '/api/offline/rescue');

// Regression (2026-12-23): quoted text inside template-literal HTML must
// NOT be encrypted — href="/setup" became href=__d("...") in the rendered
// panel and the settings link 404'd. Same for form field names. Real JS
// literals (routes, ${...} expressions) still encrypt; object keys don't.
const tpl = encryptStrings(
  'const h=`<nav><a href="/setup">⚙️ 设置</a><input name="adminPassword"></nav>${f("/api/x")}`;'
  + 'app.get("/setup",h);const o={"adminPassword":1};');
assert(tpl.code.includes('href="/setup"'), 'settings href untouched: ' + tpl.code);
assert(tpl.code.includes('name="adminPassword"'), 'form field name untouched');
assert(!/(href|name|action|src|onclick)=__d\(/.test(tpl.code), 'no __d() in HTML attributes');
assert(tpl.code.includes('{"adminPassword":1}'), 'object key untouched');
assert(tpl.count === 2, 'only route + ${} literal encrypted, got ' + tpl.count);

const joined = fs.readdirSync(path.join(PANEL, 'app')).filter(f => f.startsWith('part')).sort()
  .map(f => fs.readFileSync(path.join(PANEL, 'app', f), 'utf8')).join('');
for (const badStr of ['xccde', 'xlkk', 'ysdd']) assert(!new RegExp(badStr, 'i').test(joined), badStr + ' scrubbed');
assert(joined.includes('__d("'), 'bundle carries encrypted strings');
assert(!/(href|name|action|src|onclick)=__d\(/.test(joined), 'bundle: no __d() in HTML attributes');
assert(joined.includes('href="/setup"'), 'bundle: panel settings link renders /setup');

console.log('PANEL_BUNDLE_SIGN_TEST_PASS');
