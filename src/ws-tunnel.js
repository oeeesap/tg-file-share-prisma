'use strict';
/**
 * WebSocket 隧道：线路网关拦 CONNECT（实测 405），改走 wss upgrade 隧道。
 * 源站本地起一个 127.0.0.1 HTTP 代理给 yt-dlp（--proxy http://127.0.0.1:端口），
 * 本地代理收到 CONNECT 后开 wss 到线路实例 /tunnel（带密钥头鉴权），
 * 第一条消息报目标 host:port，之后二进制帧与目标 TCP 双向透传。
 * 线路实例只转发到公网 80/443（checkTarget 防 SSRF），没密钥不开。
 * 只为换 IP 解析公开无 DRM 视频；站点地区/付费/DRM 拒绝照旧如实报错。
 */
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const acceptKey = key => crypto.createHash('sha1').update(key + GUID).digest('base64');

function encodeFrame(payload, { opcode = 2, mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode;
  if (!mask) return Buffer.concat([head, data]);
  head[1] |= 0x80;
  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ maskKey[i % 4];
  return Buffer.concat([head, maskKey, masked]);
}

/** 增量解析 ws 帧，回调 onFrame(opcode, payload)；处理分片消息合并 */
function frameParser(onFrame) {
  let buf = Buffer.alloc(0);
  let fragOp = null, frags = [];
  return chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = !!(buf[0] & 0x80), op = buf[0] & 0x0f;
      const masked = !!(buf[1] & 0x80);
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < off + 2) return; len = buf.readUInt16BE(off); off += 2; }
      else if (len === 127) {
        if (buf.length < off + 8) return;
        len = Number(buf.readBigUInt64BE(off)); off += 8;
        if (len > 64 * 1024 * 1024) { onFrame(8, Buffer.alloc(0)); return; }
      }
      let maskKey = null;
      if (masked) { if (buf.length < off + 4) return; maskKey = buf.subarray(off, off + 4); off += 4; }
      if (buf.length < off + len) return;
      let payload = Buffer.from(buf.subarray(off, off + len));
      buf = buf.subarray(off + len);
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      if (op === 0) { // continuation
        frags.push(payload);
        if (fin) { onFrame(fragOp, Buffer.concat(frags)); fragOp = null; frags = []; }
      } else if ((op === 1 || op === 2) && !fin) { fragOp = op; frags = [payload]; }
      else onFrame(op, payload);
    }
  };
}

const secretOk = (given, secret) => {
  if (!secret || !given) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(String(secret));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** 线路端：挂到 http.Server 的 upgrade，路径 /tunnel，头 x-tgfs-auth 带密钥 */
function attachTunnelServer(server, secret, checkTarget) {
  server.on('upgrade', (req, socket, head) => {
    const deny = () => { try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch {} socket.destroy(); };
    let pathname = '';
    try { pathname = new URL(req.url, 'http://x').pathname; } catch {}
    if (pathname !== '/tunnel' || !secretOk(req.headers['x-tgfs-auth'], secret)) return deny();
    const key = req.headers['sec-websocket-key'];
    if (!key) return deny();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
    let upstream = null, targetReady = false;
    const pending = [];
    const send = (op, payload) => { try { socket.write(encodeFrame(payload, { opcode: op })); } catch {} };
    const parse = frameParser(async (op, payload) => {
      if (op === 9) return send(10, payload); // ping -> pong
      if (op === 8) { try { upstream && upstream.destroy(); } catch {} return socket.destroy(); }
      if (!upstream && !targetReady) {
        targetReady = true; // 第一条消息是目标 authority
        let target;
        try { target = await checkTarget(payload.toString('utf8').trim()); }
        catch { send(1, 'ERR forbidden'); return socket.destroy(); }
        upstream = net.connect(target.port, target.host, () => {
          send(1, 'OK');
          for (const p of pending) upstream.write(p);
          pending.length = 0;
        });
        upstream.setTimeout(180000, () => upstream.destroy());
        upstream.on('data', d => send(2, d));
        upstream.on('error', () => { send(1, 'ERR connect'); socket.destroy(); });
        upstream.on('close', () => socket.destroy());
        return;
      }
      if (upstream && upstream.writable) upstream.write(payload);
      else pending.push(payload);
    });
    socket.on('data', parse);
    if (head && head.length) parse(head);
    socket.on('error', () => { try { upstream && upstream.destroy(); } catch {} });
    socket.on('close', () => { try { upstream && upstream.destroy(); } catch {} });
  });
  return server;
}

/** 源站端：本地 HTTP 代理，CONNECT 经 wss 隧道到线路实例再出网 */
function createTunnelClientProxy({ lineHost, secret, linePort = 443, useTls = true }) {
  const server = http.createServer((req, res) => {
    // 普通 http 绝对地址请求：转成隧道到目标 80 后原样转发请求行+头
    let u; try { u = new URL(req.url); } catch { res.writeHead(400); return res.end(); }
    openTunnel(u.hostname + ':' + (u.port || 80), (err, send, onData, close) => {
      if (err) { res.writeHead(502); return res.end('tunnel error'); }
      const headers = { ...req.headers, host: u.host };
      delete headers['proxy-connection']; delete headers['proxy-authorization'];
      let head = `${req.method} ${u.pathname}${u.search} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`;
      head += '\r\n';
      send(Buffer.from(head));
      req.on('data', d => send(d));
      let sentHead = false;
      onData(d => {
        if (!sentHead) { sentHead = true; res.writeHead(200); }
        res.write(d);
      }, () => res.end());
    });
  });
  function openTunnel(authority, cb) {
    const key = crypto.randomBytes(16).toString('base64');
    const req = (useTls ? https : http).request({
      host: lineHost, port: linePort, path: '/tunnel', method: 'GET',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13', 'x-tgfs-auth': secret },
    });
    let done = false;
    const fail = e => { if (!done) { done = true; cb(e || new Error('tunnel failed')); } };
    req.on('upgrade', (res, socket, head) => {
      let ready = false;
      const queue = [];
      let dataCb = null, closeCb = null;
      const parse = frameParser((op, payload) => {
        if (op === 9) { try { socket.write(encodeFrame(payload, { opcode: 10, mask: true })); } catch {} return; }
        if (op === 8) { socket.destroy(); return; }
        if (!ready) {
          const msg = payload.toString('utf8');
          if (msg === 'OK') {
            ready = true;
            if (!done) {
              done = true;
              cb(null,
                d => { try { socket.write(encodeFrame(d, { opcode: 2, mask: true })); } catch {} },
                (onData, onClose) => { dataCb = onData; closeCb = onClose; for (const q of queue) dataCb(q); queue.length = 0; },
                () => socket.destroy());
            }
          } else fail(new Error(msg || 'tunnel refused'));
          return;
        }
        if (dataCb) dataCb(payload); else queue.push(payload);
      });
      socket.on('data', parse);
      if (head && head.length) parse(head);
      socket.on('error', () => { if (closeCb) closeCb(); fail(); });
      socket.on('close', () => { if (closeCb) closeCb(); });
      try { socket.write(encodeFrame(authority, { opcode: 1, mask: true })); } catch (e) { fail(e); }
    });
    req.on('response', res => { res.resume(); fail(new Error('tunnel http ' + res.statusCode)); });
    req.on('error', fail);
    req.setTimeout(20000, () => { req.destroy(); fail(new Error('tunnel timeout')); });
    req.end();
  }
  server.on('connect', (req, clientSocket, head) => {
    openTunnel(req.url, (err, send, onData, close) => {
      if (err) {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch {}
        return clientSocket.destroy();
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) send(head);
      clientSocket.on('data', d => send(d));
      onData(d => { try { clientSocket.write(d); } catch {} }, () => clientSocket.destroy());
      clientSocket.on('error', () => close());
      clientSocket.on('close', () => close());
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      proxyUrl: `http://127.0.0.1:${server.address().port}`,
      close: () => { try { server.close(); } catch {} },
    }));
  });
}

module.exports = { attachTunnelServer, createTunnelClientProxy, encodeFrame, frameParser, acceptKey };
