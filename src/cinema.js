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
  <span class="qnow" id="cinemanow">虚拟环绕 · 低音增强 · 人声清晰</span>
  <style>@keyframes pingdot{0%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.72)}100%{opacity:1;transform:scale(1.18)}}
  #pingdot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#94a3b8;box-shadow:0 0 8px #94a3b8;animation:pingdot 1s ease-in-out infinite;vertical-align:middle;margin-right:6px}</style>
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
      // 线路延迟小圆点：实测 ping 当前线路 /ping 往返 ms（取 3 次最小），
      // 切线路后自动重测，每 30 秒刷新；圆点动态闪烁：绿<=400 橙401-1000 红>1000
      const pingEl=document.getElementById('pingnow');
      const pingDot=document.getElementById('pingdot'),pingTxt=document.getElementById('pingtxt');
      if(pingEl){
        const lineNames={was:'华盛顿',sfo:'旧金山',sin:'新加坡',dal:'达拉斯',fra:'法兰克福'};
        let pinging=false;
        const measure=async()=>{
          if(pinging)return;pinging=true;
          const base=window.__lineBase||'';
          const id=localStorage.getItem('play-line')||'was';
          let best=null;
          for(let i=0;i<3;i++){
            const t0=performance.now();
            try{await fetch(base+'/ping?r='+Date.now()+'_'+i,{cache:'no-store'});}
            catch{break;}
            const ms=Math.round(performance.now()-t0);
            if(best===null||ms<best)best=ms;
          }
          pinging=false;
          if(best===null){if(pingTxt)pingTxt.textContent='测不到';
            if(pingDot){pingDot.style.background='#94a3b8';pingDot.style.boxShadow='0 0 8px #94a3b8';}return;}
          const lb=document.querySelector('[data-line="'+id+'"]');if(pingTxt)pingTxt.textContent=((lb&&lb.dataset.name)||lineNames[id]||'')+' '+best+' ms';
          const c=best<=400?'#22c55e':best<=1000?'#f97316':'#ef4444';
          if(pingDot){pingDot.style.background=c;pingDot.style.boxShadow='0 0 10px '+c+',0 0 4px '+c;}
          pingEl.style.color=c;
          pingEl.style.borderColor=c+'88';
        };
        window.__measurePing=measure;
        setTimeout(measure,600);
        setInterval(measure,30000);
        document.addEventListener('click',e=>{
          if(e.target.closest&&e.target.closest('[data-line]'))setTimeout(measure,400);
        });
      }
    })();
`;
module.exports={cinemaBarHtml,cinemaScript};
