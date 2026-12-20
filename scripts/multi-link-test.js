'use strict';
// 一条多地址全部入队（无上限）：提取边界 + 批量入队去重/坏地址不挡其他
const fs = require('fs'); fs.rmSync('/tmp/tgfs-multi-link-test', { recursive: true, force: true });
const assert = require('assert');
const { extractDownloadLinks, extractDownloadLinksDetailed } = require('../src/links');
const { queueLinksFromText } = require('../src/dual');
const { decideBot2Action } = require('../src/multibot');

const H = n => String(n).repeat(32).slice(0, 32).replace(/[^0-9a-f]/g, 'a');
const ed = (name, n) => `ed2k://|file|${name}|${1000 + n}|${H(n)}|h=ABCDEFGH234567|/`;
const mag = n => `magnet:?xt=urn:btih:${String(n).repeat(40).slice(0, 40)}&dn=m${n}.mp4&xl=${2000 + n}`;

// 多个 ed2k 换行
assert.deepStrictEqual(extractDownloadLinks([ed('A.mp4', 1), ed('B.mp4', 2), ed('C.mp4', 3)].join('\n')),
  [ed('A.mp4', 1), ed('B.mp4', 2), ed('C.mp4', 3)]);
// ed2k 紧挨下一个 ed2k（无分隔符）
assert.deepStrictEqual(extractDownloadLinks(ed('A.mp4', 1) + ed('B.mp4', 2)), [ed('A.mp4', 1), ed('B.mp4', 2)]);
// ed2k 文件名含空格
assert.deepStrictEqual(extractDownloadLinks(ed('My Movie 2026.mp4', 4) + '\n' + ed('B.mp4', 2)),
  [ed('My Movie 2026.mp4', 4), ed('B.mp4', 2)]);
// 多个 magnet 带 & 参数不截断
assert.deepStrictEqual(extractDownloadLinks(mag(1) + '\n' + mag(2)), [mag(1), mag(2)]);
assert.deepStrictEqual(extractDownloadLinks(mag(1) + mag(2)), [mag(1), mag(2)]);
// 混合地址 + 分享文案夹链接 + http 标点收尾
const mixed = `看看这个 ${ed('A.mp4', 1)} 还有 ${mag(3)} 直链 https://example.com/x.mp4?a=1&b=2。视频 https://www.youtube.com/watch?v=abc123，好`;
assert.deepStrictEqual(extractDownloadLinks(mixed),
  [ed('A.mp4', 1), mag(3), 'https://example.com/x.mp4?a=1&b=2', 'https://www.youtube.com/watch?v=abc123']);
// thunder/qqdl/flashget/ftp
const thunder = 'thunder://' + Buffer.from('AA' + mag(5) + 'ZZ').toString('base64');
assert.deepStrictEqual(extractDownloadLinks(`${thunder} qqdl://QUFB flashget://QUFB&x=1 ftp://example.com/f.zip`),
  [thunder, 'qqdl://QUFB', 'flashget://QUFB&x=1', 'ftp://example.com/f.zip']);
// http 查询参数嵌套地址不误拆
assert.deepStrictEqual(extractDownloadLinks('https://example.com/go?redirect=https://other.example/a.mp4'),
  ['https://example.com/go?redirect=https://other.example/a.mp4']);
// magnet 带多个 &tr= tracker（http/https/udp 混合）：完整一条，碎片永不切出
const magTr = n => `magnet:?xt=urn:btih:${String(n).repeat(40).slice(0, 40)}&dn=S02E0${n}.mp4`
  + '&tr=http://tracker.example.com:6969/announce&tr=udp://tracker2.example.com:1337/announce'
  + '&tr=https://tracker3.example.com/announce';
assert.deepStrictEqual(extractDownloadLinks(magTr(9)), [magTr(9)]);
assert.deepStrictEqual(extractDownloadLinks([magTr(9), magTr(8), magTr(7)].join('\n')),
  [magTr(9), magTr(8), magTr(7)]);
assert.deepStrictEqual(extractDownloadLinks(magTr(9) + magTr(8)), [magTr(9), magTr(8)]);
assert.ok(!extractDownloadLinks(magTr(9)).some(l => /announce/.test(l) && !l.startsWith('magnet:')),
  'announce 碎片不能单独成任务');
// 自家地址只跳过该条
const det = extractDownloadLinksDetailed(`https://own.example/p/CODE ${ed('A.mp4', 1)} https://own.example/s/CODE2`,
  { ownHosts: ['own.example'] });
assert.deepStrictEqual(det.links, [ed('A.mp4', 1)]);
assert.strictEqual(det.skippedOwn.length, 2);
// 地址频道：完成消息防循环；多地址全提取
assert.deepStrictEqual(queueLinksFromText('✅ 离线下载完成：a\n▶️ 播放地址：https://own.example/p/X', ['own.example']).links, []);
assert.strictEqual(queueLinksFromText(ed('A.mp4', 1) + '\n' + ed('B.mp4', 2), []).links.length, 2);
// 第二机器人：分享文案夹链接也算
assert.strictEqual(decideBot2Action({ chat: { id: 1, type: 'private' }, text: '分享给你 ' + mag(1) + ' ' + mag(2) }), 'link');
// 无上限：200 个 ed2k 全提取
const many = Array.from({ length: 200 }, (_, i) => ed('E' + i + '.mp4', (i % 9) + 1)).join('\n');
assert.strictEqual(extractDownloadLinks(many).length, 200);

(async () => {
  const createOffline = require('../src/offline');
  const offline = createOffline({
    DATA_DIR: '/tmp/tgfs-multi-link-test', MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
    fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
    sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
    tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }),
  });
  // parseLink 单解析不吞后面的地址
  assert.strictEqual(offline.parseLink(ed('A.mp4', 1) + ed('B.mp4', 2)).name, 'A.mp4');
  assert.strictEqual(offline.parseLink(ed('A.mp4', 1) + ed('B.mp4', 2)).url, ed('A.mp4', 1));

  // 已完成一条预置：批内含已完成 + 重复 + 坏地址 + 新地址，坏的不挡其他
  const { taskStore, activeTasks } = offline._test;
  for (let i = 0; i < 5; i++) { // 名额占满只排队，不真启动引擎；假任务落账本防幽灵清理
    await taskStore.create({ id: 'fake' + i, link: 'https://example.com/fake' + i + '.mp4', kind: 'http', name: 'fake' + i + '.mp4', size: 100, hash: '', status: 'downloading' });
    activeTasks.add('fake' + i);
  }
  await taskStore.create({ id: 'done1', link: mag(7), kind: 'magnet-bt', name: 'done.mp4', size: 100, hash: '7'.repeat(40), status: 'done' });
  await taskStore.update('done1', { shareCode: 'CODE7' });
  const badEd = 'ed2k://|file|bad.mp4|100|zzzz|/';
  const batchText = [ed('A.mp4', 1), ed('B.mp4', 2), ed('A.mp4', 1), badEd, mag(7),
    'https://own.example/p/CODE', ed('C.mp4', 3)].join('\n');
  const batch = await offline.createTasks(batchText, null, null, { ownHosts: ['own.example'] });
  assert.strictEqual(batch.total, 7, JSON.stringify(batch.summary));
  assert.strictEqual(batch.summary.duplicate, 1, JSON.stringify(batch.summary));
  assert.strictEqual(batch.summary.errors, 1, JSON.stringify(batch.summary));
  assert.strictEqual(batch.summary.alreadyDone, 1, JSON.stringify(batch.summary));
  assert.strictEqual(batch.summary.skippedOwn, 1, JSON.stringify(batch.summary));
  assert.strictEqual(batch.summary.started + batch.summary.queued, 3, JSON.stringify(batch.summary));
  const names = (await taskStore.list(50)).map(t => t.name);
  for (const n of ['A.mp4', 'B.mp4', 'C.mp4']) assert.ok(names.includes(n), n + ' 没入队: ' + names.join(','));
  assert.strictEqual(names.filter(n => n === 'A.mp4').length, 1, '批内重复只建一条');

  // 验收：一次性扔 10 个不同地址，10 个全建任务、面板列表全可见（排队+下载中=10）
  const ten = Array.from({ length: 10 }, (_, i) =>
    `ed2k://|file|TEN${i}.mp4|${5000 + i}|${String(i).padStart(2, '0').repeat(16)}|/`).join('\n');
  const batch10 = await offline.createTasks(ten, null, null, {});
  assert.strictEqual(batch10.total, 10);
  assert.strictEqual(batch10.summary.started + batch10.summary.queued, 10, JSON.stringify(batch10.summary));
  assert.strictEqual(batch10.summary.duplicate + batch10.summary.errors, 0, JSON.stringify(batch10.summary));
  const listed = (await offline.listTasks()).filter(t => /^TEN\d\.mp4$/.test(t.name));
  assert.strictEqual(listed.length, 10, '面板列表应显示10个: ' + listed.map(t => t.name + ':' + t.status).join(','));
  assert.ok(listed.every(t => ['queued', 'downloading'].includes(t.status)), listed.map(t => t.status).join(','));
  // 相同地址自动剔除：再扔同样 10 个，全部重复剔除、不新建
  const again10 = await offline.createTasks(ten, null, null, {});
  assert.strictEqual(again10.summary.duplicate, 10, JSON.stringify(again10.summary));
  assert.strictEqual((await offline.listTasks()).filter(t => /^TEN\d\.mp4$/.test(t.name)).length, 10);
  // 带 tr 的 magnet 批量：完整入队、批内重复剔除、无 announce 碎片任务
  const trBatch = await offline.createTasks([magTr(9), magTr(8), magTr(9)].join('\n'), null, null, {});
  assert.strictEqual(trBatch.total, 3, JSON.stringify(trBatch.summary));
  assert.strictEqual(trBatch.summary.duplicate, 1, JSON.stringify(trBatch.summary));
  assert.strictEqual(trBatch.summary.started + trBatch.summary.queued, 2, JSON.stringify(trBatch.summary));
  const trNames = (await taskStore.list(100)).map(t => t.name);
  assert.ok(!trNames.some(n => /^announce/.test(n)), '不能有 announce 碎片任务: ' + trNames.join(','));
  // 再扔同样带 tr 的 magnet：与队列重复全剔除
  const trAgain = await offline.createTasks(magTr(9) + '\n' + magTr(8), null, null, {});
  assert.strictEqual(trAgain.summary.duplicate, 2, JSON.stringify(trAgain.summary));
  // tracker 碎片单独扔也被拒
  assert.throws(() => offline.parseLink('http://tracker.example.com:6969/announce&tr=udp://x:1/announce'),
    /tracker/);

  // 接线断言：四入口都走批量
  const src = fs.readFileSync(require('path').join(__dirname, '../src/server.js'), 'utf8');
  assert.ok(src.includes('submitBatch(text, req, bot2ChatId(chatId))'), 'bot2 batch');
  assert.ok(src.includes('submitBatch(msg.text || msg.caption'), 'address channel batch');
  assert.ok(src.includes('submitBatch(text, req, chatId)'), 'main bot batch');
  assert.ok(src.includes('submitBatch(req.body?.link, req, notifyChatId())'), 'web batch');
  assert.ok(src.includes('batchSummaryText'), 'summary reply');
  console.log('MULTI_LINK_TEST_PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
