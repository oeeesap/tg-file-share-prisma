'use strict';
/**
 * 一条文本里提取全部下载地址（无数量上限）。
 * 支持 ed2k / magnet / thunder / qqdl / flashget / http / https / ftp，
 * 地址可换行、空格分隔、紧挨着，或夹在分享文案里。
 * 关键边界：
 * - ed2k 以 |/ 结尾，文件名可含空格，后面的地址不能被吞进去；
 * - magnet 带 & 参数，参数不能截断，也不能吞下一个地址；
 * - http/ftp 尾随中文/英文标点要去掉，但 URL 本身的 ? & = 参数保留；
 * - http 查询参数里嵌套的 https://（如 ?redirect=https://…）不误拆。
 */
const SCHEME_RE = /(ed2k:\/\/|magnet:\?|thunder:\/\/|qqdl:\/\/|flashget:\/\/|https?:\/\/|ftp:\/\/)/gi;
const TRAILING_PUNCT_RE = /[。．，,；;、！!？?）)】\]}>》」』"'|]+$/;

function isOwnShareLink(link, ownHosts = []) {
  const m = String(link || '').match(/^https?:\/\/([^/]+)\/[psd]\//i);
  return !!(m && ownHosts.some(h => h && m[1].toLowerCase() === String(h).toLowerCase()));
}

// 判断 pos 处的 scheme 是不是上一个地址参数里嵌套的地址
// 典型：magnet:?xt=...&tr=http://tracker/announce&tr=https://tracker2/announce
// tr= 的值本身是 http 地址，绝不能切出来当独立任务（曾入队大量 announce 碎片），
// magnet 本体也不能在 &tr= 处被截断丢 tracker。同理 http 的 ?redirect=https://…
function isNestedInQuery(text, pos) {
  // 紧挨 scheme 前必须是参数赋值号 =（&tr= / ?url= / &redirect=）
  if (text[pos - 1] !== '=') return false;
  // 同一 token（上一个空白到 pos）须以已知 scheme 开头且带参数分隔
  let tokenStart = pos - 1;
  while (tokenStart > 0 && !/\s/.test(text[tokenStart - 1])) tokenStart--;
  const token = text.slice(tokenStart, pos);
  return /^(ed2k:\/\/|magnet:\?|thunder:\/\/|qqdl:\/\/|flashget:\/\/|https?:\/\/|ftp:\/\/)/i.test(token)
    && /[?&]/.test(token);
}

function extractDownloadLinksDetailed(text, opts = {}) {
  const ownHosts = opts.ownHosts || [];
  const s = String(text || '');
  const starts = [];
  SCHEME_RE.lastIndex = 0;
  let m;
  while ((m = SCHEME_RE.exec(s)) !== null) {
    if (isNestedInQuery(s, m.index)) continue;
    starts.push({ index: m.index, scheme: m[1].toLowerCase() });
  }
  const links = [];
  const skippedOwn = [];
  for (let i = 0; i < starts.length; i++) {
    const { index, scheme } = starts[i];
    const nextStart = i + 1 < starts.length ? starts[i + 1].index : s.length;
    let end;
    if (scheme === 'ed2k://') {
      const term = s.indexOf('|/', index);
      if (term >= 0 && term + 2 <= nextStart) {
        end = term + 2;
      } else {
        // 没写 |/ 结尾的坏地址：取到空白或下一个地址，交给 parseLink 报错，
        // 不能把后面整串都吞掉导致其他地址丢失
        end = index;
        while (end < nextStart && !/\s/.test(s[end])) end++;
      }
    } else {
      end = index;
      while (end < nextStart && !/\s/.test(s[end]) && !/[<>"'“”‘’。．，；、！？【】《》「」『』（）]/.test(s[end])) end++;
    }
    let link = s.slice(index, end).trim();
    // 去尾随标点（分享文案的句号/括号等）；ed2k 以 |/ 结尾不受影响，
    // magnet/http 的合法结尾一般不是这些标点
    if (!link.endsWith('|/')) link = link.replace(TRAILING_PUNCT_RE, '');
    // http 地址紧挨中文说明时（如 a.mp4下载地址）不处理：与旧行为一致，
    // 合法 URL 本身也可含中文路径，无法可靠区分
    if (!link) continue;
    if (isOwnShareLink(link, ownHosts)) skippedOwn.push(link);
    else links.push(link);
  }
  return { links, skippedOwn };
}

function extractDownloadLinks(text, opts = {}) {
  return extractDownloadLinksDetailed(text, opts).links;
}

module.exports = { extractDownloadLinks, extractDownloadLinksDetailed, isOwnShareLink };
