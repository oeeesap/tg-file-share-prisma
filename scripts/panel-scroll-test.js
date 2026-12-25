// 面板下滑卡路线区回归：失败/暂停行限量、滚动中不重绘、国旗懒加载、横向线不锁纵滑
const s=require('fs').readFileSync('src/server.js','utf8');
const must=['__rest.slice(0,__qlim)','失败/暂停/取消','window.__lastScroll','touch-action:pan-x pan-y','loading="lazy" decoding="async" src="https://flagcdn.com/','⏳ 任务加载中','window.__thtml!==__thtml'];
for(const m of must) if(!s.includes(m)) throw new Error('missing '+m);
if(s.includes('content-visibility:')) throw new Error('content-visibility banned');
console.log('PANEL_SCROLL PASS');
