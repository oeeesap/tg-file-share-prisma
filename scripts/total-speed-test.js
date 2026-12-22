const fs=require('fs'),assert=require('assert');
const s=fs.readFileSync('src/server.js','utf8'),o=fs.readFileSync('src/offline.js','utf8');
for(const x of ['id="totalSpeed"','/api/offline/total-speed','setInterval(loadTotalSpeed,1000)','fmtTotalSpeed','⚡ 总速度'])assert(s.includes(x),'missing '+x);
assert(o.includes("byWorker")&&o.includes("status IN ('downloading','uploading')")&&o.includes("INTERVAL '180 seconds'"));
assert(s.includes("cache:'no-store'")&&!s.includes("sortedTasks.filter(t=>['downloading','uploading'].includes(t.status)).reduce"));
console.log('total-speed ok');
