// 电驴大文件边下边转存本地模拟：构造 .part/.part.met，验证连续前缀转存、
// 打洞释放、断点续传（不重复转存）、完成拼回哈希一致。
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const createOffline = require('../src/offline');
const CHUNK = 4 * 1024 * 1024;
const size = CHUNK * 5 + 12345;
const data = crypto.randomBytes(size);
const fileHash = 'a'.repeat(32);
function tag(type, nameBytes, valBuf) {
  const h = Buffer.alloc(3); h[0] = type; h.writeUInt16LE(nameBytes.length, 1);
  return Buffer.concat([h, nameBytes, valBuf]);
}
function u32(v){const b=Buffer.alloc(4);b.writeUInt32LE(v);return b;}
function strTag(id,s){const sb=Buffer.from(s);const l=Buffer.alloc(2);l.writeUInt16LE(sb.length);
  return tag(0x02, Buffer.from([id]), Buffer.concat([l,sb]));}
function gapTag(mark, idx, v){return tag(0x03, Buffer.from([mark, ...Buffer.from(String(idx))]), u32(v));}
function partMet(gaps){
  const nParts = Math.ceil(size / 9728000);
  const head = Buffer.alloc(1+4+16+2); head[0]=0xe0;
  Buffer.from(fileHash,'hex').copy(head,5); head.writeUInt16LE(nParts,21);
  const tags=[strTag(0x01,'big.bin'), tag(0x03,Buffer.from([0x02]),u32(size))];
  gaps.forEach((g,i)=>{tags.push(gapTag(0x09,i,g[0])); tags.push(gapTag(0x0a,i,g[1]));});
  return Buffer.concat([head, Buffer.alloc(nParts*16), u32(tags.length), ...tags]);
}
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ed2k-test-'));
  const sent = [];
  const off = createOffline({
    DATA_DIR: dir, MAX_MB: 2048, CHUNK_BYTES: CHUNK,
    fmtSize: n => n + 'B', cleanShareName: n => n,
    saveShare: async () => ({ shortCode: 'X', fileName: 'big.bin', sizeBytes: size }),
    sendChunkToTelegram: async buf => { sent.push(Buffer.from(buf));
      return { fileId: 'f'+sent.length, fileUniqueId: 'u', chatId: 1, messageId: sent.length }; },
    notifyStorageAddress: () => {}, tgSend: async () => {},
    downloadUrl: () => '', shareUrl: () => '', playUrl: () => '',
    cfg: {}, saveCfg: () => {}, getNotifyChatId: () => null,
    getPrisma: () => null, ready: () => ({ ok: true }),
  });
  const T = off._test;
  // parsePartMet: gap 从 9MB 开始 -> 前缀 9MB
  let meta = T.parsePartMet(partMet([[9*1024*1024, size]]));
  console.assert(meta.hash === fileHash && meta.size === size && meta.prefix === 9*1024*1024, 'parse prefix', meta);
  meta = T.parsePartMet(partMet([]));
  console.assert(meta.prefix === size, 'parse complete');
  // .part 文件：前缀 9MB 有数据，后面稀疏
  const partPath = path.join(dir, '001.part');
  const fd = fs.openSync(partPath, 'w'); fs.writeSync(fd, data.subarray(0, 9*1024*1024), 0, 9*1024*1024, 0);
  fs.ftruncateSync(fd, size); fs.closeSync(fd);
  const task = { id: 't1', kind: 'ed2k', name: 'big.bin', size, hash: fileHash, mode: 'stream', uploadedBytes: 0, chunkCount: 0, chunksJson: '[]' };
  let up = await T.ed2kTransferPrefix(task, partPath, 9*1024*1024, false);
  console.assert(up.uploaded === 8*1024*1024 && sent.length === 2, 'prefix transfer 8MB', up.uploaded, sent.length);
  const blocks = fs.statSync(partPath).blocks * 512;
  console.log('打洞后实际占用 MB:', (blocks/1048576).toFixed(1));
  // 续传：模拟重启后 task 带已转存记录，前缀推进到 13MB，只转新的一片
  const task2 = { ...task, id: 't2', uploadedBytes: up.uploaded, chunkCount: up.chunks.length, chunksJson: JSON.stringify(up.chunks) };
  const fd2 = fs.openSync(partPath, 'r+'); fs.writeSync(fd2, data.subarray(8*1024*1024, 13*1024*1024), 0, 5*1024*1024, 8*1024*1024); fs.closeSync(fd2);
  up = await T.ed2kTransferPrefix(task2, partPath, 13*1024*1024, false);
  console.assert(up.uploaded === 12*1024*1024 && sent.length === 3, 'resume no dup', up.uploaded, sent.length);
  // 完成：补全文件，complete 转尾巴并 finish 校验
  const fd3 = fs.openSync(partPath, 'r+'); fs.writeSync(fd3, data.subarray(12*1024*1024), 0, size-12*1024*1024, 12*1024*1024); fs.closeSync(fd3);
  up = await T.ed2kTransferPrefix(task2, partPath, size, true);
  const chunks = await up.finish();
  const joined = Buffer.concat(sent);
  console.assert(joined.equals(data), 'joined hash/data equal');
  console.assert(chunks.length === Math.ceil(size/CHUNK), 'chunk count');
  console.log('ED2K_STREAM_TEST_PASS chunks=' + chunks.length + ' size=' + size);
  fs.rmSync(dir, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
