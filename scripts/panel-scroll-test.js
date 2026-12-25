// 面板下滑卡路线区回归：失败/暂停行限量、滚动中不重绘、国旗懒加载、横向线不锁纵滑
const s=require('fs').readFileSync('src/server.js','utf8');
const must=['__rest.slice(0,__qlim)','失败/暂停/取消','window.__lastScroll','touch-action:pan-x pan-y','loading="lazy" decoding="async" src="https://flagcdn.com/','⏳ 任务加载中','window.__thtml!==__thtml'];
for(const m of must) if(!s.includes(m)) throw new Error('missing '+m);
if(s.includes('content-visibility:')) throw new Error('content-visibility banned');
console.log('PANEL_SCROLL PASS');
for(const m of ['memGuardTick','memGuardState','__memDegraded','内存 ']) if(!s.includes(m)) throw new Error('missing '+m);
if(/mem\.clear\(\)/.test(s)) throw new Error('fallback store must never be cleared');
console.log('MEM_GUARD PASS');
// 2026-12-25 电报内置浏览器滑不动+账本慢塌陷回归
for(const m of ['touch-action:pan-x pan-y','overscroll-behavior-y:auto','window.__tsBusy','window.__lrBusy','refreshOfflinePanel','offlinePanelInFlight','tasksStale, mem:']) if(!s.includes(m)) throw new Error('missing '+m);
if(/^html\{overflow-y:auto\}/m.test(s)) throw new Error('html nested scroller banned');
if(s.includes('window.scrollTo(0,__sy)')) throw new Error('scrollTo yank banned');
console.log('PANEL_SCROLL_TELEGRAM_PASS');
// 2026-12-25 救账本堵:串行任务优先/health缓存/轮询让路,禁三查并行抢2连接池
for(const m of ['串行+任务优先','healthDbCache','healthDbInFlight','dedupeCountCache','setInterval(loadTotalSpeed,3000)','setTimeout(loadRecent,3500)','任务查询优先,总速度让路']) if(!s.includes(m)) throw new Error('missing '+m);
if(s.includes('withTimeout(offline.listTasks(), 10000, null),\n    withTimeout(offline.dedupeCount()')) throw new Error('parallel panel queries banned');
console.log('LEDGER_POOL_YIELD_PASS');
// 2026-12-25 任务0/剔除0/最近分享0:查空不装空、不锁死
const off=require('fs').readFileSync('src/offline.js','utf8');
for(const m of ['FROM (SELECT ${p}stream_state::jsonb AS j) _ss','listForPanel 查询失败']) if(!off.includes(m)) throw new Error('missing '+m);
const cols=off.slice(off.indexOf('const taskListCols'),off.indexOf('const TASK_LIST_COLS'));
if(cols.includes("stream_state::jsonb->'")) throw new Error('per-key jsonb cast banned in list cols');
for(const m of ['if(j.tasksStale){','账本暂时慢，任务列表自动重试中','不装空，最近分享不显示0','查空重试，不渲染成0']) if(!s.includes(m)) throw new Error('missing '+m);
console.log('PANEL_EMPTY_NOT_LOCKED_PASS');
// 2026-12-25 任务列表仍超时:state_small小键列,列表不detoast大stream_state
for(const m of ['state_small','pg_column_size(${p}stream_state) < 16384','PANEL_LIST_COLS','backfillStateSmall','smallStateOf']) if(!off.includes(m)) throw new Error('missing '+m);
if(!s.includes('withTimeout(offline.listTasks(), 25000, null)')) throw new Error('panel task timeout must not abandon at 10s and pile up');
if(!s.includes('state_small TEXT')) throw new Error('ensureTables must add state_small');
const sh=require('fs').readFileSync('src/shadow-ledger.js','utf8');
if(!sh.includes('state_small')) throw new Error('shadow schema must carry state_small');
console.log('PANEL_STATE_SMALL_PASS');
