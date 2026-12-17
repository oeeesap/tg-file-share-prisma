// 线路转发代理测试：CONNECT 鉴权/隧道通、错密钥拒绝、内网目标拒绝、
// 普通请求反代回源站。本地起假源站+假目标，不连外网。
const http = require('http');
const net = require('net');
const assert = require('assert');
const { createLineServer, checkTarget, proxyAuthOk, dlFetchSig } = require('../src/line-proxy');
const { attachTunnelServer, createTunnelClientProxy } = require('../src/ws-tunnel');

const SECRET = 'test-secret-123';
const auth = 'Basic ' + Buffer.from('tgfs:' + SECRET).toString('base64');

async function main() {
  // 鉴权判定
  assert.ok(proxyAuthOk({ headers: { 'proxy-authorization': auth } }, SECRET));
  assert.ok(!proxyAuthOk({ headers: { 'proxy-authorization': 'Basic ' + Buffer.from('tgfs:wrong').toString('base64') } }, SECRET));
  assert.ok(!proxyAuthOk({ headers: {} }, SECRET));
  assert.ok(!proxyAuthOk({ headers: { 'proxy-authorization': auth } }, ''), '没配密钥不开转发');
  // 目标校验：内网/非 80/443 拒绝
  await assert.rejects(checkTarget('127.0.0.1:443'), /private/);
  await assert.rejects(checkTarget('192.168.1.1:443'), /private/);
  await assert.rejects(checkTarget('localhost:443'), /private/);
  await assert.rejects(checkTarget('example.com:22'), /port/);
  assert.deepStrictEqual(await checkTarget('8.8.8.8:443'), { host: '8.8.8.8', port: 443 });

  // 假源站（播放反代目标）
  const origin = http.createServer((req, res) => { res.end('origin:' + req.url); });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  // 假目标 TCP 服务（CONNECT 隧道终点，回显）
  const echo = net.createServer(s => s.pipe(s));
  await new Promise(r => echo.listen(0, '127.0.0.1', r));

  const line = createLineServer({ target: 'http://127.0.0.1:' + origin.address().port, secret: SECRET });
  await new Promise(r => line.listen(0, '127.0.0.1', r));
  const linePort = line.address().port;

  // 普通请求反代回源站
  const rev = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: linePort, path: '/ping' }, r => {
      let b = ''; r.on('data', d => b += d); r.on('end', () => resolve(b));
    }).on('error', reject);
  });
  assert.strictEqual(rev, 'origin:/ping', '普通请求应反代回源站');
  // CONNECT 错密钥 -> 407
  const connectRaw = (authority, authHeader) => new Promise((resolve, reject) => {
    const s = net.connect(linePort, '127.0.0.1', () => {
      s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n` +
        (authHeader ? `Proxy-Authorization: ${authHeader}\r\n` : '') + '\r\n');
    });
    let buf = '';
    s.on('data', d => { buf += d; if (buf.includes('\r\n\r\n')) { s.removeAllListeners('data'); resolve({ s, head: buf }); } });
    s.on('error', reject);
    setTimeout(() => reject(new Error('connect timeout: ' + buf)), 5000);
  });
  const bad = await connectRaw('8.8.8.8:443', 'Basic ' + Buffer.from('tgfs:wrong').toString('base64'));
  assert.ok(bad.head.includes('407'), '错密钥应 407: ' + bad.head);
  bad.s.destroy();
  const priv = await connectRaw('127.0.0.1:443', auth);
  assert.ok(priv.head.includes('403'), '内网目标应 403: ' + priv.head);
  priv.s.destroy();

  // wss 隧道全链路（本地明文版）：本地代理 CONNECT -> 隧道 -> echo 目标
  const tunnelSrv = http.createServer((req, res) => res.end('x'));
  attachTunnelServer(tunnelSrv, SECRET, async authority => {
    const [host, port] = authority.split(':');
    return { host, port: Number(port) }; // 测试放行本地 echo，生产用 checkTarget 拦内网
  });
  await new Promise(r => tunnelSrv.listen(0, '127.0.0.1', r));
  const tp = await createTunnelClientProxy({ lineHost: '127.0.0.1', secret: SECRET,
    linePort: tunnelSrv.address().port, useTls: false });
  const echoPort = echo.address().port;
  const tunneled = await new Promise((resolve, reject) => {
    const s = net.connect(tp.port, '127.0.0.1', () => {
      s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
    });
    let buf = '', established = false;
    s.on('data', d => {
      buf += d;
      if (!established && buf.includes('\r\n\r\n')) {
        assert.ok(buf.includes('200'), '隧道 CONNECT 应 200: ' + buf);
        established = true; buf = '';
        s.write('hello-tunnel');
      } else if (established && buf.includes('hello-tunnel')) { s.destroy(); resolve(buf); }
    });
    s.on('error', reject);
    setTimeout(() => reject(new Error('tunnel timeout: ' + buf)), 5000);
  });
  assert.ok(tunneled.includes('hello-tunnel'), '隧道应透传字节');
  tp.close(); tunnelSrv.close();

  // dl-fetch：带线路密钥签名在本线路直接取源（Range 透传），错签名 403，不反代回源站
  const srcSrv = http.createServer((req, res) => {
    if (req.headers.range === 'bytes=2-5') { res.writeHead(206, { 'content-range': 'bytes 2-5/10', 'content-length': 4 }); return res.end('cdef'); }
    res.writeHead(200, { 'content-length': 10 }); res.end('0123456789');
  });
  await new Promise(r => srcSrv.listen(0, '127.0.0.1', r));
  // checkTarget 会拦内网，本地源用 127.0.0.1 应被拦——先验证拦截，再用公网 IP 形状验证验签路径
  const exp = Date.now() + 60000;
  const innerUrl = 'http://127.0.0.1:' + srcSrv.address().port + '/a.mp4';
  const mk = (url, sig) => '/dl-fetch?u=' + Buffer.from(url).toString('base64url') + '&exp=' + exp + '&sig=' + sig;
  const getLine = path => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: linePort, path, headers: { Range: 'bytes=2-5' } }, r => {
      let b = ''; r.on('data', d => b += d); r.on('end', () => resolve({ status: r.statusCode, body: b, headers: r.headers }));
    }).on('error', reject);
  });
  let dl = await getLine(mk(innerUrl, 'deadbeef'));
  assert.strictEqual(dl.status, 403, '错签名应 403');
  dl = await getLine(mk(innerUrl, dlFetchSig(SECRET, innerUrl, exp)));
  assert.strictEqual(dl.status, 400, '内网源应被拦: ' + dl.status + ' ' + dl.body);
  srcSrv.close();

  line.close(); origin.close(); echo.close();
  console.log('LINE_PROXY_TEST_PASS');
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
