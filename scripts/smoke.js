'use strict';
// 本地冒烟测试：无 DATABASE_URL/BOT_TOKEN 时用内存存储验证页面与 webhook 逻辑
process.env.PORT = '0';
const { app, extractFile, shortCode } = require('../src/server');
const assert = require('assert');

assert.strictEqual(shortCode().length, 8);
assert.strictEqual(extractFile({ message_id: 1, document: { file_id: 'a', file_name: 'x.pdf', file_size: 10 } }).fileName, 'x.pdf');
assert.strictEqual(extractFile({ message_id: 2, photo: [{ file_id: 's' }, { file_id: 'big', file_size: 99 }] }).fileId, 'big');
assert.strictEqual(extractFile({ message_id: 3, text: 'hi' }), null);

const srv = app.listen(0, async () => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const home = await (await fetch(base + '/')).text();
    assert.ok(home.includes('文件分享'));
    const health = await (await fetch(base + '/health')).json();
    assert.strictEqual(health.ok, true);
    // webhook：模拟电报发文件（BOT_TOKEN 未配，回复会失败但记录应入库）
    const wh = await fetch(base + '/webhook', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { message_id: 7, chat: { id: 111 }, from: { id: 111 },
        document: { file_id: 'FID', file_unique_id: 'U1', file_name: '测试.txt', mime_type: 'text/plain', file_size: 123 } } }),
    });
    assert.strictEqual(wh.status, 200);
    await new Promise(r => setTimeout(r, 300));
    const files = await (await fetch(base + '/api/files')).json();
    assert.strictEqual(files.length, 1);
    assert.strictEqual(files[0].name, '测试.txt');
    const share = await (await fetch(base + '/s/' + files[0].code)).text();
    assert.ok(share.includes('测试.txt'));
    const notFound = await fetch(base + '/s/nope1234');
    assert.strictEqual(notFound.status, 404);
    console.log('smoke ok:', files[0].url);
  } finally { srv.close(); }
});
