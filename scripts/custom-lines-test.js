// 自定义外部线路本地测试：域名校验 + 添加/删除 API + 分享页/电视台出现
process.env.DATA_DIR = '/tmp/tgfs-lines-test';
process.env.SEED_CUSTOM_LINE_NAME='VPS线路';
process.env.SEED_CUSTOM_LINE_HOST='seed-line.example.com';
process.env.SEED_CUSTOM_LINES=JSON.stringify([{name:'法国VPS',host:'fr-tunnel.example.com',cc:'fr',country:'法国',note:'quick tunnel 重启会变址'},{name:'ProductEcho线路',host:'productecho-line.example.com',cc:'in',country:'印度',city:'孟买'}]);
process.env.ADMIN_PASSWORD = 'testpass123';
const fs = require('fs'); fs.rmSync('/tmp/tgfs-lines-test', { recursive: true, force: true });
const assert = require('assert');
const { app, normalizeCustomLine, playLines, ensureSeedCustomLine } = require('../src/server');
assert.deepStrictEqual(normalizeCustomLine('香港VPN', 'line.example.com'), { name: '香港VPN', host: 'line.example.com' });
assert.strictEqual(normalizeCustomLine('x', 'https://a.b.com:8443/proxy/').host, 'a.b.com:8443/proxy');
for (const bad of ['http://a.b.com', '127.0.0.1', '192.168.1.1', 'localhost', 'nodot', 'https://u:p@a.b.com', 'a.b.com?x=1'])
  assert.throws(() => normalizeCustomLine('x', bad), /.+/, bad);
assert.throws(() => normalizeCustomLine('', 'a.b.com'));
const srv = app.listen(0, async () => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    // 没密码不能加
    let r = await fetch(base + '/api/lines', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x', host: 'a.b.com' }) });
    assert.strictEqual(r.status, 401);
    // 用管理密码加一条（域名不存在，测试应如实报没连通但保存）
    r = await fetch(base + '/api/lines', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '香港VPN', host: 'line-test.invalid.example.com', adminPassword: 'testpass123' }) });
    let j = await r.json(); assert.strictEqual(j.ok, true, JSON.stringify(j));
    assert.strictEqual(j.test.ok, false); const id = j.line.id;
    // 重复域名拒绝
    r = await fetch(base + '/api/lines', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'y', host: 'line-test.invalid.example.com', adminPassword: 'testpass123' }) });
    assert.strictEqual(r.status, 400);
    // setup 页出现入口和已加线路
    let html = await (await fetch(base + '/setup')).text();
    assert.ok(html.includes('自定义外部线路') && html.includes('香港VPN') && html.includes('line-test.invalid.example.com'));
    assert.ok(html.includes('VPS线路') && html.includes('seed-line.example.com'));
    // 法国VPS 已退役剔除：种子里留着也不出现、不加回
    assert.ok(!html.includes('法国VPS') && !html.includes('fr-tunnel.example.com'));
    assert.ok(!html.includes('ProductEcho线路') && !html.includes('productecho-line.example.com'));
    assert.ok(!playLines().some(l => l.name === '法国VPS' || l.name === 'ProductEcho线路'));
    assert.ok(playLines().some(l => l.name === 'VPS线路' && l.host === 'seed-line.example.com' && l.custom));
    // 配置落盘
    const cfg = JSON.parse(fs.readFileSync('/tmp/tgfs-lines-test/tg-file-share-config.json', 'utf8'));
    assert.strictEqual(cfg.customLines.length, 2);
    assert.strictEqual(ensureSeedCustomLine(), false); // 退役种子重启不复活
    assert.ok(!playLines().some(l => l.name === '法国VPS'));
    // 删除要二次确认在前端；API 删除后列表空
    r = await fetch(base + '/api/lines/' + id, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminPassword: 'testpass123' }) });
    j = await r.json(); assert.strictEqual(j.ok, true);
    html = await (await fetch(base + '/setup')).text();
    assert.ok(!html.includes('line-test.invalid.example.com'));
    // 预置线路删除后重启 ensure 不再自动加回
    const seedId = playLines().find(l => l.host === 'seed-line.example.com').id;
    r = await fetch(base + '/api/lines/' + seedId, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminPassword: 'testpass123' }) });
    assert.strictEqual((await r.json()).ok, true);
    assert.strictEqual(ensureSeedCustomLine(), false);
    assert.ok(!playLines().some(l => l.host === 'seed-line.example.com'));
    console.log('CUSTOM_LINES_TEST_PASS');
  } catch (e) { console.error(e); process.exitCode = 1; }
  srv.close();
});
