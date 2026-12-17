'use strict';
/** 播放流式取片测试：边读边写、片内跳过、截断、首字节不等整片。
 *  node scripts/play-stream-test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pipeSlice } = require('../src/media');

const readerOf = parts => {
  let i = 0;
  return { read: async () => i < parts.length
    ? { done: false, value: new TextEncoder().encode(parts[i++]) }
    : { done: true } };
};
(async () => {
  // 片内切片：跳过 offset，只写 length
  let out = [];
  let n = await pipeSlice(readerOf(['0123', '4567', '89']), 3, 4, async b => out.push(b));
  assert.strictEqual(Buffer.concat(out).toString(), '3456');
  assert.strictEqual(n, 4);
  // Range 已生效（offset=0）：原样流过，超长截断
  out = [];
  n = await pipeSlice(readerOf(['abcd', 'efgh']), 0, 5, async b => out.push(b));
  assert.strictEqual(Buffer.concat(out).toString(), 'abcde');
  assert.strictEqual(n, 5);
  // 上游提前结束：如实返回已写字节（调用方据此报错，不拼坏）
  out = [];
  n = await pipeSlice(readerOf(['ab']), 0, 10, async b => out.push(b));
  assert.strictEqual(n, 2);
  // 首字节不等整片：第一块到达就写出，不等后续块
  let release;
  const gate = new Promise(r => { release = r; });
  let step = 0;
  const slowReader = { read: async () => {
    step++;
    if (step === 1) return { done: false, value: new TextEncoder().encode('first') };
    await gate;
    return { done: false, value: new TextEncoder().encode('second') };
  } };
  out = [];
  const p = pipeSlice(slowReader, 0, 11, async b => out.push(b));
  await new Promise(r => setTimeout(r, 30));
  assert.strictEqual(Buffer.concat(out).toString(), 'first', '首块应立即写出');
  release();
  assert.strictEqual(await p, 11);

  // 服务端接线断言：Range 透传电报、流式写、预取窗口、行缓存、preload
  const server = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert.ok(server.includes("headers.Range = `bytes=${range.start}-${range.end}`"), '取片应带 Range 只取需要的字节');
  assert.ok(server.includes('pipeSlice('), '/p 应边读边写');
  assert.ok(!server.includes('await up.arrayBuffer()') || server.includes('fetchPartBuf'), '预取才整片缓冲');
  assert.ok(server.includes('playRowCache'), '分享记录应缓存，免每次 Range 查库');
  assert.ok(server.includes('preload="auto"'), '分享页应预缓冲');
  // 不动已确认声音/HD 参数：cinema.js 本次不改（由 git/sync 范围保证），
  // 这里只断言播放优化没碰增益上限
  const cinema = fs.readFileSync(path.join(__dirname, '../src/cinema.js'), 'utf8');
  assert.ok(cinema.includes('160'), '音量上限 160 保持');
  console.log('PLAY_STREAM_TEST_PASS');
})().catch(e => { console.error(e); process.exit(1); });
