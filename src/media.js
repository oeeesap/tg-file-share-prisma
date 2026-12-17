'use strict';
/** 播放直链 /p/:code 的纯逻辑：Content-Type 推断、Range 解析、分片定位。
 *  独立成模块方便 scripts/range-test.js 本地测跨片/片内/尾部/越界。 */
const MIME_BY_EXT = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
  mov: 'video/quicktime', avi: 'video/x-msvideo', ts: 'video/mp2t', flv: 'video/x-flv',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg',
  wav: 'audio/wav', flac: 'audio/flac', opus: 'audio/opus',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  pdf: 'application/pdf',
};
const extOf = name => (String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
/** 优先按扩展名推断（电报 mime 常是 octet-stream），再用记录里的 mime */
function contentTypeFor(fileName, mimeType) {
  const byExt = MIME_BY_EXT[extOf(fileName)];
  if (byExt) return byExt;
  if (mimeType && mimeType !== 'application/octet-stream') return mimeType;
  return 'application/octet-stream';
}
function mediaKind(fileName, mimeType) {
  const ct = contentTypeFor(fileName, mimeType);
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.startsWith('image/')) return 'image';
  return 'file';
}
/** 解析 Range 头。返回 null=无 Range（整文件）；'invalid'=416；{start,end}=闭区间。
 *  只取第一个 range（多段 range 播放器基本不用，取第一段合法）。 */
const MAX_RANGE_BYTES = 16 * 1024 * 1024; // 单次 Range 最多回 16MB：Firefox/Edge 常发 bytes=0- 开放区间，
/** 若按全长回 1GB+，moov 在文件尾时浏览器要顺序拉完整文件才有总时长，
 * 中途连接被 Cloudflare/源站断开就报 file is corrupt / 0:00；Chrome 发有界
 * Range 所以没事。封顶后 Content-Range 仍带总长，浏览器会自己续发下一段
 * 并能直接跳尾部读 moov。2026-12-18 由 8MB 放到 16MB：IDX 等外部线路
 * 每次续发 Range 首字节要多绕一跳网关（实测约 0.7s），段太短播放器缓冲
 * 刚攒起来就断段重请求，延迟低却卡；16MB 仍是有限段，尾部 moov 直达不变。 */
function parseRange(header, total) {
  if (!header || !/^bytes=/i.test(header)) return null;
  if (!Number.isFinite(total) || total <= 0) return 'invalid';
  const spec = String(header).slice(6).split(',')[0].trim();
  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  if (m[1] === '') { // suffix：最后 N 字节
    const n = Number(m[2]);
    if (!n) return 'invalid';
    const start = Math.max(0, total - n);
    return { start, end: Math.min(total - 1, start + MAX_RANGE_BYTES - 1) };
  }
  const start = Number(m[1]);
  if (start >= total) return 'invalid';
  const end = Math.min(m[2] === '' ? total - 1 : Number(m[2]), total - 1, start + MAX_RANGE_BYTES - 1);
  if (end < start) return 'invalid';
  return { start, end };
}
/** 每片大小数组：优先 chunks 记录的 size；缺失时除最后一片按 CHUNK_BYTES 推，
 *  最后一片用总大小减前面。单片无 size 时就是总大小。 */
function chunkSizes(chunks, total, chunkBytes) {
  const sizes = chunks.map(c => Number(c?.size) || 0);
  if (sizes.every(s => s > 0)) return sizes;
  if (chunks.length === 1) return [total || sizes[0] || 0];
  return sizes.map((s, i) => s > 0 ? s
    : i < chunks.length - 1 ? chunkBytes
    : Math.max(0, (total || 0) - chunkBytes * (chunks.length - 1)));
}
/** 把 [start,end] 映射到分片：[{index, offset(片内起始), length}]，只含需要的片 */
function planChunks(sizes, start, end) {
  const plan = [];
  let pos = 0;
  for (let i = 0; i < sizes.length; i++) {
    const chunkStart = pos, chunkEnd = pos + sizes[i] - 1;
    pos += sizes[i];
    if (chunkEnd < start) continue;
    if (chunkStart > end) break;
    const s = Math.max(start, chunkStart), e = Math.min(end, chunkEnd);
    if (e >= s) plan.push({ index: i, offset: s - chunkStart, length: e - s + 1 });
  }
  return plan;
}
/** 边读边写一片的 [offset, offset+length)：上游支持 Range 时 offset 传 0；
 *  不支持时流式跳过 offset，不等整片下完才吐第一字节（旧版 arrayBuffer
 *  整片下载完才写，首字节/拖动要多等一整片 4MB 的时间）。
 *  write(buf) 返回 Promise（背压）；返回实际写出字节数。 */
async function pipeSlice(reader, offset, length, write) {
  let skip = offset, remain = length, written = 0;
  while (remain > 0) {
    const { done, value } = await reader.read();
    if (done) break;
    let buf = Buffer.from(value);
    if (skip > 0) {
      if (buf.length <= skip) { skip -= buf.length; continue; }
      buf = buf.subarray(skip); skip = 0;
    }
    if (buf.length > remain) buf = buf.subarray(0, remain);
    remain -= buf.length; written += buf.length;
    await write(buf);
  }
  return written;
}
module.exports = { MAX_RANGE_BYTES, MIME_BY_EXT, contentTypeFor, mediaKind, parseRange, chunkSizes, planChunks, pipeSlice };
