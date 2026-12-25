// /setup 瘦身回归：影子账本卡+外部播放线路卡折叠（默认收起）、标题摘要、
// 逐槽折叠、关键表单/按钮/id 保留、管理密码只认一个（顶部兜底）。
const fs = require('fs');
const s = fs.readFileSync(__dirname + '/../src/server.js', 'utf8');
const must = [
  '<details class="card foldcard" id="shadowCard">',
  '<details class="card foldcard" id="linesCard">',
  '影子 ${shConfigured}/${shHealth.slots.length} 已配置',
  '线路 ${setupLines.length} 条',
  '<details class="foldslot">',
  'id="shf"', 'id="shout"', 'id="clines"', 'id="lf"', 'id="lout"',
  'name="shPassword"', 'name="linePassword"', 'name="lineName"', 'name="lineHost"',
  'data-shact="integrate"', 'data-shact="rotate"', 'data-delline=',
  '🧩 一键整合全部账本',
  'const shPw=()=>shVal(\'shPassword\')||adminPw();',
  "adminPassword:fd.get('linePassword')||adminPw()",
  "document.querySelector('[name=linePassword]').value||adminPw()",
  "document.querySelector('[name=bkPassword]').value||adminPw()",
];
for (const m of must) if (!s.includes(m)) { console.error('FAIL missing: ' + m); process.exit(1); }
// 默认折叠：foldcard 不带 open
if (/<details class="card foldcard"[^>]*\bopen\b/.test(s)) { console.error('FAIL foldcard default open'); process.exit(1); }
// 六槽输入框模板仍在
for (const n of ['shHint_${x.id}', 'shUrl_${x.id}', 'shProj_${x.id}', 'shSvc_${x.id}', 'shTok_${x.id}'])
  if (!s.includes(n)) { console.error('FAIL slot field: ' + n); process.exit(1); }
console.log('SETUP_FOLD PASS');
