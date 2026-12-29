'use strict';
const { planPrewarm, decideRangeRetry, pickLine, checkFaststart } = require('../src/route-optimizer');
let pass = 0, fail = 0;
function eq(name, got, want) {
  if (got === want) { pass++; console.log('ok -', name); }
  else { fail++; console.log('FAIL -', name, 'got', got, 'want', want); }
}
// 预热：签名快过期先刷新，预取走组装线不走主控
let p = planPrewarm({ signExpiresInS: 60, lineSleeping: true });
eq('prewarm refresh sign', p.steps[0].step, 'refresh-signature');
eq('prewarm wake line', p.steps.some(s => s.step === 'wake-line'), true);
eq('prewarm not via main', p.viaMainController, false);
eq('prewarm prefetch via assembly', p.steps.find(s => s.step === 'prefetch-first-chunk-head').via, 'assembly-line');
// Range 重试：同线两次 -> 换组装线
eq('range retry same 1', decideRangeRetry({ attempt: 0, status: 502 }).action, 'retry-same-line');
eq('range retry same 2', decideRangeRetry({ attempt: 1, status: 0 }).action, 'retry-same-line');
eq('range switch assembly', decideRangeRetry({ attempt: 2, status: 502 }).action, 'retry-other-assembly-line');
eq('range give up', decideRangeRetry({ attempt: 4, status: 502 }).action, 'fail');
// 锁定线不切走
let d = decideRangeRetry({ attempt: 2, status: 502, userLockedLine: true });
eq('locked no switch', d.switchLine, false);
eq('locked prompt', d.action, 'prompt-locked-line-unstable');
// 解码错不重试换线
eq('decode to codec policy', decideRangeRetry({ attempt: 0, errorKind: 'decode' }).action, 'codec-policy');
// 404/416 不重试
eq('404 no retry', decideRangeRetry({ attempt: 0, status: 404 }).retry, false);
// 选线：最快、滞回、锁定、剔除
const lines = [
  { id: 'a', ewmaMs: 100 }, { id: 'b', ewmaMs: 120 }, { id: 'c', ewmaMs: 500 },
];
eq('pick fastest', pickLine(lines, {}).line.id, 'a');
eq('hysteresis keep b', pickLine(lines, { currentLineId: 'b' }).line.id, 'b');
eq('switch from slow c', pickLine(lines, { currentLineId: 'c' }).line.id, 'a');
eq('locked absolute', pickLine(lines, { lockedLineId: 'c', currentLineId: 'a' }).line.id, 'c');
eq('fail streak excluded', pickLine([{ id: 'a', ewmaMs: 50, failStreak: 3 }, { id: 'b', ewmaMs: 200 }], {}).line.id, 'b');
// moov
eq('faststart moov first', checkFaststart(['ftyp', 'moov', 'mdat']).faststart, true);
eq('slow start moov last', checkFaststart(['ftyp', 'mdat', 'moov']).faststart, false);
eq('moov unknown', checkFaststart(['ftyp']).known, false);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
