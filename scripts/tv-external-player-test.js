'use strict';
const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync('movie-site/src/tv-page.js', 'utf8');
// 每台卡片有第三方按钮 + 播放区当前台按钮 + 复制兜底
assert.ok(src.includes('data-ext="'), '频道卡第三方按钮');
assert.ok(src.includes('第三方▶'), '卡片按钮文案');
assert.ok(src.includes('id="extPlay"') && src.includes('id="extCopy"'), '播放区按钮');
assert.ok(src.includes('复制源地址'), '复制兜底');
// Android 通用 intent 选择器，不绑死单一 App
assert.ok(src.includes("'intent://'"), 'intent 协议');
assert.ok(src.includes('action=android.intent.action.VIEW'), 'VIEW action');
assert.ok(src.includes('type=application/x-mpegURL'), 'm3u8 MIME');
assert.ok(!/package=/.test(src.split('extIntentUrl')[1].split('}')[0]), '不绑死单一播放器包名');
// 直连官方源不经主机中转，签名源用当前 c.url
assert.ok(src.includes('openExternal(c)'), '卡片点击打开外部播放器');
assert.ok(!src.includes('/api/tv/relay'), '不走本站中继');
// 渲染冒烟：tvPage 能生成含按钮的页面
const { tvPage } = require('../movie-site/src/tv-page.js');
const html = tvPage({ channels: [{ id: 'kbs', name: 'KBS News 24（720p）', url: 'https://example.com/live.m3u8?sig=abc', group: '韩国频道' }], lines: [] });
assert.ok(html.includes('extPlay') && html.includes('第三方播放器'), '页面含第三方播放器入口');
assert.ok(html.includes('sig=abc'), '签名源地址进页面数据');
console.log('TV_EXTERNAL_PLAYER PASS');
