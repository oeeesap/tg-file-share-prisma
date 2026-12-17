'use strict';
// IDX 等外部线路 /ping 不带 CORS 头时延迟测不到的回归测试：
// cinema 测速普通跨域失败后必须改 no-cors 不透明请求测真实往返；
// 源站 /ping 必须带完整 CORS 头并处理 OPTIONS 预检。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cinema = fs.readFileSync(path.join(__dirname, '../src/cinema.js'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');

assert(cinema.includes("mode:opaque?'no-cors':'cors'"), 'ping should start cors then opaque');
assert(cinema.includes("mode:'no-cors'"), 'ping cors failure should fall back to no-cors');
assert(cinema.includes('opaque=true'), 'ping fallback should stick for later samples');
assert(server.includes("app.all('/ping'"), 'ping should handle OPTIONS too');
for (const h of ['Access-Control-Allow-Origin', 'Access-Control-Allow-Methods',
  'Access-Control-Allow-Headers', 'Timing-Allow-Origin'])
  assert(server.includes(h), 'ping missing ' + h);
assert(server.includes("req.method === 'OPTIONS'"), 'ping preflight should 204');
console.log('PING_CORS_TEST_PASS');
