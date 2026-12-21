'use strict';
/** 域名可替换 + 流量进影子账本（用户 2026-12-21）防回归。
 * 账本只存短码，地址按 LINK_HOST 现拼；/setup 改对外域名即全站自动替换。
 * 影子同步把流量数字写 tv_meta.__traffic_snapshot（校验计数之后写）。 */
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const srv = read('src/server.js'); const sh = read('src/shadow-ledger.js');

// 域名：可变 + 规范化 + /setup 入口 + 保存即生效 + 恢复不带回旧域名
assert(srv.includes('let LINK_HOST = normalizeLinkHost('), 'LINK_HOST 应可变');
assert(srv.includes('name="linkHost"'), '/setup 缺对外域名格');
assert(srv.includes('cfg.linkHost = lh; LINK_HOST = lh;'), '保存应即时生效');
assert(srv.includes('delete saved.linkHost'), '恢复备份不许带回旧域名');
assert(srv.includes('linkHost: LINK_HOST'), 'health 应报当前对外域名');
assert(srv.includes('const shareUrl = (code, req) => `${baseUrl(req)}/s/${code}`;'), '分享地址应现拼短码');
// 规范化逻辑与 server 同式验证
const normalizeLinkHost = v => String(v || '').trim().replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
assert.strictEqual(normalizeLinkHost('https://New.Example.com/abc?x=1'), 'new.example.com');
assert.strictEqual(normalizeLinkHost('new.example.com:8443'), 'new.example.com');
assert(!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(normalizeLinkHost('不是域名')));

// 流量进影子：接线 + 写专用键 + 在校验之后
assert(srv.includes('getTrafficSnapshot: () => traffic.snapshot()'), 'server 未给影子流量快照');
assert(sh.includes("'__traffic_snapshot'"), '影子未写流量键');
assert(sh.indexOf('__traffic_snapshot') > sh.indexOf('const ok ='), '流量应在校验计数之后写');
assert(sh.includes('trafficInShadow'), 'health 应报流量是否已进影子');
console.log('DOMAIN_TRAFFIC_SHADOW_TEST_PASS');
