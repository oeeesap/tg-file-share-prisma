'use strict';
/**
 * 线路实例代理：播放反代 + 带鉴权的 CONNECT 转发（给 yt-dlp 解析用）。
 *
 * 为什么需要：源站（华盛顿）机房 IP 被 YouTube/TikTok 当机器人拦，
 * 公开视频也解析不了。自带线路（新加坡/法兰克福/达拉斯/旧金山）是
 * 不同地区、不同 IP 的小实例，在线路上开一个带鉴权的 HTTP 转发代理，
 * yt-dlp 用 --proxy https://tgfs:<密钥>@<线路域名> 经线路出口解析/下载，
 * 换个 IP 往往就通了。只解析公开无 DRM 内容的规矩在 video-site.js 把关，
 * 这里只负责转发字节，不带账号/cookies、不绕 DRM/付费/地区限制
 * （线路所在地区看不了的，站点照样拒绝，如实报错）。
 *
 * 安全：没有 LINE_PROXY_SECRET 就不开转发（只做播放反代）；
 * 转发必须带 Proxy-Authorization（Basic tgfs:<密钥>，常数时间比较）；
 * 只允许 80/443 端口，目标解析到内网/localhost 一律拒绝（防 SSRF/开放代理）。
 * 线路实例启动时从 GitHub 拉这个文件直接跑（见实例 args），
 * 源站全量代码里也 require 它给旧金山实例挂 CONNECT。
 */
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns').promises;
const crypto = require('crypto');
const { attachTunnelServer } = require('./ws-tunnel');

const isPrivateIp = ip => {
  const s = String(ip || '');
  if (s === '::1' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) return true;
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
};

/** 校验转发目标：只 80/443、公网主机；返回 {host, port} 或抛错 */
async function checkTarget(authority) {
  const s = String(authority || '').trim();
  const m = s.match(/^(\[[0-9a-fA-F:]+\]|[^:\s]+)(?::(\d+))?$/);
  if (!m) throw new Error('bad authority');
  const host = m[1].replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(m[2] || 443);
  if (port !== 443 && port !== 80) throw new Error('port not allowed');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal'))
    throw new Error('private host');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('private ip');
    return { host, port };
  }
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error('dns failed');
  if (addrs.some(a => isPrivateIp(a.address))) throw new Error('private ip');
  return { host, port };
}

function proxyAuthOk(req, secret) {
  if (!secret) return false;
  const h = String((req.headers && req.headers['proxy-authorization']) || '');
  const m = h.match(/^Basic\s+(.+)$/i);
  if (!m) return false;
  let decoded = '';
  try { decoded = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
  const expect = 'tgfs:' + secret;
  const a = Buffer.from(decoded), b = Buffer.from(expect);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 给 http.Server 挂 CONNECT 转发（yt-dlp --proxy https://tgfs:密钥@线路域名） */
function attachConnectProxy(server, secret) {
  server.on('connect', async (req, clientSocket, head) => {
    const deny = code => {
      try { clientSocket.write(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); } catch {}
      clientSocket.destroy();
    };
    if (!proxyAuthOk(req, secret)) return deny('407 Proxy Authentication Required');
    let target;
    try { target = await checkTarget(req.url); } catch { return deny('403 Forbidden'); }
    const upstream = net.connect(target.port, target.host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.setTimeout(120000, () => upstream.destroy());
    upstream.on('error', () => deny('502 Bad Gateway'));
    clientSocket.on('error', () => upstream.destroy());
  });
  return server;
}

/** 线路实例主服务：普通请求反代回源站（播放），CONNECT 走转发（解析） */
function createLineServer({ target, secret }) {
  const TARGET = String(target || '').replace(/\/$/, '');
  const server = http.createServer((req, res) => {
    if (req.url === '/line-stream-test') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      let i = 0;
      const t = setInterval(() => {
        res.write('chunk' + i + ' ' + Date.now() + '\n' + 'x'.repeat(65536) + '\n');
        if (++i >= 4) { clearInterval(t); res.end(); }
      }, 500);
      return;
    }
    // 普通 http 转发请求（绝对地址）：带鉴权才转发到目标站（yt-dlp 拉 http 资源时用）
    if (/^http:\/\//i.test(req.url || '')) {
      if (!proxyAuthOk(req, secret)) { res.writeHead(407); return res.end('proxy auth required'); }
      let u; try { u = new URL(req.url); } catch { res.writeHead(400); return res.end('bad url'); }
      checkTarget(u.host).then(() => {
        const headers = { ...req.headers, host: u.host };
        delete headers['proxy-authorization']; delete headers['proxy-connection'];
        const up = http.request(u, { method: req.method, headers }, r => {
          res.writeHead(r.statusCode, r.headers); r.pipe(res);
        });
        up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('line proxy error'); });
        req.pipe(up);
      }).catch(() => { res.writeHead(403); res.end('forbidden'); });
      return;
    }
    if (!TARGET) { res.writeHead(502); return res.end('line proxy: no target'); }
    const u = new URL(TARGET + req.url);
    const headers = { ...req.headers, host: u.host, 'x-tgfs-via-host': String(req.headers.host || '') };
    delete headers['content-length']; delete headers['proxy-authorization'];
    const up = (u.protocol === 'http:' ? http : https).request(u, { method: req.method, headers }, r => {
      const h = { ...r.headers };
      if (h.location) h.location = h.location.replace(TARGET, 'https://' + req.headers.host);
      res.writeHead(r.statusCode, h); r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('line proxy error'); });
    req.pipe(up);
  });
  attachConnectProxy(server, secret);
  // 网关拦 CONNECT 时走 wss 隧道（/tunnel，同一密钥鉴权）
  if (secret) attachTunnelServer(server, secret, checkTarget);
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createLineServer({ target: process.env.PROXY_TO || '', secret: process.env.LINE_PROXY_SECRET || '' })
    .listen(port, () => console.log('line proxy', process.env.PROXY_TO || '', 'connectProxy=' + !!process.env.LINE_PROXY_SECRET));
}

module.exports = { createLineServer, attachConnectProxy, checkTarget, proxyAuthOk, isPrivateIp };
