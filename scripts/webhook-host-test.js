'use strict';
/** webhook 绑定域名防回归（2026-12-21 主控迁 IDX 后机器人 401）：
 * 允许绑 LINK_HOST(yss) 非 unikraft 域名；启动主动重绑当前 secret；
 * health/看门狗发现 host 不对或 401 限频自愈；PASSIVE/worker 绝不绑。 */
const assert = require('assert');
const fs = require('fs'); const path = require('path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const src = read('src/server.js');

assert(!src.includes("!host.endsWith('.unikraft.app')) return null"),
  'bindWebhook 不能再只允许 unikraft 域名');
assert(src.includes('const webhookTargetHost = () => LINK_HOST'),
  'webhook 目标应为 LINK_HOST');
assert(src.includes('host === LINK_HOST || host === cfg.publicHost'),
  '允许 LINK_HOST/cfg.publicHost 非 unikraft 域名');
assert(src.includes('bindWebhook(webhookTargetHost())') && src.includes('bindWebhook2(webhookTargetHost())'),
  '启动/setup 应主动绑 LINK_HOST 双机器人');
assert(src.includes('maybeHealWebhooks(); // host 不对/401'),
  'health 应触发限频自愈');
assert(/401/.test(src) && src.includes('lastWebhookBindAt > 5 * 60 * 1000'),
  '401 自愈要限频');
assert(src.includes('if (PASSIVE || !BOT_TOKEN || REDIRECT_ONLY'),
  'PASSIVE/worker 绝不绑主 webhook');
assert(src.includes('if (PASSIVE || !BOT_TOKEN_2 || REDIRECT_ONLY'),
  'PASSIVE/worker 绝不绑第二 webhook');
assert(!/bindWebhook\(cfg\.publicHost\)/.test(src), '不能再只绑 cfg.publicHost');

const srv = require('../src/server');
assert.strictEqual(srv.webhookTargetHost(), srv.LINK_HOST);
assert.ok(srv.webhookHostAllowed(srv.LINK_HOST), 'LINK_HOST 应允许绑');
assert.ok(srv.webhookHostAllowed('x.was.unikraft.app'));
assert.ok(!srv.webhookHostAllowed('evil.example.com'));
assert.ok(!srv.webhookHostAllowed('localhost'));
assert.ok(!srv.webhookHostAllowed(srv.OLD_HOST));
console.log('WEBHOOK_HOST_TEST_PASS');
process.exit(0);
