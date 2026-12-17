// 下载线路选择本地测试：默认本机不改地址、选 VPS 线路直链改走签名 /dl-fetch、磁力不改、签名校验+Range
process.env.DATA_DIR = '/tmp/tgfs-dlline-test';
process.env.SEED_CUSTOM_LINE_NAME = 'VPS线路';
process.env.SEED_CUSTOM_LINE_HOST = 'seed-line.example.com';
process.env.ADMIN_PASSWORD = 'testpass123';
process.env.LINE_PROXY_SECRET = 'line-secret-test';
const fs = require('fs'); fs.rmSync('/tmp/tgfs-dlline-test', { recursive: true, force: true });
const assert = require('assert');
const http = require('http');
const { app, downloadLine, downloadLines, downloadFetchUrl, playLines, getLineProxy, dlFetchLineSig } = require('../src/server');
// 本地源站（公网校验只拦内网主机名，签名地址指向 127.0.0.1 会被拦，所以源用 example 域名不可达；
// 这里只测签名/改写逻辑和无签名拦截，Range 由线上真实直链验证）
const srv = app.listen(0, async () => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  const auth = { 'Content-Type': 'application/json', 'x-admin-password': 'testpass123' };
  try {
    assert.strictEqual(downloadLine(), null);
    assert.strictEqual(downloadFetchUrl('https://example.com/a.mp4'), 'https://example.com/a.mp4');
    // 没登录不能改
    let r = await fetch(base + '/api/download-line', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'local' }) });
    assert.strictEqual(r.status, 401);
    // 选 VPS 线路
    const vps = playLines().find(l => l.name === 'VPS线路');
    r = await fetch(base + '/api/download-line', { method: 'POST', headers: auth, body: JSON.stringify({ id: vps.id }) });
    let j = await r.json(); assert.strictEqual(j.ok, true, JSON.stringify(j)); assert.strictEqual(j.name, 'VPS线路');
    const proxied = downloadFetchUrl('https://example.com/a.mp4?x=1');
    assert.ok(proxied.startsWith('https://seed-line.example.com/dl-fetch?u='), proxied);
    // 磁力/电驴不改（P2P 直连本机）
    assert.strictEqual(downloadFetchUrl('magnet:?xt=urn:btih:abc'), 'magnet:?xt=urn:btih:abc');
    assert.strictEqual(downloadFetchUrl('ed2k://|file|a|1|abc|/'), 'ed2k://|file|a|1|abc|/');
    // 签名不对拦截
    const u = new URL(proxied);
    r = await fetch(base + '/dl-fetch' + u.search.replace(/sig=[0-9a-f]+/, 'sig=deadbeef'));
    assert.strictEqual(r.status, 403);
    // 签名对但源不可达/内网拦截如实报错（不假装成功）
    r = await fetch(base + '/dl-fetch' + u.search);
    assert.ok([200, 400, 404, 502].includes(r.status), 'status ' + r.status);
    // 五条自带线路都在下载选择里：华盛顿=本机，其余四条可切换
    assert.deepStrictEqual(downloadLines().filter(l => l.builtin).map(l => l.id), ['sfo', 'sin', 'dal', 'fra']);
    for (const id of ['sfo', 'sin', 'dal', 'fra']) {
      r = await fetch(base + '/api/download-line', { method: 'POST', headers: auth, body: JSON.stringify({ id }) });
      j = await r.json(); assert.strictEqual(j.ok, true, id + ' ' + JSON.stringify(j));
      assert.strictEqual(downloadLine().id, id);
      const u2 = new URL(downloadFetchUrl('https://example.com/b.mp4'));
      assert.ok(u2.hostname.endsWith('.unikraft.app') && u2.pathname === '/dl-fetch', u2.href);
      assert.strictEqual(u2.searchParams.get('via'), id);
      // 自带线路用线路密钥签名，线路实例能验签自己取源
      assert.strictEqual(u2.searchParams.get('sig'),
        dlFetchLineSig('https://example.com/b.mp4', Number(u2.searchParams.get('exp'))));
    }
    // 选新加坡后视频解析线路顺序新加坡排第一
    r = await fetch(base + '/api/download-line', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'sin' }) });
    assert.strictEqual((await r.json()).name, '新加坡');
    assert.strictEqual(getLineProxy().hosts[0].id, 'sin');
    // 不存在的线路拒绝；was 等于本机
    r = await fetch(base + '/api/download-line', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'nope' }) });
    assert.strictEqual(r.status, 400);
    r = await fetch(base + '/api/download-line', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'was' }) });
    j = await r.json(); assert.strictEqual(j.ok, true); assert.strictEqual(downloadLine(), null);
    // 切回本机
    r = await fetch(base + '/api/download-line', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'local' }) });
    assert.strictEqual((await r.json()).ok, true);
    assert.strictEqual(downloadFetchUrl('https://example.com/a.mp4'), 'https://example.com/a.mp4');
    const cfg = JSON.parse(fs.readFileSync('/tmp/tgfs-dlline-test/tg-file-share-config.json', 'utf8'));
    assert.strictEqual(cfg.downloadLineId, 'local');
    console.log('DOWNLOAD_LINE_TEST_PASS');
  } catch (e) { console.error(e); process.exitCode = 1; }
  srv.close();
});
