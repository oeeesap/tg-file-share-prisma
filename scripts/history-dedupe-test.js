// 历史库：done/FileShare/影视已入库，旧地址/同名同大小一律剔除；不同集/不同大小保留
const fs=require('fs'); fs.rmSync('/tmp/tgfs-history-test',{recursive:true,force:true});
const assert=require('assert'); const createOffline=require('../src/offline');
let shares=[{shortCode:'MOVIE1',fileName:'Show.S01E01.1080p.mkv',sizeBytes:1000}];
const offline=createOffline({DATA_DIR:'/tmp/tgfs-history-test',MAX_MB:0,CHUNK_BYTES:4194304,
 fmtSize:n=>n+'B',cleanShareName:n=>n,saveShare:async()=>({}),sendChunkToTelegram:async()=>({}),
 notifyStorageAddress:async()=>{},tgSend:async()=>({ok:true}),downloadUrl:c=>'/d/'+c,shareUrl:c=>'/s/'+c,playUrl:c=>'/p/'+c,
 cfg:{},saveCfg:()=>{},getNotifyChatId:()=>null,getPrisma:()=>null,ready:()=>({ok:true}),
 historicalShares:async()=>shares});
const {taskStore,auditHistoricalDuplicates,findHistoricalDuplicate}=offline._test;
const mag=h=>`magnet:?xt=urn:btih:${h}&dn=x`;
(async()=>{
 for(let round=0;round<20;round++){
   const hit=await findHistoricalDuplicate({name:'show s01e01 1080p.mkv',size:1000,link:mag('f'.repeat(40)),hash:'f'.repeat(40)});
   assert.ok(hit&&hit.shareCode==='MOVIE1','影视FileShare同名同大小应命中');
   assert.ok(!await findHistoricalDuplicate({name:'Show.S01E02.1080p.mkv',size:1000,link:mag('e'.repeat(40)),hash:'e'.repeat(40)}),'不同集不误删');
   assert.ok(!await findHistoricalDuplicate({name:'Show.S01E01.1080p.mkv',size:1001,link:mag('d'.repeat(40)),hash:'d'.repeat(40)}),'同名不同大小不误删');
 }
 await taskStore.create({id:'qhist',link:mag('f'.repeat(40)),kind:'magnet-bt',name:'Show.S01E01.1080p.mkv',size:1000,hash:'f'.repeat(40),status:'queued'});
 await taskStore.create({id:'qep2',link:mag('e'.repeat(40)),kind:'magnet-bt',name:'Show.S01E02.1080p.mkv',size:1000,hash:'e'.repeat(40),status:'queued'});
 await taskStore.create({id:'done1',link:mag('a'.repeat(40)),kind:'magnet-bt',name:'Done.Movie.mkv',size:2000,hash:'a'.repeat(40),status:'done'});
 await taskStore.update('done1',{shareCode:'DONE1'});
 await taskStore.create({id:'qaddr',link:mag('b'.repeat(40))+'&tr=udp://x',kind:'magnet-bt',name:'Other.Name.mkv',size:9999,hash:'a'.repeat(40),status:'queued'});
 const audit=await auditHistoricalDuplicates(true);
 assert.strictEqual(audit.removed,2,JSON.stringify(audit));
 let ids=(await taskStore.list(50)).map(t=>t.id).sort();
 assert.deepStrictEqual(ids,['done1','qep2'],ids.join(','));
 const again=await offline.createTask('magnet:?xt=urn:btih:'+'c'.repeat(40)+'&dn='+encodeURIComponent('Show.S01E01.1080p.mkv')+'&xl=1000',null,null);
 assert.ok(again.alreadyDone&&again.task.shareCode==='MOVIE1','提交历史文件应剔除不入队');
 ids=(await taskStore.list(50)).map(t=>t.id).sort();
 assert.deepStrictEqual(ids,['done1','qep2'],ids.join(','));
 console.log('HISTORY_DEDUPE_TEST_PASS audit=',JSON.stringify(audit)); process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
