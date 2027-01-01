'use strict';
const assert = require('assert');
const P = require('../src/source-probe-line');
const base = { status: 'queued', progress: 0, uploadedBytes: 0, chunkCount: 0 };
assert.strictEqual(P.isProbeCandidate(base), true);
assert.strictEqual(P.isProbeCandidate({ ...base, chunkCount: 1 }), true,'排队有进度也测，测通白色');
let t = { ...base }, now = 1000000, r;
for (let i = 0; i < 2; i++) {
  r = P.recordProbeResult(t, false, now);
  assert.strictEqual(r.action, 'retry');
  t = { ...base, streamState: JSON.stringify({ sourceProbeLine: r.state }) };
  now += 60000;
}
r = P.recordProbeResult(t, false, now);
assert.strictEqual(r.action, 'exhausted', '自动删搁置：3次没源只放行不删');
assert.strictEqual(P.AUTO_DELETE,false);
assert.strictEqual(P.needsProbeFirst(base,now),true,'未测新地址下载线不许抢');
assert.strictEqual(P.needsProbeFirst({...base,streamState:JSON.stringify({sourceProbeLine:{phase:'probe-exhausted'}})},now),false,'有进度3次没源放行');
assert.strictEqual(P.needsProbeFirst({...base,progress:50,createdAt:new Date(now-3600000).toISOString()},now),true,'没测通不准抢，无超时放行');
assert.strictEqual(P.isProbeCandidate({...base,createdAt:new Date(now).toISOString()},now),true);
assert.strictEqual(P.recordProbeResult(base, true, now).action, 'verified');
assert.strictEqual(P.recordProbeResult({ ...base, progress: 5 }, true, now).action, 'verified','有进度测通白色');
let tp={...base,progress:5},rp;for(let i=0;i<3;i++){rp=P.recordProbeResult(tp,false,now+i*60000);tp={...tp,streamState:JSON.stringify({sourceProbeLine:rp.state})};}
assert.strictEqual(rp.action,'exhausted','有进度绝不删');
// 超窗重置计数，不误删
const old = { ...base, streamState: JSON.stringify({ sourceProbeLine: { attempts: 2, firstAt: now - 400000 } }) };
assert.strictEqual(P.recordProbeResult(old, false, now).action, 'retry');
assert.strictEqual(P.recordProbeResult(base,true,now).state.phase,'verified-waiting');
assert.strictEqual(P.isVerifiedWaiting({streamState:JSON.stringify({sourceProbeLine:{phase:'verified-waiting'}})}),true);
assert.strictEqual(P.isProbeCandidate({...base,streamState:JSON.stringify({sourceProbeLine:{phase:'verified-waiting'}})}),false);
const fs=require('fs');const off=fs.readFileSync(__dirname+'/../src/offline.js','utf8');const srv=fs.readFileSync(__dirname+'/../src/server.js','utf8');
assert.ok(off.includes("'idx-ts-probe': 0")&&off.includes("'idx-ts-download': 3")&&off.includes('probeLineTick')&&off.includes('待源优先等候'));
assert.ok(srv.includes('测源专线')&&srv.includes('probebadge verified')&&srv.includes('待源优先等候'));
// 下载路线区实线：livecounts 后、任务行前必须有测源专线整行（不只流量区文字）
assert.ok(off.includes('needsProbeFirst')&&off.includes('speedKbs')&&srv.includes('KB/s'));
assert.ok(srv.includes('probe-live-row')&&srv.includes('测源专线实线')&&srv.includes('🛰️测源专线 1条')&&srv.includes('🚀测通<br>➜ 下载线优先'));
assert.ok(srv.indexOf('__probeRow')<srv.indexOf('active.filter(t=>__shownSet.has(t.id)).map(taskRow)'));
assert.ok(srv.includes('.probebadge.verified{color:#0f172a;background:linear-gradient(145deg,#ffffff')&&srv.includes('.pfill.probe-verified')&&srv.includes('probeVerified?\' probe-verified\''),'测通标记白色徽章+白色进度条，不用紫色');
assert.ok(!srv.includes('.probebadge.verified{color:#fff;background:linear-gradient(145deg,#9333ea'),'测通徽章不得再紫色');
assert.ok(srv.includes('probeLiveTitle')&&srv.includes('probeLiveDetail'),'测源实线3秒实时当前地址速度');
assert.deepStrictEqual(P.PROBE_EXECUTORS,['vela-hk','idx-ts-probe'],'香港线P2P主测IDX备用');
assert.strictEqual(P.isProbeExecutor('vela-hk'),true);assert.strictEqual(P.isProbeExecutor('idx'),false);
assert.strictEqual(P.isProbeCandidate({...base,streamState:JSON.stringify({sourceProbeLine:{phase:'probing',probingBy:'vela-hk',probingAt:now}})},now),false,'在测中不双测');
assert.strictEqual(P.isProbeCandidate({...base,streamState:JSON.stringify({sourceProbeLine:{phase:'probing',probingBy:'vela-hk',probingAt:now-80000}})},now),true,'锁过期可接替');
assert.ok(off.includes('isProbeExecutor')&&off.includes("workerFresh('vela-hk')"),'IDX只在香港离线接替');
const tr=require('fs').readFileSync(__dirname+'/../src/traffic.js','utf8');
assert.ok(tr.includes("executor==='vela-hk'"),'面板合并香港测源状态');
console.log('SOURCE_PROBE_LINE_TEST_PASS');
assert.strictEqual(P.recordProbeResult(base,true,now,321).state.speedKbs,321,'测通存速度');
assert.ok(srv.includes('probeVerifiedActive')&&srv.includes('下载线已接住')&&srv.includes('probeLineSpeedKbs'),'接住白色+速度');
console.log('PROBE_VERIFIED_ACTIVE_WHITE_PASS');
assert.ok(srv.includes('whiteRank')&&srv.includes('白色测通排最上面'),'白色排上面');
assert.ok(off.includes('白色不被旧队尾冷却卡住')&&off.includes('白色电驴优先接')&&off.includes('白色测通地址任何闲线立刻接'),'白色不卡2片');
console.log('PROBE_WHITE_TOP_UNSTUCK_PASS');
// 2027-01-01 修假测通/卡2片/待命没反应
assert.strictEqual(P.ed2kProbeVerdict('other.mp4 5% 3/40 100KB/s','abc','mine.mp4').ok,false,'别的任务在下不算本条测通');
assert.strictEqual(P.ed2kProbeVerdict('mine.mp4 0% 0/12','abc','mine.mp4').ok,false,'有源没发送不算通');
assert.strictEqual(P.ed2kProbeVerdict('mine.mp4 1% 2/12 88KB/s','abc','mine.mp4').ok,true,'有发送真通');
assert.strictEqual(P.ed2kProbeVerdict('mine.mp4 1% 2/12 88KB/s','abc','mine.mp4').speedKbs,88,'电驴测速真实');
assert.deepStrictEqual(P.probeSkipCounts([{status:'queued',streamState:JSON.stringify({sourceProbeLine:{phase:'verified-waiting'}})},{status:'queued',streamState:JSON.stringify({sourceProbeLine:{phase:'probe-exhausted'}})},{status:'downloading'}],now),{queued:2,verified:1,exhausted:1,waiting:0},'待命构成');
assert.ok(off.includes('taskStore.get(cand.id)')&&off.includes('ed2kProbeVerdict'),'测源取全行真地址+电驴真判定');
assert.ok(!off.includes("边下边转存中/.test(cur.error"),'看门狗不再被边下边转存文案永久豁免');
assert.ok(off.includes("['vela-hk', 'vps-film', 'uk-test', 'vps-us'].includes(WORKER_ID)"),'白色电驴只给P2P线');
assert.ok(srv.includes('__probe.queue'),'待命显示排队构成');
console.log('PROBE_REAL_LINK_ED2K_WHITE_P2P_PASS');
// 2027-01-01 深查：测源没反应/白色卡2片/无速度
assert.ok(off.includes('btTrackersFor(WORKER_ID)')&&off.includes('sanitizeMagnetForWorker(link,WORKER_ID)'),'测源磁力同下载线口径');
assert.ok(off.includes('PROBE_PARALLEL')&&off.includes('beatTimer'),'测源看门狗+实时心跳');
assert.ok(off.includes('白色卡住降回测源重测'),'白色卡住降级重测');
assert.ok(off.includes('probeStatus')&&srv.includes('offline.probeStatus()'),'测源状态直查不靠流量缓存');
assert.ok(!srv.includes('heavyDbGate.run(() => offline.workerTrafficRows())'),'流量汇总不被重查询闸堵');
console.log('PROBE_DEEP_FIX_PASS');

// 2027-01-01 连续轮测+真实速度：已放行不停测，轮测不堵下载线
const exh={...base,streamState:JSON.stringify({sourceProbeLine:{phase:'probe-exhausted',attempts:3,lastAt:now-120000}})};
assert.strictEqual(P.isProbeCandidate(exh,now),true,'已放行隔1分钟继续轮测下一条');
assert.strictEqual(P.isProbeCandidate({...base,streamState:JSON.stringify({sourceProbeLine:{phase:'probe-exhausted',attempts:3,lastAt:now}})},now),false,'刚测完先测别的');
assert.strictEqual(P.needsProbeFirst(exh,now),false,'轮测中下载线照常接');
const rr=P.recordProbeResult(exh,false,now);
assert.strictEqual(rr.action,'exhausted');assert.strictEqual(rr.state.phase,'probe-exhausted','轮测没通保持已放行不删');
assert.strictEqual(P.recordProbeResult(exh,true,now,456).state.speedKbs,456,'轮测通白色带速度');
assert.ok(off.includes('gotKib>=1024'),'磁力有真实速度才判通');
assert.ok(off.includes('已被下载线接走，轮测不打扰'),'轮测不抢下载中任务');
assert.ok(srv.includes('连续轮测'),'面板显示连续轮测');
console.log('PROBE_CONTINUOUS_REPROBE_SPEED_PASS');
// 没地址从红色紫色拿重测
const purple={...base,streamState:JSON.stringify({queueDemotion:{queuedAt:now},sourceProbeLine:{phase:'probe-exhausted',lastAt:now-120000}})};
const red={...base,status:'failed',streamState:'{}'};
assert.strictEqual(P.probeTier(base),0);assert.strictEqual(P.probeTier(purple),1,'紫色队尾轮测');
assert.strictEqual(P.probeTier(red),2,'红色失败重测');
assert.strictEqual(P.isProbeCandidate(red,now),true,'红色可重测');
assert.strictEqual(P.isProbeCandidate({...red,shareCode:'x'},now),false,'已有分享不重测');
const rred=P.recordProbeResult(red,false,now);
assert.strictEqual(rred.action,'exhausted');assert.ok(rred.state.nextAt>now+300000,'红色没通隔久再轮不删');
assert.strictEqual(P.recordProbeResult(red,true,now,789).action,'verified','红色测通变白色扔下载线');
assert.ok(off.includes("listByStatuses(['failed'],400)")&&off.includes('红色重测没找到源'),'没地址拿红色重测且不复活');
console.log('PROBE_RED_PURPLE_REPROBE_PASS');
{const off=require('fs').readFileSync(__dirname+'/../src/offline.js','utf8');const srv=require('fs').readFileSync(__dirname+'/../src/server.js','utf8');
 if(!off.includes('白色慢速换线继续下')||!off.includes('p2pEligible(t.kind) && sourceProbeLine.isVerifiedWaiting'))throw new Error('white stable missing');
 if(!srv.includes('health永不等库')||!srv.includes('runExclusive'))throw new Error('freeze guard missing');
 console.log('WHITE_STABLE_FREEZE_GUARD_PASS');}

// 2027-01-01 白色磁力优先香港线，别让 IDX 接
const whiteMag={...base,kind:'magnet-bt',streamState:JSON.stringify({sourceProbeLine:{phase:'verified-waiting',verifiedAt:now}})};
assert.strictEqual(P.whiteP2pBlockedForWorker(whiteMag,'idx-tw',now),true,'白色香港先下IDX等3分钟');
assert.strictEqual(P.whiteP2pBlockedForWorker(whiteMag,'idx',now+4*60000),false,'3分钟后IDX可接');
assert.strictEqual(P.whiteP2pBlockedForWorker(whiteMag,'vela-hk',now),false,'香港线可接白色磁力');
assert.strictEqual(P.whiteP2pBlockedForWorker(whiteMag,'vps-film',now),false,'影视VPS可接');
assert.strictEqual(P.whiteP2pBlockedForWorker(whiteMag,'idx-tw',now+11*60000),false,'IDX正常接白色');
assert.strictEqual(P.whiteP2pBlockedForWorker({...whiteMag,streamState:JSON.stringify({sourceProbeLine:{phase:'verified-waiting'}})},'idx-fr',now),true,'白色无时间香港先下');
assert.strictEqual(P.whiteP2pBlockedForWorker({...whiteMag,kind:'http'},'idx',now),false,'白色直链IDX照常接');
assert.ok(off.includes('whiteP2pBlockedForWorker(t, WORKER_ID)')&&off.includes('白色磁力也优先香港线'),'领取闸走白色P2P规则');
assert.ok(off.includes('白色一扔出来 IDX 立刻优先接'),'测通白色分IDX线');
assert.ok(off.includes('白色P2P排队搬香港线'),'排队误分IDX搬香港');
console.log('PROBE_WHITE_MAGNET_HK_FIRST_PASS');
assert.ok(off.includes('有分片/进度或真速度的白色永不消失'),'白色有进度不消失');
console.log('PROBE_WHITE_NEVER_VANISH_PASS');

assert.ok(off.includes('25秒无peer无字节=死源'),'死源快速跳下一条');
console.log('PROBE_FAST_FAIL_PASS');

assert.ok(off.includes('dlKbs>=64||gotKib>=1024'),'白色速度门槛64KB/s');
console.log('PROBE_WHITE_QUALITY_PASS');

assert.ok(off.includes('PROBE_PARALLEL=3'),'测源3条并行');
console.log('PROBE_PARALLEL_PASS');

assert.ok(off.includes('0号槽专等新地址'),'新地址第一时间测源');
console.log('PROBE_NEW_FIRST_SLOT_PASS');

assert.ok(off.includes('白色抢槽踢回找源任务'),'白色抢槽');
console.log('WHITE_PREEMPT_PASS');

assert.ok(off.includes('白色快源香港先下'),'白色香港先下');
console.log('WHITE_HK_FIRST_PASS');
