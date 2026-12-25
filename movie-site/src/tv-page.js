'use strict';
/* 新版电视台（影视站本站 /tv，用户 2026-12-19）：
 * 播放器整套移植影视播放页（Video.js + 线路栏国旗/延迟徽章/波浪闪烁 +
 * 播放功能折叠 + HD增强/家庭影音/杜比/增益 + 画面/详情/小锁 + 竖屏折叠后
 * 15 秒隐藏字样、点屏幕立刻回来）。直播走 HLS：hls.js（同旧版 CDN）挂到
 * Video.js 的 tech 上，Safari 无 hls.js 时原生 HLS。频道与代理令牌由
 * server.js 经源站共享密钥只读接口取（或账本兜底），播放走所选线路
 * base + /tv/proxy（带令牌）或直连，逻辑同旧版（preferDirect/失败互切）。
 * 旧版源站 /tv 不动。 */
const { fsCss, fsBarHtml, fsScript } = require('./fullscreen');
const { fxCss, fxBarHtml, fxScript } = require('./effects');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 服务端台标（与前端 logoHtml 同口径）：真实台标优先，失败/没有首字徽章兜底。
// 2026-12-25 用户截图 SSR 列表无台标只剩截断台名，补齐。
function ssrBadgeText(c){
  const n=String(c.name||'?').replace(/^(CGTN|BBC|DW|NHK|CNA|AMC|Sony|Vevo|Stingray|Trace|Qello|Qwest|Hallmark|Reuters|Bloomberg|France|Kartoon|Moonbug|MagellanTV|History|Tennis|FUEL|LiveNOW|NBC|GB|CBC|Scripps|beIN|Runtime|FilmRise|GREAT|Maverick|MyTime|Popcorn|Scares|ScreamIN|Cine|Now|China|Discovering|Close-Up|TV)\b.*/i,'$1');
  const zh=n.match(/[\u4e00-\u9fff]{1,2}/);
  if(zh&&!/^[A-Za-z]/.test(n))return zh[0];
  const words=n.replace(/[^A-Za-z0-9 ]/g,' ').split(/\s+/).filter(Boolean);
  if(words.length===1)return words[0].slice(0,3).toUpperCase();
  return ((words[0]||'?')[0]+(words[1]||'')[0]).toUpperCase();
}
function ssrLogoHtml(c){
  let h=0;const t=String(c.name||'');for(let i=0;i<t.length;i++)h=(h*31+t.charCodeAt(i))%1000;
  const hue=195+(h%95);
  const badge='<span class="chlogo badge" style="background:linear-gradient(140deg,hsl('+hue+',72%,42%),hsl('+((hue+45)%360)+',78%,30%))">'+esc(ssrBadgeText(c))+'</span>';
  if(!c.logo)return badge;
  const dark=/stingray|qello|screamin|6ba705_7aaaf|moviesphere-large|LogoGo/i.test(c.logo);
  return '<span class="chlogo'+(dark?' dark':'')+'"><img src="'+esc(c.logo)+'" alt="" loading="lazy" decoding="async" fetchpriority="low" width="56" height="38" onerror="this.parentNode.outerHTML=this.dataset.badge" data-badge="'+esc(badge)+'"></span>';
}

function tvPage({ brand = '极速影音中心', channels = [], proxyToken = '', lines = [], logo = '', error = '', syncedAt = 0, standby = false }) {
  const data = JSON.stringify({ channels, proxyToken, lines, syncedAt, standby: !!standby }).replace(/</g, '\\u003c');
  // 服务端先渲染频道列表（2026-12-25 备用站截图列表空白）：CDN/JS 没跑完时
  // 频道也先出来，JS 启动后 renderChannels 再接管同结构列表。
  const ssrGroups = [];
  for (const c of channels) { const g = c.group || '未分组'; if (!ssrGroups.includes(g)) ssrGroups.push(g); }
  const ssrList = ssrGroups.map(g => {
    const rows = channels.filter(c => (c.group || '未分组') === g);
    const ssrOpen = ssrGroups.indexOf(g) === 0; // 只首组展开：272卡全展开首绘后又被JS折叠=卡/白闪
    return '<section class="grpsec' + (ssrOpen ? ' open' : '') + '" data-group="' + esc(g) + '">'
      + '<button type="button" class="grphead" aria-expanded="' + (ssrOpen ? 'true' : 'false') + '"><span>' + esc(g) + '</span>'
      + '<span class="cnt">' + rows.length + ' 个频道</span><span class="chev">▾</span></button>'
      + '<div class="grpbody"><div class="chgrid">'
      + rows.map(c => '<button type="button" class="chcard" data-id="' + esc(c.id) + '" title="' + esc(c.name) + '">'
        + ssrLogoHtml(c)
        + '<span class="chtext"><span>' + esc(c.name) + '</span><small>' + esc(c.group || '') + '</small></span>'
        + '<span class="favbtn' + (c.favorite ? ' on' : '') + '" data-fav="' + esc(c.id) + '">' + (c.favorite ? '★' : '☆') + '</span></button>').join('')
      + '</div></div></section>';
  }).join('') || '<div class="empty">没有频道。频道在旧版电视台维护，维护完刷新这里就有。</div>';
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta http-equiv="Cache-Control" content="no-store"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" type="image/webp" href="${logo}"><title>电视直播 · 影视站</title>
<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin><link rel="preconnect" href="https://flagcdn.com" crossorigin><link href="/vendor/video-js.min.css" rel="stylesheet">${lines.map(l => `<link rel="dns-prefetch" href="${esc(l.base)}">`).join('')}
<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#eaf2ff;min-height:100vh;background:radial-gradient(1000px 560px at 85% -10%,rgba(29,78,137,.9),transparent 60%),linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
a{color:#7cc4ff;text-decoration:none}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:14px;padding:calc(10px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) 10px calc(20px + env(safe-area-inset-left));background:rgba(6,18,36,.78);border-bottom:1px solid rgba(140,190,255,.22);backdrop-filter:blur(14px)}
.brand{display:flex;align-items:center;gap:9px;color:#fff;font-size:18px;font-weight:800}
.brand img{width:30px;height:30px;border-radius:8px}
.menu{display:flex;gap:4px;margin:0 auto}.menu a{color:#dbeafe;font-size:15px;padding:8px 14px;border-radius:999px;white-space:nowrap}
.menu a.on{color:#fff;font-weight:800;box-shadow:inset 0 -2px 0 #38bdf8}
.nowplay{display:inline-flex;align-items:center;gap:9px;font-size:13px;color:#dbeafe}
.eq{display:inline-flex;gap:9px;align-items:flex-end;height:18px}
.eq i{width:11px;height:11px;border-radius:50%;background:#64748b}
body.is-playing .eq i{animation:eqbounce 1s ease-in-out infinite;animation-play-state:running!important}
.eq i:nth-child(1){--c:#ef4444}.eq i:nth-child(2){--c:#f97316;animation-delay:.15s!important}
.eq i:nth-child(3){--c:#22c55e;animation-delay:.3s!important}.eq i:nth-child(4){--c:#a855f7;animation-delay:.45s!important}
body.is-playing .eq i{background:var(--c);box-shadow:0 0 12px var(--c),0 0 22px var(--c)}
@keyframes eqbounce{0%,100%{transform:translateY(0) scale(1);opacity:.75}50%{transform:translateY(-6px) scale(1.18);opacity:1}}
.wrap{max-width:1180px;margin:0 auto;padding:16px calc(14px + env(safe-area-inset-right)) calc(48px + env(safe-area-inset-bottom)) calc(14px + env(safe-area-inset-left))}
h1{font-size:24px;margin:14px 2px 4px}.meta{color:#9db8d6;font-size:13.5px;margin:0 2px 14px}
#perr{color:#fda4af;font-size:13.5px;margin:0 2px 10px;min-height:18px}
.vwrap{position:relative;border-radius:16px;overflow:hidden;border:1px solid rgba(140,190,255,.3);box-shadow:0 18px 44px rgba(0,0,0,.45);background:#000;aspect-ratio:16/9;min-height:180px}
.vwrap .video-js{position:absolute;inset:0;width:100%;height:100%;padding-top:0!important}
.video-js .vjs-big-play-button{background:rgba(2,132,199,.85);border-color:rgba(186,230,253,.6);border-radius:999px;width:76px;height:76px;line-height:76px;margin:-38px 0 0 -38px}
.video-js .vjs-control-bar{background:linear-gradient(0deg,rgba(3,10,24,.92),transparent)}
.video-js .vjs-play-progress,.video-js .vjs-volume-level{background:#38bdf8}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:16px 0}
.bar .lab{color:#9db8d6;font-size:13px;margin-right:2px}
.chip{padding:8px 15px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(2,20,45,.42);color:#dbeafe;font-size:14px;cursor:pointer}
.chip.on{background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;font-weight:700;border-color:rgba(186,230,253,.85);box-shadow:0 0 14px rgba(56,189,248,.75),inset 0 1px 0 rgba(255,255,255,.55);animation:chipglow 1.5s ease-in-out infinite}
@keyframes chipglow{0%,100%{filter:brightness(1)}50%{filter:brightness(1.28) saturate(1.25)}}
.chip.bad{opacity:.42;filter:grayscale(1);border-style:dashed;border-color:rgba(148,163,184,.55);box-shadow:none;animation:none}
.chip.bad .latms{color:#fca5a5;font-weight:800}
.chip.probing{opacity:.72;cursor:wait}
#linetoast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%) translateY(14px);z-index:9999;max-width:88vw;padding:11px 18px;border-radius:999px;background:rgba(8,26,56,.96);border:1px solid rgba(125,211,252,.7);color:#eaf2ff;font-size:14px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,.55);opacity:0;pointer-events:none;transition:opacity .25s ease,transform .25s ease;text-align:center}
#linetoast.show{opacity:1;transform:translateX(-50%) translateY(0)}
#lineBar{overflow:hidden!important}
.line-scroll{display:flex;flex-wrap:nowrap;overflow-x:auto;gap:8px;align-items:center;scrollbar-width:none;position:relative;z-index:2;padding:2px}
.line-scroll::-webkit-scrollbar{display:none}
.region-panel{position:relative;overflow:hidden;border:1px solid rgba(125,211,252,.8)!important;border-radius:14px;padding:10px 12px;margin:16px 0;background:linear-gradient(115deg,rgba(2,32,71,.96),rgba(8,74,140,.86) 38%,rgba(14,116,144,.8) 68%,rgba(30,27,120,.92))!important;box-shadow:0 0 0 1px rgba(56,189,248,.45),0 12px 34px rgba(2,132,199,.55),inset 0 1px 0 rgba(186,230,253,.65);animation:regionborder 1.8s ease-in-out infinite;animation-play-state:running!important}
.region-panel::before{content:"";position:absolute;inset:-30% -70%;z-index:0;pointer-events:none;background:repeating-linear-gradient(115deg,transparent 0 9px,rgba(125,211,252,.55) 9px 12px,rgba(255,255,255,.5) 12px 13.5px,rgba(192,132,252,.5) 13.5px 16.5px,transparent 16.5px 28px);mix-blend-mode:screen;will-change:transform,opacity;animation:regionstripes 1.7s linear infinite;animation-play-state:running!important}
.region-panel::after{content:"";position:absolute;inset:-60% -25%;z-index:1;pointer-events:none;background:radial-gradient(45% 65% at 18% 0%,rgba(56,189,248,.85),transparent 70%),radial-gradient(42% 60% at 85% 100%,rgba(192,132,252,.8),transparent 70%);filter:blur(7px);mix-blend-mode:screen;will-change:transform,opacity;animation:regionaurora 1.5s ease-in-out infinite alternate;animation-play-state:running!important}
.region-panel>*{position:relative;z-index:2}
@keyframes regionstripes{0%{transform:translate3d(-54px,0,0);opacity:.45;filter:brightness(.85)}50%{opacity:1;filter:brightness(1.45)}100%{transform:translate3d(54px,0,0);opacity:.45;filter:brightness(.85)}}
@keyframes regionaurora{from{opacity:.3;transform:translate3d(-4%,0,0) scale(1)}to{opacity:1;transform:translate3d(4%,0,0) scale(1.1)}}
@keyframes regionborder{0%,100%{box-shadow:0 0 0 1px rgba(56,189,248,.35),0 10px 28px rgba(2,132,199,.42),inset 0 1px 0 rgba(186,230,253,.5)}50%{box-shadow:0 0 0 1px rgba(125,211,252,.85),0 12px 40px rgba(14,165,233,.75),0 0 24px rgba(139,92,246,.45),inset 0 1px 0 rgba(255,255,255,.8)}}
#lineBar .chip,#linenow{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px}
.chip.hostban{color:#fff;background:#dc2626;border-color:#fca5a5;font-weight:900}.hostban-msg{color:#f87171;font-weight:900}
.flagimg{width:20px;height:14px;object-fit:cover;border-radius:3px;vertical-align:-2px}
.latdot{width:12px;height:12px;border-radius:50%;background:#94a3b8;box-shadow:0 0 10px #94a3b8;display:inline-block;flex:0 0 auto;animation:latpulse 1.2s ease-in-out infinite}
@keyframes latpulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.35);opacity:.65}}
.latms{font-size:13px;font-weight:700;display:inline-block;min-width:52px;text-align:left}
#linenow{padding:8px 13px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(255,255,255,.05);color:#dbeafe;font-size:13.5px}
#latbadge{display:inline-flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;font-size:14px;font-weight:800;color:#fff;background:linear-gradient(92deg,#0a1f44,#123a7a);border:1px solid rgba(125,211,252,.55);box-shadow:0 6px 20px rgba(2,32,71,.55);flex:0 0 auto}
#latbadge .latdot{width:15px;height:15px;background:#00e5ff;border:2px solid #fff;box-shadow:0 0 0 2px #0a1f44,0 0 16px #00e5ff}
#latbadge small{font-weight:600;opacity:.85;font-size:11.5px}
.func-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:16px 0 0}
.func-toggle{display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;border:1px solid rgba(125,211,252,.65);background:linear-gradient(92deg,rgba(2,32,71,.92),rgba(8,74,140,.88));color:#eaf2ff;font-size:15px;font-weight:700;cursor:pointer;box-shadow:0 8px 24px rgba(2,132,199,.35)}
.func-toggle #funcState{font-size:12.5px;font-weight:500;color:#9db8d6}
.func-toggle #funcChevron{display:inline-block;transition:transform .25s ease}
.func-toggle[aria-expanded="true"] #funcChevron{transform:rotate(180deg)}
.func-panel{display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;transition:grid-template-rows .32s ease,opacity .25s ease,visibility 0s linear .32s}
.func-panel.open{grid-template-rows:1fr;opacity:1;visibility:visible;transition:grid-template-rows .32s ease,opacity .25s ease}
.func-inner{min-height:0;overflow:hidden}
.func-inner>.bar:first-child{margin-top:14px}
.tv-tools{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:22px 0 10px}
.tv-tools input[type=search]{flex:2;min-width:150px;padding:10px 14px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(2,12,27,.55);color:#fff;font-size:14px;outline:none}
.tv-tools label{display:flex;gap:6px;align-items:center;font-size:13.5px;color:#dbeafe}
#grpBar{display:flex;gap:8px;overflow-x:auto;padding:2px 2px 10px;scrollbar-width:none}
#grpBar::-webkit-scrollbar{display:none}#grpBar .chip{flex:0 0 auto}
.chgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.chcard{display:flex;flex-direction:column;gap:3px;text-align:left;padding:13px 14px;border-radius:14px;border:1px solid rgba(140,190,255,.28);background:rgba(2,20,45,.5);color:#eaf2ff;cursor:pointer;font-size:15px}
.chcard small{color:#9db8d6;font-size:12px}
.chcard{flex-direction:row;align-items:center;gap:11px}
.chlogo{flex:0 0 auto;width:56px;height:38px;border-radius:10px;display:flex;align-items:center;justify-content:center;overflow:hidden;background:linear-gradient(160deg,#9dbfe6,#6f9ccf 55%,#4f7db4);border:1px solid rgba(160,205,255,.65);box-shadow:0 4px 14px rgba(2,24,60,.5),inset 0 1px 0 rgba(255,255,255,.45)}
.chlogo img{width:100%;height:100%;object-fit:contain;padding:5px 7px;mix-blend-mode:multiply;filter:contrast(1.12) saturate(1.15)}
.chlogo.dark img{mix-blend-mode:normal;filter:none}
.chlogo.dark{background:linear-gradient(160deg,#132c5e,#081a3d);border-color:rgba(125,211,252,.5)}
.chlogo.badge{color:#fff;font-weight:800;font-size:15px;letter-spacing:.04em;text-shadow:0 1px 3px rgba(0,0,0,.45);border-color:rgba(186,230,253,.6);box-shadow:0 4px 14px rgba(2,24,60,.5),inset 0 1px 0 rgba(255,255,255,.35)}
.chtext{display:flex;flex-direction:column;gap:3px;min-width:0}
.chtext{flex:1}.chtext span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal;word-break:break-word;line-height:1.25}
.grpsec{margin:0 0 12px;border:1px solid rgba(140,190,255,.25);border-radius:16px;background:rgba(2,16,36,.45);overflow:hidden}
.grphead{width:100%;display:flex;align-items:center;gap:10px;padding:14px 16px;background:linear-gradient(92deg,rgba(10,31,68,.9),rgba(8,74,140,.55));border:0;color:#fff;font-size:16.5px;font-weight:800;cursor:pointer;text-align:left}
.grphead .cnt{font-size:12.5px;font-weight:600;color:#bcd4ff;background:rgba(56,189,248,.18);border:1px solid rgba(125,211,252,.45);padding:2px 9px;border-radius:999px}
.grphead .chev{margin-left:auto;transition:transform .25s ease;color:#7cc4ff}
.grpsec.open .grphead .chev{transform:rotate(180deg)}
.grphead .nowtag{font-size:12px;font-weight:700;color:#fde68a}
.grpbody{display:none;padding:12px}
.grpsec.open .grpbody{display:block}
.tv-hero{display:flex;align-items:center;gap:14px;margin:18px 2px 4px;padding:16px 18px;border-radius:18px;border:1px solid rgba(125,211,252,.45);background:linear-gradient(115deg,rgba(10,31,68,.95),rgba(8,74,140,.75) 55%,rgba(30,27,120,.8));box-shadow:0 14px 36px rgba(2,32,71,.5)}
.tv-hero .big{font-size:34px}.tv-hero h2{margin:0;font-size:22px;letter-spacing:.04em}
.tv-hero p{margin:3px 0 0;color:#bcd4ff;font-size:13px}
.chcard{position:relative;overflow:hidden}
.chcard::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:linear-gradient(180deg,#38bdf8,#a855f7)}
.chcard.on{border-color:rgba(125,211,252,.9);background:linear-gradient(140deg,rgba(2,64,120,.85),rgba(8,74,140,.6));box-shadow:0 0 16px rgba(56,189,248,.5)}
.empty{padding:28px;text-align:center;color:#9db8d6}
.favbtn{flex:0 0 auto;margin-left:auto;font-size:15px;line-height:1;padding:6px 4px;color:#64748b;cursor:pointer}
.favbtn.on{color:#fbbf24;text-shadow:0 0 10px rgba(251,191,36,.7)}
.extbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 2px 0}
.extbar .chip:disabled{opacity:.45;cursor:not-allowed}
.extbar a.chip{text-decoration:none;display:inline-flex;align-items:center}
.extbar .chip.on{outline:2px solid #4da3ff;outline-offset:1px}
#syncState{color:#7dd3fc;font-size:12.5px;white-space:nowrap}
@media(orientation:landscape) and (max-height:620px){
body{overflow-x:hidden}.topbar{display:none}
.wrap{max-width:none;padding:0 0 calc(36px + env(safe-area-inset-bottom))}
.vwrap{border-radius:0;border-left:0;border-right:0;border-top:0;overflow:visible;position:relative;left:calc(-1*env(safe-area-inset-left,0px));width:calc(100dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));aspect-ratio:auto;height:100vh;height:100dvh}
.vwrap .video-js{width:100%;height:100vh;height:100dvh}
h1,.meta,#perr,.bar,.func-head,.func-panel,.tv-tools,#chSecs{margin-left:calc(14px + env(safe-area-inset-left));margin-right:calc(14px + env(safe-area-inset-right))}
}
html{background:#061426;color-scheme:dark}
body.is-scrolling .region-panel,body.is-scrolling .region-panel::before,body.is-scrolling .region-panel::after,body.is-scrolling .chip.on,body.is-scrolling .latdot{animation-play-state:paused!important}
.chcard{contain:layout paint}
@media(max-width:760px){
 body{background:linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
 .topbar{backdrop-filter:none;background:rgba(6,18,36,.96)}
 .region-panel::after{filter:none}
 .chcard,.chlogo,.grpsec{box-shadow:none}
}
${fsCss}
${fxCss}
@media(max-width:560px){.wrap{padding:8px 0 40px}.vwrap{border-radius:0;border-left:0;border-right:0}h1,.meta,#perr,.bar,.func-head,.func-panel,.tv-tools,#chSecs{margin-left:12px;margin-right:12px}.menu{display:none}.chgrid{grid-template-columns:repeat(auto-fill,minmax(118px,1fr))}}
h1,.meta,.func-head,.func-panel,.topbar{transition:opacity .45s ease}
@media(orientation:portrait){
body.is-playing.allow-hide:not(.show-ui) h1,body.is-playing.allow-hide:not(.show-ui) .meta,body.is-playing.allow-hide:not(.show-ui) .func-head,body.is-playing.allow-hide:not(.show-ui) .func-panel,body.is-playing.allow-hide:not(.show-ui) .topbar{opacity:0;visibility:hidden;pointer-events:none}
}</style></head>
<body>
<header class="topbar"><a class="brand" href="/"><img src="${logo}" alt=""><span>${esc(brand)}</span></a>
<nav class="menu"><a href="/">首页</a><a href="/?cat=movie">电影</a><a href="/?cat=series">剧集</a><a href="/tv" class="on">电视直播</a><a href="/?cat=library">我的片库</a></nav>
<span class="nowplay"><span id="nowplaytxt">正在播放</span><span class="eq"><i></i><i></i><i></i><i></i></span></span>
<a href="/logout" style="margin-left:auto">退出</a></header>
<main class="wrap">
<div class="vwrap fs-fill" id="vwrap"><video id="player" class="video-js vjs-default-skin vjs-big-play-centered" controls playsinline crossorigin="anonymous" preload="auto"></video></div>
<div class="tv-hero"><span class="big">📡</span><div><h2>电视直播</h2><p>华语优先 · 电影频道 · 音乐频道 · 全球 HD</p></div></div>
<h1 id="nowTitle">选一个频道</h1>
<p class="meta" id="nowMeta">选一个频道开始播放 · 直播源官方/授权频道，画质优选高清</p>
<p id="perr">${esc(error)}</p>
<div class="extbar"><span class="lab" style="color:#9db8d6;font-size:13px">第三方播放器</span><a class="chip extlink" data-extplayer="kmp" href="#">KMPlayer 打开</a><a class="chip extlink" data-extplayer="vlc" href="#">VLC 打开</a><a class="chip extlink" data-extplayer="mx" href="#">MX 打开</a><a class="chip extlink" data-extplayer="system" href="#">系统播放器</a><a class="chip extlink" id="extBrowser" href="#">系统浏览器打开</a><button type="button" class="chip" id="extCopy" disabled>复制播放地址</button><span class="lab" style="color:#9db8d6;font-size:13px">点频道仍在网页里播；选好台后点上面按钮用第三方播放器播，直连官方源</span></div>
<div class="func-head">
<button type="button" class="func-toggle" id="funcToggle" aria-expanded="true" aria-controls="funcPanel" title="展开/折叠播放功能：线路、画面、音画">⚙️ 播放功能<span id="funcState">已展开 · 线路/画面/音画</span><span id="funcChevron">▴</span></button>
<span id="latbadge"><span class="latdot"></span><span id="latbadgeTxt">延迟测速中…</span><small>自动监测</small></span>
</div>
<div class="func-panel open" id="funcPanel" aria-hidden="false"><div class="func-inner">
<div class="bar region-panel" id="lineBar" data-wave="v4-fine"><div class="line-scroll" id="lineScroll"><span class="lab">线路</span><span id="linenow">当前线路：测速中…</span></div></div>
<div class="bar"><span class="lab">取流</span>
<button type="button" class="chip on" id="modeProxy">服务器代理</button>
<button type="button" class="chip" id="modeDirect">手机直连</button>
<span class="lab" id="modeHint">服务器代理：经所选线路拉源，解决跨域/防盗链，费服务器流量 · 手机直连：手机直接拉源，省流量，选线路不影响直连 · 失败自动互切一次</span></div>
${fsBarHtml}
${fxBarHtml}
</div></div>
<div class="tv-tools">
<input type="search" id="q" placeholder="搜索频道">
<label><input type="checkbox" id="favOnly"> 只看收藏</label>
<span class="lab" id="chCount" style="color:#9db8d6;font-size:13px">${channels.length} 个频道</span>
<span id="syncState" title="与旧版电视台实时同步：旧版加台/删台/收藏，这里自动更新">同步中…</span>
</div>
<div id="chSecs">${ssrList}</div>
<p class="meta" style="margin-top:18px">频道与旧版电视台实时同步（加台/删台/改名/收藏两边一致，每 60 秒自动对一次）；这里是新版播放器，切台、切线路不刷新页面。</p>
</main>
<script src="/vendor/video.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"></script>
<script>
var TV=${data};
var CHANNELS=TV.channels||[], PROXY_TOK=TV.proxyToken||'', LINES=TV.lines||[];
var MEDIA_INFO={sizeBytes:0,ext:'m3u8',codec:'',fileName:'直播'};
var lineIdx=0; try{var saved=localStorage.getItem('movie-line'); LINES.forEach(function(l,i){if(l.name===saved)lineIdx=i;});}catch(e){}
var player=videojs('player',{controls:true,fluid:false,inactivityTimeout:4000,liveui:true,html5:{nativeControlsForTouch:false}});
try{player.el().querySelector('.vjs-tech').controls=false;}catch(e){}
function tech(){return player.el().querySelector('.vjs-tech');}
player.on('playing',function(){document.body.classList.add('is-playing');});
player.on('pause',function(){document.body.classList.remove('is-playing');});
function escH(t){return String(t==null?'':t).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function $(id){return document.getElementById(id);}
// 取流切换提前绑定（2026-12-25 用户报手机直连选不了）：后段脚本任一出错也不影响点选
var userMode='proxy', modeExplicit=false;
try{var _m0=localStorage.getItem('tv-mode'); if(_m0){userMode=_m0;modeExplicit=true;}}catch(e){}
function setModeUi(){var a=$('modeProxy'),b=$('modeDirect');if(a)a.classList.toggle('on',userMode==='proxy');if(b)b.classList.toggle('on',userMode==='direct');}
function setTvMode(m){userMode=m;modeExplicit=true;try{localStorage.setItem('tv-mode',m);}catch(e){}setModeUi();if(typeof current!=='undefined'&&current&&typeof play==='function')play(current,m);}
if($('modeProxy'))$('modeProxy').onclick=function(){setTvMode('proxy');};
if($('modeDirect'))$('modeDirect').onclick=function(){setTvMode('direct');};
setModeUi();
// ---- 线路栏（同影视播放页：国旗图/国家城市/IP/延迟徽章/波浪闪烁）----
var pingCache={};
function flagHtml(l){return l.cc?'<img class="flagimg" src="https://flagcdn.com/w40/'+l.cc+'.png" alt="">':'<span>🌐</span>';}
function latColor(ms){return ms==null?'#94a3b8':ms<=400?'#22c55e':ms<=800?'#f97316':'#ef4444';}
function lineMs(l){var h=pingCache[l.name];if(!h||Date.now()-h.at>600000)return null;return h.ms;} // 保留上次已知延迟10分钟，一轮测不到不立刻变灰
function lineBad(l){var h=pingCache[l.name];return !!(h&&h.bad&&Date.now()-h.at<120000);}

// 手动点线先探活（用户 2026-12-19）：失效线（如 IDX 掉线）不切过去再跳回、不打断播放；
// 当场置灰标「失效」并提示留在当前线路，2 分钟后自动重新测，恢复后可点（IDX 只标记不唤醒）。
var probingLine='', badRetestTimers={}, manualLockAt=0, lineErrorCount=0;
function showLineToast(msg){
  var t=document.getElementById('linetoast');
  if(!t){t=document.createElement('div');t.id='linetoast';t.setAttribute('role','status');document.body.appendChild(t);}
  t.textContent=msg; t.classList.add('show');
  clearTimeout(showLineToast.timer);
  showLineToast.timer=setTimeout(function(){t.classList.remove('show');},3600);
}
function lineProbeUrl(l){var c=(typeof current!=='undefined'&&current)||CHANNELS[0];
  if(c&&PROXY_TOK)return {url:l.base+'/tv/proxy?u='+encodeURIComponent(c.url)+'&t='+encodeURIComponent(PROXY_TOK),range:false};
  return {url:l.base+'/ping',range:false,ping:true};}
var lineFails={};
function noteLineOk(l,ms){lineFails[l.name]=0;var old=pingCache[l.name];
  pingCache[l.name]={ms:(ms!=null?ms:(old?old.ms:null)),at:Date.now()};renderLineBar();}
function noteLineFail(l){ // 宽容判定（2026-12-19 IDX误判）：一次失败不标失效、不清延迟，连续3次才标
  lineFails[l.name]=(lineFails[l.name]||0)+1;
  if(lineFails[l.name]>=3){markLineBad(l);return;}
  var old=pingCache[l.name];
  if(old&&old.ms!=null)pingCache[l.name]={ms:old.ms,at:Date.now()};
  renderLineBar();}
function phonePingOnce(l,timeoutMs){ // 手机实测延迟：no-cors（IDX等外部线/ping不带CORS头，cors会被浏览器拦下误判）
  return new Promise(function(resolve){
    var t0=performance.now(),done=false;
    var ctl=(typeof AbortController!=='undefined')?new AbortController():null;
    var timer=setTimeout(function(){finish(null);if(ctl)try{ctl.abort();}catch(e){}},timeoutMs||4000);
    function finish(ms){if(done)return;done=true;clearTimeout(timer);resolve(ms);}
    try{var opt={cache:'no-store',mode:'no-cors'};if(ctl)opt.signal=ctl.signal;
      fetch(l.base+'/ping?r='+Date.now(),opt).then(function(){finish(Math.round(performance.now()-t0));})
      .catch(function(){finish(null);});
    }catch(e){finish(null);}
  });}
function phonePing(l,timeoutMs){ // 精准延迟：预热建连（TLS/DNS不计，慢线冷启动给足8秒）后连测2次取较小值
  var warmTimeout=Math.max(timeoutMs||8000,8000);
  return phonePingOnce(l,warmTimeout).then(function(warm){
    if(warm==null)return phonePingOnce(l,warmTimeout).then(function(w2){return w2==null?null:phonePingSamples(l);});
    return phonePingSamples(l);
  });
}
function phonePingSamples(l){
  var samples=[];
  function next(n){
    if(n>=2)return samples.length?Math.min.apply(null,samples):null;
    return phonePingOnce(l,6000).then(function(ms){
      if(ms!=null)samples.push(ms);
      return new Promise(function(res){setTimeout(res,60);}).then(function(){return next(n+1);});
    });
  }
  return next(0);
}
function serverProbe(l,path,timeoutMs){ // 真实路径探活走本站服务端（无CORS问题，能看状态码分辨503网关页）
  return new Promise(function(resolve){
    var t0=performance.now(),done=false;
    var ctl=(typeof AbortController!=='undefined')?new AbortController():null;
    var timer=setTimeout(function(){finish(false);if(ctl)try{ctl.abort();}catch(e){}},timeoutMs||6000);
    function finish(ok){if(done)return;done=true;clearTimeout(timer);
      resolve({ok:ok,ms:ok?Math.round(performance.now()-t0):null});}
    try{var opt={cache:'no-store'};if(ctl)opt.signal=ctl.signal;
      fetch('/api/line-probe?name='+encodeURIComponent(l.name)+'&path='+encodeURIComponent(path),opt)
      .then(function(r){return r.json();}).then(function(j){finish(!!(j&&j.ok));})
      .catch(function(){finish(false);});
    }catch(e){finish(false);}
  });}
function probeLineOnce(l,timeoutMs){
  var p=lineProbeUrl(l);
  return serverProbe(l,p.url.slice(l.base.length),timeoutMs||6000);
}
function probeLineRetry(l){ // 探活失败先重试一次，连续两次失败才算失效
  return probeLineOnce(l,6000).then(function(r){
    if(r.ok)return r;
    return new Promise(function(res){setTimeout(res,800);}).then(function(){return probeLineOnce(l,6000);});
  });}
function markLineBad(l){
  var old=pingCache[l.name];
  pingCache[l.name]={ms:(old?old.ms:null),bad:true,at:Date.now()};
  scheduleBadRetest(l); renderLineBar();
}
function scheduleBadRetest(l){
  if(!l||badRetestTimers[l.name])return;
  badRetestTimers[l.name]=setTimeout(function(){
    delete badRetestTimers[l.name];
    if(document.hidden){scheduleBadRetest(l);return;}
    probeLineRetry(l).then(function(r){
      if(r.ok){noteLineOk(l,null);showLineToast(l.name+'已恢复，可切换');}
      else markLineBad(l);
    });
  },120000);
}
function isHostLine(l){return !l||/本机|华盛顿源站/.test(l.name||'');}
function showHostBan(){var ln=$('linenow');if(ln)ln.innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路</span>';showLineToast('⛔ 禁止主机播放，只接外部线路');}
function manualSwitchLine(i,doSwitch){
  var l=LINES[i]; if(isHostLine(l)){showHostBan();return;} if(i===lineIdx)return;
  // 用户手动选线优先（2026-12-19）：立即切换并锁定，探活只做后台提示，
  // 不阻塞、不跳回、不被自动选线/卡顿自救抢走（真失败多次才自救）。
  manualLine=true; manualLockAt=Date.now(); lastSwitchAt=Date.now();
  stallCount=0; lineErrorCount=0; triedLines={};
  try{localStorage.setItem('movie-line',l.name);localStorage.setItem('movie-line-manual','1');}catch(e){}
  doSwitch(i,l); renderLineBar();
  showLineToast('已切换到 '+l.name);
  probeLineRetry(l).then(function(r){
    if(r.ok){noteLineOk(l,null);return;}
    return phonePing(l,8000).then(function(ms){
      if(ms!=null)noteLineOk(l,ms);
      else showLineToast(l.name+' 探活未通过，已按你的选择保留');
    });
  });
}

function lineLabel(l){return [l.country,l.city].filter(Boolean).join(' · ')+(l.country||l.city?' · ':'')+l.name+(l.ip?' · '+l.ip:'');}
function setLatBadgeStatus(msg){var t=$('latbadgeTxt');if(t)t.textContent=msg;}
var renderTimer=null;
function renderLineBar(){if(renderTimer)return;renderTimer=setTimeout(function(){renderTimer=null;renderLineBarNow();},250);}
function renderLineBarNow(){
  var bar=$('lineScroll'); if(!bar)return;
  var keepScroll=bar.scrollLeft;
  var _oldChips=bar.querySelectorAll('.chip:not(.hostban)');
  LINES.forEach(function(l,i){
    var ms=lineMs(l),col=latColor(ms);
    var b=_oldChips[i]||document.createElement('button');b.className='chip'+(i===lineIdx?' on':'')+(lineBad(l)?' bad':'')+(probingLine===l.name?' probing':'');
    b.setAttribute('aria-pressed',i===lineIdx?'true':'false');
    b.title=lineLabel(l)+(l.note?'（'+l.note+'）':'');
    b.innerHTML=(i===lineIdx?'✓ ':'')+flagHtml(l)+escH(l.name)
      +'<span class="latdot" style="background:'+col+';box-shadow:0 0 8px '+col+'"></span>'
      +'<span class="latms">'+(probingLine===l.name?'探活中…':lineBad(l)?'失效':ms==null?'-- ms':ms+' ms')+'</span>';
    b.onclick=function(){manualSwitchLine(i,function(idx,line){lineIdx=idx;
      try{localStorage.setItem('movie-line',line.name);localStorage.setItem('movie-line-manual','1');}catch(e){}
      renderLineBar(); pingLine(); prewarmLine(bestUntriedLine()); if(current&&curMode==='proxy')play(current,'proxy');});};
    bar.appendChild(b);
  });
  var _ban=bar.querySelector('.chip.hostban')||document.createElement('button');
  _ban.className='chip hostban';_ban.type='button';_ban.textContent='主机播放';
  _ban.onclick=function(){showHostBan();};bar.appendChild(_ban);
  bar.scrollLeft=keepScroll;
  var cur=LINES[lineIdx];
  if(!cur){var _ln=$('linenow');if(_ln)_ln.innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路（无外部线路）</span>';return;}
  var cms=lineMs(cur),ccol=latColor(cms);
  $('linenow').innerHTML='当前线路：'+flagHtml(cur)+escH(lineLabel(cur))
    +' <span class="latdot" style="background:'+ccol+';box-shadow:0 0 8px '+ccol+'"></span> '
    +(cms==null?'测速中…':cms+' ms');
  var lb=$('latbadge');
  if(lb){$('latbadgeTxt').textContent=cur.name+' '+(cms==null?'测速中…':cms+' ms');
    var ld=lb.querySelector('.latdot');if(ld){ld.style.background=ccol;ld.style.boxShadow='0 0 0 2px #0a1f44,0 0 16px '+ccol;}}
}
function pingLine(){
  if(!LINES[lineIdx])return;
  var name=LINES[lineIdx].name,seq=++pingLine.seq,hit=pingCache[name];
  if(hit&&Date.now()-hit.at<15000){renderLineBar();return;}
  setLatBadgeStatus(name+' 测速中…'); // 切线立即显示测速中，不留旧线延迟（徽章竞态修复）
  phonePing(LINES[lineIdx],8000).then(function(ms){
    if(seq!==pingLine.seq)return;
    if(ms!=null)noteLineOk(LINES[lineIdx],ms);else noteLineFail(LINES[lineIdx]);
  });
}
pingLine.seq=0;
renderLineBar(); pingLine();
fetch('/api/line-geo',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
  if(!j||!j.lines)return;
  j.lines.forEach(function(g){LINES.forEach(function(l){if(l.name===g.name){
    if(g.ip)l.ip=g.ip;if(g.cc&&!l.cc)l.cc=g.cc;
    if(g.country&&!l.country)l.country=g.country;if(g.city&&!l.city)l.city=g.city;
    if(g.note&&!l.note)l.note=g.note;}});});
  renderLineBar();
}).catch(function(){});
setInterval(function(){if(!document.hidden)pingLine();},60000); // 主控低频
// ---- 外部线路整体优化（与影视播放页同一套，2026-12-19）----
// 全线路限并发2测速不抢播放带宽；坏线标记失效并自动跳过；没手动选过自动选最快；
// 卡顿自救：重连→切最快未试线→降档（hls 自动码率下限），HD优先不擅自降720除非自救。
var lineScores={},triedLines={},lastSwitchAt=0,manualLine=false;
try{manualLine=localStorage.getItem('movie-line-manual')==='1';}catch(e){}
var pingAllRunning=false;
function pingAll(cb){
  // 限并发3条测（顺序测13条要近1分钟，测完前面的已过期变灰）；手机no-cors测真实延迟，
  // 服务端探/ping状态码分辨502；手机测不到但服务端通=线活着，保留旧延迟不计数失败；
  // 连续3次才标失效（双探针都失败），不清延迟。
  if(pingAllRunning){if(cb)cb(LINES.map(function(l){return {name:l.name,ms:lineMs(l)};}));return;}
  var results=LINES.map(function(l){return {name:l.name,ms:null};}), done=0, next=0;
  if(!LINES.length)return cb&&cb(results);
  pingAllRunning=true;
  function one(){
    if(next>=LINES.length)return;
    var i=next++, l=LINES[i];
    function fin(){ if(++done===LINES.length){pingAllRunning=false;if(cb)cb(results);} else one(); }
    phonePing(l,8000).then(function(ms){
      if(ms==null){
        serverProbe(l,'/ping',9000).then(function(r){
          if(r.ok){results[i].ms=lineMs(l);noteLineOk(l,null);}
          else noteLineFail(l);
          fin();});
        return;
      }
      serverProbe(l,'/ping',9000).then(function(r){
        if(r.ok){results[i].ms=ms;lineScores[i]=ms;noteLineOk(l,ms);fin();return;}
        setTimeout(function(){serverProbe(l,'/ping',9000).then(function(r2){
          if(r2.ok){results[i].ms=ms;lineScores[i]=ms;noteLineOk(l,ms);}
          else noteLineFail(l);
          fin();});},600);
      });
    });
  }
  one();one(); // 限并发2：探针全回源华盛顿，播放优先不抢源站
}
function bestUntriedLine(){
  var cand=[];
  for(var i=0;i<LINES.length;i++){
    if(i===lineIdx||triedLines[i]||lineBad(LINES[i]))continue;
    var ms=lineScores[i];
    if(ms==null)ms=lineMs(LINES[i]);
    cand.push({i:i,ms:(ms==null?9000+((i-lineIdx+LINES.length)%LINES.length):ms)});
  }
  cand.sort(function(a,b){return a.ms-b.ms;});
  return cand.length?cand[0].i:-1;
}
function prewarmLine(i){ // 切线预热：提前建连下一条候选线，切过去少等握手
  if(i<0||!LINES[i])return;
  try{fetch(LINES[i].base+'/ping',{cache:'no-store',mode:'no-cors'}).catch(function(){});}catch(e){}
}
function switchLine(i,msg,force){
  if(i<0||i===lineIdx||i>=LINES.length)return false;
  if(manualLine)return false; // 手动绝对锁定：自动逻辑永不覆盖，只有用户再点才换
  triedLines[lineIdx]=true;lineIdx=i;lastSwitchAt=Date.now();
  try{localStorage.setItem('movie-line',LINES[i].name);}catch(e){}
  renderLineBar();pingLine();
  setLatBadgeStatus(msg+' '+LINES[i].name);
  prewarmLine(bestUntriedLine());
  if(current&&curMode==='proxy')play(current,'proxy');
  return true;
}
var autoPingStarted=false;
function startAutoPing(){
  if(autoPingStarted||LINES.length<2)return;
  autoPingStarted=true;
  pingAll(function(results){
    var best=lineIdx,bestMs=Infinity;
    results.forEach(function(r,i){if(r.ms!==null&&r.ms<bestMs){bestMs=r.ms;best=i;}});
    var cur=results[lineIdx]&&results[lineIdx].ms;
    // 当前线失效或明显更慢、且没手动选过、刚开播/未播才自动切，不中途打断
    if(!manualLine&&best!==lineIdx&&bestMs<800&&(lineBad(LINES[lineIdx])||(cur!==null&&cur>800&&bestMs<cur*0.5))&&(!current||Date.now()-playStartedAt<30000)){
      switchLine(best,'自动选最快线路');
    }else prewarmLine(bestUntriedLine());
  });
}
setTimeout(startAutoPing,2500); // 先播不等测速
setInterval(function(){if(document.hidden)return;pingLine();},60000); // 主控低频
setInterval(function(){if(document.hidden)return;pingAll();},600000); // 主控低频：全线10分钟
// 卡顿自救（同影视页）：waiting 累计，先重连，再切最快未试线，最后降档保流畅
var stallCount=0,lastStallAt=0,playStartedAt=0;
player.on('waiting',function(){
  if(!current||curMode!=='proxy')return;
  var now=Date.now();
  if(now-playStartedAt<8000||now-lastStallAt<5000)return;
  lastStallAt=now;stallCount++;
  if(stallCount===2){
    setLatBadgeStatus('缓冲慢，自动重连线路…');play(current,'proxy');return;
  }
  if(stallCount===4&&now-lastSwitchAt>12000){
    if(switchLine(bestUntriedLine(),'缓冲慢，自动切到'))return;
  }
  if(manualLine&&stallCount>=8){showLineToast('当前线路较慢，已按你的选择锁定不自动切换');stallCount=0;return;}
  if(stallCount>=6&&hls){
    try{hls.nextLevel=Math.max(0,(hls.currentLevel||1)-1);}catch(e){}
    setLatBadgeStatus('网络慢，自动降一档保流畅');stallCount=0;
  }
});
var stallResetTimer=null;
player.on('playing',function(){if(stallResetTimer)return;
  stallResetTimer=setTimeout(function(){stallResetTimer=null;stallCount=0;},20000);});

// ---- 频道列表：分组/搜索/收藏 ----
var curGroup='',current=null,curMode='proxy',hls=null,playSeq=0;
// 排序（用户 2026-12-19）：华语优先，其次电影频道、音乐频道，再全球其他；
// 同台多版本只留 HD（1080/4K/高清优先，绝不擅自降 720）。
function catOf(c){
  var g=c.group||'',n=c.name||'';
  if(/卫视|香港|台湾|华语|中文/.test(g)||/卫视|大爱|好消息|CGTN/.test(n))return '华语频道';
  if(/电影|movie/i.test(g+n))return '电影频道';
  if(/音乐|music|vevo|stingray|trace|qello/i.test(g+n))return '音乐频道';
  return g||'未分组';
}
function hdScore(c){
  var t=(c.name+' '+c.url).toLowerCase();
  if(/4k|2160/.test(t))return 4;
  if(/1080|高清|hd/.test(t))return 3;
  if(/720/.test(t))return 1;
  return 2;
}
function normalizeChannels(list){
  var byBase={};
  (list||[]).forEach(function(c){
    var base=c.name.replace(/\s*[（(][^）)]*[）)]\s*/g,'').replace(/高清|hd|1080p|720p|4k/gi,'').trim().toLowerCase();
    if(!byBase[base]||hdScore(c)>hdScore(byBase[base]))byBase[base]=c;
  });
  var out=Object.keys(byBase).map(function(k){return byBase[k];});
  var order={'华语频道':0,'日本频道':1,'韩国频道':2,'电影频道':3,'音乐频道':4};
  out.sort(function(a,b){
    var oa=order[catOf(a)],ob=order[catOf(b)];
    oa=oa==null?5:oa;ob=ob==null?5:ob;
    if(oa!==ob)return oa-ob;
    if(!!b.favorite!==!!a.favorite)return b.favorite?1:-1;
    if(hdScore(b)!==hdScore(a))return hdScore(b)-hdScore(a);
    return a.name.localeCompare(b.name,'zh');
  });
  return out;
}
CHANNELS=normalizeChannels(CHANNELS);
var groups=[]; function recomputeGroups(){groups=[];CHANNELS.forEach(function(c){var g=catOf(c);if(groups.indexOf(g)<0)groups.push(g);});}
recomputeGroups();
// 台标：频道自带 logo 优先（真实台标），加载失败/没有则首字徽章兜底，绝不破图。
function badgeText(c){
  var n=(c.name||'?').replace(/^(CGTN|BBC|DW|NHK|CNA|AMC|Sony|Vevo|Stingray|Trace|Qello|Qwest|Hallmark|Reuters|Bloomberg|France|Kartoon|Moonbug|MagellanTV|History|Tennis|FUEL|LiveNOW|NBC|GB|CBC|Scripps|beIN|Runtime|FilmRise|GREAT|Maverick|MyTime|Popcorn|Scares|ScreamIN|Cine|Now|China|Discovering|Close-Up|TV)\b.*/i,'$1');
  var zh=n.match(/[\u4e00-\u9fff]{1,2}/);
  if(zh&&!/^[A-Za-z]/.test(n))return zh[0];
  var words=n.replace(/[^A-Za-z0-9 ]/g,' ').split(/\s+/).filter(Boolean);
  if(words.length===1)return words[0].slice(0,3).toUpperCase();
  return (words[0][0]+words[1][0]).toUpperCase();
}
function badgeHue(c){var h=0,t=c.name||'';for(var i=0;i<t.length;i++)h=(h*31+t.charCodeAt(i))%1000;return 195+(h%95);}
function logoHtml(c){
  var hue=badgeHue(c);
  var badge='<span class="chlogo badge" style="background:linear-gradient(140deg,hsl('+hue+',72%,42%),hsl('+((hue+45)%360)+',78%,30%))">'+escH(badgeText(c))+'</span>';
  if(!c.logo)return badge;
  var dark=/stingray|qello|screamin|6ba705_7aaaf|moviesphere-large|LogoGo/i.test(c.logo);
  return '<span class="chlogo'+(dark?' dark':'')+'"><img src="'+escH(c.logo)+'" alt="" loading="lazy" '
    +'onerror="this.parentNode.outerHTML=this.dataset.badge" data-badge="'+escH(badge)+'"></span>';
}
// 折叠式分组列表：点标题展开/收起，记住展开状态；默认展开华语组
// （或上次播放频道所在组）。正在播放四圆点全页只在顶栏一处，这里只高亮卡片+标题标注。
var openGroups=null;
try{openGroups=JSON.parse(localStorage.getItem('tv-open-groups')||'null');}catch(e){}
if(!Array.isArray(openGroups)){
  openGroups=[groups.indexOf('华语频道')>=0?'华语频道':groups[0]].filter(Boolean);
  try{var lastId=localStorage.getItem('tv-last-channel');
    var lastCh=CHANNELS.find(function(c){return c.id===lastId;});
    if(lastCh&&openGroups.indexOf(catOf(lastCh))<0)openGroups.push(catOf(lastCh));}catch(e){}
}
function saveOpen(){try{localStorage.setItem('tv-open-groups',JSON.stringify(openGroups));}catch(e){}}
function renderChannels(){
  var q=$('q').value.trim().toLowerCase(),fav=$('favOnly').checked;
  var searching=!!q||fav;
  var total=0,html='';
  groups.forEach(function(g){
    var rows=CHANNELS.filter(function(c){
      return catOf(c)===g&&(!q||c.name.toLowerCase().indexOf(q)>=0)&&(!fav||c.favorite);});
    if(!rows.length)return;
    total+=rows.length;
    var open=searching||openGroups.indexOf(g)>=0;
    var hasCurrent=current&&catOf(current)===g;
    html+='<section class="grpsec'+(open?' open':'')+'" data-group="'+escH(g)+'">'
      +'<button type="button" class="grphead" aria-expanded="'+(open?'true':'false')+'">'
      +'<span>'+escH(g)+'</span><span class="cnt">'+rows.length+' 个频道</span>'
      +(hasCurrent?'<span class="nowtag">▶ 正在播放 '+escH(current.name)+'</span>':'')
      +'<span class="chev">▾</span></button>'
      +'<div class="grpbody"><div class="chgrid">'
      +(open?rows.map(function(c){
        return '<button type="button" class="chcard'+(current&&current.id===c.id?' on':'')+'" data-id="'+escH(c.id)+'" title="'+escH(c.name)+'">'
          +logoHtml(c)
          +'<span class="chtext"><span>'+escH(c.name)+'</span><small>'+escH(c.group)+(hdScore(c)>=3?' · HD':'')+'</small></span>'
          +'<span class="favbtn'+(c.favorite?' on':'')+'" data-fav="'+escH(c.id)+'" title="收藏（与旧版电视台同步）">'+(c.favorite?'★':'☆')+'</span></button>';
      }).join(''):'')
      +'</div></div></section>';
  });
  $('chCount').textContent=total+' 个频道';
  $('chSecs').innerHTML=html||'<div class="empty">没有频道。频道在旧版电视台维护，维护完刷新这里就有。</div>';
  $('chSecs').querySelectorAll('.grphead').forEach(function(el){
    el.onclick=function(){
      var g=el.parentNode.dataset.group,i=openGroups.indexOf(g);
      if(i>=0)openGroups.splice(i,1);else openGroups.push(g);
      saveOpen();renderChannels();
    };
  });
  if(typeof refreshExtButtons==='function')refreshExtButtons();
  $('chSecs').querySelectorAll('.chcard').forEach(function(el){
    el.onclick=function(ev){
      var favEl=ev.target.closest('[data-fav]');
      var c=CHANNELS.find(function(x){return String(x.id)===String(el.dataset.id);});
      if(!c)return;
      if(favEl){ev.stopPropagation();toggleFav(c);return;}
      play(c);
    };
  });
}
var qTimer=null;$('q').addEventListener('input',function(){clearTimeout(qTimer);qTimer=setTimeout(renderChannels,140);});
$('favOnly').addEventListener('change',renderChannels);
renderChannels();
// 下滑性能（2026-12-25 用户报卡/白屏）：滚动时暂停重动画（波浪/辉光/延迟点），停下恢复
(function(){var st=null,ticking=false;
 addEventListener('scroll',function(){
  if(!ticking){ticking=true;requestAnimationFrame(function(){ticking=false;document.body.classList.add('is-scrolling');});}
  clearTimeout(st);st=setTimeout(function(){document.body.classList.remove('is-scrolling');},160);
 },{passive:true});})();
// ---- 第三方播放器（用户 2026-12-25 回滚定版）：只播放区一排按钮，抓当前台源地址；
// 频道卡原样不加小按钮。Android intent
// 直连官方 m3u8 源（签名源用同步到的当前有效地址），不经影视站主机中转；
// 非安卓/无播放器时复制源地址兜底。
var EXT_PLAYERS={kmp:{label:'KMP',name:'KMPlayer',pkg:'com.kmplayer'},vlc:{label:'VLC',name:'VLC',pkg:'org.videolan.vlc'},mx:{label:'MX',name:'MX Player',pkg:'com.mxtech.videoplayer.ad',pkg2:'com.mxtech.videoplayer.pro'},system:{label:'外▶',name:'系统播放器',pkg:''}};
function extChoice(){try{var v=localStorage.getItem('tvExtPlayer');return EXT_PLAYERS[v]?v:'kmp';}catch(e){return 'kmp';}}
function extPlayer(){return EXT_PLAYERS[extChoice()];}
function refreshExtButtons(){
  if(typeof EXT_PLAYERS==='undefined'||!EXT_PLAYERS)return; // renderChannels 首跑在 EXT_PLAYERS 赋值前，函数声明提升会先被调用，抛错会中断整段脚本致点台无反应（2026-12-25）
  document.querySelectorAll('[data-extplayer]').forEach(function(b){var on=b.dataset.extplayer===extChoice();b.classList.toggle('on',on);b.setAttribute('aria-pressed',on?'true':'false');
    // 真链接 intent（2026-12-25）：Telegram 内置浏览器拦 JS location 跳 intent 只剩复制兜底；
    // 预先把 intent 写进 href，用户点 <a> 直接唤醒播放器，复制只作失败兜底
    var pp=EXT_PLAYERS[b.dataset.extplayer];
    b.href=(current&&pp&&/android/i.test(navigator.userAgent))?extIntentUrl(current,pp.pkg):'#';});
  var bb=$('extBrowser'); if(bb&&/android/i.test(navigator.userAgent))bb.href='intent://'+location.host+location.pathname+location.search+'#Intent;scheme='+location.protocol.replace(':','')+';action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;package=com.android.chrome;end';
}
function extIntentUrl(c,pkg){
  var u=String(c.url||'');
  var m=u.match(/^(https?):\\/\\/(.+)$/i);
  if(!m)return u;
  var rest=m[2].replace(/;/g,'%3B').replace(/#/g,'%23').replace(/ /g,'%20');
  return 'intent://'+rest+'#Intent;scheme='+m[1].toLowerCase()
    +';action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;type=application/x-mpegURL'
    +(pkg?';package='+pkg:'')
    +';S.title='+encodeURIComponent(c.name||'电视直播')+';end'; // 不带 browser_fallback_url：Telegram内置浏览器会把 fallback 当页内跳转重载本页，唤醒被吞只剩复制（2026-12-25实测）
}
function copySource(c){
  var u=String(c.url||'');
  function done(){showLineToast('已复制「'+c.name+'」源地址，粘贴到播放器即可');}
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(u).then(done).catch(function(){copyFallback(u);done();});
  }else{copyFallback(u);done();}
}
function copyFallback(text){
  var ta=document.createElement('textarea');ta.value=text;
  ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);
  ta.select();try{document.execCommand('copy');}catch(e){}ta.remove();
}
var extLeft=false;
addEventListener('pagehide',function(){extLeft=true;});
document.addEventListener('visibilitychange',function(){if(document.hidden)extLeft=true;});
function armExtFallback(c){
  extLeft=false;
  setTimeout(function(){
    if(extLeft||document.hidden)return;
    // Telegram等内置浏览器拦 intent://，JS再跳也一样拦；不自动复制（用户2026-12-25：只显示复制没关联），
    // 引导用系统浏览器打开本页，在系统浏览器里点播放器即可直接唤醒
    showLineToast('内置浏览器拦了唤醒：点「系统浏览器打开」，在浏览器里再点播放器');
    var bb=$('extBrowser'); if(bb){bb.classList.add('on');}
  },2500);
}
function openExternal(c){
  if(!c||!c.url)return;
  current=c;
  var cb=$('extCopy'); if(cb)cb.disabled=false;
  if(/android/i.test(navigator.userAgent)){
    showLineToast('正在打开 '+extPlayer().name+'：'+c.name);
    armExtFallback(c);
    window.location.href=extIntentUrl(c,extPlayer().pkg);
  }else{
    copySource(c);
  }
}
document.querySelectorAll('[data-extplayer]').forEach(function(b){b.onclick=function(ev){try{localStorage.setItem('tvExtPlayer',b.dataset.extplayer);}catch(e){}
  if(!current){ev.preventDefault();refreshExtButtons();showLineToast('已选 '+extPlayer().name+'，先点一个频道在网页里播，再点这个按钮切过去');return;}
  if(/android/i.test(navigator.userAgent)){refreshExtButtons();b.href=extIntentUrl(current,EXT_PLAYERS[b.dataset.extplayer].pkg);showLineToast('正在打开 '+EXT_PLAYERS[b.dataset.extplayer].name+'：'+current.name);armExtFallback(current);return;} // 不 preventDefault，真链接直接唤醒
  ev.preventDefault();copySource(current);};});
$('extCopy').onclick=function(){if(current)copySource(current);};
refreshExtButtons();
// ---- 实时同步（用户 2026-12-19：电视台必须实时同步）----
// 打开页面服务端已实时拉最新；开着时每 60 秒后台对一次，有变化才更新列表，
// 不打断播放、不动搜索词/折叠状态/滚动位置；收藏写回源站与旧版一致。
function syncSig(list){return JSON.stringify((list||[]).map(function(c){
  return [c.id,c.name,c.url,c.group,c.logo||'',!!c.favorite];}));}
var lastSig=syncSig(CHANNELS), syncBusy=false;
function setSync(txt){var el=$('syncState');if(el)el.textContent=txt;}
function syncTime(ts){var d=new Date(ts||Date.now());
  function p2(n){return (n<10?'0':'')+n;}
  return p2(d.getHours())+':'+p2(d.getMinutes())+':'+p2(d.getSeconds());}
setSync(TV.syncedAt?'已同步 '+syncTime(TV.syncedAt):'同步中…');
function syncNow(){
  if(syncBusy||document.hidden)return;
  syncBusy=true;
  fetch('/api/tv/channels',{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
    syncBusy=false;
    if(!j||!Array.isArray(j.channels))throw new Error('bad');
    if(j.proxyToken)PROXY_TOK=j.proxyToken;
    var next=normalizeChannels(j.channels),sig=syncSig(next);
    if(sig===lastSig){setSync('已同步 '+syncTime(j.syncedAt));return;}
    lastSig=sig;
    var y=window.scrollY;
    CHANNELS=next;recomputeGroups();
    if(current&&!CHANNELS.find(function(c){return c.id===current.id;})){
      $('perr').textContent='⚠️ 正在播放的「'+current.name+'」已在旧版电视台被删除，当前播放不中断，换台后列表以最新为准。';
    }else if(current){
      current=CHANNELS.find(function(c){return c.id===current.id;})||current;
    }
    renderChannels();
    window.scrollTo(0,y);
    setSync('已同步 '+syncTime(j.syncedAt));
  }).catch(function(){syncBusy=false;setSync('同步失败，60 秒后重试');});
}
setInterval(syncNow,120000); // 主控低频：收藏同步2分钟
document.addEventListener('visibilitychange',function(){if(!document.hidden)syncNow();});
if(!TV.syncedAt||!PROXY_TOK||!CHANNELS.length)syncNow(); // 令牌/频道空窗立刻重试，不等2分钟
function toggleFav(c){
  var want=!c.favorite;
  c.favorite=want;lastSig=syncSig(CHANNELS);renderChannels();
  setSync('收藏同步中…');
  fetch('/api/tv/favorite',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:c.id,favorite:want})})
    .then(function(r){return r.json();}).then(function(j){
      if(!j||!j.ok)throw new Error((j&&j.error)||'fail');
      c.favorite=!!j.favorite;lastSig=syncSig(CHANNELS);renderChannels();
      setSync('已同步 '+syncTime());
    }).catch(function(e){
      c.favorite=!want;lastSig=syncSig(CHANNELS);renderChannels();
      setSync('收藏同步失败，已还原');
      $('perr').textContent='⚠️ 收藏没同步上：'+e.message;
    });
}
// ---- 取流方式（同旧版：preferDirect 默认直连，其余代理；失败自动互切一次）----
setModeUi();
var preferDirect=function(c){return /myalicdn\\.com|myqcloud\\.com|hebtv\\.com/i.test(c.url);};
function proxySrc(u){
  var base=LINES[lineIdx]?LINES[lineIdx].base:'';
  return base+'/tv/proxy?u='+encodeURIComponent(u)
    +(PROXY_TOK?'&t='+encodeURIComponent(PROXY_TOK):'')
    +'&via='+encodeURIComponent(LINES[lineIdx]?LINES[lineIdx].name:'tv');
}
// 电视台禁本机（用户 2026-12-24）：绝不走本站中继/主机拉流，只浏览器直拉外部线路代理或手机直连
function refreshProxyToken(){
  return fetch('/api/tv/channels?force=1',{cache:'no-store'}).then(function(r){return r.json();})
    .then(function(j){if(j&&j.proxyToken)PROXY_TOK=j.proxyToken;return !!PROXY_TOK;})
    .catch(function(){return false;});
}
function play(c,mode,tried,useRelay){
  current=c;var seq=++playSeq;playStartedAt=Date.now();
  if(!mode)mode=modeExplicit?userMode:(preferDirect(c)?'direct':userMode);
  if(mode==='proxy'&&!(LINES[lineIdx]&&LINES[lineIdx].base)){showHostBan();mode='direct';} // 无外部线绝不落回主机代理
  curMode=mode;tried=tried||[];
  // 令牌没拿到时外部线路代理必 401：先刷新令牌再播，不白拉（2026-12-19 IDX 拉不到流）
  if(mode==='proxy'&&!PROXY_TOK&&tried.indexOf('tok')<0){
    $('perr').textContent='正在刷新代理令牌…';
    refreshProxyToken().then(function(){if(seq===playSeq)play(c,'proxy',tried.concat(['tok']),useRelay);});
    return;
  }
  $('perr').textContent='';
  $('nowTitle').textContent='📡 '+c.name;
  $('nowMeta').textContent=c.group+' · 电视直播 · '+(mode==='direct'?'手机直连':((LINES[lineIdx]?LINES[lineIdx].name:'')+'线路代理'))+' · 加载中…';
  $('nowplaytxt').textContent='正在播放 · '+c.name;
  var _cb=$('extCopy');if(_cb)_cb.disabled=false;
  if(openGroups.indexOf(catOf(c))<0){openGroups.push(catOf(c));saveOpen();}
  renderChannels();
  var src=mode==='proxy'?proxySrc(c.url):c.url; // 主站/备用站都不中继，直播直走外部线路
  var v=tech();
  if(hls){try{hls.destroy();}catch(e){}hls=null;}
  v.muted=true; // 先静音起播绕自动播放限制，出画面恢复声音（同旧版）
  var started=false;
  var onPlaying=function(){started=true;if(seq!==playSeq)return;
    $('nowMeta').textContent=c.group+' · 电视直播 · '+(mode==='direct'?'手机直连':((LINES[lineIdx]?LINES[lineIdx].name:'')+'线路代理'));
    setTimeout(function(){if(seq!==playSeq)return;v.muted=false;
      if(v.paused){v.muted=true;v.play().catch(function(){});
        $('perr').textContent='🔇 已静音播放，点画面开声音';}},400);};
  v.addEventListener('playing',onPlaying,{once:true});
  var fallback=function(why){
    if(seq!==playSeq||started)return;
    // 照旧版逻辑：代理失败自动互切直连一次（手动锁的是线路，不锁取流方式）；
    // 代理先走同源中继（服务端经所选线路拉，绕CORS），中继失败再试浏览器直拉线路代理，
    // 令牌问题先刷新令牌同线重试。直连失败同样自动改代理。两种都保住。
    if(mode==='proxy'&&tried.indexOf('tok2')<0){
      refreshProxyToken().then(function(){if(seq===playSeq)play(c,'proxy',tried.concat(['tok2']),useRelay);});
      return;
    }
    var other=mode==='proxy'?'direct':'proxy';
    if(tried.indexOf(other)<0){
      $('perr').textContent='⚠️ '+(mode==='proxy'?'服务器代理拉不到这个源（可能地区限制），自动改直连…':'直连拉不到，自动改服务器代理…');
      play(c,other,tried.concat([mode]));
    }else{
      $('perr').textContent='❌ 播放失败：'+why+'。直连和代理都试过了，源可能已失效或地区限制，换个频道试试。';
    }
  };
  setTimeout(function(){if(seq===playSeq&&!started&&v.readyState<2)fallback('长时间不出画面');},10000);
  v.onerror=function(){fallback('浏览器解不了这个源（格式不支持或源失效）');};
  if(window.Hls&&Hls.isSupported()){
    hls=new Hls({maxBufferLength:60,maxMaxBufferLength:120,backBufferLength:30,
      maxBufferSize:60*1000*1000,startFragPrefetch:true,capLevelToPlayerSize:true,
      abrEwmaDefaultEstimate:1500000,liveSyncDurationCount:4,liveMaxLatencyDurationCount:10,
      manifestLoadingTimeOut:10000,levelLoadingTimeOut:10000,fragLoadingTimeOut:15000,
      manifestLoadingMaxRetry:1,levelLoadingMaxRetry:1,fragLoadingMaxRetry:3});
    hls.loadSource(src);hls.attachMedia(v);
    hls.on(Hls.Events.MANIFEST_PARSED,function(){v.play().catch(function(){$('perr').textContent='▶ 已加载，点画面播放';});});
    hls.on(Hls.Events.ERROR,function(e,d){
      if(!d.fatal)return;
      if(d.type===Hls.ErrorTypes.NETWORK_ERROR)fallback('拉不到直播流（'+(d.details||'网络错误')
        +(d.response&&d.response.code?' HTTP '+d.response.code:'')+'）');
      else if(d.type===Hls.ErrorTypes.MEDIA_ERROR)hls.recoverMediaError();
      else fallback('直播源格式不支持（'+(d.details||'')+'）');
    });
  }else if(v.canPlayType('application/vnd.apple.mpegurl')){
    v.src=src;v.play().catch(function(){});
  }else{
    $('perr').textContent='❌ 这个浏览器不支持 HLS 直播，换 Chrome/Safari 试试。';
  }
  try{localStorage.setItem('tv-last-channel',c.id);}catch(e){}
}
try{ ${fsScript} }catch(e){ if(window.console)console.error('fullscreen extras failed',e); }
try{ ${fxScript} }catch(e){ if(window.console)console.error('effects extras failed',e); }
// ---- 播放功能折叠+竖屏隐藏（同影视播放页最终规则）----
var funcToggle=$('funcToggle'),funcPanel=$('funcPanel'),funcState=$('funcState'),
    funcHideTimer=null,funcHasPlayed=false;
function funcOpen(){return funcPanel.classList.contains('open');}
function setFunc(open,manual){
  funcPanel.classList.toggle('open',open);
  funcPanel.setAttribute('aria-hidden',open?'false':'true');
  funcToggle.setAttribute('aria-expanded',open?'true':'false');
  funcState.textContent=open?'已展开 · 播放时自动隐藏':'已折叠 · 线路/画面/音画';
  if(manual){try{localStorage.setItem('movie-func-open',open?'1':'0');}catch(e){}}
}
function cancelFuncHide(){if(funcHideTimer){clearTimeout(funcHideTimer);funcHideTimer=null;}}
function scheduleFuncHide(delay){
  cancelFuncHide();
  if(!document.body.classList.contains('allow-hide'))return;
  if(player.paused()||player.ended())return;
  funcHideTimer=setTimeout(function(){
    funcHideTimer=null;
    if(player.paused()||player.ended())return;
    if(funcPanel.contains(document.activeElement)&&document.activeElement.tagName==='INPUT'){scheduleFuncHide(8000);return;}
    setFunc(false,false);
  },delay||2500);
}
funcToggle.addEventListener('click',function(){
  var open=!funcOpen();setFunc(open,true);
  document.body.classList.toggle('allow-hide',!open);
  if(!open)showUi();else document.body.classList.add('show-ui');
  if(open)scheduleFuncHide(8000);else cancelFuncHide();
});
try{if(localStorage.getItem('movie-func-open')==='1')setFunc(true,false);}catch(e){}
player.on('playing',function(){funcHasPlayed=true;scheduleFuncHide(2500);});
player.on('pause',function(){cancelFuncHide();if(funcHasPlayed)setFunc(true,false);});
var showUiTimer=null;
function showUi(){
  document.body.classList.add('show-ui');
  try{player.userActive(true);}catch(e){}
  if(showUiTimer)clearTimeout(showUiTimer);
  showUiTimer=setTimeout(function(){showUiTimer=null;
    if(!player.paused()&&!player.ended())document.body.classList.remove('show-ui');},15000);
}
$('vwrap').addEventListener('pointerdown',function(){
  showUi();setFunc(true,false);scheduleFuncHide(15000);
},{passive:true});
['pointerdown','focusin','input'].forEach(function(ev){
  funcPanel.addEventListener(ev,showUi,{passive:true});
  funcPanel.addEventListener(ev,function(){scheduleFuncHide(8000);},{passive:true});
});
</script></body></html>`;
}
module.exports = { tvPage };
