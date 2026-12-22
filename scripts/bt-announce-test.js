'use strict';
// BT announce 修复（2026-12-22 vps-film：tracker 400 / "port can't be 0"）：
// 1) WebTorrent 固定监听端口（默认 6881，BT_LISTEN_PORT 可覆盖），
//    announce 前确保 listening，port 有效；
// 2) 磁力无元数据时 left 不能是 NaN/空（webtorrent 1.9.7 length undefined
//    → left=NaN → querystring left= → HTTP tracker 全 400，peers 全 0）。
process.env.BT_LISTEN_PORT = '16881';
const http = require('http');
const assert = require('assert');
const createOffline = require('../src/offline');
const dir = '/tmp/tgfs-bt-announce-test';
require('fs').rmSync(dir, { recursive: true, force: true });
const off = createOffline({ DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
  ready: () => ({ ok: true }), workerId: 'vps-film', workerIds: ['vps-film'] });
const { BT_PORT, btAnnounceOpts, ensureBtClient } = off._test;
assert.strictEqual(BT_PORT, 16881, 'BT_LISTEN_PORT 生效');
// left 有限值：无元数据/无大小、已知大小、已下完
assert.ok(Number.isFinite(btAnnounceOpts({}, () => null).left), '无元数据 left 有限');
assert.strictEqual(btAnnounceOpts({ size: 1000 }, () => ({ length: 0, downloaded: 0 })).left, 1000);
assert.strictEqual(btAnnounceOpts({}, () => ({ length: 500, downloaded: 500 })).left, 0);
console.log('1 left 有限值通过');

const seen = [];
const srv = http.createServer((req, res) => {
  seen.push(req.url);
  res.end('d8:completei0e10:downloadedi0e10:incompletei0e8:intervali60e5:peers0:e');
});
srv.listen(18081, async () => {
  try {
    const WebTorrent = require('webtorrent');
    const client = await ensureBtClient(WebTorrent);
    assert.ok(client.listening, 'client 已 listening');
    assert.strictEqual(client.torrentPort, 16881, '固定监听端口 16881，实际 ' + client.torrentPort);
    let torrentRef = null;
    const task = { size: 0 };
    const torrent = client.add(
      'magnet:?xt=urn:btih:59167de900000000000000000000000000000000',
      { announce: ['http://127.0.0.1:18081/announce'],
        getAnnounceOpts: () => btAnnounceOpts(task, () => torrentRef) });
    torrentRef = torrent;
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('announce 没发出来')), 8000);
      torrent.on('trackerAnnounce', () => { clearTimeout(to); resolve(); });
      torrent.on('warning', e => { clearTimeout(to); reject(e); });
    });
    assert.ok(seen.length >= 1, 'tracker 收到 announce');
    const q = new URLSearchParams(seen[0].split('?')[1]);
    assert.strictEqual(q.get('port'), '16881', 'announce port=16881，实际 ' + q.get('port'));
    assert.ok(/^\d+$/.test(q.get('left') || ''), 'announce left 是数字，实际 ' + JSON.stringify(q.get('left')));
    assert.strictEqual((q.get('peer_id') || '').length, 20,
      'peer_id 恰好 20 字节，实际 ' + JSON.stringify(q.get('peer_id')));
    console.log('2 announce port/left 通过', seen[0].slice(0, 120));
    client.destroy(() => { srv.close(); console.log('BT_ANNOUNCE_TEST_PASS'); process.exit(0); });
  } catch (e) {
    console.error('FAIL', e);
    process.exit(1);
  }
});
