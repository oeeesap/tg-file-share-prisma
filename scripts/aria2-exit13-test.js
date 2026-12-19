'use strict';
// aria2 退出码13「文件已经存在」自动处理测试（2026-12-20 VPS S01E07/08/09 实测）：
// 残留完整文件直接转存、不完整改名保留重试、不删已转存分片、重启自动重新排队。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const createOffline = require('../src/offline');

const dir0 = '/tmp/tgfs-exit13-test';
fs.rmSync(dir0, { recursive: true, force: true });
const off = createOffline({
  DATA_DIR: dir0, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
  getPrisma: () => null, ready: () => ({ ok: true }), workerId: 'vps-us',
});
const { recoverAria2Exit13 } = off._test;
const src = fs.readFileSync(path.join(__dirname, '../src/offline.js'), 'utf8');
assert.ok(src.includes("'--allow-overwrite=true'"), 'aria2 allow-overwrite 续传残留');
assert.ok(src.includes('文件已经存在|退出码 ?13'), '重启自动重新排队退出码13失败任务');

// 残留完整：直接 complete，不改名
{
  const dir = path.join(dir0, 'complete'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'S01E07.mp4'), Buffer.alloc(1000, 1));
  const r = recoverAria2Exit13({ name: 'S01E07.mp4', size: 1000 }, dir);
  assert.strictEqual(r.action, 'complete');
  assert.strictEqual(r.files.length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'S01E07.mp4')), '完整残留不删不改名');
}
// 残留不完整：改名保留 + retry，原文件内容还在
{
  const dir = path.join(dir0, 'partial'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'S01E08.mp4'), Buffer.alloc(400, 2));
  fs.writeFileSync(path.join(dir, 'S01E08.mp4.aria2'), 'ctrl');
  const r = recoverAria2Exit13({ name: 'S01E08.mp4', size: 1000 }, dir);
  assert.strictEqual(r.action, 'retry');
  assert.ok(!fs.existsSync(path.join(dir, 'S01E08.mp4')), '冲突文件已改名让路');
  const kept = fs.readdirSync(dir).filter(n => n.includes('.residual-'));
  assert.strictEqual(kept.length, 2, '残留文件+控制文件都改名保留不删: ' + kept);
  assert.strictEqual(fs.statSync(path.join(dir, kept.find(n => n.startsWith('S01E08.mp4.residual')))).size, 400);
}
// 大小不明残留：改名重试，不误判完成
{
  const dir = path.join(dir0, 'unknown'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'S01E09.mp4'), Buffer.alloc(9999, 3));
  const r = recoverAria2Exit13({ name: 'S01E09.mp4', size: null }, dir);
  assert.strictEqual(r.action, 'retry');
}
// 空目录：fail，不假装成功
{
  const dir = path.join(dir0, 'empty'); fs.mkdirSync(dir, { recursive: true });
  assert.strictEqual(recoverAria2Exit13({ name: 'x.mp4', size: 100 }, dir).action, 'fail');
}
console.log('ARIA2_EXIT13_TEST_PASS');
