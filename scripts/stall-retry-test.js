// 无进度强行重试2分钟换任务机制（三线统一，用户2026-12-19定）
const fs=require('fs'); fs.rmSync('/tmp/tgfs-stall-test',{recursive:true,force:true});
const assert=require('assert');
const src=fs.readFileSync(__dirname+'/../src/offline.js','utf8');
for(const k of ['makeStallTracker','强行重试中','lease_until=NULL','ed2kTrackers','ariaTracker','btTracker','httpTracker','videoTracker'])
  assert(src.includes(k),'机制缺失 '+k);
const offline=require('../src/offline')({
  DATA_DIR:'/tmp/tgfs-stall-test',MAX_MB:0,CHUNK_BYTES:4*1024*1024,
  fmtSize:n=>n+'B',cleanShareName:n=>n,saveShare:async()=>({}),
  sendChunkToTelegram:async()=>({}),notifyStorageAddress:async()=>{},
  tgSend:async()=>{},downloadUrl:c=>'/d/'+c,shareUrl:c=>'/s/'+c,playUrl:c=>'/p/'+c,
  cfg:{},saveCfg:()=>{},getNotifyChatId:()=>null,getPrisma:()=>null,ready:()=>({ok:true}),
});
const {makeStallTracker,STALL_DETECT_MS,FORCE_RETRY_MS,taskStore,requeueStalled,cooldownUntil}=offline._test;
assert.strictEqual(FORCE_RETRY_MS,120000);
let now=1000000; const realNow=Date.now; Date.now=()=>now;
(async()=>{
  await taskStore.create({id:'t1',link:'magnet:?xt=urn:btih:'+'a'.repeat(40),kind:'magnet-bt',name:'a.mp4',size:100,hash:'a'.repeat(40),status:'downloading'});
  let forced=0;
  const tr=makeStallTracker({id:'t1',kind:'magnet-bt',name:'a.mp4'},()=>forced++);
  assert.strictEqual(tr.tick(0),null);
  now+=STALL_DETECT_MS-1000; assert.strictEqual(tr.tick(0),null,'45秒前不强重试');
  now+=1000; assert.strictEqual(tr.tick(0),'force'); assert.strictEqual(forced,1);
  now+=FORCE_RETRY_MS-1000; assert.strictEqual(tr.tick(0),null,'强重试2分钟内不换');
  // 期间有进度则重置，不换任务
  assert.strictEqual(tr.tick(10),null);
  now+=STALL_DETECT_MS; assert.strictEqual(tr.tick(10),'force');
  now+=FORCE_RETRY_MS; assert.strictEqual(tr.tick(10),'requeue','满2分钟仍无进度换任务');
  Date.now=realNow;
  await requeueStalled({id:'t1',kind:'magnet-bt',name:'a.mp4'},null,null,'test');
  const t=(await taskStore.list(10)).find(x=>x.id==='t1');
  assert.strictEqual(t.status,'queued');
  assert.strictEqual(t.assignedWorker,'','清分配其他线可领');
  assert.ok(cooldownUntil.get('t1')>Date.now(),'本线冷却先下别的');
  assert.ok(t.error.includes('换下一个任务'));
  console.log('STALL_RETRY_TEST_PASS');
  process.exit(0);
})().catch(e=>{Date.now=realNow;console.error(e);process.exit(1)});
