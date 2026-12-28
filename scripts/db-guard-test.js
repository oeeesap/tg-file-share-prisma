'use strict';
// 主控账本防堵（2026-12-28 重启堵35分钟）:重查询闸/开机备份延迟守卫/错峰/语句超时
const assert = require('assert');
const g = require('../src/db-guard');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 并发闸:同时最多2条
  const gate = g.createHeavyGate({ max: 2, waitMs: 5000 });
  let cur = 0, peak = 0;
  const job = () => gate.run(async () => { cur++; peak = Math.max(peak, cur); await sleep(60); cur--; });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.strictEqual(peak, 2, '重查询同时最多2条');
  assert.deepStrictEqual(gate.state(), { running: 0, queued: 0, max: 2 });

  // 等待超时放行:不死锁
  const gate2 = g.createHeavyGate({ max: 1, waitMs: 50 });
  let secondRan = false;
  const slow = gate2.run(() => sleep(300));
  await gate2.run(async () => { secondRan = true; });
  assert(secondRan, '等闸超时应放行而不是死等');
  await slow;

  // 异常也释放名额
  const gate3 = g.createHeavyGate({ max: 1, waitMs: 1000 });
  await assert.rejects(gate3.run(async () => { throw new Error('x'); }));
  assert.strictEqual(gate3.state().running, 0, '异常后名额释放');

  // 开机备份延迟 15–30 分钟
  assert.strictEqual(g.bootBackupDelayMs(() => 0), 15 * 60000);
  assert(g.bootBackupDelayMs(() => 0.999) <= 30 * 60000);
  assert(g.bootBackupDelayMs() >= 15 * 60000 && g.bootBackupDelayMs() <= 30 * 60000);

  // 备份决策
  const H = 3600000, now = Date.parse('2026-12-28T20:00:00Z');
  const base = { intervalMs: 12 * H, bootDelayMs: 20 * 60000, guardLevel: 0, now };
  const iso = ms => new Date(now - ms).toISOString();
  // 本地有+未到期:不跑
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: true, lastOkAt: iso(2 * H), bootAgeMs: 30 * 60000 }).run, false);
  // 本地无+未到期+开机未满延迟:等(不再开机2分钟整表导出)
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: false, lastOkAt: iso(2 * H), bootAgeMs: 2 * 60000 }).reason, 'boot-delay');
  // 本地无+未到期+延迟已过+守卫0:补备
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: false, lastOkAt: iso(2 * H), bootAgeMs: 25 * 60000 }).run, true);
  // 守卫level≥1:延后(影子同步暂停,不强求)
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: false, lastOkAt: iso(2 * H), bootAgeMs: 25 * 60000, guardLevel: 2 }).reason, 'traffic-guard');
  // 到期12h+守卫高+距上次<24h:延后
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: true, lastOkAt: iso(13 * H), bootAgeMs: 60 * 60000, guardLevel: 1 }).run, false);
  // ≥24h没成功:守卫再高也跑(备份永不砍)
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: true, lastOkAt: iso(25 * H), bootAgeMs: 60 * 60000, guardLevel: 2 }).run, true);
  // 从没备份过:延迟过后跑;守卫高也跑(sinceLast=Infinity)
  assert.strictEqual(g.autoBackupDecision({ ...base, hasLocal: false, lastOkAt: null, bootAgeMs: 25 * 60000, guardLevel: 2 }).run, true);

  // 启动错峰:三件错开且都在开机后1分钟量级
  const st = g.BOOT_STAGGER_MS;
  assert(st.panelWarm < st.trafficAll && st.trafficAll < st.trafficLedger, '预热错峰递增');
  assert(st.panelWarm >= 30000, '不再开机12秒全挤');

  // 语句超时:事务内 SET LOCAL 后用 tx 跑;无 $transaction 直跑
  let setSql = '', usedTx = false;
  const fakePrisma = { $transaction: async (fn, opts) => {
    assert(opts.timeout >= 90000, '事务总时长须大于语句上限');
    return fn({ $executeRawUnsafe: async sql => { setSql = sql; } });
  } };
  const v = await g.withStatementTimeout(fakePrisma, 60000, 600000, async tx => { usedTx = !!tx.$executeRawUnsafe; return 42; });
  assert.strictEqual(v, 42); assert(usedTx);
  assert(/SET LOCAL statement_timeout = 60000/.test(setSql), '应 SET LOCAL statement_timeout');
  assert.strictEqual(await g.withStatementTimeout({}, 1000, 2000, async () => 'ok'), 'ok');

  console.log('db-guard-test OK');
})().catch(e => { console.error(e); process.exit(1); });
