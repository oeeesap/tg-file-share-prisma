'use strict';
// 面板第二层锁测试：哈希/校验/解锁 cookie/访问判定/setup 动作 + server 接线断言
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const L = require('../src/panel-lock');

// 哈希不存明文、校验对错、每次盐不同
const h1 = L.hashPanelPassword('second-pass');
assert(L.isPanelHash(h1) && !h1.includes('second-pass'));
assert(L.verifyPanelPassword('second-pass', h1));
assert(!L.verifyPanelPassword('wrong', h1));
assert(!L.verifyPanelPassword('', h1));
assert(!L.verifyPanelPassword('second-pass', ''));
assert(!L.verifyPanelPassword('second-pass', 'plain'));
assert.notStrictEqual(L.hashPanelPassword('second-pass'), h1);

// 校验规则：太短不行、与管理密码相同不行
assert(L.panelPasswordProblem('abc', 'adminpw'));
assert(L.panelPasswordProblem('adminpw', 'adminpw'));
assert.strictEqual(L.panelPasswordProblem('other-pw', 'adminpw'), '');

// 解锁 cookie：有效/过期/篡改/换密码失效；没设第二层不锁
const exp = Date.now() + 60000;
const cookie = `other=1; ${L.UNLOCK_COOKIE}=${encodeURIComponent(L.unlockToken(h1, 'adminpw', exp))}`;
assert(L.isUnlocked(cookie, h1, 'adminpw'));
assert(!L.isUnlocked('', h1, 'adminpw'));
assert(!L.isUnlocked(cookie, h1, 'adminpw', exp + 1)); // 过期
assert(!L.isUnlocked(cookie.replace(/.$/, '0'), h1, 'adminpw')); // 篡改签名
assert(!L.isUnlocked(cookie, L.hashPanelPassword('new-pass'), 'adminpw')); // 改面板密码后旧 cookie 失效
assert(!L.isUnlocked(cookie, h1, 'new-admin')); // 改管理密码后旧 cookie 失效
assert(L.isUnlocked('', '', 'adminpw')); // 没设第二层=不锁

// 访问判定
assert.strictEqual(L.decideAccess({ authed: false, panelSet: true, unlocked: true }), 'login');
assert.strictEqual(L.decideAccess({ authed: true, panelSet: true, unlocked: false }), 'unlock');
assert.strictEqual(L.decideAccess({ authed: true, panelSet: true, unlocked: true }), 'ok');
assert.strictEqual(L.decideAccess({ authed: true, panelSet: false, unlocked: false }), 'ok');

// setup 动作
assert.deepStrictEqual(L.panelPasswordAction(''), { action: 'keep' });
assert.deepStrictEqual(L.panelPasswordAction('  '), { action: 'keep' });
assert.deepStrictEqual(L.panelPasswordAction('clear'), { action: 'clear' });
assert.deepStrictEqual(L.panelPasswordAction('CLEAR'), { action: 'clear' });
assert.deepStrictEqual(L.panelPasswordAction(' my-pass '), { action: 'set', password: 'my-pass' });

// server 接线：第二层只锁面板（首页/电视台/API），分享链接不锁，setup 可设/清
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
assert(src.includes("require('./panel-lock')"), 'server 应引入 panel-lock');
assert(src.includes("app.get('/unlock'") && src.includes("app.post('/unlock'"), '应有解锁页');
assert(src.includes("app.get('/lock'"), '应有手动锁定');
assert(src.includes('name="panelPassword"'), 'setup 应有面板密码框');
assert(src.includes('panelLock:'), 'health 应报 panelLock 状态');
// 分享/下载/播放路由不得挂 requireAuth（分享链接不受第二层影响）
for (const p of ["app.get('/s/:code'", "app.get('/d/:code'", "app.all('/p/:code'"]) {
  const i = src.indexOf(p);
  assert(i >= 0, '缺路由 ' + p);
  assert(!src.slice(i, i + 80).includes('requireAuth'), p + ' 不应要求登录/解锁');
}

console.log('PANEL_LOCK_TEST_PASS');
