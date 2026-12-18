'use strict';
/* HD增强 / 家庭影音 / 杜比音效（模拟）整套移植自源站 src/cinema.js。
 * - HD增强：SVG 轻锐化+去噪 + 对比/饱和/亮度微调（温和），记住设置；
 *   全屏时去掉 SVG 锐化只留色彩层，避免逐帧合成卡顿（同源站）。
 * - 家庭影音：虚拟环绕（弱立体声展宽 k=0.08）+ 低音/人声 EQ + 轻混响湿声 1%，
 *   与干声混合保留人声；压缩克制 2:1 慢攻慢放防抽吸忽大忽小。
 * - 杜比音效：同一链的加强档（展宽/低音/人声/混响略强），是 WebAudio 模拟环绕，
 *   不是真杜比解码，界面如实标注「模拟」。
 * - 音量增益：GainNode 0~160% + -1dB limiter 防削波。
 * - 默认直通：每次打开 100% + 家庭影音/杜比关，不自动接管音频，用户手动开
 *   （同源站分享页规则；接管过后关回直通路）。
 * 播放直链 /p/ 带 CORS 头且元素 crossorigin=anonymous，跨线路接管不被静音。 */
const fxCss = `
body.hd .vwrap .vjs-tech{filter:contrast(1.03) saturate(1.05) brightness(1.01)}
body.hd-sharp .vwrap .vjs-tech{filter:url(#hdsharpen) contrast(1.03) saturate(1.05) brightness(1.01)}
body.cinema .vwrap .vjs-tech{filter:contrast(1.04) saturate(1.07) brightness(1.01)}
body.cinema.hd .vwrap .vjs-tech{filter:contrast(1.05) saturate(1.08) brightness(1.01)}
body.cinema.hd-sharp .vwrap .vjs-tech{filter:url(#hdsharpen) contrast(1.05) saturate(1.08) brightness(1.01)}
/* 全屏性能：去掉 SVG 锐化（逐帧合成最吃 GPU），只留便宜色彩层；原生全屏同理 */
body.hd-sharp .vwrap:fullscreen .vjs-tech,body.hd-sharp .vwrap:-webkit-full-screen .vjs-tech,
body.hd-sharp .vjs-tech:fullscreen,body.hd-sharp .vjs-tech:-webkit-full-screen{filter:contrast(1.03) saturate(1.05) brightness(1.01)}
body.cinema.hd-sharp .vwrap:fullscreen .vjs-tech,body.cinema.hd-sharp .vwrap:-webkit-full-screen .vjs-tech,
body.cinema.hd-sharp .vjs-tech:fullscreen,body.cinema.hd-sharp .vjs-tech:-webkit-full-screen{filter:contrast(1.05) saturate(1.08) brightness(1.01)}
#fxBar .chip.on{background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;font-weight:700;border-color:rgba(186,230,253,.5)}
#volslider{flex:1 1 160px;max-width:340px;accent-color:#38bdf8;height:28px}
#fxnow{color:#9db8d6;font-size:13px}
`;
const fxBarHtml = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<filter id="hdsharpen" x="-5%" y="-5%" width="110%" height="110%">
<feGaussianBlur stdDeviation="0.25" result="dn"/>
<feConvolveMatrix in="dn" order="3" preserveAlpha="true" kernelMatrix="0 -0.08 0 -0.08 1.32 -0.08 0 -0.08 0"/>
</filter></defs></svg>
<div class="bar" id="fxBar"><span class="lab">音画</span>
<button type="button" class="chip" id="hdbtn" aria-pressed="false" title="HD增强：轻锐化+对比/饱和微调，温和不糊">✨ HD 增强：关</button>
<button type="button" class="chip" id="cinemabtn" aria-pressed="false" title="家庭影音：虚拟环绕+低音增强+人声清晰（模拟环绕）">🎬 家庭影音：关</button>
<button type="button" class="chip" id="dolbybtn" aria-pressed="false" title="杜比音效（模拟）：WebAudio 模拟环绕加强档，不是真杜比解码">🔊 杜比音效（模拟）：关</button>
<span id="fxnow">默认直通 · 需要时开家庭影音/杜比</span></div>
<div class="bar" id="volbar"><span class="lab" id="volnow">🔊 音量：100%（直通）</span>
<input type="range" id="volslider" min="0" max="160" step="5" value="100" aria-label="音量增益"></div>`;
// 以下脚本在播放页内联执行，依赖页面已定义的 player（Video.js 实例）。
const fxScript = `
(function(){
var el=player.el().querySelector('.vjs-tech');
if(!el)return;
try{el.crossOrigin='anonymous';}catch(e){}
// 默认直通：每次打开 100%+家庭影音/杜比关，不自动接管音频（同源站分享页）
var vol=100, cinema=false, dolby=false;
var slider=document.getElementById('volslider'), volnow=document.getElementById('volnow');
var cinemaBtn=document.getElementById('cinemabtn'), dolbyBtn=document.getElementById('dolbybtn');
var fxnow=document.getElementById('fxnow');
var actx=null,gainNode=null,cinemaIn=null,bypassGain=null,nodes=null,connected=false;
function fxLabel(){
  document.body.classList.toggle('cinema',cinema||dolby);
  if(cinemaBtn){cinemaBtn.classList.toggle('on',cinema);
    cinemaBtn.setAttribute('aria-pressed',cinema?'true':'false');
    cinemaBtn.textContent=(cinema?'✓ ':'')+'🎬 家庭影音：'+(cinema?'开':'关');}
  if(dolbyBtn){dolbyBtn.classList.toggle('on',dolby);
    dolbyBtn.setAttribute('aria-pressed',dolby?'true':'false');
    dolbyBtn.textContent=(dolby?'✓ ':'')+'🔊 杜比音效（模拟）：'+(dolby?'开':'关');}
  if(fxnow)fxnow.textContent=dolby?'🔊 杜比音效（模拟环绕加强 · 非真杜比解码）'
    :cinema?'🎬 家庭影音已开（虚拟环绕 · 低音增强 · 人声清晰）'
    :'默认直通 · 需要时开家庭影音/杜比';
  if(volnow)volnow.textContent='🔊 音量：'+vol+'%'
    +(vol>100?'（增益）':vol===100&&!cinema&&!dolby?'（直通）':'');
  if(slider)slider.value=vol;
}
// 家庭影音温和档 / 杜比模拟加强档参数（同源站数值，杜比档略强）
function fxParams(){
  if(dolby)return{bass:4,voice:3,treble:1.5,k:0.14,wet:0.03,out:0.7,dry:0.45};
  return{bass:2.5,voice:2,treble:1,k:0.08,wet:0.01,out:0.65,dry:0.5};
}
function routeFx(){
  if(!actx||!cinemaIn||!bypassGain||!nodes)return;
  var on=cinema||dolby, p=fxParams(), t=actx.currentTime;
  cinemaIn.gain.setTargetAtTime(on?1:0,t,0.05);
  bypassGain.gain.setTargetAtTime(on?p.dry:1,t,0.05);
  nodes.bass.gain.setTargetAtTime(p.bass,t,0.05);
  nodes.voice.gain.setTargetAtTime(p.voice,t,0.05);
  nodes.treble.gain.setTargetAtTime(p.treble,t,0.05);
  nodes.gLL.gain.setTargetAtTime(1+p.k,t,0.05);
  nodes.gLR.gain.setTargetAtTime(-p.k,t,0.05);
  nodes.gRL.gain.setTargetAtTime(-p.k,t,0.05);
  nodes.gRR.gain.setTargetAtTime(1+p.k,t,0.05);
  nodes.cinemaOut.gain.setTargetAtTime(p.out,t,0.05);
  if(nodes.wet)nodes.wet.gain.setTargetAtTime(p.wet,t,0.05);
}
function ensure(){
  if(actx){if(actx.state==='suspended')actx.resume().catch(function(){});routeFx();return true;}
  try{
    actx=new (window.AudioContext||window.webkitAudioContext)();
    gainNode=actx.createGain();gainNode.gain.value=vol/100;
    var comp=actx.createDynamicsCompressor();
    // 压缩只走影院路且克制（2:1、慢攻慢放），防抽吸忽大忽小；
    // 直通路不进压缩器，只过 -1dB limiter 防增益削波，100% 等于原生声音
    comp.threshold.value=-20;comp.ratio.value=2;comp.knee.value=24;
    comp.attack.value=0.03;comp.release.value=0.8;
    var limiter=actx.createDynamicsCompressor();
    limiter.threshold.value=-1;limiter.ratio.value=20;limiter.knee.value=0;
    limiter.attack.value=0.001;limiter.release.value=0.12;
    comp.connect(limiter);limiter.connect(actx.destination);
    bypassGain=actx.createGain();gainNode.connect(bypassGain);bypassGain.connect(limiter);
    cinemaIn=actx.createGain();gainNode.connect(cinemaIn);
    var bass=actx.createBiquadFilter();bass.type='lowshelf';bass.frequency.value=120;
    var voice=actx.createBiquadFilter();voice.type='peaking';voice.frequency.value=2500;voice.Q.value=0.9;
    var treble=actx.createBiquadFilter();treble.type='highshelf';treble.frequency.value=8000;
    cinemaIn.connect(bass);bass.connect(voice);voice.connect(treble);
    // 立体声展宽：L'=L+k(L-R), R'=R+k(R-L)，弱展宽避免中置人声被抵消
    var split=actx.createChannelSplitter(2),merge=actx.createChannelMerger(2);
    var gLL=actx.createGain(),gLR=actx.createGain(),gRL=actx.createGain(),gRR=actx.createGain();
    treble.connect(split);
    split.connect(gLL,0);split.connect(gRL,0);split.connect(gLR,1);split.connect(gRR,1);
    gLL.connect(merge,0,0);gLR.connect(merge,0,0);gRL.connect(merge,0,1);gRR.connect(merge,0,1);
    var cinemaOut=actx.createGain();
    merge.connect(cinemaOut);cinemaOut.connect(comp);
    // 适度混响：0.8s 衰减脉冲，湿声很低，营造空间感不糊
    var wet=null;
    try{
      var len=Math.floor(actx.sampleRate*0.8),imp=actx.createBuffer(2,len,actx.sampleRate);
      for(var ch=0;ch<2;ch++){var d=imp.getChannelData(ch);
        for(var i=0;i<len;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/len,2.6);}
      var verb=actx.createConvolver();verb.buffer=imp;
      wet=actx.createGain();
      treble.connect(verb);verb.connect(wet);wet.connect(cinemaOut);
    }catch(e){}
    nodes={bass:bass,voice:voice,treble:treble,gLL:gLL,gLR:gLR,gRL:gRL,gRR:gRR,cinemaOut:cinemaOut,wet:wet};
    routeFx();
    if(!connected){actx.createMediaElementSource(el).connect(gainNode);connected=true;}
    if(actx.state==='suspended')actx.resume().catch(function(){});
    return true;
  }catch(e){actx=null;return false;}
}
function apply(){
  fxLabel();
  if(vol===100&&!cinema&&!dolby&&!actx)return; // 默认不动音频链
  // 跨域直连流接 WebAudio 会被浏览器静音（无 CORS）：/p/ 带 CORS 头可接管，
  // 其它跨域源不接管并如实提示
  try{var src=el.currentSrc||el.src;
    if(src&&new URL(src,location.href).origin!==location.origin
      &&new URL(src,location.href).pathname.indexOf('/p/')<0){
      if(fxnow)fxnow.textContent='⚠️ 当前源无 CORS，不能开音效链';
      return;}}catch(e){}
  if(ensure())gainNode.gain.setTargetAtTime(vol/100,actx.currentTime,0.08);
  else el.volume=Math.min(1,vol/100); // WebAudio 不可用兜底（最高 100%）
}
if(slider)slider.addEventListener('input',function(){
  vol=Math.max(0,Math.min(160,parseInt(slider.value,10)||100));apply();});
if(cinemaBtn)cinemaBtn.addEventListener('click',function(){
  cinema=!cinema;fxLabel();
  if(cinema||actx)apply(); // 开接管音效链；关切回直通
});
if(dolbyBtn)dolbyBtn.addEventListener('click',function(){
  dolby=!dolby;fxLabel();
  if(dolby||actx)apply();
});
fxLabel();
// HD 增强：锐化+轻去噪（SVG 滤镜）+对比/饱和微调，可与家庭影音叠加，记住设置。
// SVG 滤镜在 iOS Safari 上对 video 可能异常，只在非 iOS 启用锐化层，色彩层全平台。
var hd=false;
try{hd=localStorage.getItem('hd-enhance')==='1';}catch(e){}
var hdBtn=document.getElementById('hdbtn');
function hdLabel(){
  var ios=/iPad|iPhone|iPod/.test(navigator.userAgent);
  document.body.classList.toggle('hd',hd);
  document.body.classList.toggle('hd-sharp',hd&&!ios);
  if(hdBtn){hdBtn.classList.toggle('on',hd);
    hdBtn.setAttribute('aria-pressed',hd?'true':'false');
    hdBtn.textContent=(hd?'✓ ':'')+'✨ HD 增强：'+(hd?'开':'关');}
}
if(hdBtn)hdBtn.addEventListener('click',function(){
  hd=!hd;try{localStorage.setItem('hd-enhance',hd?'1':'0');}catch(e){}hdLabel();
});
hdLabel();
})();
`;
module.exports = { fxCss, fxBarHtml, fxScript };
