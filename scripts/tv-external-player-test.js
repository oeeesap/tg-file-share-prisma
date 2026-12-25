'use strict';
const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync('movie-site/src/tv-page.js', 'utf8');
// 每台卡片有第三方按钮 + 播放区当前台按钮 + 复制兜底
assert.ok(!src.includes('data-ext="'), '频道卡不加每台小按钮（回滚原版式）');
assert.ok(!src.includes('KMP▶'), '无每台 KMP 小按钮挤版式');
assert.ok(src.includes('KMPlayer 打开')&&src.includes('VLC 打开')&&src.includes('复制播放地址'), '影视页式一排按钮');
assert.ok(src.includes('data-extplayer="kmp"')&&src.includes('data-extplayer="vlc"'), '一排按钮自选');
assert.ok(src.includes('复制源地址'), '复制兜底');
// Android 通用 intent 选择器，不绑死单一 App
assert.ok(src.includes("'intent://'"), 'intent 协议');
assert.ok(src.includes('action=android.intent.action.VIEW'), 'VIEW action');
assert.ok(src.includes('application/x-mpegURL'), '通用选择器 m3u8 MIME');
assert.ok(!src.includes("type='+(pkg?'video/*'"), 'm3u8统一mpegURL类型');
assert.ok(src.includes("pkg:'com.kmplayer'"), 'KMP 包名');
assert.ok(src.includes("pkg:'org.videolan.vlc'"), 'VLC 包名');
assert.ok(src.includes("pkg:'com.mxtech.videoplayer.ad'"), 'MX 包名');
assert.ok(src.includes("pkg2:'com.mxtech.videoplayer.pro'"), 'MX pro 兜底');
assert.ok(src.includes('第三方播放器')&&src.includes('data-extplayer'), '第三方播放器一排按钮');
assert.ok(src.includes("localStorage.getItem('tvExtPlayer')"), '选择存 localStorage 默认 KMP');
assert.ok(!src.includes("extChoice()!=='web'"), '点频道不跳外部（平台播放不变，用户2026-12-25纠正）');
assert.ok(src.includes('play(c);'), '点频道恢复网页播放');
assert.ok(!src.includes('value="web"'), '自选只有KMP/VLC/MX/系统');
assert.ok(src.includes('点频道仍在网页里播'), '文案说明平台播放不变');
assert.ok(src.includes('系统浏览器打开'), '内置浏览器拦intent引导系统浏览器');
assert.ok(!src.includes('stage===1'), '不再自动复制兜底');
assert.ok(src.includes('内置浏览器拦了唤醒'), '没跳走提示系统浏览器');
assert.ok(!src.includes('S.browser_fallback_url='), '不带fallback_url防内置浏览器吞唤醒');
assert.ok(src.includes('armExtFallback'), '兜底计时 pagehide/visibility 取消');
// 直连官方源不经主机中转，签名源用当前 c.url
assert.ok(src.includes('extlink')&&src.includes('b.href=extIntentUrl(current'), '真链接intent直接唤醒不走JS跳转');
assert.ok(!src.includes('openExternal(current)'), '不再JS location跳intent被内置浏览器拦');
assert.ok(!src.includes('/api/tv/relay'), '不走本站中继');
// 渲染冒烟：tvPage 能生成含按钮的页面
const { tvPage } = require('../movie-site/src/tv-page.js');
const html = tvPage({ channels: [{ id: 'kbs', name: 'KBS News 24（720p）', url: 'https://example.com/live.m3u8?sig=abc', group: '韩国频道', logo: 'https://example.com/kbs.png' },{ id: 'nologo', name: '浙江卫视高清频道', url: 'https://example.com/zj.m3u8', group: '华语频道', logo: '' }], lines: [] });
assert.ok(html.includes('KMPlayer 打开') && html.includes('VLC 打开'), '页面含一排按钮');
assert.ok(html.includes('sig=abc'), '签名源地址进页面数据');
// 服务端先渲染频道列表：JS 没跑时频道卡+KMP按钮已在 HTML 里
assert.ok(html.includes('id="chSecs"><section class="grpsec open"'), 'SSR 频道分组');
assert.ok(!html.includes('data-ext="kbs"'), 'SSR 频道卡无每台小按钮');
assert.ok(html.includes('<button type="button" class="chcard"'), '频道卡回滚原版 button 结构');
assert.ok(html.includes('KBS News 24（720p）')&&html.includes('data-fav="kbs"'), 'SSR 卡含台名+收藏星');
assert.ok(html.includes('2 个频道'), 'SSR 频道计数');
// SSR 台标（2026-12-25 用户截图台标没了）：真实台标 img + 无台标首字徽章，台名不截断
assert.ok(html.includes('class="chlogo"><img src="https://example.com/kbs.png"'), 'SSR 真实台标 img');
assert.ok(html.includes('chlogo badge')&&html.includes('浙江'), 'SSR 无台标徽章兜底');
assert.ok(html.includes('title="浙江卫视高清频道"'), '台名完整 title');
assert.ok(src.includes('-webkit-line-clamp:2'), '台名两行显示不截断');
assert.ok(html.includes('Cache-Control" content="no-store"'), 'tv 页防缓存 meta');
assert.ok(!html.includes('第三方播放器自选'), '旧下拉版已移除');
assert.ok(src.includes('!PROXY_TOK||!CHANNELS.length'), '令牌/频道空窗立刻同步重试');
// 内联脚本必须语法正确（2026-12-25 正则转义少一层致整段脚本死、线路/同步/播放全停）
const _inline=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
assert.ok(_inline.length>=1,'有内联脚本');
_inline.forEach(code=>new Function(code));
assert.ok(src.includes("typeof EXT_PLAYERS==='undefined'"),'refreshExtButtons 首跑守卫防脚本中断点台无反应');
console.log('TV_EXTERNAL_PLAYER PASS');
