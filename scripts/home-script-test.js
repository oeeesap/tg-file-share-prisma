// 首页内嵌脚本防拼坏：抽出 <script>const CHUNK=... 段做语法检查 + 关键函数存在性
const fs = require('fs'); const vm = require('vm'); const assert = require('assert');
const s = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const a = s.indexOf('<script>const CHUNK=');
assert(a > 0, 'home script not found');
const b = s.indexOf('</script>', a);
let js = s.slice(a + '<script>'.length, b).replace(/\$\{[^}]*\}/g, '0');
new vm.Script(js); // 语法错误直接抛（曾因流量代码拼进 loadRecent 导致整页脚本死亡）
for (const k of ['async function loadRecent', 'async function loadTasks', "fetch('/api/offline')",
  "fetch('/api/files')", "$('odisk')", "$('otraffic')", "$('odoneWrap')", 'loadTasks();setInterval(loadTasks,15000)'])
  assert(js.includes(k), 'missing: ' + k);
assert(!/x\.downloads\s+if\(j\.traffic\)/.test(js), 'splice corruption back');
console.log('HOME_SCRIPT_TEST_PASS');
