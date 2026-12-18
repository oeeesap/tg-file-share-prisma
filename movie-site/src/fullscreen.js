// 全横屏整套移植自源站分享页 src/cinema.js（2026-12-18 用户要求整套搬过来试）：
// 原屏/填满/宽屏/填充/手动五档、挖孔超扫描、📊详细统计、左上角小锁。
// 🤲自定义档已按用户要求剔除（2026-12-18 21:41，减负提速）。
// 与旧影视站实现的关键区别（黑边根因）：源站全屏的是容器 .vwrap、原生 video 直接
// 向左外扩进摄像头区；旧影视站全屏的是 Video.js 播放器元素，外扩的 tech 被全屏
// 元素边界裁掉，左边黑边永远拉不进去。现改为全屏 .vwrap（同源站），Video.js 只做
// 播放内核，画面模式/浮层/小锁/详细全按源站结构，另按用户要求新增「填充」档
// （object-fit:fill 强制拉伸 + 大幅左外扩，与各档对比哪档黑边消失）。
// 卡顿优化（2026-12-18 21:40 用户确认原生宽屏满屏无黑边但感觉卡）：
// 宽屏只用 object-fit 不叠 transform；原生全屏时停超扫描/统计/动画/毛玻璃，
// 画面元素不带 will-change（仅手动手势进行中临时加），详细统计降频到 2 秒。
const fsCss = `
/* 全屏容器清掉负边距/内边距强制贴满视口四边（同源站），overflow visible 不裁外扩画面 */
.vwrap:fullscreen,.vwrap:-webkit-full-screen{background:#000;position:fixed;inset:0;margin:0!important;padding:0!important;border:none;border-radius:0;width:100vw;width:100dvw;height:100vh;height:100dvh;max-width:none;max-height:none;overflow:visible!important;contain:layout;box-shadow:none!important}
.vwrap:fullscreen .video-js,.vwrap:-webkit-full-screen .video-js{position:absolute;inset:0;width:100dvw!important;height:100dvh!important;overflow:visible!important;background:#000}
.vwrap:fullscreen .vjs-tech,.vwrap:-webkit-full-screen .vjs-tech{position:absolute;left:0;top:0;width:100%;height:100%;max-width:none;max-height:none!important;margin:0;padding:0;border:none;border-radius:0;object-fit:contain;background:#000}
/* 填满：cover 铺满四边裁切不变形 + 挖孔超扫描向四边外扩安全区贴物理边缘 */
.vwrap.fs-fill:fullscreen .vjs-tech,.vwrap.fs-fill:-webkit-full-screen .vjs-tech{left:calc(-1*env(safe-area-inset-left,0px));top:calc(-1*env(safe-area-inset-top,0px));width:calc(100dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));height:calc(100dvh + env(safe-area-inset-top,0px) + env(safe-area-inset-bottom,0px));object-fit:cover}
/* 宽屏（详情+小锁容器档）：向左外扩 20dvw+超扫描硬贴摄像头侧（2026-12-18 22:26
   黑边回归后由 8dvw 加大到与填充档同级），右边同步加宽保持贴边，拉伸铺满 */
.vwrap.fs-wide:fullscreen .vjs-tech,.vwrap.fs-wide:-webkit-full-screen .vjs-tech{left:calc(-20dvw - env(safe-area-inset-left,0px));top:calc(-1*env(safe-area-inset-top,0px));width:calc(120dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));height:calc(100dvh + env(safe-area-inset-top,0px) + env(safe-area-inset-bottom,0px));object-fit:fill}
/* 填充（用户新增对比档）：强制拉伸填满整屏含摄像头区，左外扩 20dvw 最狠 */
.vwrap.fs-stretch:fullscreen .vjs-tech,.vwrap.fs-stretch:-webkit-full-screen .vjs-tech{left:calc(-20dvw - env(safe-area-inset-left,0px));top:calc(-1*env(safe-area-inset-top,0px));width:calc(120dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));height:calc(100dvh + env(safe-area-inset-top,0px) + env(safe-area-inset-bottom,0px));object-fit:fill}
.vwrap.fs-manual:fullscreen .vjs-tech,.vwrap.fs-manual:-webkit-full-screen .vjs-tech{object-fit:contain;touch-action:none}
/* will-change 只在手动手势进行中临时加，常驻会占 GPU 图层拖慢宽屏解码合成 */
.vwrap.fs-gesturing .vjs-tech{will-change:transform}
/* 非全屏横屏也按档位 object-fit（容器外扩由 JS applyOverscan 做） */
.vwrap.fs-fill .vjs-tech{object-fit:cover}.vwrap.fs-original .vjs-tech,.vwrap.fs-manual .vjs-tech{object-fit:contain}
.vwrap.fs-wide .vjs-tech,.vwrap.fs-stretch .vjs-tech{object-fit:fill}
.vwrap .vjs-poster{background-size:cover!important;background-position:center!important}
/* 竖屏预览只一套 Video.js 控件：画面 contain 不拉伸，海报 cover 铺满不留竖条 */
@media(orientation:portrait){.vwrap:not(:fullscreen) .vjs-tech{object-fit:contain!important}}
/* 右下角全屏按钮恢复可见（旧版原生按钮同位置，用户确认刚刚那个下面原生那个没有了）：
   不再隐藏 Video.js 全屏钮，点击被 JS 拦截改走原生全屏 video 本身填满摄像头区 */
.video-js .vjs-fullscreen-control{display:block!important;order:99}
/* 原生全屏（旧版右下角按钮同款）：全屏的是 video 元素本身，浏览器原生控件接管，
   原生全屏能延伸进前置摄像头区填满（用户截图实证），容器全屏反而留黑边。
   宽屏/填充档强制 fill 拉满整屏，填满 cover，原屏 contain。
   卡顿优化：原生全屏只靠 object-fit，不叠 transform/外扩尺寸/will-change，
   避免 GPU 对整屏视频再做一层缩放合成。 */
.vjs-tech:fullscreen,.vjs-tech:-webkit-full-screen{left:0!important;top:0!important;width:100%!important;height:100%!important;max-width:none;max-height:none!important;margin:0;padding:0;border:none;border-radius:0;background:#000;object-fit:contain;transform:none!important;will-change:auto!important}
.vwrap.fs-fill .vjs-tech:fullscreen,.vwrap.fs-fill .vjs-tech:-webkit-full-screen{object-fit:cover}
.vwrap.fs-wide .vjs-tech:fullscreen,.vwrap.fs-wide .vjs-tech:-webkit-full-screen,
.vwrap.fs-stretch .vjs-tech:fullscreen,.vwrap.fs-stretch .vjs-tech:-webkit-full-screen{object-fit:fill}
/* 原生全屏/播放中：页面背后动画与毛玻璃全停，GPU 只伺候视频 */
body.native-fs .eq i,body.is-playing .eq i{animation-play-state:paused!important}
body.native-fs .topbar,body.is-playing .topbar{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
body.native-fs .vwrap{box-shadow:none!important}
body.native-overlay .vjs-control-bar{display:none!important}
body.native-overlay .eq i{animation-play-state:paused!important}
body.native-overlay .topbar{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
.video-js .vjs-control-bar{padding-left:var(--overscan-left,0px);padding-right:var(--overscan-right,0px)}
.vwrap.fs-locked .vjs-control-bar{display:none!important}
/* 画面模式折叠条（同源站）：默认只露当前档，点开展开，选完收起 */
#fsmodebar{display:inline-flex;align-items:center;gap:3px}
#fsmodeOpts{display:none;align-items:center;gap:4px;flex-wrap:wrap}
#fsmodebar.open #fsmodeOpts{display:inline-flex}
.fsmode.on{background:linear-gradient(92deg,#0284c7,#38bdf8)!important;color:#fff!important;font-weight:700}
/* 全屏浮层：切档+详细+自动+退出，点画面显示 2.5 秒自动隐藏；实底色不用毛玻璃 */
#fsoverlay{position:absolute;top:8px;right:8px;z-index:7;display:none;gap:5px;align-items:center;flex-wrap:wrap;justify-content:flex-end;max-width:calc(100vw - 44px);background:rgba(4,18,38,.88);border:1px solid rgba(125,211,252,.45);border-radius:999px;padding:3px 4px;contain:layout paint}
.vwrap:fullscreen #fsoverlay,.vwrap:-webkit-full-screen #fsoverlay{display:flex}
#fsoverlay.hide{opacity:0;pointer-events:none}
#fsoverlay button{border:1px solid rgba(140,190,255,.4);background:rgba(10,35,70,.92);color:#dbeafe;border-radius:999px;padding:4px 8px;min-height:28px;font-size:10px;line-height:1.2;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
#fsoverlay button.on{background:#0284c7;color:#fff;border-color:#38bdf8;font-weight:700}
/* 小锁：很小一个，横屏全屏左上角半透明常驻；锁定时只剩它，点它解锁 */
#fslock{position:absolute;top:8px;left:8px;z-index:8;display:none;width:30px;height:30px;padding:0;border-radius:50%;border:1px solid rgba(140,190,255,.35);background:rgba(4,18,38,.55);color:#dbeafe;font-size:14px;line-height:1;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;opacity:.75;contain:layout paint}
.vwrap:fullscreen #fslock,.vwrap:-webkit-full-screen #fslock{display:block}
.vwrap.fs-locked #fslock{opacity:1;background:rgba(2,132,199,.85);border-color:#38bdf8}
.vwrap.fs-locked #fsoverlay{opacity:0!important;pointer-events:none!important}
/* 详细统计（YouTube 式）：全屏左上小面板，实测每 2 秒刷新，不挡手势 */
#fsstats{position:absolute;top:36px;left:8px;z-index:6;display:none;max-width:min(80vw,370px);background:rgba(0,0,0,.74);color:#f1f5f9;border:1px solid rgba(125,211,252,.35);border-radius:8px;padding:8px 10px;font-size:11px;line-height:1.6;pointer-events:none;white-space:pre-line;contain:layout paint}
.vwrap{position:relative}
#fsstats.show{display:block}
.vwrap.fs-locked #fsstats.show{display:block!important}
/* 长按 3 秒上详情进度提示（用户 2026-12-18 22:00：进入原生宽屏按住 3 秒上详情） */
#fslongpress{position:absolute;left:50%;bottom:54px;transform:translateX(-50%);z-index:9;display:none;width:min(62vw,300px);background:rgba(4,18,38,.9);border:1px solid rgba(125,211,252,.55);border-radius:999px;padding:6px 12px 9px;color:#dbeafe;font-size:11px;line-height:1.4;text-align:center;pointer-events:none;contain:layout paint}
#fslongpress.show{display:block}
#fslongpress .lpbar{height:4px;margin-top:5px;border-radius:999px;background:rgba(125,211,252,.25);overflow:hidden}
#fslongpress .lpbar i{display:block;height:100%;width:0;background:#38bdf8;border-radius:999px}
#fslongpress.run .lpbar i{width:100%;transition:width 3s linear}
#fslongpress.done .lpbar i{width:100%;background:#4ade80;transition:none}
`;

const fsBarHtml = `<div class="bar" id="fitBar"><span class="lab">画面</span>
<button type="button" class="chip on" id="fsbtn" aria-pressed="false" title="默认宽屏观看：容器全屏宽屏填满摄像头区，观看画面内有详情和小锁">⛶ 宽屏观看（详情+小锁）</button>
<button type="button" class="chip" id="nativeFsBtn" aria-pressed="false" title="原生宽屏满屏无黑边：浏览器原生全屏 video 本身填满摄像头区；画面内没有详情和小锁，长按3秒上详情">📺 原生全屏</button>
<button type="button" class="chip" id="pureNativeBtn" aria-pressed="false" title="备选纯满屏：浏览器原生全屏 video 本身，无黑边但画面内没有详情和小锁">纯满屏备选</button>
<button type="button" class="chip" id="statsBarBtn" aria-pressed="false" title="详情：分辨率/下载率/音频解码/视频解码/帧率/缓冲">📊 详情</button>
<button type="button" class="chip" id="nativeLockBtn" aria-pressed="false" title="进宽屏观看并上小锁防误触">🔒 小锁</button>
<span class="lab" title="原生全屏满屏无黑边；宽屏观看画面内有详情+小锁，长按3秒上详情，左上角小锁点按上锁">原生满屏无黑边 · 宽屏观看内详情+小锁</span>
<span id="fsmodebar" title="全屏画面模式（点开折叠选择）"><button type="button" class="chip" id="fsmodeToggle" aria-expanded="false" title="画面模式，点开选择">🎞️ <span id="fsmodeNow">宽屏</span> ▾</button><span id="fsmodeOpts">
<button type="button" class="chip fsmode" data-fsmode="original" title="原屏：完整画面不裁切">🖼️ 原屏</button><button type="button" class="chip fsmode" data-fsmode="fill" title="填满：cover 铺满四边裁切不变形">🔲 填满</button><button type="button" class="chip fsmode" data-fsmode="wide" title="宽屏填满：左右上下延伸到边缘拉伸铺满">↔️ 宽屏</button><button type="button" class="chip fsmode" data-fsmode="stretch" title="填充：强制拉伸填满整屏含摄像头区">🧲 填充</button><button type="button" class="chip fsmode" data-fsmode="manual" title="手动调试：拖动移位、双指缩放">✋ 手动</button></span></span></div>`;

// 以下脚本在播放页内联执行，依赖页面已定义的 player（Video.js 实例）。
// 结构逐项对应源站 cinema.js 横屏段：setMode/applyOverscan/overlay/lock/stats/手势/fsBtn。
const fsScript = `
(function(){
var wrap=document.getElementById('vwrap');
var el=player.el().querySelector('.vjs-tech');
if(!wrap||!el)return;
try{el.controls=false;}catch(e){} // 预览/容器宽屏只用 Video.js 控件，防原生控件叠加
try{if(player.controls)player.controls(true);}catch(e){}
var MODES=['original','fill','wide','stretch','manual'];
var modeNames={original:'🖼️ 原屏',fill:'🔲 填满',wide:'↔️ 宽屏',stretch:'🧲 填充',manual:'✋ 手动'};
var fsMode='wide';
try{var savedMode=localStorage.getItem('fs-mode')||localStorage.getItem('movie-fit');
if(MODES.indexOf(savedMode)>=0)fsMode=savedMode;}catch(e){}
var mScale=1,mX=0,mY=0,rafPending=false;
function applyTransform(){
if(rafPending)return;rafPending=true;
requestAnimationFrame(function(){rafPending=false;
el.style.transform=(fsMode==='manual'&&(mScale!==1||mX||mY))
?'translate3d('+mX+'px,'+mY+'px,0) scale('+mScale+')':'';});
}
function autoFit(){mScale=1;mX=0;mY=0;applyTransform();}
// 挖孔超扫描（同源站）：env 读不到时按物理屏与视口差值外扩，差值全给摄像头侧
// （横屏 angle 90/未知=左侧，270=右侧）；宽屏再多扩 8% 屏宽硬贴黑边，
// 填充档多扩 20% 最狠，用户对比哪档黑边消失。
// 卡顿优化：insets 按方向缓存（不再每次插 DOM 测），同尺寸同档位直接跳过，
// 原生全屏（video 本身全屏）不做外扩——原生全屏靠 object-fit 填满，外扩只添 GPU 负担。
var insetsCache=null,insetsKey='';
function readInsets(){try{
var angle=(screen.orientation&&screen.orientation.angle);
var key=String(angle)+'|'+window.innerWidth+'x'+window.innerHeight;
if(insetsCache&&insetsKey===key)return insetsCache;
var p=document.createElement('div');
p.style.cssText='position:fixed;visibility:hidden;pointer-events:none;padding-left:env(safe-area-inset-left,0px);padding-right:env(safe-area-inset-right,0px);padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
document.body.appendChild(p);var cs=getComputedStyle(p);
var v={l:parseFloat(cs.paddingLeft)||0,r:parseFloat(cs.paddingRight)||0,t:parseFloat(cs.paddingTop)||0,b:parseFloat(cs.paddingBottom)||0};
p.remove();insetsCache=v;insetsKey=key;return v;}catch(e){return{l:0,r:0,t:0,b:0};}}
var overscanSig='';
function clearOverscan(){overscanSig='';
el.style.left='';el.style.top='';el.style.width='';el.style.height='';
wrap.style.left='';wrap.style.width='';wrap.style.removeProperty('--overscan-left');wrap.style.removeProperty('--overscan-right');}
function fsEl(){return document.fullscreenElement||document.webkitFullscreenElement||null;}
function inFs(){return !!fsEl();}
function inNativeFs(){return fsEl()===el;}
function applyOverscan(){try{
if(inNativeFs()){if(overscanSig!=='native'){clearOverscan();overscanSig='native';}return;}
var iw=window.innerWidth||0,ih=window.innerHeight||0;
if(['fill','wide','stretch'].indexOf(fsMode)<0||!iw||!ih||iw<ih){clearOverscan();return;}
var sig=fsMode+'|'+iw+'x'+ih+'|'+(inFs()?'fs':'win');
if(sig===overscanSig)return;
var sw=(screen&&screen.width)||0,sh=(screen&&screen.height)||0;
var fullW=Math.max(sw,sh),fullH=Math.min(sw,sh);
var ins=readInsets(),L=ins.l,R=ins.r,T=ins.t,B=ins.b;
var diffW=Math.max(0,fullW-iw),diffH=Math.max(0,fullH-ih);
var angle=(screen.orientation&&screen.orientation.angle);
if(diffW>L+R){var rest=diffW-(L+R);if(angle===270)R+=rest;else L+=rest;}
if(diffH>T+B)B+=diffH-(T+B);
if(fsMode==='wide'){
var extra=Math.max(120,Math.min(300,Math.round(iw*0.20)));
if(angle===270)R+=extra;else L+=extra;}
if(fsMode==='stretch'){
var extra2=Math.max(120,Math.min(300,Math.round(iw*0.20)));
if(angle===270)R+=extra2;else L+=extra2;}
if(inFs()){ // 全屏容器已贴视口，只外扩画面 tech（同源站），控制条变量避摄像头
wrap.style.left='';wrap.style.width='';
el.style.left=(-L)+'px';el.style.top=(-T)+'px';
el.style.width=(iw+L+R)+'px';el.style.height=(ih+T+B)+'px';
wrap.style.setProperty('--overscan-left',L+'px');wrap.style.setProperty('--overscan-right',R+'px');
overscanSig=sig;
}else if(ih<=620){ // 横屏非全屏外扩整个容器
el.style.left='';el.style.top='';el.style.width='';el.style.height='';
wrap.style.left=(-L)+'px';wrap.style.width=(iw+L+R)+'px';
wrap.style.setProperty('--overscan-left',L+'px');wrap.style.setProperty('--overscan-right',R+'px');
overscanSig=sig;
}else clearOverscan();
}catch(e){clearOverscan();}}
var overscanRaf=false;
function scheduleOverscan(){if(overscanRaf)return;overscanRaf=true;
requestAnimationFrame(function(){overscanRaf=false;applyOverscan();});}
var modeBar=document.getElementById('fsmodebar');
var modeToggle=document.getElementById('fsmodeToggle');
var modeNow=document.getElementById('fsmodeNow');
if(modeToggle&&modeBar)modeToggle.addEventListener('click',function(){
var open=modeBar.classList.toggle('open');
modeToggle.setAttribute('aria-expanded',open?'true':'false');});
var modeBtns=Array.prototype.slice.call(document.querySelectorAll('[data-fsmode]'));
var modeInited=false;
function setMode(m){
if(MODES.indexOf(m)<0)m='fill';
if(modeInited&&m===fsMode){
if(modeBar)modeBar.classList.remove('open');
if(modeToggle)modeToggle.setAttribute('aria-expanded','false');
return;}
modeInited=true;fsMode=m;overscanSig='';
try{localStorage.setItem('fs-mode',m);localStorage.setItem('movie-fit',m);}catch(e){}
if(modeNow)modeNow.textContent=modeNames[m]||m;
if(modeBar)modeBar.classList.remove('open');
if(modeToggle)modeToggle.setAttribute('aria-expanded','false');
MODES.forEach(function(k){wrap.classList.toggle('fs-'+k,k===m);});
if(m==='manual')applyTransform();else autoFit();
applyOverscan();
modeBtns.forEach(function(b){var on=b.dataset.fsmode===m;
b.classList.toggle('on',on);b.setAttribute('aria-pressed',on?'true':'false');});
}
modeBtns.forEach(function(b){b.addEventListener('click',function(){setMode(b.dataset.fsmode);});});
// 全屏内浮层：五档+详细+自动复位+退出，点画面显示、2.5秒自动隐藏
var overlay=document.createElement('div');overlay.id='fsoverlay';
overlay.innerHTML='<button type="button" data-fsmode="original" title="原屏：完整画面不裁切">🖼️ 原屏</button>'
+'<button type="button" data-fsmode="fill" title="填满：cover 铺满四边">🔲 填满</button>'
+'<button type="button" data-fsmode="wide" title="宽屏填满：延伸到边缘拉伸铺满">↔️ 宽屏</button>'
+'<button type="button" data-fsmode="stretch" title="填充：强制拉伸填满整屏含摄像头区">🧲 填充</button>'
+'<button type="button" data-fsmode="manual" title="手动调试：拖动移位、双指缩放">✋ 手动</button>'
+'<button type="button" id="fsstatsbtn" title="查看详细统计：分辨率/帧/缓冲/连接速度">📊 详细</button>'
+'<button type="button" id="fsauto" title="自动调试复位">✨ 自动</button>'
+'<button type="button" id="fsexit">✕ 退出</button>';
wrap.appendChild(overlay);
overlay.querySelectorAll('[data-fsmode]').forEach(function(b){modeBtns.push(b);
b.addEventListener('click',function(e){e.stopPropagation();setMode(b.dataset.fsmode);pokeOverlay();});});
overlay.querySelector('#fsauto').addEventListener('click',function(e){e.stopPropagation();autoFit();pokeOverlay();});
var fsBtn=document.getElementById('fsbtn');
overlay.querySelector('#fsexit').addEventListener('click',function(e){e.stopPropagation();if(fsBtn)fsBtn.click();});
// 小锁（左上角，很小一个，同源站）：点锁后锁定观看——隐藏控制条和浮层，
// 画面点按/拖动全部拦截防误触暂停快进，只剩小锁，点它解锁；横屏方向保持锁定
var lockBtn=document.createElement('button');
lockBtn.type='button';lockBtn.id='fslock';lockBtn.textContent='🔓';
lockBtn.title='锁定屏幕观看';lockBtn.setAttribute('aria-label','锁定屏幕观看');
lockBtn.setAttribute('aria-pressed','false');
wrap.appendChild(lockBtn);
var fsLocked=false;
function setLocked(on){
fsLocked=on;
wrap.classList.toggle('fs-locked',on);
lockBtn.textContent=on?'🔒':'🔓';
lockBtn.title=on?'解锁':'锁定屏幕观看';
lockBtn.setAttribute('aria-label',on?'解锁':'锁定屏幕观看');
lockBtn.setAttribute('aria-pressed',on?'true':'false');
if(on)overlay.classList.add('hide');else pokeOverlay();
}
lockBtn.addEventListener('click',function(e){e.stopPropagation();setLocked(!fsLocked);});
lockBtn.addEventListener('pointerdown',function(e){e.stopPropagation();});
['pointerdown','click','dblclick','touchstart'].forEach(function(ev){
wrap.addEventListener(ev,function(e){
if(!fsLocked||e.target===lockBtn)return;
e.preventDefault();e.stopPropagation();
},true);});
var overlayTimer=null,lastPoke=0;
function pokeOverlay(){
if(fsLocked)return;
var now=Date.now();
overlay.classList.remove('hide');
if(now-lastPoke<400)return;
lastPoke=now;clearTimeout(overlayTimer);
overlayTimer=setTimeout(function(){overlay.classList.add('hide');},2500);
}
wrap.addEventListener('pointerdown',pokeOverlay,{passive:true});
// 详细统计（同源站）：全屏浮层点「📊 详细」开关，分辨率/帧/丢帧/缓冲/连接速度
// 全是浏览器实测，测不到如实写测不到，不编数。
// 卡顿优化：2 秒一刷、只在容器全屏跑（原生全屏停）、显示尺寸缓存不每刷量布局、
// 内容没变不重绘、页面不可见跳过。
var statsEl=document.createElement('div');statsEl.id='fsstats';
wrap.appendChild(statsEl);
var statsBtn=overlay.querySelector('#fsstatsbtn');
var statsOn=false;try{statsOn=localStorage.getItem('fs-stats')==='1';}catch(e){}
var statsTimer=null,prevFrames=null,prevFrameAt=0,prevResBytes=null,prevResAt=0,lastFps=null,lastSpeed=null,statsRect=null,statsText='',prevBufferedEnd=null,prevBufferedAt=0,lastBufferRate=null;
try{if(performance.setResourceTimingBufferSize)performance.setResourceTimingBufferSize(300);}catch(e){}
function fmtT(t){if(!isFinite(t)||t<0)return '--:--';t=Math.floor(t);
var h=Math.floor(t/3600),m=Math.floor(t%3600/60),ss=t%60;
return (h?h+':':'')+String(m).padStart(2,'0')+':'+String(ss).padStart(2,'0');}
function resBytes(){try{var sum=0,any=false;
var entries=performance.getEntriesByType('resource');
for(var i=entries.length-1;i>=0;i--){var e=entries[i];
if(e.name.indexOf('/p/')<0)continue;
var b=e.transferSize||e.encodedBodySize||0;if(b>0){sum+=b;any=true;}}
return any?sum:null;}catch(e){return null;}}
function codecInfo(){
var info=(typeof MEDIA_INFO!=='undefined'&&MEDIA_INFO)||{};
var name=String(info.fileName||'').toUpperCase();
var qEl=document.querySelector('#qBar .chip.on');
var q=qEl?qEl.textContent:'';
var tierTranscoded=/兼容档|720p|480p/.test(q);
var v='',a='',ch='';
if(tierTranscoded){v='H.264（兼容转码档）';a='AAC（兼容转码档）';ch='2.0';}
else{
if(/HEVC|X265|H\\.?265/.test(name)||info.codec==='hevc')v='HEVC / H.265';
else if(/AV1/.test(name)||info.codec==='av1')v='AV1';
else if(/VP9/.test(name)||info.codec==='vp9')v='VP9';
else if(/X264|H\\.?264|AVC/.test(name)||info.codec==='h264')v='H.264 / AVC';
else if((info.ext||'')==='mp4'||(info.ext||'')==='m4v')v='测不到（MP4 容器，文件名未标编码）';
else v='测不到（文件名未标编码）';
if(/EAC3|E-AC-3|DDP|DOLBY DIGITAL PLUS/.test(name))a='E-AC-3 / 杜比数字+';
else if(/AC3|DOLBY DIGITAL/.test(name))a='AC-3 / 杜比数字';
else if(/DTS/.test(name))a='DTS';
else if(/TRUEHD/.test(name))a='TrueHD';
else if(/FLAC/.test(name))a='FLAC';
else if(/OPUS/.test(name))a='Opus';
else if(/AAC/.test(name))a='AAC';
else if(/MP3/.test(name))a='MP3';
else a='测不到（文件名未标音频编码）';
var cm=name.match(/(7\\.1|5\\.1|2\\.0|2CH|6CH|8CH)/);
ch=cm?cm[1].replace('CH',' 声道'):'测不到';
}
try{
var vt=el.videoTracks&&el.videoTracks[0];
if(vt&&vt.label)v+=' · '+vt.label;
var at=el.audioTracks&&el.audioTracks[0];
if(at&&at.label)a+=' · '+at.label;
}catch(e){}
return {video:v,audio:a,channels:ch,info:info};
}
function updateStats(){
if(!statsOn||document.hidden||inNativeFs())return;
var now=performance.now(),fps=lastFps,totalFrames,droppedFrames;
try{var q=el.getVideoPlaybackQuality&&el.getVideoPlaybackQuality();
if(q){if(prevFrames!==null&&now>prevFrameAt&&!el.paused){
var f=(q.totalVideoFrames-prevFrames)/((now-prevFrameAt)/1000);
if(f>=0&&f<240)fps=Math.round(f);}
prevFrames=q.totalVideoFrames;prevFrameAt=now;lastFps=fps;
totalFrames=q.totalVideoFrames;droppedFrames=q.droppedVideoFrames;}}catch(e){}
var rb=resBytes();
if(rb!==null&&prevResBytes!==null&&now>prevResAt){
var d=rb-prevResBytes;
lastSpeed=d>=0?d*8/((now-prevResAt)/1000):null;}
if(rb!==null){prevResBytes=rb;prevResAt=now;}
var ahead=0,bufferedEnd=0;try{for(var i=0;i<el.buffered.length;i++){
bufferedEnd=Math.max(bufferedEnd,el.buffered.end(i));
if(el.buffered.start(i)<=el.currentTime+0.5&&el.buffered.end(i)>el.currentTime)
ahead=Math.max(ahead,el.buffered.end(i)-el.currentTime);}}catch(e){}
var ci=codecInfo();
var duration=(isFinite(el.duration)&&el.duration>0)?el.duration:0;
var fileBytes=Number(ci.info.sizeBytes||0);
var avgBitrate=(fileBytes>0&&duration>0)?fileBytes*8/duration:null;
if(prevBufferedEnd!==null&&now>prevBufferedAt&&avgBitrate){
var grown=bufferedEnd-prevBufferedEnd;
lastBufferRate=grown>=0?grown*avgBitrate/((now-prevBufferedAt)/1000):null;
}
prevBufferedEnd=bufferedEnd;prevBufferedAt=now;
var speed=(lastSpeed!==null&&lastSpeed>0)?lastSpeed:lastBufferRate;
var speedSrc=(lastSpeed!==null&&lastSpeed>0)?'实测下载量':(lastBufferRate!==null?'缓冲增长估算':'');
if(!statsRect){var r0=el.getBoundingClientRect();statsRect={w:r0.width,h:r0.height};}
var dpr=window.devicePixelRatio||1;
var qOn=document.querySelector('#qBar .chip.on');
var lineOn=document.querySelector('#lineBar .chip.on');
var conn=navigator.connection||{};
var state=el.ended?'已结束':el.paused?'暂停':el.readyState<3?'缓冲中':'播放中';
function fmtSpeed(bps){
if(bps===null||bps===undefined||!isFinite(bps))return '测不到';
return (bps/8/1048576).toFixed(2)+' MB/s · '+(bps>=1e6?(bps/1e6).toFixed(2)+' Mbps':Math.round(bps/1e3)+' Kbps');
}
var text=[
'📊 详情（宽屏观看画面内）',
'分辨率 '+(el.videoWidth?el.videoWidth+'×'+el.videoHeight:'测不到')
+(qOn?' · 档位 '+qOn.textContent:'')+' · 画面 '+(modeNames[fsMode]||fsMode),
'显示 '+Math.round(statsRect.w*dpr)+'×'+Math.round(statsRect.h*dpr)
+'（视口 '+Math.round(statsRect.w)+'×'+Math.round(statsRect.h)+' ×'+dpr+'）',
'视频解码 '+ci.video,
'音频解码 '+ci.audio+' · 声道 '+ci.channels+' · 音量 '+Math.round((el.muted?0:el.volume)*100)+'%',
'时速/下载率 '+fmtSpeed(speed)+(speedSrc?'（'+speedSrc+'）':''),
'码率 '+(avgBitrate?fmtSpeed(avgBitrate)+'（文件大小÷时长'+(qOn&&qOn.textContent!=='原画'?'，原画估算':'')+'）':'测不到'),
'帧率 '+(fps===null||fps===undefined?'测不到':fps+' fps')
+(typeof totalFrames==='number'?' · 总帧 '+totalFrames+' / 丢帧 '+(droppedFrames||0):''),
'缓冲 '+ahead.toFixed(1)+'s · 已缓冲到 '+fmtT(bufferedEnd)+' · 进度 '+fmtT(el.currentTime)
+(duration?' / '+fmtT(duration):'')+' · 倍速 '+el.playbackRate+'x',
'网络 '+(conn.effectiveType||'测不到')
+(conn.downlink?' · 下行估计 '+conn.downlink+' Mbps':'')
+(conn.rtt?' · RTT '+conn.rtt+'ms':''),
'容器 '+((ci.info.ext||'').toUpperCase()||'测不到')+' · '+state
+(lineOn?' · 线路 '+lineOn.textContent:''),
'时间 '+new Date().toLocaleString('zh-CN',{hour12:false})
].join('\\n');
if(text!==statsText){statsText=text;statsEl.textContent=text;}
}
function startStats(){if(statsTimer||!statsOn||inNativeFs())return;
prevFrames=null;prevResBytes=null;prevBufferedEnd=null;lastFps=null;lastSpeed=null;lastBufferRate=null;statsRect=null;statsText='';
updateStats();statsTimer=setInterval(updateStats,2000);}
function stopStats(){if(statsTimer){clearInterval(statsTimer);statsTimer=null;}}
function setStats(on){
statsOn=on;try{localStorage.setItem('fs-stats',on?'1':'0');}catch(e){}
statsEl.classList.toggle('show',on);
if(statsBtn){statsBtn.classList.toggle('on',on);
statsBtn.setAttribute('aria-pressed',on?'true':'false');}
if(on&&!inNativeFs())startStats();else stopStats();
var sb=document.getElementById('statsBarBtn');
if(sb){sb.classList.toggle('on',on);sb.setAttribute('aria-pressed',on?'true':'false');}
}
if(statsBtn)statsBtn.addEventListener('click',function(e){
e.stopPropagation();setStats(!statsOn);pokeOverlay();});
setStats(statsOn);
var statsBarBtn=document.getElementById('statsBarBtn');
if(statsBarBtn)statsBarBtn.addEventListener('click',function(){setStats(!statsOn);pokeOverlay();});
// 长按 3 秒上详情（用户 2026-12-18 22:00：进入原生宽屏时候按住 3 秒上详情；
// 22:01 澄清主要就是原生宽屏没详情、其他都有显示详情，只补这一处其他档不动）。
// 浏览器限制：原生全屏的是 video 本身，页面浮层进不去，长按事件也可能被原生
// 控件吃掉。所以只做原生两条路：①原生全屏里长按画面 3 秒（事件能到页面时）
// 松手自动退原生、切🔒📊满屏+小锁详情档上详情；②长按📺原生全屏/右下角
// 全屏钮 3 秒只上详情不进全屏，短按照常进原生宽屏。页面/容器全屏不加长按，
// 原有📊详细入口照旧。带进度条+震动，移动超过 12px 取消，不误触暂停/拖动。
var lpEl=document.createElement('div');lpEl.id='fslongpress';
lpEl.innerHTML='<span id="fslongpressText">按住 3 秒上详情…</span><div class="lpbar"><i></i></div>';
wrap.appendChild(lpEl);
var lpText=lpEl.querySelector('#fslongpressText');
var LP_MS=3000,lpTimer=null,lpId=null,lpX=0,lpY=0,lpTriggered=false,
lpSuppressClickUntil=0,lpPendingNativeExit=false,statsAfterNativeExit=false;
function lpShow(text,done){
lpText.textContent=text;
lpEl.classList.add('show');
lpEl.classList.toggle('done',!!done);
lpEl.classList.remove('run');
if(!done){void lpEl.offsetWidth;lpEl.classList.add('run');}
}
function lpHide(){lpEl.classList.remove('show','run','done');}
function lpCancel(){
if(lpTimer){clearTimeout(lpTimer);lpTimer=null;}
lpId=null;lpTriggered=false;lpPendingNativeExit=false;lpHide();
}
function lpFire(){
lpTimer=null;lpTriggered=true;
lpSuppressClickUntil=Date.now()+1200;
try{if(navigator.vibrate)navigator.vibrate(35);}catch(e){}
if(inNativeFs()){
lpPendingNativeExit=true;
lpShow('松手上详情',true);
}else{
setStats(!statsOn);pokeOverlay();
lpShow(statsOn?'📊 详情已上':'📊 详情已关',true);
setTimeout(lpHide,900);
}
}
function lpStart(e,label){
if(fsLocked||lpTimer||lpTriggered)return;
if(e.pointerType==='mouse'&&e.button!==0)return;
lpId=e.pointerId;lpX=e.clientX;lpY=e.clientY;lpTriggered=false;
lpShow(label||'按住 3 秒上详情…',false);
lpTimer=setTimeout(lpFire,LP_MS);
}
function lpMove(e){
if(lpId===null||e.pointerId!==lpId||lpTriggered)return;
if(Math.hypot(e.clientX-lpX,e.clientY-lpY)>12)lpCancel();
}
function lpEnd(e){
if(lpId===null||e.pointerId!==lpId)return;
var wasTriggered=lpTriggered,pendingExit=lpPendingNativeExit;
if(lpTimer){clearTimeout(lpTimer);lpTimer=null;}
lpId=null;lpTriggered=false;lpPendingNativeExit=false;
if(!wasTriggered){lpHide();return;}
lpSuppressClickUntil=Date.now()+1200;
if(pendingExit&&inNativeFs()){
// 松手这一刻是用户手势：退原生后在 fullscreenchange 里切🔒📊档上详情
statsAfterNativeExit=true;lpHide();
try{
var xp=document.exitFullscreen?document.exitFullscreen()
:(document.webkitExitFullscreen&&document.webkitExitFullscreen());
if(xp&&xp.catch)xp.catch(function(){statsAfterNativeExit=false;setStats(true);});
}catch(err){statsAfterNativeExit=false;setStats(true);}
}else setTimeout(lpHide,600);
}
wrap.addEventListener('pointerdown',function(e){
if(!inFs())return; // 观看画面内长按：容器宽屏直接上详情，纯原生松手切回宽屏上详情
if(e.target.closest&&e.target.closest('button,.vjs-control-bar,#fsoverlay,#fslock'))return;
lpStart(e,inNativeFs()?'按住 3 秒，松手上详情…':'按住 3 秒上详情…');
},{passive:true});
wrap.addEventListener('pointermove',lpMove,{passive:true});
wrap.addEventListener('pointerup',lpEnd,{passive:true});
wrap.addEventListener('pointercancel',lpEnd,{passive:true});
wrap.addEventListener('contextmenu',function(e){
if(lpTimer||lpTriggered)e.preventDefault();});
// 长按后松手的那次 click 不许误触暂停/进全屏
wrap.addEventListener('click',function(e){
if(Date.now()<lpSuppressClickUntil){e.preventDefault();e.stopPropagation();}
},true);
function lpBindButton(btn){
if(!btn)return;
btn.addEventListener('pointerdown',function(e){
lpStart(e,'按住 3 秒上详情（不进全屏）…');},{passive:true});
btn.addEventListener('pointermove',lpMove,{passive:true});
btn.addEventListener('pointerup',lpEnd,{passive:true});
btn.addEventListener('pointercancel',lpEnd,{passive:true});
btn.addEventListener('contextmenu',function(e){e.preventDefault();});
}
// 手动手势（同源站）：单指拖动、双指捏合等比缩放 1~3 倍、双击自动复位，仅全屏+手动档
var pointers=new Map(),pinchDist=0,lastTap=0,moved=false;
el.addEventListener('pointerdown',function(e){
if(fsLocked||fsMode!=='manual'||!inFs()||inNativeFs())return;
try{el.setPointerCapture(e.pointerId);}catch(err){}
pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});moved=false;
wrap.classList.add('fs-gesturing');
if(pointers.size===2){var p=Array.from(pointers.values());
pinchDist=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y);}
var now=Date.now();
if(now-lastTap<350&&pointers.size===1)autoFit();
lastTap=now;
},{passive:true});
el.addEventListener('pointermove',function(e){
if(fsLocked||fsMode!=='manual'||!inFs()||inNativeFs()||!pointers.has(e.pointerId))return;
var prev=pointers.get(e.pointerId);
pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
if(Math.abs(e.clientX-prev.x)+Math.abs(e.clientY-prev.y)>2)moved=true;
if(pointers.size===1){mX+=e.clientX-prev.x;mY+=e.clientY-prev.y;}
else if(pointers.size===2){var p=Array.from(pointers.values());
var d=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y);
if(pinchDist>0)mScale=Math.max(1,Math.min(3,mScale*d/pinchDist));
pinchDist=d;}
applyTransform();
},{passive:true});
function endPointer(e){pointers.delete(e.pointerId);pinchDist=0;
if(!pointers.size)wrap.classList.remove('fs-gesturing');}
el.addEventListener('pointerup',endPointer,{passive:true});
el.addEventListener('pointercancel',endPointer,{passive:true});
el.addEventListener('click',function(e){
if(fsMode==='manual'&&moved){e.preventDefault();e.stopPropagation();moved=false;}},true);
setMode(fsMode);
function fsLabel(){
var on=inFs();
if(fsBtn){fsBtn.classList.toggle('on',on);
fsBtn.setAttribute('aria-pressed',on?'true':'false');
fsBtn.textContent=on?'✓ ⛶ 宽屏观看：开':'⛶ 宽屏观看（详情+小锁）';}
}
// 截图红圈「原生全屏」按钮：恢复 21:39 用户确认填满无黑边的纯原生 video 全屏。
// 此前改走容器宽屏观看后左边黑边回归（22:26），容器全屏在摄像头侧会被裁；
// 详情+小锁在画面内走「⛶ 宽屏观看」容器档，长按原生按钮 3 秒仍可上详情。
var wideNativeBtn=document.getElementById('nativeFsBtn');
lpBindButton(wideNativeBtn);
if(wideNativeBtn)wideNativeBtn.addEventListener('click',function(){
if(Date.now()<lpSuppressClickUntil)return;
var pb=document.getElementById('pureNativeBtn');
if(pb)pb.click();
});
// 纯原生全屏备选（旧版截图右下角按钮同款）：源站是原生 video controls，点原生全屏后
// 浏览器直接全屏 video 本身并延伸进摄像头区满屏无黑边；影视站 Video.js 控件把
// 原生按钮盖住了，所以加 📺 入口：自动切宽屏、打开原生 controls、直接
// el.requestFullscreen() 全屏 video 本身，退出恢复 Video.js 控件。五档容器全屏保留。
// 卡顿优化：进原生全屏停统计/超扫描/页面动画，只靠 object-fit:fill 填满。
var nativeFsBtn=document.getElementById('pureNativeBtn');
var nativeFs=false;
function nativeLabel(){
if(nativeFsBtn){nativeFsBtn.classList.toggle('on',nativeFs);
nativeFsBtn.setAttribute('aria-pressed',nativeFs?'true':'false');
nativeFsBtn.textContent=nativeFs?'✓ 纯满屏备选：开':'纯满屏备选';}
}
function restoreNative(){
if(!nativeFs)return;nativeFs=false;
document.body.classList.remove('native-fs');
try{el.controls=false;}catch(e){}
try{if(player.controls)player.controls(true);}catch(e){}
nativeLabel();overscanSig='';applyOverscan();
}
lpBindButton(nativeFsBtn);
if(nativeFsBtn)nativeFsBtn.addEventListener('click',function(){
if(Date.now()<lpSuppressClickUntil)return; // 长按 3 秒已上详情，这次松手不进全屏
try{
if(inNativeFs()){
var xp=document.exitFullscreen?document.exitFullscreen()
:(document.webkitExitFullscreen&&document.webkitExitFullscreen());
if(xp&&xp.catch)xp.catch(function(){});
return;}
if(inFs())return; // 已在容器全屏，先退出再进原生，避免两层全屏打架
setMode('wide'); // 宽屏+原生全屏组合（旧版满屏的关键）
clearOverscan();el.style.transform='';
stopStats();
nativeFs=true;nativeLabel();
document.body.classList.add('native-fs');
try{if(player.controls)player.controls(false);}catch(e){}
try{el.controls=true;}catch(e){}
var req=null;
try{req=el.requestFullscreen?el.requestFullscreen({navigationUI:'hide'}):null;}
catch(e){req=null;}
if(!req&&el.requestFullscreen)req=el.requestFullscreen();
if(!req&&el.webkitRequestFullscreen)req=el.webkitRequestFullscreen();
if(!req&&el.webkitEnterFullscreen){el.webkitEnterFullscreen();} // iOS 原生全屏
if(req&&req.catch)req.catch(function(){restoreNative();});
try{var lp2=screen.orientation&&screen.orientation.lock&&screen.orientation.lock('landscape');
if(lp2&&lp2.catch)lp2.catch(function(){});}catch(e){}
}catch(e){restoreNative();}
});
el.addEventListener('webkitendfullscreen',restoreNative);
// 右下角全屏钮（恢复可见）：拦截 Video.js 默认容器全屏，改走原生全屏
try{var vjsFsBtn=player.el().querySelector('.vjs-fullscreen-control');
if(vjsFsBtn){vjsFsBtn.title='原生宽屏满屏无黑边；长按3秒上详情，详情+小锁走宽屏观看';
lpBindButton(vjsFsBtn);
vjsFsBtn.addEventListener('click',function(e){
e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();
if(Date.now()<lpSuppressClickUntil)return; // 长按已上详情，不进全屏
var pb=document.getElementById('pureNativeBtn');
if(pb)pb.click(); // 右下角原生按钮同旧版：纯原生 video 全屏填满摄像头区无黑边
},true);}}catch(e){}
// 满屏+小锁详情组合：原生全屏 video 本身时页面浮层进不去（浏览器限制），
// 改容器全屏 + 原生控件 + 宽屏外扩，浮层/小锁/详细都在；纯原生按钮保留兜底满屏。
var nativeOverlayBtn=document.getElementById('nativeOverlayBtn');
var nativeOverlay=false;
function restoreOverlay(){
if(!nativeOverlay)return;nativeOverlay=false;
document.body.classList.remove('native-overlay');
try{el.controls=false;}catch(e){}
try{if(player.controls)player.controls(true);}catch(e){}
if(nativeOverlayBtn){nativeOverlayBtn.classList.remove('on');
nativeOverlayBtn.setAttribute('aria-pressed','false');
nativeOverlayBtn.textContent='🔒📊 满屏+小锁详情';}
}
if(nativeOverlayBtn)nativeOverlayBtn.addEventListener('click',function(){
try{
if(nativeOverlay&&inFs()){
var xp=document.exitFullscreen?document.exitFullscreen()
:(document.webkitExitFullscreen&&document.webkitExitFullscreen());
if(xp&&xp.catch)xp.catch(function(){});
return;}
if(inFs())return;
setMode('wide');
nativeOverlay=true;
document.body.classList.add('native-overlay');
nativeOverlayBtn.classList.add('on');
nativeOverlayBtn.setAttribute('aria-pressed','true');
nativeOverlayBtn.textContent='✓ 🔒📊 满屏+小锁详情：开';
try{el.controls=false;}catch(e){}
try{if(player.controls)player.controls(true);}catch(e){}
var req=wrap.requestFullscreen?wrap.requestFullscreen()
:(wrap.webkitRequestFullscreen&&wrap.webkitRequestFullscreen());
if(req&&req.catch)req.catch(function(){restoreOverlay();});
try{var lp3=screen.orientation&&screen.orientation.lock&&screen.orientation.lock('landscape');
if(lp3&&lp3.catch)lp3.catch(function(){});}catch(e){}
pokeOverlay();
}catch(e){restoreOverlay();}
});
// 小锁补原生宽屏（用户 22:01 补充：原生宽屏也要小锁防误触，与长按详情一起补）。
// 纯原生全屏页面浮层进不去，小锁图标显示不了、原生控件也拦不全，所以小锁走
// 🔒📊满屏档：点🔒小锁直接进满屏并上锁；原生宽屏里长按 3 秒松手切过来时
// 详情+小锁一起显示，点左上角小锁上锁。其他档原有小锁不动。
var nativeLockBtn=document.getElementById('nativeLockBtn');
var lockAfterFs=false,lockAfterNativeExit=false;
if(nativeLockBtn)nativeLockBtn.addEventListener('click',function(){
try{
if(inNativeFs()){ // 原生宽屏中点不到此钮，留作状态一致性兜底
lockAfterNativeExit=true;
var xp=document.exitFullscreen?document.exitFullscreen()
:(document.webkitExitFullscreen&&document.webkitExitFullscreen());
if(xp&&xp.catch)xp.catch(function(){lockAfterNativeExit=false;});
return;}
if(inFs()){setLocked(true);return;}
lockAfterFs=true;
if(fsBtn)fsBtn.click();
}catch(e){lockAfterFs=false;}
});
var fsBusy=false;
if(fsBtn)fsBtn.addEventListener('click',function(){
if(fsBusy)return;fsBusy=true;
function done(){fsBusy=false;fsLabel();}
try{
if(inFs()){
if(fsLocked)setLocked(false);
var p=document.exitFullscreen?document.exitFullscreen()
:(document.webkitExitFullscreen&&document.webkitExitFullscreen());
if(p&&p.catch)p.catch(function(){});
done();return;}
// 默认宽屏观看：容器全屏模拟原生宽屏满屏，画面内保留详情+小锁浮层
setMode('wide');
try{el.controls=false;}catch(e){}
try{if(player.controls)player.controls(true);}catch(e){}
var req=wrap.requestFullscreen?wrap.requestFullscreen()
:(wrap.webkitRequestFullscreen&&wrap.webkitRequestFullscreen());
if(req&&req.catch)req.catch(function(){});
try{var lp=screen.orientation&&screen.orientation.lock&&screen.orientation.lock('landscape');
if(lp&&lp.catch)lp.catch(function(){});}catch(e){}
}catch(e){}
done();
});
function onFsChange(){
statsRect=null;
if(inNativeFs()){ // 原生全屏：停一切后台活，只播视频
stopStats();clearOverscan();overscanSig='native';
document.body.classList.add('native-fs');
requestAnimationFrame(fsLabel);
return;
}
document.body.classList.remove('native-fs');
requestAnimationFrame(function(){fsLabel();pokeOverlay();applyOverscan();});
setTimeout(scheduleOverscan,350);
if(inFs()){startStats();
if(lockAfterFs){lockAfterFs=false;setTimeout(function(){setLocked(true);},80);}
}else stopStats();
if(!inFs()){
restoreNative();restoreOverlay();
if(statsAfterNativeExit){ // 原生宽屏长按 3 秒松手：切🔒📊满屏+小锁详情，详情+小锁一起上
statsAfterNativeExit=false;setStats(true);pokeOverlay();
if(fsBtn)setTimeout(function(){try{fsBtn.click();}catch(e){}},60);
}
if(lockAfterNativeExit){
lockAfterNativeExit=false;lockAfterFs=true;
if(fsBtn)setTimeout(function(){try{fsBtn.click();}catch(e){}},60);
}
if(fsLocked)setLocked(false);
pointers.clear();pinchDist=0;wrap.classList.remove('fs-gesturing');
try{if(screen.orientation&&screen.orientation.unlock)screen.orientation.unlock();}catch(e){}
}
}
document.addEventListener('fullscreenchange',onFsChange);
document.addEventListener('webkitfullscreenchange',onFsChange);
window.addEventListener('resize',scheduleOverscan,{passive:true});
window.addEventListener('orientationchange',function(){insetsCache=null;setTimeout(scheduleOverscan,350);});
fsLabel();
})();
`;

module.exports = { fsCss, fsBarHtml, fsScript };
