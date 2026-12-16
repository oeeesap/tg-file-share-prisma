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
function parseRange(header, total) {
  if (!header || !/^bytes=/i.test(header)) return null;
  if (!Number.isFinite(total) || total <= 0) return 'invalid';
  const spec = String(header).slice(6).split(',')[0].trim();
  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  if (m[1] === '') { // suffix：最后 N 字节
    const n = Number(m[2]);
    if (!n) return 'invalid';
    return { start: Math.max(0, total - n), end: total - 1 };
  }
  const start = Number(m[1]);
  if (start >= total) return 'invalid';
  const end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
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
module.exports = { MIME_BY_EXT, contentTypeFor, mediaKind, parseRange, chunkSizes, planChunks };
