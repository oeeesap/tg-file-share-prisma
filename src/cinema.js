// 家庭影院/音量增益统一音频链：分享页与电视台共用同一套代码和设置
// （localStorage: cinema-mode / volgain），一条链：音源→增益→[直通|影院EQ/展宽/混响]→压缩→输出。
// 音画同步的独立音轨经 window.__gainConnect 接入同一条链。模拟环绕，非真杜比。
const cinemaBarHtml = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
  <filter id="hdsharpen" x="-5%" y="-5%" width="110%" height="110%">
    <feGaussianBlur stdDeviation="0.25" result="dn"/>
    <feConvolveMatrix in="dn" order="3" preserveAlpha="true"
      kernelMatrix="0 -0.08 0 -0.08 1.32 -0.08 0 -0.08 0"/>
  </filter></defs></svg>
  <div class="btnrow" id="cinemabar">
  <button type="button" class="qbtn" id="cinemabtn" aria-pressed="false">🎬 家庭影院模式：关</button>
  <button type="button" class="qbtn" id="hdbtn" aria-pressed="false">✨ HD 增强：关</button>
  <button type="button" class="qbtn" id="fsbtn" aria-pressed="false" title="全屏并自动转横屏，退出恢复">⛶ 横屏全屏</button>
  <span class="qnow" id="fsmodebar" title="全屏画面模式（点开折叠选择）"><button type="button" class="qbtn" id="fsmodeToggle" aria-expanded="false" title="画面模式，点开选择">🎞️ <span id="fsmodeNow">原屏</span> ▾</button><span id="fsmodeOpts">
  <button type="button" class="qbtn fsmode" data-fsmode="original" title="原屏：完整画面不裁切">🖼️ 原屏</button><button type="button" class="qbtn fsmode" data-fsmode="fill" title="填满：按 3200×1440（20:9）比例铺满">🔲 填满</button><button type="button" class="qbtn fsmode" data-fsmode="wide" title="宽屏填满：左右上下延伸到边缘拉伸铺满（可能轻微变形）">↔️ 宽屏</button><button type="button" class="qbtn fsmode" data-fsmode="manual" title="手动调试：拖动移位、双指缩放">✋ 手动</button><button type="button" class="qbtn fsmode" data-fsmode="custom" title="双手自定义满屏：双指横向拉宽、纵向拉高，单指拖动上下左右">🤲 自定义</button></span></span>
  <span class="qnow" id="cinemanow">虚拟环绕 · 低音增强 · 人声清晰</span>
  <style>@keyframes pingdot{0%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.72)}100%{opacity:1;transform:scale(1.18)}}
  #pingdot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#94a3b8;box-shadow:0 0 8px #94a3b8;animation:pingdot 1s ease-in-out infinite;vertical-align:middle;margin-right:6px}
  /* 全屏容器清掉卡片负边距/内边距（.sharecard .vwrap margin:-18/-10px 在全屏仍生效，
     会把画面顶偏留黑边），强制贴满视口四边；配合 viewport-fit=cover 延伸进挖孔区 */
  .vwrap:fullscreen,.vwrap:-webkit-full-screen{background:#000;display:flex;align-items:center;justify-content:center;position:fixed;inset:0;margin:0!important;padding:0!important;border:none;border-radius:0;width:100vw;width:100dvw;height:100vh;height:100dvh;max-width:none;max-height:none;overflow:visible!important}
  .vwrap:fullscreen video,.vwrap:-webkit-full-screen video{width:100%;height:100%;max-width:none;max-height:none!important;margin:0;padding:0;border:none;border-radius:0;object-fit:contain;background:#000}
  /* 填满：按用户手机 3200×1440（20:9）横屏比例，画面 cover 直接铺满实际屏幕四边裁切不变形。
     不再用 min() 舞台居中——视口因挖孔/导航栏略偏离 20:9 时舞台会缩一圈留黑边 */
  /* 挖孔超扫描：安卓横屏全屏会把视口缩进前置摄像头安全区，左边留一条黑边，
     viewport-fit=cover 在部分机型/浏览器不生效。用 env(safe-area-inset-*) 把画面
     向四边各外扩安全区宽度贴到物理边缘；env 读不到时 JS 再按 screen 与 inner 差值外扩 */
  .vwrap.fs-fill:fullscreen video,.vwrap.fs-fill:-webkit-full-screen video{position:absolute;left:calc(-1*env(safe-area-inset-left,0px));top:calc(-1*env(safe-area-inset-top,0px));width:calc(100dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));height:calc(100dvh + env(safe-area-inset-top,0px) + env(safe-area-inset-bottom,0px));object-fit:cover}
  /* 宽屏填满：画面大量向左外扩（8dvw）+挖孔超扫描，硬贴进前置摄像头那侧黑边，
     右边保持贴边（left 负多少 width 就加多少）；JS 再按实测差值+8% 外扩内联覆盖 */
  .vwrap.fs-wide:fullscreen video,.vwrap.fs-wide:-webkit-full-screen video{position:absolute;left:calc(-8dvw - env(safe-area-inset-left,0px));top:calc(-1*env(safe-area-inset-top,0px));width:calc(108dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));height:calc(100dvh + env(safe-area-inset-top,0px) + env(safe-area-inset-bottom,0px));object-fit:fill}
  .vwrap.fs-manual:fullscreen video,.vwrap.fs-manual:-webkit-full-screen video{object-fit:contain;touch-action:none;will-change:transform}
  /* 双手自定义满屏：以宽屏铺满为底，双指横拉调左右宽、纵拉调上下高，单指拖动移位，
     自己把四边拉到贴满（含摄像头侧）；transform-origin 居中，缩放+移位组合 */
  .vwrap.fs-custom:fullscreen video,.vwrap.fs-custom:-webkit-full-screen video{position:absolute;left:calc(-8dvw - env(safe-area-inset-left,0px));top:calc(-1*env(safe-area-inset-top,0px));width:calc(108dvw + env(safe-area-inset-left,0px) + env(safe-area-inset-right,0px));height:calc(100dvh + env(safe-area-inset-top,0px) + env(safe-area-inset-bottom,0px));object-fit:fill;touch-action:none;will-change:transform;transform-origin:center center}
  /* 自定义调节条：全屏底部小条，宽/高滑杆精调（双指捏合为主、滑杆兜底），跟浮层一起显隐 */
  #fscustombar{position:absolute;left:50%;transform:translateX(-50%);bottom:34px;z-index:5;display:none;gap:8px;align-items:center;background:rgba(4,18,38,.88);border:1px solid rgba(125,211,252,.45);border-radius:999px;padding:5px 12px;color:#dbeafe;font-size:10px;contain:layout paint;will-change:opacity;white-space:nowrap}
  .vwrap.fs-custom:fullscreen #fscustombar,.vwrap.fs-custom:-webkit-full-screen #fscustombar{display:flex}
  #fscustombar.hide{opacity:0;pointer-events:none}
  .vwrap.fs-locked #fscustombar{display:none!important}
  #fscustombar input[type=range]{width:86px;accent-color:#38bdf8;touch-action:manipulation}
  #fscustombar button{border:1px solid rgba(140,190,255,.4);background:rgba(10,35,70,.92);color:#dbeafe;border-radius:999px;padding:3px 8px;min-height:24px;font-size:10px;cursor:pointer;touch-action:manipulation}
  /* 全屏性能：去掉 SVG 锐化滤镜和影院暗角叠层（逐帧合成最吃 GPU，是切换/操作卡顿主因），
     只留便宜的色彩层；退出全屏自动恢复原效果 */
  body.hd-sharp .vwrap:fullscreen video,body.hd-sharp .vwrap:-webkit-full-screen video{filter:contrast(1.03) saturate(1.05) brightness(1.01)}
  body.cinema.hd-sharp .vwrap:fullscreen video,body.cinema.hd-sharp .vwrap:-webkit-full-screen video{filter:contrast(1.05) saturate(1.08) brightness(1.01)}
  body.cinema .vwrap:fullscreen::after,body.cinema .vwrap:-webkit-full-screen::after{display:none}
  /* 不能给全屏容器 contain:paint / overflow:hidden：会把向左外扩进挖孔区的画面裁掉，
     左边黑边就永远修不掉（上一版正是被它裁的）。只留 layout 隔离 */
  .vwrap:fullscreen,.vwrap:-webkit-full-screen{contain:layout;overflow:visible!important}
  /* 横屏区文字做小、图标点缀，排版紧凑不占地方 */
  #cinemabar #fsbtn{padding:3px 8px;min-height:26px;font-size:10.5px;border-radius:999px}
  #fsmodebar{display:inline-flex;align-items:center;gap:3px;padding:2px 3px;font-size:10.5px}
  #fsmodebar .fsmode,#fsmodeToggle{padding:3px 7px;min-height:24px;font-size:10px;border-radius:999px;line-height:1.2}
  /* 折叠式：默认只露当前档，点开才展开三档，选完自动收起 */
  #fsmodeOpts{display:none;align-items:center;gap:4px}
  #fsmodebar.open #fsmodeOpts{display:inline-flex}
  /* 浮层不用毛玻璃 backdrop-filter（盖在视频上逐帧模糊，卡顿+点按迟钝），改实底色；
     contain 隔离重绘，opacity 只走合成层 */
  #fsoverlay{position:absolute;top:8px;right:8px;z-index:5;display:none;gap:5px;align-items:center;flex-wrap:wrap;justify-content:flex-end;max-width:calc(100vw - 44px);background:rgba(4,18,38,.88);border:1px solid rgba(125,211,252,.45);border-radius:999px;padding:3px 4px;contain:layout paint;will-change:opacity}
  .vwrap:fullscreen #fsoverlay,.vwrap:-webkit-full-screen #fsoverlay{display:flex}
  #fsoverlay.hide{opacity:0;pointer-events:none}
  #fsoverlay button{border:1px solid rgba(140,190,255,.4);background:rgba(10,35,70,.92);color:#dbeafe;border-radius:999px;padding:4px 8px;min-height:28px;font-size:10px;line-height:1.2;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  /* 小锁：很小一个，横屏全屏时左上角半透明常驻；锁定时只剩它，点它解锁 */
  #fslock{position:absolute;top:8px;left:8px;z-index:6;display:none;width:20px;height:20px;padding:0;border-radius:50%;border:1px solid rgba(140,190,255,.35);background:rgba(4,18,38,.55);color:#dbeafe;font-size:9px;line-height:1;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;opacity:.75;contain:layout paint}
  .vwrap:fullscreen #fslock,.vwrap:-webkit-full-screen #fslock{display:block}
  .vwrap.fs-locked #fslock{opacity:1;background:rgba(2,132,199,.85);border-color:#38bdf8}
  .vwrap.fs-locked #fsoverlay{opacity:0!important;pointer-events:none!important}
  #fsoverlay button.on{background:#0284c7;color:#fff;border-color:#38bdf8;font-weight:700}
  .fsmode.on{background:#0284c7!important;color:#fff!important}
  /* 详细统计（YouTube 式）：横屏全屏左上小面板，实测数据、每秒刷新，不挡手势 */
  #fsstats{position:absolute;top:36px;left:8px;z-index:4;display:none;max-width:min(80vw,370px);background:rgba(0,0,0,.74);color:#f1f5f9;border:1px solid rgba(125,211,252,.35);border-radius:8px;padding:8px 10px;font-size:11px;line-height:1.6;pointer-events:none;white-space:pre-line;contain:layout paint}
  .vwrap:fullscreen #fsstats.show,.vwrap:-webkit-full-screen #fsstats.show{display:block}
  .vwrap.fs-locked #fsstats{display:none!important}</style>
  <span class="qnow" id="pingnow" title="当前线路延迟（实测 ping）" style="padding:4px 9px;font-size:12px"><span id="pingdot"></span><span id="pingtxt">-- ms</span></span></div>
  <div class="btnrow" id="volbar"><span class="qnow" id="volnow">🔊 音量：100%</span>
  <input type="range" class="vol" id="volslider" min="0" max="160" step="5" value="100" aria-label="音量增益"></div>`;
const cinemaScript = `
    // 音量增益：WebAudio GainNode 放大到 160%（+limiter 防削波），默认 100%，记住设置。
    // 懒初始化：没动过滑杆且记住的是 100% 时不接管音频，零影响；动了/记住非 100% 才接管。
    // 音画同步的独立音轨也走同一个增益（window.__gainConnect 由同步代码创建音轨时调用）。
    (function(){
      const slider=document.getElementById('volslider'),volnow=document.getElementById('volnow');
      const el=document.getElementById('player');
      if(!el)return;
      // 分享页默认直通：每次打开先 100%+影院关，不自动接管音频（电视台保持记住的设置）。
      // 之前记住的增益/影院一打开就接管，压缩抽吸+展宽混响正是忽大忽小、口型漂移的主因；
      // 需要时用户在本页手动开，关回 100%/影院关即回到直通路。
      const isShare=location.pathname.startsWith('/s/');
      let vol=isShare?100:Math.max(0,Math.min(160,parseInt(localStorage.getItem('volgain')||'100',10)||100));
      let cinema=isShare?false:localStorage.getItem('cinema-mode')==='1';
      const cinemaBtn=document.getElementById('cinemabtn'),cinemaNow=document.getElementById('cinemanow');
      let actx=null,gainNode=null,cinemaIn=null,bypassGain=null;const connected=new WeakSet();
      const cinemaLabel=()=>{
        document.body.classList.toggle('cinema',cinema);
        if(cinemaBtn){cinemaBtn.classList.toggle('on',cinema);
          cinemaBtn.setAttribute('aria-pressed',cinema?'true':'false');
          cinemaBtn.textContent=(cinema?'✓ ':'')+'🎬 家庭影院模式：'+(cinema?'开':'关');}
        if(cinemaNow)cinemaNow.textContent=cinema?'🎬 影院音效已开（虚拟环绕）':'默认直通 · 需要时开影院';
      };
      const label=()=>{if(volnow)volnow.textContent='🔊 音量：'+vol+'%'+(vol>100?'（增益）':vol===100&&!cinema?'（直通）':'');if(slider)slider.value=vol;};
      const connect=target=>{
        if(!actx||!target||connected.has(target))return;
        try{actx.createMediaElementSource(target).connect(gainNode);connected.add(target);}catch{}
      };
      window.__gainConnect=connect;
      const routeCinema=()=>{
        if(!actx||!cinemaIn||!bypassGain)return;
        const t=actx.currentTime;
        cinemaIn.gain.setTargetAtTime(cinema?1:0,t,0.05);
        bypassGain.gain.setTargetAtTime(cinema?0.5:1,t,0.05);
      };
      const ensure=()=>{
        if(actx){if(actx.state==='suspended')actx.resume().catch(()=>{});routeCinema();return true;}
        try{
          actx=new (window.AudioContext||window.webkitAudioContext)();
          gainNode=actx.createGain();gainNode.gain.value=vol/100;
          const comp=actx.createDynamicsCompressor();
          // 压缩只走影院路且更克制（2:1、慢攻慢放），防抽吸忽大忽小；
          // 直通路完全不进压缩器，只过 -1dB limiter 防增益削波，100% 时等于原生声音
          comp.threshold.value=-20;comp.ratio.value=2;comp.knee.value=24;
          comp.attack.value=0.03;comp.release.value=0.8;
          const limiter=actx.createDynamicsCompressor();
          limiter.threshold.value=-1;limiter.ratio.value=20;limiter.knee.value=0;
          limiter.attack.value=0.001;limiter.release.value=0.12;
          comp.connect(limiter);limiter.connect(actx.destination);
          bypassGain=actx.createGain();gainNode.connect(bypassGain);bypassGain.connect(limiter);
          cinemaIn=actx.createGain();gainNode.connect(cinemaIn);
          const bass=actx.createBiquadFilter();bass.type='lowshelf';bass.frequency.value=120;bass.gain.value=2.5;
          const voice=actx.createBiquadFilter();voice.type='peaking';voice.frequency.value=2500;voice.Q.value=0.9;voice.gain.value=2;
          const treble=actx.createBiquadFilter();treble.type='highshelf';treble.frequency.value=8000;treble.gain.value=1;
          cinemaIn.connect(bass);bass.connect(voice);voice.connect(treble);
          // 立体声展宽：L'=L+k(L-R), R'=R+k(R-L)，k=0.08 弱展宽，避免中置人声被抵消只剩配音
          const split=actx.createChannelSplitter(2),merge=actx.createChannelMerger(2),k=0.08;
          const gLL=actx.createGain(),gLR=actx.createGain(),gRL=actx.createGain(),gRR=actx.createGain();
          gLL.gain.value=1+k;gLR.gain.value=-k;gRL.gain.value=-k;gRR.gain.value=1+k;
          treble.connect(split);
          split.connect(gLL,0);split.connect(gRL,0);split.connect(gLR,1);split.connect(gRR,1);
          gLL.connect(merge,0,0);gLR.connect(merge,0,0);gRL.connect(merge,0,1);gRR.connect(merge,0,1);
          const cinemaOut=actx.createGain();cinemaOut.gain.value=0.65; // 与干声直通 0.5 混合，保留原音/人声
          merge.connect(cinemaOut);cinemaOut.connect(comp);
          // 适度混响：生成 1.2s 衰减脉冲，湿声 8%，营造空间感不糊
          try{
            const len=Math.floor(actx.sampleRate*0.8),imp=actx.createBuffer(2,len,actx.sampleRate);
            for(let ch=0;ch<2;ch++){const d=imp.getChannelData(ch);
              for(let i=0;i<len;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/len,2.6);}
            const verb=actx.createConvolver();verb.buffer=imp;
            const wet=actx.createGain();wet.gain.value=0.01;
            treble.connect(verb);verb.connect(wet);wet.connect(cinemaOut);
          }catch{}
          routeCinema();
          connect(el);connect(window.__syncAudioEl);
          if(actx.state==='suspended')actx.resume().catch(()=>{});
          return true;
        }catch{actx=null;return false;}
      };
      const apply=()=>{
        label();localStorage.setItem('volgain',String(vol));
        if(vol===100&&!cinema&&!actx)return; // 默认不动音频链
        // 跨域直连流接 WebAudio 会被浏览器静音（无 CORS）：不接管，提示开代理
        try{const src=el.currentSrc||el.src;
          // 分享页播放直链 /p/ 带 CORS 头且元素 crossorigin=anonymous，跨线路也能接管不静音；
          // 电视台直连跨域流没有 CORS，仍不接管
          if(src&&new URL(src,location.href).origin!==location.origin&&!new URL(src,location.href).pathname.startsWith('/p/')){
            if(cinemaNow)cinemaNow.textContent='⚠️ 直连跨域流不能开影院音效，开服务器代理转发即可';
            return;}}catch{}
        if(ensure())gainNode.gain.setTargetAtTime(vol/100,actx.currentTime,0.08);
        else el.volume=Math.min(1,vol/100); // WebAudio 不可用兜底（最高 100%）
      };
      if(slider)slider.addEventListener('input',()=>{vol=Math.max(0,Math.min(160,parseInt(slider.value,10)||100));apply();});
      if(cinemaBtn)cinemaBtn.addEventListener('click',()=>{
        cinema=!cinema;localStorage.setItem('cinema-mode',cinema?'1':'0');
        cinemaLabel();
        if(cinema||actx)apply(); // 开影院接管音效链；关时切回直通
      });
      // 记住的增益/影院模式：首次播放（用户手势）时接管
      el.addEventListener('play',()=>{if(vol!==100||cinema)apply();});
      cinemaLabel();label();
      // HD 增强：锐化+轻去噪（SVG 滤镜）+对比/饱和微调，可与影院模式叠加，记住设置。
      // SVG 滤镜在 iOS Safari 上对 video 可能异常，只在非 iOS 启用锐化层，色彩层全平台。
      let hd=localStorage.getItem('hd-enhance')==='1';
      const hdBtn=document.getElementById('hdbtn');
      const hdLabel=()=>{
        const ios=/iPad|iPhone|iPod/.test(navigator.userAgent);
        document.body.classList.toggle('hd',hd);
        document.body.classList.toggle('hd-sharp',hd&&!ios);
        if(hdBtn){hdBtn.classList.toggle('on',hd);
          hdBtn.setAttribute('aria-pressed',hd?'true':'false');
          hdBtn.textContent=(hd?'✓ ':'')+'✨ HD 增强：'+(hd?'开':'关');}
      };
      if(hdBtn)hdBtn.addEventListener('click',()=>{
        hd=!hd;localStorage.setItem('hd-enhance',hd?'1':'0');hdLabel();
      });
      hdLabel();
      // 线路延迟小圆点：实测 ping 当前线路 /ping 往返 ms（2 次取最小），
      // 切线路后自动重测，每 30 秒刷新；圆点动态闪烁：绿<=400 橙401-1000 红>1000。
      // 对应关系铁律（2026-12-18 用户报切到 IDX 还显示 Cloudflare 延迟）：
      // ①一切换立即把徽章改成「新线路 测速中…」灰点，绝不残留上一条的 ms/名称；
      // ②每次测速带序号+线路 id，旧测速晚到/中途切走直接作废，不覆盖新结果；
      // ③不再等 6 秒、不再因缓冲跳过（旧版正是这两条让旧值挂很久），
      //   ping 只是个小 JSON，900ms 后测 2 次不抢视频带宽。
      const pingEl=document.getElementById('pingnow');
      const pingDot=document.getElementById('pingdot'),pingTxt=document.getElementById('pingtxt');
      if(pingEl){
        const lineNames={was:'华盛顿',sfo:'旧金山',sin:'新加坡',dal:'达拉斯',fra:'法兰克福'};
        let pingSeq=0,pingTimer=null;
        const curLineId=()=>{if(window.__lineId)return window.__lineId;
          const sv=localStorage.getItem('play-line');
          // 记住的线路已被剔除（页面上没这个按钮）时按华盛顿测，不挂旧线路名
          return (sv&&document.querySelector('[data-line="'+sv+'"]'))?sv:'was';};
        const lineNameOf=id=>{const lb=document.querySelector('[data-line="'+id+'"]');
          return (lb&&lb.dataset.name)||lineNames[id]||id;};
        const showPending=id=>{if(pingTxt)pingTxt.textContent=lineNameOf(id)+' 测速中…';
          if(pingDot){pingDot.style.background='#94a3b8';pingDot.style.boxShadow='0 0 8px #94a3b8';}
          pingEl.style.color='';pingEl.style.borderColor='';};
        const measure=async()=>{
          if(document.hidden||document.fullscreenElement||document.webkitFullscreenElement)return;
          const mySeq=++pingSeq;
          const id=curLineId();
          const base=window.__lineBase||'';
          const still=()=>mySeq===pingSeq&&curLineId()===id;
          let best=null,opaque=false;
          // 外部线路（如 IDX 预览域名）的 /ping 可能不带 CORS 头，普通跨域
          // fetch 会被浏览器拦下报测不到；失败后改 no-cors 不透明请求再测
          // 一次真实往返（读不到响应内容，但往返时间是实测的）。
          for(let i=0;i<2;i++){
            if(!still())return;
            const url=base+'/ping?via='+encodeURIComponent(id)+'&r='+Date.now()+'_'+i;
            let t0=performance.now();
            try{await fetch(url,{cache:'no-store',mode:opaque?'no-cors':'cors'});}
            catch{
              if(!still())return;
              if(opaque)break;
              opaque=true;t0=performance.now();
              try{await fetch(url+'_nc',{cache:'no-store',mode:'no-cors'});}
              catch{break;}
            }
            if(!still())return; // 测速途中切了线路：旧结果作废，绝不覆盖新线路
            const ms=Math.round(performance.now()-t0);
            if(best===null||ms<best)best=ms;
          }
          if(!still())return;
          if(best===null){if(pingTxt)pingTxt.textContent=lineNameOf(id)+' 测不到';
            if(pingDot){pingDot.style.background='#94a3b8';pingDot.style.boxShadow='0 0 8px #94a3b8';}return;}
          if(pingTxt)pingTxt.textContent=lineNameOf(id)+' '+best+' ms';
          const c=best<=400?'#22c55e':best<=1000?'#f97316':'#ef4444';
          if(pingDot){pingDot.style.background=c;pingDot.style.boxShadow='0 0 10px '+c+',0 0 4px '+c;}
          pingEl.style.color=c;
          pingEl.style.borderColor=c+'88';
        };
        window.__measurePing=measure;
        // 切线路入口（分享页/电视台 apply 里调用，点按钮的兜底监听也在下面）：
        // 立即清旧值显示新线路测速中，900ms 后只测新线路。
        window.__pingLineChanged=id=>{
          pingSeq++; // 作废在途旧测速
          showPending(id||curLineId());
          clearTimeout(pingTimer);
          pingTimer=setTimeout(measure,900);
        };
        showPending(curLineId());
        setTimeout(measure,1200);
        setInterval(measure,60000); // 主控低频：延迟60秒测
        document.addEventListener('click',e=>{
          const b=e.target.closest&&e.target.closest('[data-line]');
          if(b&&!b.disabled)window.__pingLineChanged(b.dataset.line);
        });
      }
      // 横屏全屏：点按钮进全屏并锁定横屏（安卓 Chrome 支持；iOS 不支持锁方向，
      // 走原生全屏、手动转横屏），退出全屏自动解锁方向。分享页与电视台共用。
      const fsBtn=document.getElementById('fsbtn');
      if(fsBtn){
        if(!el||el.tagName!=='VIDEO'){fsBtn.style.display='none';const mb=document.getElementById('fsmodebar');if(mb)mb.style.display='none';}
        else{
          const wrap=el.closest('.vwrap')||el;
          // 三档画面：原屏(contain完整不裁) / 填满(3200×1440=20:9舞台cover铺满) / 手动调试
          // (捏合缩放1~3倍+拖动移位，双击或点「自动」复位)。记住选择。
          let fsMode=localStorage.getItem('fs-mode')||'original';
          if(!['original','fill','wide','manual','custom'].includes(fsMode))fsMode='original';
          let mScale=1,mX=0,mY=0,rafPending=false;
          // 双手自定义：左右宽 cSX / 上下高 cSY 独立缩放 + 移位 cX/cY，记住设置下次直接满屏
          let cSX=1,cSY=1,cX=0,cY=0;
          try{const saved=JSON.parse(localStorage.getItem('fs-custom')||'null');
            if(saved){cSX=Math.max(.5,Math.min(2.5,+saved.sx||1));cSY=Math.max(.5,Math.min(2.5,+saved.sy||1));
              cX=Math.max(-500,Math.min(500,+saved.x||0));cY=Math.max(-500,Math.min(500,+saved.y||0));}}catch{}
          const saveCustom=()=>{try{localStorage.setItem('fs-custom',JSON.stringify({sx:cSX,sy:cSY,x:cX,y:cY}));}catch{}};
          // 手势位移用 rAF 合并到一帧只写一次 transform（translate3d 走 GPU 合成），
          // 避免 pointermove 高频直写样式造成拖动卡顿/跟手迟钝
          const applyTransform=()=>{
            if(rafPending)return;rafPending=true;
            requestAnimationFrame(()=>{rafPending=false;
              el.style.transform=fsMode==='custom'
                ?'translate3d('+cX+'px,'+cY+'px,0) scale('+cSX+','+cSY+')'
                :(fsMode==='manual'&&(mScale!==1||mX||mY))
                ?'translate3d('+mX+'px,'+mY+'px,0) scale('+mScale+')':'';
            });
          };
          const autoFit=()=>{if(fsMode==='custom'){cSX=1;cSY=1;cX=0;cY=0;saveCustom();syncCustomBar();}
            mScale=1;mX=0;mY=0;applyTransform();}; // 手动/自定义自动复位
          // 挖孔超扫描（JS 兜底）：env(safe-area-inset-*) 读不到时，安卓仍可能把全屏
          // 视口缩进摄像头安全区、左边留黑边。按物理屏 screen 长短边与 innerWidth/Height
          // 的差值，把填满/宽屏画面向外扩到物理边缘；探针读到 insets 就按真实值分配，
          // 读不到时差值全给摄像头侧（横屏主方向 angle 90/未知=左侧，270=右侧）。
          const readInsets=()=>{
            try{
              const p=document.createElement('div');
              p.style.cssText='position:fixed;visibility:hidden;pointer-events:none;'
                +'padding-left:env(safe-area-inset-left,0px);padding-right:env(safe-area-inset-right,0px);'
                +'padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
              document.body.appendChild(p);
              const cs=getComputedStyle(p);
              const v={l:parseFloat(cs.paddingLeft)||0,r:parseFloat(cs.paddingRight)||0,
                t:parseFloat(cs.paddingTop)||0,b:parseFloat(cs.paddingBottom)||0};
              p.remove();return v;
            }catch{return{l:0,r:0,t:0,b:0};}
          };
          const clearOverscan=()=>{el.style.left='';el.style.top='';el.style.width='';el.style.height='';};
          const applyOverscan=()=>{
            const inFsNow=!!(document.fullscreenElement||document.webkitFullscreenElement);
            if(!inFsNow||(fsMode!=='fill'&&fsMode!=='wide'&&fsMode!=='custom')){clearOverscan();return;}
            try{
              const iw=window.innerWidth||0,ih=window.innerHeight||0;
              if(!iw||!ih||iw<ih){clearOverscan();return;} // 只处理横屏
              const sw=(screen&&screen.width)||0,sh=(screen&&screen.height)||0;
              const fullW=Math.max(sw,sh),fullH=Math.min(sw,sh);
              let ins=readInsets();
              let diffW=Math.max(0,fullW-iw),diffH=Math.max(0,fullH-ih);
              // 探针值与差值取大者（CSS env 已外扩时 JS 内联同值覆盖，不重复叠加）
              let L=Math.max(ins.l,0),R=Math.max(ins.r,0),T=Math.max(ins.t,0),B=Math.max(ins.b,0);
              if(diffW>L+R){ // env 没报全：剩余差值给摄像头侧
                const rest=diffW-(L+R);
                const angle=(screen.orientation&&screen.orientation.angle);
                if(angle===270)R+=rest;else L+=rest;
              }
              if(diffH>T+B)B+=diffH-(T+B);
              // 宽屏再大量外扩：实测差值/env 在部分机型都报 0，黑边却还在（浏览器把
              // 全屏画面缩进安全区但不报告）。宽屏档无条件向摄像头侧多扩 8% 屏宽
              // （48~120px），硬贴进左边黑边；右边同步加宽保持贴边，拉伸多一点而已
              if(fsMode==='wide'||fsMode==='custom'){
                const extra=Math.max(48,Math.min(120,Math.round(iw*0.08)));
                const ang=(screen.orientation&&screen.orientation.angle);
                if(ang===270)R+=extra;else L+=extra;
              }
              if(!L&&!R&&!T&&!B){clearOverscan();return;}
              el.style.left=(-L)+'px';el.style.top=(-T)+'px';
              el.style.width=(iw+L+R)+'px';el.style.height=(ih+T+B)+'px';
            }catch{clearOverscan();}
          };
          const modeBar=document.getElementById('fsmodebar');
          const modeToggle=document.getElementById('fsmodeToggle');
          const modeNow=document.getElementById('fsmodeNow');
          const modeNames={original:'🖼️ 原屏',fill:'🔲 填满',wide:'↔️ 宽屏',manual:'✋ 手动',custom:'🤲 自定义'};
          if(modeToggle&&modeBar)modeToggle.addEventListener('click',()=>{
            const open=modeBar.classList.toggle('open');
            modeToggle.setAttribute('aria-expanded',open?'true':'false');
          });
          // 三档按钮只查一次缓存（浮层按钮建好后补进来），切换时不再全文档 querySelectorAll
          const modeBtns=[...document.querySelectorAll('[data-fsmode]')];
          let modeInited=false;
          const setMode=m=>{
            if(modeInited&&m===fsMode){ // 同档重复点不做无用功，防操作失灵感
              if(modeBar)modeBar.classList.remove('open');
              if(modeToggle)modeToggle.setAttribute('aria-expanded','false');
              return;
            }
            modeInited=true;
            fsMode=m;try{localStorage.setItem('fs-mode',m);}catch{}
            if(modeNow)modeNow.textContent=modeNames[m]||m;
            if(modeBar)modeBar.classList.remove('open'); // 选完自动折叠收起
            if(modeToggle)modeToggle.setAttribute('aria-expanded','false');
            wrap.classList.toggle('fs-fill',m==='fill');
            wrap.classList.toggle('fs-wide',m==='wide');
            wrap.classList.toggle('fs-manual',m==='manual');
            wrap.classList.toggle('fs-custom',m==='custom');
            if(m==='manual'||m==='custom')applyTransform();else autoFit();
            if(m==='custom')syncCustomBar();
            applyOverscan();
            modeBtns.forEach(b=>{
              const on=b.dataset.fsmode===m;
              b.classList.toggle('on',on);b.setAttribute('aria-pressed',on?'true':'false');
            });
          };
          modeBtns.forEach(b=>
            b.addEventListener('click',()=>setMode(b.dataset.fsmode)));
          // 全屏内浮层：切三档+自动复位+退出，点画面显示、2.5秒自动隐藏
          const overlay=document.createElement('div');overlay.id='fsoverlay';
          overlay.innerHTML='<button type="button" data-fsmode="original" title="原屏：完整画面不裁切">🖼️ 原屏</button>'
            +'<button type="button" data-fsmode="fill" title="填满：按 3200×1440（20:9）比例铺满">🔲 填满</button>'
            +'<button type="button" data-fsmode="wide" title="宽屏填满：左右上下延伸到边缘拉伸铺满">↔️ 宽屏</button>'
            +'<button type="button" data-fsmode="manual" title="手动调试：拖动移位、双指缩放">✋ 手动</button>'
            +'<button type="button" data-fsmode="custom" title="双手自定义满屏：双指横拉宽、纵拉高，单指拖动">🤲 自定义</button>'
            +'<button type="button" id="fsstatsbtn" title="查看详细统计：分辨率/帧/缓冲/连接速度">📊 详细</button>'
            +'<button type="button" id="fsauto" title="自动调试复位">✨ 自动</button>'
            +'<button type="button" id="fsexit">✕ 退出</button>';
          wrap.appendChild(overlay);
          // 自定义调节条：宽/高滑杆精调 + 复位；双指捏合是主操作，滑杆兜底对齐四边
          const customBar=document.createElement('div');customBar.id='fscustombar';
          customBar.innerHTML='<span>🤲 双指横拉宽·纵拉高·单指拖</span><label>↔宽 <input type="range" id="fscustomw" min="50" max="250" step="1" aria-label="左右宽度"></label><label>↕高 <input type="range" id="fscustomh" min="50" max="250" step="1" aria-label="上下高度"></label><button type="button" id="fscustomreset">复位</button>';
          wrap.appendChild(customBar);
          const customW=customBar.querySelector('#fscustomw'),customH=customBar.querySelector('#fscustomh');
          const syncCustomBar=()=>{if(customW)customW.value=Math.round(cSX*100);if(customH)customH.value=Math.round(cSY*100);};
          if(customW)customW.addEventListener('input',e=>{e.stopPropagation();cSX=Math.max(.5,Math.min(2.5,(+customW.value||100)/100));saveCustom();applyTransform();pokeOverlay();});
          if(customH)customH.addEventListener('input',e=>{e.stopPropagation();cSY=Math.max(.5,Math.min(2.5,(+customH.value||100)/100));saveCustom();applyTransform();pokeOverlay();});
          const customReset=customBar.querySelector('#fscustomreset');
          if(customReset)customReset.addEventListener('click',e=>{e.stopPropagation();autoFit();pokeOverlay();});
          customBar.addEventListener('pointerdown',e=>e.stopPropagation());
          overlay.querySelectorAll('[data-fsmode]').forEach(b=>{modeBtns.push(b);
            b.addEventListener('click',e=>{e.stopPropagation();setMode(b.dataset.fsmode);pokeOverlay();});});
          overlay.querySelector('#fsauto').addEventListener('click',e=>{e.stopPropagation();autoFit();pokeOverlay();});
          overlay.querySelector('#fsexit').addEventListener('click',e=>{e.stopPropagation();fsBtn.click();});
          // 小锁（左上角，很小一个）：点锁后锁定观看——隐藏原生控制条和浮层，
          // 画面点按/拖动全部拦截防误触暂停快进，只剩小锁，点它解锁；横屏方向保持锁定
          const lockBtn=document.createElement('button');
          lockBtn.type='button';lockBtn.id='fslock';lockBtn.textContent='🔓';
          lockBtn.title='锁定屏幕观看';lockBtn.setAttribute('aria-label','锁定屏幕观看');
          lockBtn.setAttribute('aria-pressed','false');
          wrap.appendChild(lockBtn);
          let fsLocked=false,controlsWereOn=true;
          const setLocked=on=>{
            fsLocked=on;
            wrap.classList.toggle('fs-locked',on);
            lockBtn.textContent=on?'🔒':'🔓';
            lockBtn.title=on?'解锁':'锁定屏幕观看';
            lockBtn.setAttribute('aria-label',on?'解锁':'锁定屏幕观看');
            lockBtn.setAttribute('aria-pressed',on?'true':'false');
            if(on){controlsWereOn=!!el.controls;el.controls=false;overlay.classList.add('hide');}
            else{el.controls=controlsWereOn;pokeOverlay();}
          };
          lockBtn.addEventListener('click',e=>{e.stopPropagation();setLocked(!fsLocked);});
          lockBtn.addEventListener('pointerdown',e=>e.stopPropagation());
          // 锁定时在捕获阶段拦掉画面手势（小锁除外），防误触
          ['pointerdown','click','dblclick','touchstart'].forEach(ev=>
            wrap.addEventListener(ev,e=>{
              if(!fsLocked||e.target===lockBtn)return;
              e.preventDefault();e.stopPropagation();
            },true));
          let overlayTimer=null,lastPoke=0;
          const pokeOverlay=()=>{
            if(fsLocked)return;
            const now=Date.now();
            overlay.classList.remove('hide');customBar.classList.remove('hide');
            if(now-lastPoke<400)return; // 节流：连点不反复清/设定时器
            lastPoke=now;clearTimeout(overlayTimer);
            overlayTimer=setTimeout(()=>{overlay.classList.add('hide');customBar.classList.add('hide');},2500);
          };
          wrap.addEventListener('pointerdown',pokeOverlay,{passive:true});

          // 详细统计（参考 YouTube「统计信息」）：横屏全屏浮层点「📊 详细」开关，
          // 分辨率/帧/丢帧/缓冲/连接速度全是浏览器实测，测不到的如实写测不到，不编数。
          const inFs=()=>!!(document.fullscreenElement||document.webkitFullscreenElement);
          const statsEl=document.createElement('div');statsEl.id='fsstats';
          wrap.appendChild(statsEl);
          const statsBtn=overlay.querySelector('#fsstatsbtn');
          let statsOn=false;try{statsOn=localStorage.getItem('fs-stats')==='1';}catch{}
          let statsTimer=null,prevFrames=null,prevFrameAt=0,prevResBytes=null,prevResAt=0,lastFps=null,lastSpeed=null;
          try{if(performance.setResourceTimingBufferSize)performance.setResourceTimingBufferSize(500);}catch{}
          const fmtT=t=>{if(!isFinite(t)||t<0)return '--:--';t=Math.floor(t);
            const h=Math.floor(t/3600),m=Math.floor(t%3600/60),ss=t%60;
            return (h?h+':':'')+String(m).padStart(2,'0')+':'+String(ss).padStart(2,'0');};
          const resBytes=()=>{
            try{let sum=0,any=false;
              for(const e of performance.getEntriesByType('resource')){
                if(!(e.name.includes('/p/')||e.name.includes('/tv/proxy')||e.name.includes('.m3u8')||e.name.includes('.ts')||e.name.includes('.m4s')))continue;
                const b=e.transferSize||e.encodedBodySize||0;if(b>0){sum+=b;any=true;}
              }
              return any?sum:null;
            }catch{return null;}
          };
          const updateStats=()=>{
            if(!statsOn||fsLocked)return;
            const now=performance.now();
            let fps=lastFps;
            try{const q=el.getVideoPlaybackQuality&&el.getVideoPlaybackQuality();
              if(q){if(prevFrames!==null&&now>prevFrameAt&&!el.paused){
                  const f=(q.totalVideoFrames-prevFrames)/((now-prevFrameAt)/1000);
                  if(f>=0&&f<240)fps=Math.round(f);}
                prevFrames=q.totalVideoFrames;prevFrameAt=now;lastFps=fps;
                var totalFrames=q.totalVideoFrames,droppedFrames=q.droppedVideoFrames;
              }}catch{}
            const rb=resBytes();
            if(rb!==null&&prevResBytes!==null&&now>prevResAt){
              const d=rb-prevResBytes;
              lastSpeed=d>=0?d*8/((now-prevResAt)/1000):null; // 条目被淘汰时本秒不报假数
            }
            if(rb!==null){prevResBytes=rb;prevResAt=now;}
            let ahead=0;try{for(let i=0;i<el.buffered.length;i++){
              if(el.buffered.start(i)<=el.currentTime+0.5&&el.buffered.end(i)>el.currentTime)
                ahead=Math.max(ahead,el.buffered.end(i)-el.currentTime);}}catch{}
            const rect=el.getBoundingClientRect(),dpr=window.devicePixelRatio||1;
            const qnow=document.getElementById('qnow');
            const lineBtn=document.querySelector('[data-line].on');
            const src=el.currentSrc||el.src||'';
            const fmt=(src.includes('.m3u8')||src.includes('/tv/proxy'))?'HLS 直播':src.includes('/p/')?'MP4 直链':'--';
            const conn=navigator.connection||{};
            const state=el.ended?'已结束':el.paused?'暂停':el.readyState<3?'缓冲中':'播放中';
            const lines=[
              '📊 详细统计',
              '分辨率 '+(el.videoWidth?el.videoWidth+'×'+el.videoHeight:'测不到')
                +(qnow?' · '+qnow.textContent.replace('当前：','档位 '):'')
                +' · 画面 '+(modeNames[fsMode]||fsMode),
              '显示 '+Math.round(rect.width*dpr)+'×'+Math.round(rect.height*dpr)
                +'（视口 '+Math.round(rect.width)+'×'+Math.round(rect.height)+' ×'+dpr+'）',
              '帧率 '+(fps===null||fps===undefined?'测不到':fps+' fps')
                +(typeof totalFrames==='number'?' · 总帧 '+totalFrames+' / 丢帧 '+(droppedFrames||0):''),
              '缓冲 '+ahead.toFixed(1)+'s · 进度 '+fmtT(el.currentTime)
                +(isFinite(el.duration)&&el.duration?' / '+fmtT(el.duration):'（直播）')
                +' · 倍速 '+el.playbackRate+'x',
              '连接速度 '+(lastSpeed===null?'测不到（浏览器未提供下载量）'
                :(lastSpeed>=1e6?(lastSpeed/1e6).toFixed(2)+' Mbps':Math.round(lastSpeed/1e3)+' Kbps')+'（实测下载）'),
              '网络 '+(conn.effectiveType||'测不到')
                +(conn.downlink?' · 下行估计 '+conn.downlink+' Mbps':'')
                +(conn.rtt?' · RTT '+conn.rtt+'ms':''),
              '格式 '+fmt+' · 音量 '+Math.round((el.muted?0:el.volume)*100)+'% · '+state
                +(lineBtn&&lineBtn.dataset.name?' · 线路 '+lineBtn.dataset.name:''),
              '时间 '+new Date().toLocaleString('zh-CN',{hour12:false}),
            ];
            statsEl.textContent=lines.join('\\n');
          };
          const startStats=()=>{if(statsTimer||!statsOn)return;
            prevFrames=null;prevResBytes=null;lastFps=null;lastSpeed=null;
            updateStats();statsTimer=setInterval(updateStats,1000);};
          const stopStats=()=>{if(statsTimer){clearInterval(statsTimer);statsTimer=null;}};
          const setStats=on=>{
            statsOn=on;try{localStorage.setItem('fs-stats',on?'1':'0');}catch{}
            statsEl.classList.toggle('show',on);
            if(statsBtn){statsBtn.classList.toggle('on',on);
              statsBtn.setAttribute('aria-pressed',on?'true':'false');}
            if(on&&inFs())startStats();else stopStats();
          };
          if(statsBtn)statsBtn.addEventListener('click',e=>{
            e.stopPropagation();setStats(!statsOn);pokeOverlay();});
          setStats(statsOn);
          // 手动调试手势：单指拖动、双指捏合缩放、双击自动复位（仅全屏+手动档）
          const pointers=new Map();let pinchDist=0,pinchDX=0,pinchDY=0,pinchMid=null,lastTap=0;
          el.addEventListener('pointerdown',e=>{
            if(fsLocked||(fsMode!=='manual'&&fsMode!=='custom')||!inFs())return;
            try{el.setPointerCapture(e.pointerId);}catch{}
            pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
            if(pointers.size===2){
              const p=[...pointers.values()];
              pinchDist=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y);
              pinchDX=Math.abs(p[0].x-p[1].x);pinchDY=Math.abs(p[0].y-p[1].y);
              pinchMid={x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2};
            }
            const now=Date.now();
            if(now-lastTap<350&&pointers.size===1)autoFit();
            lastTap=now;
          });
          el.addEventListener('pointermove',e=>{
            if(fsLocked||(fsMode!=='manual'&&fsMode!=='custom')||!inFs()||!pointers.has(e.pointerId))return;
            const prev=pointers.get(e.pointerId);
            pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
            if(pointers.size===1){
              if(fsMode==='custom'){cX+=e.clientX-prev.x;cY+=e.clientY-prev.y;}
              else{mX+=e.clientX-prev.x;mY+=e.clientY-prev.y;}
            }
            else if(pointers.size===2){
              const p=[...pointers.values()];
              if(fsMode==='custom'){
                // 双手自定义：两指横向距离变=调左右宽，纵向距离变=调上下高，
                // 双指中点移动=整体拖动，四边自己拉到贴满
                const dx=Math.abs(p[0].x-p[1].x),dy=Math.abs(p[0].y-p[1].y);
                if(pinchDX>20&&dx>0)cSX=Math.max(.5,Math.min(2.5,cSX*dx/pinchDX));
                if(pinchDY>20&&dy>0)cSY=Math.max(.5,Math.min(2.5,cSY*dy/pinchDY));
                pinchDX=dx;pinchDY=dy;
                const mid={x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2};
                if(pinchMid){cX+=mid.x-pinchMid.x;cY+=mid.y-pinchMid.y;}
                pinchMid=mid;syncCustomBar();
              }else{
                const d=Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y);
                if(pinchDist>0)mScale=Math.max(1,Math.min(3,mScale*d/pinchDist));
                pinchDist=d;
              }
            }
            applyTransform();
          });
          const endPointer=e=>{pointers.delete(e.pointerId);pinchDist=0;pinchDX=0;pinchDY=0;pinchMid=null;if(fsMode==='custom')saveCustom();};
          el.addEventListener('pointerup',endPointer);
          el.addEventListener('pointercancel',endPointer);
          setMode(fsMode);
          const fsLabel=()=>{
            const on=!!(document.fullscreenElement||document.webkitFullscreenElement);
            fsBtn.classList.toggle('on',on);
            fsBtn.setAttribute('aria-pressed',on?'true':'false');
            fsBtn.textContent=on?'✓ ⛶ 横屏全屏：开':'⛶ 横屏全屏';
          };
          let fsBusy=false;
          fsBtn.addEventListener('click',async()=>{
            if(fsBusy)return; // 防连点排队进/退全屏互相打架（操作失灵感来源）
            fsBusy=true;
            try{
              if(document.fullscreenElement||document.webkitFullscreenElement){
                if(fsLocked)setLocked(false);
                if(document.exitFullscreen)await document.exitFullscreen();
                else if(document.webkitExitFullscreen)document.webkitExitFullscreen();
                return;
              }
              if(wrap.requestFullscreen)await wrap.requestFullscreen();
              else if(wrap.webkitRequestFullscreen)wrap.webkitRequestFullscreen();
              else if(el.webkitEnterFullscreen){el.webkitEnterFullscreen();return;} // iOS 原生全屏
              else return;
              // 全屏后锁横屏；不 await 等它（部分机型 lock 迟迟不返回会拖住后续操作），
              // 不支持/被拒就保持全屏不报错
              try{const p=screen.orientation&&screen.orientation.lock&&screen.orientation.lock('landscape');
                if(p&&p.catch)p.catch(()=>{});}catch{}
            }catch{}finally{fsBusy=false;}
            fsLabel();
          });
          const onFsChange=()=>{
            // 延到下一帧再更新 UI，避开全屏切换动画期间的主线程抢占，减少卡顿
            requestAnimationFrame(()=>{fsLabel();pokeOverlay();applyOverscan();});
            setTimeout(applyOverscan,350); // 锁横屏旋转落定后再按新尺寸外扩一次
            if(document.fullscreenElement||document.webkitFullscreenElement)startStats();
            else stopStats();
            if(!(document.fullscreenElement||document.webkitFullscreenElement)){
              if(fsLocked)setLocked(false);
              pointers.clear();pinchDist=0;pinchDX=0;pinchDY=0;pinchMid=null;
              try{if(screen.orientation&&screen.orientation.unlock)screen.orientation.unlock();}catch{}
            }
          };
          document.addEventListener('fullscreenchange',onFsChange);
          document.addEventListener('webkitfullscreenchange',onFsChange);
          window.addEventListener('resize',applyOverscan);
          window.addEventListener('orientationchange',()=>setTimeout(applyOverscan,350));
          fsLabel();
        }
      }
    })();
`;
module.exports={cinemaBarHtml,cinemaScript};
