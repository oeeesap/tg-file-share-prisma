'use strict';
// 磁力找源（2026-12-22 用户：一直链接中没效果）：
// tracker 扩充（UDP+HTTP(S)）、WebTorrent maxConns 不再 6、
// 30 秒无源切 aria2（原 180 秒被 60 秒轮换预empt 是死代码）、
// 元数据/peers 落库换线不从头找。
const fs = require('fs');
const assert = require('assert');
const createOffline = require('../src/offline');
const src = fs.readFileSync(__dirname + '/../src/offline.js', 'utf8');
const dir = '/tmp/tgfs-magnet-source-test';
fs.rmSync(dir, { recursive: true, force: true });
const off = createOffline({ DATA_DIR: dir, MAX_MB: 0, CHUNK_BYTES: 4 * 1024 * 1024,
  fmtSize: n => n + 'B', cleanShareName: n => n, saveShare: async () => ({}),
  sendChunkToTelegram: async () => ({}), notifyStorageAddress: async () => {},
  tgSend: async () => {}, downloadUrl: c => '/d/' + c, shareUrl: c => '/s/' + c, playUrl: c => '/p/' + c,
  cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null, getPrisma: () => null,
  ready: () => ({ ok: true }), workerId: 'idx', workerIds: ['idx', 'idx-tw', 'idx-fr'] });
const { BT_TRACKERS } = off._test;
assert.ok(BT_TRACKERS.length >= 18, 'tracker 至少 18 个，实际 ' + BT_TRACKERS.length);
assert.ok(BT_TRACKERS.some(t => t.startsWith('udp://')), '有 UDP tracker');
assert.ok(BT_TRACKERS.filter(t => /^https?:/.test(t)).length >= 4,
  'HTTP(S) tracker 至少 4 个（IDX 出口 UDP 未实测，HTTP 兜底）');
assert.strictEqual(new Set(BT_TRACKERS).size, BT_TRACKERS.length, 'tracker 无重复');
console.log('1 tracker 扩充通过', BT_TRACKERS.length, '个');
assert.ok(BT_TRACKERS.some(t => t === 'https://tracker.opentrackr.org:443/announce'),
  '有 443 https tracker（IDX 只放行 80/443 时唯一 announce 通道）');
assert.ok(!BT_TRACKERS.some(t => /tamersunion/.test(t)), '死 tracker tamersunion 已删');
assert.ok(/sharedBtClient/.test(src) && /ensureBtClient\(WebTorrent\)/.test(src),
  '共享 WebTorrent client，DHT 路由表不随轮换清零');
assert.ok(/maxConns: 200/.test(src), '共享 client maxConns=200（不再 6/8）');
assert.ok(!/maxConns: MAX_STREAM_CONCURRENT > 1 \? 6 : 8/.test(src), '旧 maxConns 6/8 已去掉');
console.log('2 共享 client+443 tracker 通过');
assert.ok(/30 \* 1000 && !\(torrent\.downloaded > 0\)/.test(src), 'WT 30 秒无进度切 aria2（有 wire 无元数据也切）');
assert.ok(/wtNoPeersAt/.test(src) && /aria2KeepDownloadOf/.test(src),
  'aria2 防切回 WT 死循环');
assert.ok(!/Date.now\(\) - lastProgressAt > 180/.test(src), '180 秒死代码兜底已去掉');
console.log('3 提前切 aria2 通过');
assert.ok(/st\.torrentB64 = Buffer\.from\(torrent\.torrentFile\)/.test(src), 'WT 元数据落库');
assert.ok(/torrent\.addPeer\(p\)/.test(src) && /st\.peers = peers/.test(src), 'peers 落库+恢复直连');
console.log('4 元数据/peers 落库通过');
assert.ok(/--bt-tracker=' \+ trackers/.test(src) && /btTrackersFor\(WORKER_ID\)\.join/.test(src),
  'aria2 用同一份 BT_TRACKERS');
assert.ok(/--bt-max-peers=200/.test(src), 'aria2 bt-max-peers=200');
assert.ok(/uploadLimit: 2 \* 1024 \* 1024/.test(src),'uploadLimit 2MB防choke');
assert.ok(!/throttleDownload\(1024\)/.test(src),'刹车不再1KB/s');
assert.ok(/STREAM_WINDOW_BYTES = 32/.test(src),'窗口32MB');
const { btTrackersFor } = off._test;
assert.ok(btTrackersFor('idx').every(t => /^https?:/.test(t)) && btTrackersFor('idx').length >= 4, 'IDX 只用 HTTP(S) tracker');
assert.ok(btTrackersFor('idx-fr').every(t => /^https?:/.test(t)), 'fr 只用 HTTP(S)');
assert.ok(btTrackersFor('vps-film').some(t => t.startsWith('udp://')), 'vps-film 保留 UDP');
assert.ok(/minRateKBs: 16/.test(src), '慢速涓流轮换');
assert.ok(!/store\.onBytes[\s\S]{0,200}throttleDownload\(256/.test(src), 'store 刹车不再全局限速');
console.log('5 IDX tracker/慢速轮换通过');
// 磁力自带 tr= 清洗：IDX 删 UDP/高位/死 tracker，只留 https443；vps 保留 UDP 删死
const { sanitizeMagnetForWorker, aria2ExcludeTrackersFor } = off._test;
const mag = 'magnet:?xt=urn:btih:ABC&dn=x&tr=' + encodeURIComponent('udp://tracker.opentrackr.org:1337/announce')
  + '&tr=' + encodeURIComponent('https://tracker.opentrackr.org:443/announce')
  + '&tr=' + encodeURIComponent('udp://tracker.moeking.me:6969/announce')
  + '&tr=' + encodeURIComponent('http://tracker.dler.org:6969/announce');
const idxMag = decodeURIComponent(sanitizeMagnetForWorker(mag, 'idx'));
assert.ok(!idxMag.includes('udp://') && !idxMag.includes('moeking') && !idxMag.includes(':6969'), 'IDX 磁力自带 UDP/死/高位 tracker 全删');
assert.ok(idxMag.includes('https://tracker.opentrackr.org:443/announce') && idxMag.includes('xt=urn:btih:ABC'), 'IDX 保留 https443 tr 和 xt');
const vpsMag = decodeURIComponent(sanitizeMagnetForWorker(mag, 'vps-film'));
assert.ok(vpsMag.includes('udp://tracker.opentrackr.org:1337') && !vpsMag.includes('moeking'), 'vps-film 保留 UDP、删死 tracker');
assert.ok(btTrackersFor('idx').every(t => /:(443|80|8080)\//.test(t)), 'IDX 公共 tracker 只 80/443/8080');
assert.ok(aria2ExcludeTrackersFor('idx').includes('*udp*'), 'aria2 IDX 排除 udp tracker（.torrent 兜底）');
assert.ok(/sanitizeMagnetForWorker\(task\.link, WORKER_ID\)/.test(src), 'WT/aria2 入口都清洗磁力');
console.log('6 磁力自带 tracker 清洗通过');
// ed2k 0速轮换+限并发
assert.ok(/ed2kCap = WORKER_ID === VPS_FILM \? 2 : 1/.test(src), 'ed2k 每线限并发1（vps-film 2）');
assert.ok(/tick\(sig, patch\.speedKbs > 0\)/.test(src), 'ed2k 历史进度不算找到源');
assert.ok(/个正在发送/.test(src) && /hasLivePeer/.test(src), 'ed2k 0发送不算有源');
// .torrent 内嵌 announce 清洗（WT 把内嵌列表与 opts.announce concat，
// 只清洗磁力 tr= 覆盖不到 torrentB64 路径，2026-12-22 tw 实锤）
const { sanitizeTorrentBuffer } = off._test;
const benc = s => Buffer.byteLength(s) + ':' + s;
const info = 'd6:lengthi12345e4:name4:test12:piece lengthi262144e6:pieces20:01234567890123456789e';
const tor = Buffer.from('d8:announce' + benc('udp://tracker.moeking.me:6969/announce')
  + '13:announce-listll' + benc('udp://tracker.openbittorrent.com:6969/announce') + 'ee'
  + '4:info' + info + 'e');
const cleaned = sanitizeTorrentBuffer(tor, 'idx').toString();
assert.ok(!cleaned.includes('moeking') && !cleaned.includes('openbittorrent') && !cleaned.includes('udp://'),
  '.torrent 内嵌死/UDP tracker 全换掉');
assert.ok(cleaned.includes('https://tracker.opentrackr.org:443/announce'), '.torrent 换上本线 https tracker');
assert.ok(cleaned.includes(info), 'info dict 原样不动（infohash 不变）');
assert.ok(/sanitizeTorrentBuffer\(Buffer\.from\(st\.torrentB64/.test(src), 'torrentB64 入口清洗');
assert.ok(/dht: \{ bootstrap:/.test(src) && /dht\.aelitis\.com/.test(src), 'DHT bootstrap 扩充');
assert.ok(/tracker\.update\(\{ numwant: 200/.test(src) && /_dhtAnnounce\(\)/.test(src),
  '找源期 20 秒 re-announce tracker+DHT');
assert.ok(/bt-request-peer-speed-limit=500K/.test(src) && /bt-tracker-interval=120/.test(src),
  'aria2 慢速扩 peer + tracker 120 秒刷新');
console.log('7 .torrent 内嵌 tracker 清洗+re-announce 通过');
// 引擎供数（2026-12-22 peer 连上不下）：磁盘装得下 aria2 下完，
// WT 窗口选片+淘汰读片=没片上传被 choke，只兜底装不下的大文件
fs.mkdirSync(dir, { recursive: true });
const { aria2KeepDownloadOf } = off._test;
assert.ok(aria2KeepDownloadOf({ kind: 'magnet-bt', uploadedBytes: 0 }, 1024), '装得下 aria2 下完');
assert.ok(!aria2KeepDownloadOf({ kind: 'magnet-bt', uploadedBytes: 4096 }, 1024), '已转存分片不切 aria2');
assert.ok(!aria2KeepDownloadOf({ kind: 'http', uploadedBytes: 0 }, 1024), 'http 不走 aria2 判定');
assert.ok(!aria2KeepDownloadOf({ kind: 'magnet-bt', uploadedBytes: 0 }, 10 ** 15), '装不下才 WT 流式');
assert.ok(/aria2KeepDownloadOf\(task, task\.size\)/.test(src), '存量 stream 任务切回 aria2');
assert.ok(/--bt-load-saved-metadata=true/.test(src), 'aria2 复用已存元数据');
assert.ok(/--max-overall-upload-limit=2M/.test(src), 'aria2 上传 2M 换 unchoke');
assert.ok(/evictBefore\(piece - Math\.max/.test(src), 'WT 保留 8MB 上传缓存');
assert.ok(/btDiag\.choked/.test(src) && /btDiag\.unchoked/.test(src), 'choke 诊断进 health');
assert.ok(/w\.peerChoking && !w\.downloaded/.test(src), '强重试断 choke 零下载 wire');
console.log('8 aria2 优先供数通过');
// 测试线调配到正常下载（2026-12-22）：aria2 独立口不撞 WT、不用共享 dht.dat、
// 已连上源不被 60 秒轮换清 peers、装得下阈值放宽
const { BT_PORT, ARIA2_PORT } = off._test;
assert.strictEqual(BT_PORT, 6881, 'WT 口 6881');
assert.strictEqual(ARIA2_PORT, 6883, 'aria2 独立口 6883 同测试线');
assert.ok(/'--listen-port=' \+ ARIA2_PORT/.test(src) && !/'--listen-port=' \+ BT_PORT/.test(src), 'aria2 不再与 WT 撞口');
assert.ok(!/dht-file-path/.test(src), '不用共享 dht.dat（并发 aria2 互锁）');
assert.ok(/ariaTracker\.tick\(lastDlBytes, lastPeers > 0\)/.test(src), '已连上源不算没找到源');
assert.ok(/\* 0\.8\)/.test(src), 'aria2 装得下阈值 80%');
assert.ok(/--summary-interval=2/.test(src), 'summary 2 秒同测试线');
console.log('9 测试线调配正常下载通过');
console.log('MAGNET_SOURCE_TEST_PASS');
process.exit(0);
