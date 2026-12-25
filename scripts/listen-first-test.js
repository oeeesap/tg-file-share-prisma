// LISTEN_FIRST 回归：app.listen 必须在 boot 初始化链之前（2026-12-25 保存后404）
const fs=require('fs'),assert=require('assert');
const s=fs.readFileSync(__dirname+'/../src/server.js','utf8');
const listen=s.indexOf('const server = app.listen(PORT');
const boot=s.indexOf('const boot = REDIRECT_ONLY');
assert(listen>0 && boot>listen,'listen 必须先于 boot 链');
assert(!s.includes('.finally(() => {\n      const server = app.listen'),'listen 不能再放 finally');
assert(s.includes('LISTEN_FIRST'),'缺 LISTEN_FIRST 标记');
console.log('listen-first-test PASS');
