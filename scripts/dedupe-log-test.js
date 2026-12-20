// 重复剔除记录：提交剔除+后台剔除都记文件名/时间/原因，本地持久化重启不丢，面板有入口。
const fs=require('fs'),assert=require('assert');
fs.rmSync('/tmp/tgfs-dedupe-log-test',{recursive:true,force:true});
const mk=()=>require('../src/offline')({DATA_DIR:'/tmp/tgfs-dedupe-log-test',MAX_MB:0,CHUNK_BYTES:4*1024*1024,
 fmtSize:n=>n+'B',cleanShareName:n=>n,saveShare:async()=>({}),sendChunkToTelegram:async()=>({}),
 notifyStorageAddress:async()=>{},tgSend:async()=>{},downloadUrl:()=>'',shareUrl:()=>'',playUrl:()=>'',
 cfg:{},saveCfg:()=>{},getNotifyChatId:()=>null,getPrisma:()=>null,ready:()=>({ok:true}),workerId:'was'});
(async()=>{
 const off=mk();
 const link='magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn='+encodeURIComponent('黄蜂.Yellowjackets.S04E03.mp4');
 const batch=await off.createTasks(link+' '+link,null,null);
 assert.strictEqual(batch.summary.duplicate,1,JSON.stringify(batch.summary));
 let log=await off.dedupeLog(20);
 assert.ok(log.length>=1,'batch duplicate recorded');
 assert.ok(log[0].name.includes('S04E03'),log[0].name);
 assert.ok(log[0].reason.includes('批内'),log[0].reason);
 assert.ok(log[0].at&&log[0].workerId==='was');
 // 后台跨线剔除
 off._test.noteDedupe({name:'后台重复.mp4'},{name:'保留.mp4',status:'downloading'},'scan');
 log=await off.dedupeLog(20);
 assert.strictEqual(log[0].name,'后台重复.mp4');
 assert.ok(log[0].reason.includes('跨线'));
 // 重启（新实例读本地文件）不丢
 const off2=mk(); const log2=await off2.dedupeLog(20);
 assert.ok(log2.some(x=>x.name==='后台重复.mp4'),'persisted');
 assert.ok(fs.existsSync('/tmp/tgfs-dedupe-log-test/dedupe-log.json'));
 const s=fs.readFileSync('src/server.js','utf8');
 for(const x of ['id="odedupe"','已剔除','dedupeCount','j.dedupeCount'])assert(s.includes(x),'missing '+x);
 const o=fs.readFileSync('src/offline.js','utf8');
 for(const x of ['dedupe_log','submit-existing','submit-done','batch','scan','queued-scan','reconcile'])
   assert(o.includes(x),'missing '+x);
 assert.strictEqual(await off2.dedupeCount(),2,'precise count');
 console.log('dedupe-log ok',log2.length); process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
