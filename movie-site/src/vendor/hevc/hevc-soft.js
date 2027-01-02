'use strict';
/* HEVC 软解接入（2027-01-02）：真实片是渐进 MP4（非 fMP4），hevc.js 的 MSE
 * 拦截器只吃 fMP4 分段。本文件做客户端 transmux：Range 流式拉 moov 建样本
 * 索引 → 按关键帧切 ~4 秒段 → 只拉该段样本字节（合并相邻 Range，不整片
 * 下载）→ 拼 fMP4 init/moof+mdat 喂 MSE。双 SourceBuffer：视频 hvc1 被
 * hevc.js 拦截走 Worker 软解转 H.264，AAC 音频 mp4a 原生直喂（混流单 SB
 * 会被 hevc.js 降到主线程转码，故分开）。正常 H.264 不加载本文件，
 * 解码错（code3 / 全线 code4）才由播放页懒加载。
 * 纯逻辑（parseMoov/planSegments/buildInit/buildSegment）可 Node 离线测。 */
(function (root) {
  // ---------- box 基础 ----------
  function u32(b, o) { return (b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]) >>> 0; }
  function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
  function i32(b, o) { var v = u32(b, o); return v > 2147483647 ? v - 4294967296 : v; }
  function typeAt(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }
  function boxes(b, start, end) {
    var out = [], o = start;
    while (o + 8 <= end) {
      var size = u32(b, o), type = typeAt(b, o + 4), head = 8;
      if (size === 1) { size = u64(b, o + 8); head = 16; }
      else if (size === 0) size = end - o;
      if (size < head || o + size > end) break;
      out.push({ type: type, start: o, end: o + size, head: head });
      o += size;
    }
    return out;
  }
  function findBox(b, start, end, type) {
    var list = boxes(b, start, end);
    for (var i = 0; i < list.length; i++) if (list[i].type === type) return list[i];
    return null;
  }
  function mkBox(type, payload) {
    var out = new Uint8Array(8 + payload.length);
    var v = new DataView(out.buffer);
    v.setUint32(0, out.length);
    for (var i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  }
  function fullBox(type, version, flags, payload) {
    var p = new Uint8Array(4 + payload.length);
    p[0] = version; p[1] = (flags >> 16) & 255; p[2] = (flags >> 8) & 255; p[3] = flags & 255;
    p.set(payload, 4);
    return mkBox(type, p);
  }
  function concat(parts) {
    var n = 0, i;
    for (i = 0; i < parts.length; i++) n += parts[i].length;
    var out = new Uint8Array(n), o = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], o); o += parts[i].length; }
    return out;
  }
  function ascii(s) { var a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }

  // ---------- moov 解析 ----------
  function parseHvcCodec(entry) {
    // 在 hvc1/hev1 sample entry 里找 hvcC，拼 RFC6381 codec 串（level 给拦截器映射 H.264 level）
    for (var o = 8; o + 8 <= entry.length; o++) {
      if (typeAt(entry, o + 4) !== 'hvcC') continue;
      var size = u32(entry, o);
      if (size < 8 + 13 || o + size > entry.length) continue;
      var c = entry.subarray(o + 8, o + size);
      var space = ['', 'A', 'B', 'C'][(c[1] >> 6) & 3];
      var tier = (c[1] >> 5) & 1 ? 'H' : 'L';
      var profile = c[1] & 31;
      var compat = u32(c, 2), rev = 0;
      for (var i = 0; i < 32; i++) if (compat & (1 << i)) rev |= (1 << (31 - i));
      var compatHex = (rev >>> 0).toString(16).toUpperCase();
      var cons = '';
      for (var j = 6; j < 12; j++) cons += ('0' + c[j].toString(16)).slice(-2);
      cons = cons.replace(/(00)+$/, '').toUpperCase();
      return 'hvc1.' + space + profile + '.' + compatHex + '.' + tier + c[12] + (cons ? '.' + cons : '');
    }
    return 'hvc1.1.6.L120.90';
  }
  function parseMp4aCodec(entry) {
    // esds 里 DecoderConfigDescriptor objectType + AudioSpecificConfig AOT → mp4a.40.x
    for (var o = 8; o + 8 <= entry.length; o++) {
      if (typeAt(entry, o + 4) !== 'esds') continue;
      var size = u32(entry, o);
      if (size < 12 || o + size > entry.length) continue;
      var d = entry.subarray(o + 8 + 4, o + size); // 跳 fullbox 头
      var p = 0;
      function descLen() {
        var len = 0, n = 0, byte;
        do { byte = d[p++]; len = (len << 7) | (byte & 127); } while ((byte & 128) && ++n < 4);
        return len;
      }
      try {
        if (d[p++] !== 0x03) break;
        descLen(); p += 3; // ES_ID + flags
        if (d[p++] !== 0x04) break;
        descLen();
        var oti = d[p];
        p += 13; // objectType(1)+streamType(1)+bufferSize(3)+maxBitrate(4)+avgBitrate(4)
        var aot = 2;
        if (d[p] === 0x05) { p++; descLen(); aot = d[p] >> 3; }
        return 'mp4a.' + oti.toString(16) + '.' + aot;
      } catch (e) { break; }
    }
    return 'mp4a.40.2';
  }
  function parseTrack(b, trak, movieTimescale) {
    var tkhd = findBox(b, trak.start + trak.head, trak.end, 'tkhd');
    var mdia = findBox(b, trak.start + trak.head, trak.end, 'mdia');
    if (!tkhd || !mdia) return null;
    var tkVer = b[tkhd.start + 8];
    var trackId = u32(b, tkhd.start + 8 + (tkVer === 1 ? 20 : 12));
    var width = u32(b, tkhd.end - 8) / 65536, height = u32(b, tkhd.end - 4) / 65536;
    var mdhd = findBox(b, mdia.start + mdia.head, mdia.end, 'mdhd');
    var hdlr = findBox(b, mdia.start + mdia.head, mdia.end, 'hdlr');
    var minf = findBox(b, mdia.start + mdia.head, mdia.end, 'minf');
    if (!mdhd || !hdlr || !minf) return null;
    var mdVer = b[mdhd.start + 8];
    var timescale = u32(b, mdhd.start + 8 + (mdVer === 1 ? 20 : 12));
    var duration = mdVer === 1 ? u64(b, mdhd.start + 8 + 24) : u32(b, mdhd.start + 8 + 16);
    var handler = typeAt(b, hdlr.start + 8 + 8);
    var stbl = findBox(b, minf.start + minf.head, minf.end, 'stbl');
    if (!stbl) return null;
    var stsd = findBox(b, stbl.start + stbl.head, stbl.end, 'stsd');
    if (!stsd || u32(b, stsd.start + 12) < 1) return null;
    var entryStart = stsd.start + 16;
    var entrySize = u32(b, entryStart);
    var codecType = typeAt(b, entryStart + 4);
    var entry = b.slice(entryStart, entryStart + entrySize);
    // edit list：media_time>0（B 帧延迟/AAC priming）用 timestampOffset 对齐；
    // media_time=-1 空编辑 = 呈现延迟，同样折进 offset。
    var editShiftSec = 0;
    var edts = findBox(b, trak.start + trak.head, trak.end, 'edts');
    if (edts) {
      var elst = findBox(b, edts.start + edts.head, edts.end, 'elst');
      if (elst && u32(b, elst.start + 12) >= 1) {
        var elVer = b[elst.start + 8], p = elst.start + 16;
        var segDur = elVer === 1 ? u64(b, p) : u32(b, p);
        var mediaTime = elVer === 1 ? (u64(b, p + 8) > 9007199254740991 ? -1 : i32(b, p + 12)) : i32(b, p + 4);
        if (mediaTime > 0 && timescale) editShiftSec = -mediaTime / timescale;
        else if (mediaTime === -1 && movieTimescale) editShiftSec = segDur / movieTimescale;
      }
    }
    // 样本表
    function table(type) { return findBox(b, stbl.start + stbl.head, stbl.end, type); }
    var stts = table('stts'), stsz = table('stsz'), stsc = table('stsc');
    var stco = table('stco'), co64 = table('co64'), ctts = table('ctts'), stss = table('stss');
    if (!stts || !stsz || !stsc || (!stco && !co64)) return null;
    var sampleSizeConst = u32(b, stsz.start + 12);
    var count = u32(b, stsz.start + 16);
    var size = new Array(count), dts = new Array(count), cto = new Array(count);
    var offset = new Array(count), sync = new Array(count);
    var i, j, p2;
    for (i = 0; i < count; i++) { size[i] = sampleSizeConst || u32(b, stsz.start + 20 + i * 4); cto[i] = 0; sync[i] = !stss; }
    p2 = stts.start + 16; var idx = 0, t = 0;
    var sttsN = u32(b, stts.start + 12);
    for (i = 0; i < sttsN; i++) {
      var c1 = u32(b, p2), d1 = u32(b, p2 + 4); p2 += 8;
      for (j = 0; j < c1 && idx < count; j++) { dts[idx++] = t; t += d1; }
    }
    if (ctts) {
      var ctVer = b[ctts.start + 8];
      p2 = ctts.start + 16; idx = 0;
      var cttsN = u32(b, ctts.start + 12);
      for (i = 0; i < cttsN; i++) {
        var c2 = u32(b, p2), o2 = ctVer === 1 ? i32(b, p2 + 4) : u32(b, p2 + 4); p2 += 8;
        for (j = 0; j < c2 && idx < count; j++) cto[idx++] = o2;
      }
    }
    if (stss) {
      var stssN = u32(b, stss.start + 12);
      for (i = 0; i < stssN; i++) { var sIdx = u32(b, stss.start + 16 + i * 4) - 1; if (sIdx >= 0 && sIdx < count) sync[sIdx] = true; }
    }
    // chunk 偏移 → 样本文件偏移
    var chunkBox = stco || co64;
    var chunkCount = u32(b, chunkBox.start + 12);
    var chunkOff = new Array(chunkCount);
    for (i = 0; i < chunkCount; i++) chunkOff[i] = co64 ? u64(b, chunkBox.start + 16 + i * 8) : u32(b, chunkBox.start + 16 + i * 4);
    var stscN = u32(b, stsc.start + 12);
    var stscRows = [];
    for (i = 0; i < stscN; i++) stscRows.push([u32(b, stsc.start + 16 + i * 12), u32(b, stsc.start + 20 + i * 12)]);
    idx = 0;
    for (var chunk = 1; chunk <= chunkCount && idx < count; chunk++) {
      var per = 0;
      for (i = 0; i < stscRows.length; i++) if (stscRows[i][0] <= chunk) per = stscRows[i][1];
      var pos = chunkOff[chunk - 1];
      for (j = 0; j < per && idx < count; j++) { offset[idx] = pos; pos += size[idx]; idx++; }
    }
    var kind = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : handler;
    return {
      id: trackId, kind: kind, timescale: timescale, duration: duration,
      durationSec: timescale ? duration / timescale : 0,
      codecType: codecType, entry: entry, width: width, height: height,
      editShiftSec: editShiftSec,
      codecString: codecType === 'hvc1' || codecType === 'hev1' ? parseHvcCodec(entry)
        : codecType === 'mp4a' ? parseMp4aCodec(entry) : codecType,
      samples: { count: count, dts: dts, cto: cto, size: size, offset: offset, sync: sync },
    };
  }
  function parseMoov(moovBytes) {
    var b = moovBytes;
    var head = boxes(b, 0, b.length)[0];
    if (!head || head.type !== 'moov') throw new Error('moov 解析失败');
    if (findBox(b, head.start + head.head, head.end, 'mvex')) throw new Error('已是 fMP4，无需 transmux');
    var mvhd = findBox(b, head.start + head.head, head.end, 'mvhd');
    var mvVer = mvhd ? b[mvhd.start + 8] : 0;
    var movieTimescale = mvhd ? u32(b, mvhd.start + 8 + (mvVer === 1 ? 20 : 12)) : 1000;
    var movieDuration = mvhd ? (mvVer === 1 ? u64(b, mvhd.start + 8 + 24) : u32(b, mvhd.start + 8 + 16)) : 0;
    var tracks = [];
    boxes(b, head.start + head.head, head.end).forEach(function (bx) {
      if (bx.type !== 'trak') return;
      var tr = parseTrack(b, bx, movieTimescale);
      if (tr && tr.samples.count) tracks.push(tr);
    });
    var video = null, audio = null;
    tracks.forEach(function (tr) {
      if (tr.kind === 'video' && !video) video = tr;
      if (tr.kind === 'audio' && !audio) audio = tr;
    });
    return {
      movieTimescale: movieTimescale,
      durationSec: movieTimescale ? movieDuration / movieTimescale
        : Math.max(video ? video.durationSec : 0, audio ? audio.durationSec : 0),
      tracks: tracks, video: video, audio: audio,
    };
  }

  // ---------- 分段规划（按视频关键帧切 ~4 秒，音频按时间窗对齐） ----------
  function ptsSec(track, i) { return (track.samples.dts[i] + track.samples.cto[i]) / track.timescale + track.editShiftSec; }
  function planSegments(video, audio, segDurSec) {
    var target = segDurSec || 4;
    var segs = [], from = 0, n = video.samples.count;
    function audioRange(startSec, endSec) {
      if (!audio) return [0, 0];
      var a = audio.samples, lo = 0, hi = a.count;
      // 二分找 pts>=startSec 的首样本（音频 cto≈0，dts 单调）
      var l = 0, r = a.count;
      while (l < r) { var m = (l + r) >> 1; if (ptsSec(audio, m) < startSec) l = m + 1; else r = m; }
      lo = l; l = lo; r = a.count;
      while (l < r) { var m2 = (l + r) >> 1; if (ptsSec(audio, m2) < endSec) l = m2 + 1; else r = m2; }
      hi = l;
      return [lo, hi];
    }
    for (var i = 1; i <= n; i++) {
      var atEnd = i === n;
      var segStart = ptsSec(video, from);
      if (!atEnd && !(video.samples.sync[i] && ptsSec(video, i) - segStart >= target)) continue;
      var endSec = atEnd ? video.durationSec + video.editShiftSec : ptsSec(video, i);
      var ar = audioRange(segStart, endSec);
      segs.push({ start: segStart, end: endSec, vFrom: from, vTo: i, aFrom: ar[0], aTo: ar[1] });
      from = i;
    }
    return segs;
  }
  function segmentForTime(segs, t) {
    var lo = 0, hi = segs.length - 1, ans = 0;
    while (lo <= hi) { var m = (lo + hi) >> 1; if (segs[m].start <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans;
  }

  // ---------- fMP4 拼装 ----------
  function buildInit(track) {
    var ftyp = mkBox('ftyp', concat([ascii('isom'), new Uint8Array([0, 0, 2, 0]), ascii('isomiso6hvc1mp41')]));
    // 以下 payload 均不含 fullbox 的 version/flags 4 字节（fullBox 统一加）
    var mvhdP = new Uint8Array(96), v = new DataView(mvhdP.buffer);
    v.setUint32(8, 1000); // timescale
    v.setUint32(16, 0x00010000); // rate
    mvhdP[20] = 1; // volume 1.0
    v.setUint32(28, 0x00010000); v.setUint32(44, 0x00010000); v.setUint32(60, 0x40000000); // matrix
    v.setUint32(92, track.id + 1); // nextTrackID
    var tkhdP = new Uint8Array(80); v = new DataView(tkhdP.buffer);
    v.setUint32(8, track.id);
    v.setUint32(36, 0x00010000); v.setUint32(52, 0x00010000); v.setUint32(68, 0x40000000); // matrix
    if (track.kind === 'audio') v.setUint16(32, 0x0100); // volume
    v.setUint32(72, Math.round((track.width || 0) * 65536));
    v.setUint32(76, Math.round((track.height || 0) * 65536));
    var mdhdP = new Uint8Array(20); v = new DataView(mdhdP.buffer);
    v.setUint32(8, track.timescale);
    v.setUint16(16, 0x55c4); // und
    var hdlrP = concat([new Uint8Array(4), ascii(track.kind === 'audio' ? 'soun' : 'vide'),
      new Uint8Array(12), ascii(track.kind === 'audio' ? 'SoundHandler\0' : 'VideoHandler\0')]);
    var mediaHead = track.kind === 'audio'
      ? fullBox('smhd', 0, 0, new Uint8Array(4))
      : fullBox('vmhd', 0, 1, new Uint8Array(8));
    var dref = fullBox('dref', 0, 0, concat([
      new Uint8Array([0, 0, 0, 1]), fullBox('url ', 0, 1, new Uint8Array(0))]));
    var stsd = fullBox('stsd', 0, 0, concat([new Uint8Array([0, 0, 0, 1]), track.entry]));
    var empty = function (type, extra) {
      return fullBox(type, 0, 0, concat([new Uint8Array(4), extra || new Uint8Array(0)]));
    };
    var stbl = mkBox('stbl', concat([stsd, empty('stts'), empty('stsc'),
      fullBox('stsz', 0, 0, new Uint8Array(8)), empty('stco')]));
    var minf = mkBox('minf', concat([mediaHead, mkBox('dinf', dref), stbl]));
    var mdia = mkBox('mdia', concat([fullBox('mdhd', 0, 0, mdhdP), fullBox('hdlr', 0, 0, hdlrP), minf]));
    var trak = mkBox('trak', concat([fullBox('tkhd', 0, 7, tkhdP), mdia]));
    var trexP = new Uint8Array(20); v = new DataView(trexP.buffer);
    v.setUint32(0, track.id); v.setUint32(4, 1);
    var mvex = mkBox('mvex', concat([
      fullBox('mehd', 0, 0, new Uint8Array(4)), fullBox('trex', 0, 0, trexP)]));
    var moov = mkBox('moov', concat([fullBox('mvhd', 0, 0, mvhdP), trak, mvex]));
    return concat([ftyp, moov]);
  }
  function buildSegment(track, from, to, seq, sampleBytes) {
    // sampleBytes: 与 [from,to) 对应的 Uint8Array 数组（解码序）
    var s = track.samples, count = to - from;
    var mfhd = fullBox('mfhd', 0, 0, (function () {
      var p = new Uint8Array(4); new DataView(p.buffer).setUint32(0, seq); return p;
    })());
    var tfhdP = new Uint8Array(4);
    new DataView(tfhdP.buffer).setUint32(0, track.id);
    var tfhd = fullBox('tfhd', 0, 0x020000, tfhdP); // default-base-is-moof
    var tfdtP = new Uint8Array(8);
    var base = s.dts[from];
    new DataView(tfdtP.buffer).setUint32(0, Math.floor(base / 4294967296));
    new DataView(tfdtP.buffer).setUint32(4, base >>> 0);
    var tfdt = fullBox('tfdt', 1, 0, tfdtP);
    var trunP = new Uint8Array(8 + count * 16);
    var v = new DataView(trunP.buffer);
    v.setUint32(0, count);
    // dataOffset 占位，moof 拼完回填
    for (var i = 0; i < count; i++) {
      var idx = from + i, o = 8 + i * 16;
      var dur = idx + 1 < s.count ? s.dts[idx + 1] - s.dts[idx]
        : (idx > 0 ? s.dts[idx] - s.dts[idx - 1] : Math.round(track.timescale / 30));
      v.setUint32(o, dur);
      v.setUint32(o + 4, s.size[idx]);
      v.setUint32(o + 8, s.sync[idx] ? 0x02000000 : 0x01010000);
      v.setInt32(o + 12, s.cto[idx]);
    }
    var trun = fullBox('trun', 1, 0x000f01, trunP); // data-offset+dur+size+flags+cto
    var moof = mkBox('moof', concat([mfhd, mkBox('traf', concat([tfhd, tfdt, trun]))]));
    // 回填 dataOffset = moof 长 + mdat 头 8
    var trunAt = moof.length - trun.length;
    new DataView(moof.buffer, moof.byteOffset).setUint32(trunAt + 8 + 4 + 4, moof.length + 8);
    var mdatHead = new Uint8Array(8);
    var payloadLen = 0;
    sampleBytes.forEach(function (b) { payloadLen += b.length; });
    new DataView(mdatHead.buffer).setUint32(0, payloadLen + 8);
    mdatHead.set(ascii('mdat'), 4);
    return concat([moof, mdatHead].concat(sampleBytes));
  }

  // ---------- Range 拉取 ----------
  function fetchRange(url, start, end, signal) {
    return fetch(url, {
      headers: { Range: 'bytes=' + start + '-' + end },
      cache: 'no-store', credentials: 'omit',
      signal: signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined),
    }).then(function (r) {
      if (r.status === 200) { try { r.body && r.body.cancel(); } catch (e) {} throw new Error('线路不支持 Range'); }
      if (r.status !== 206) throw new Error('Range 请求 HTTP ' + r.status);
      var total = null;
      var cr = r.headers.get('content-range') || '';
      var m = /\/(\d+)\s*$/.exec(cr);
      if (m) total = Number(m[1]);
      return r.arrayBuffer().then(function (buf) { return { bytes: new Uint8Array(buf), total: total }; });
    });
  }
  var probeCache = {};
  function probe(url) {
    if (probeCache[url]) return probeCache[url];
    var p = (async function () {
      var head = await fetchRange(url, 0, 65535);
      var total = head.total;
      var hb = head.bytes;
      var first = boxes(hb, 0, hb.length)[0];
      if (!first || (first.type !== 'ftyp' && first.type !== 'styp')) throw new Error('不是 MP4 容器');
      var moovBytes = null, offset = 0, guard = 0;
      while (!moovBytes && guard++ < 64) {
        var hdr;
        if (offset + 16 <= hb.length) hdr = hb.subarray(offset, offset + 16);
        else hdr = (await fetchRange(url, offset, offset + 15)).bytes;
        if (hdr.length < 8) break;
        var size = u32(hdr, 0), type = typeAt(hdr, 4), headLen = 8;
        if (size === 1) { size = u64(hdr, 8); headLen = 16; }
        if (type === 'moov') {
          if (size > 67108864) throw new Error('moov 过大');
          if (offset + size <= hb.length) moovBytes = hb.slice(offset, offset + size);
          else moovBytes = (await fetchRange(url, offset, offset + size - 1)).bytes;
          break;
        }
        if (size === 0) {
          // mdat 到文件尾、moov 在尾部：增量扫尾（2MB→8MB→16MB），
          // 找到 moov 头但不完整就按其 size 精确拉一次。旧版一上来拉
          // 16MB 经组装线逐片取电报，H.264 片也要等半天才报非 HEVC。
          if (!total) break;
          for (var tsz of [2097152, 8388608, 16777216]) {
            var tailStart = Math.max(0, total - tsz);
            var tail = (await fetchRange(url, tailStart, total - 1)).bytes;
            for (var o = 0; o + 8 <= tail.length; o++) {
              if (typeAt(tail, o + 4) !== 'moov') continue;
              var ms = u32(tail, o);
              if (ms < 8 || ms > 67108864) continue;
              if (o + ms <= tail.length) {
                try { parseMoov(tail.slice(o, o + ms)); moovBytes = tail.slice(o, o + ms); break; } catch (e) {}
              } else if (tailStart + o + ms <= total) {
                var exact = (await fetchRange(url, tailStart + o, tailStart + o + ms - 1)).bytes;
                try { parseMoov(exact); moovBytes = exact; break; } catch (e) {}
              }
            }
            if (moovBytes || tailStart === 0) break;
          }
          break;
        }
        if (size < headLen) break;
        offset += size;
        if (total && offset >= total) break;
      }
      if (!moovBytes) throw new Error('没找到 moov');
      var info = parseMoov(moovBytes);
      info.url = url; info.total = total;
      return info;
    })();
    probeCache[url] = p;
    p.catch(function () { delete probeCache[url]; });
    return p;
  }

  // ---------- MSE 喂流 ----------
  function appendWait(sb, data, isAlive) {
    var controller = {
      stop: function () {
        stopped = true; gen++;
        video.removeEventListener('seeking', onSeeking);
        if (abortCtl) try { abortCtl.abort(); } catch (e) {}
        try { URL.revokeObjectURL(objectUrl); } catch (e) {}
      },
      hasAudio: !!aTrack,
      segments: segs.length,
    };
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () { finish(new Error('append 超时')); }, 90000);
      var poll = setInterval(function () { if (isAlive && !isAlive()) finish(new Error('已取消')); }, 500);
      function finish(err) {
        if (done) return; done = true;
        clearTimeout(timer); clearInterval(poll);
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
        if (err) reject(err); else resolve();
      }
      function onEnd() { finish(null); }
      function onErr() { finish(new Error('SourceBuffer error')); }
      sb.addEventListener('updateend', onEnd);
      sb.addEventListener('error', onErr);
      try { sb.appendBuffer(data); } catch (e) { finish(e); }
    });
  }
  function fetchSamples(url, track, from, to, signal) {
    // 收集样本区间，合并小间隔，一次/几次 Range 拉完再切片
    var s = track.samples, ranges = [];
    for (var i = from; i < to; i++) ranges.push({ i: i, start: s.offset[i], end: s.offset[i] + s.size[i] });
    ranges.sort(function (a, b) { return a.start - b.start; });
    var merged = [];
    ranges.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && r.start - last.end <= 262144) { last.end = Math.max(last.end, r.end); last.items.push(r); }
      else merged.push({ start: r.start, end: r.end, items: [r] });
    });
    var out = new Array(to - from);
    return Promise.all(merged.map(function (m) {
      return fetchRange(url, m.start, m.end - 1, signal).then(function (res) {
        m.items.forEach(function (r) {
          out[r.i - from] = res.bytes.subarray(r.start - m.start, r.end - m.start);
        });
      });
    })).then(function () { return out; });
  }

  function start(opts) {
    // opts: {video, info(probe 结果), startTime, onStatus, onFail, onPlaying}
    var video = opts.video, info = opts.info, url = info.url;
    var vTrack = info.video;
    var aTrack = info.audio && info.audio.codecType === 'mp4a' ? info.audio : null;
    var segs = planSegments(vTrack, aTrack, 4);
    var gen = 0, stopped = false, seq = 1;
    var ms = new MediaSource();
    var sbV = null, sbA = null, objectUrl = URL.createObjectURL(ms);
    var feedIdx = segmentForTime(segs, opts.startTime || 0);
    var abortCtl = null, suppressSeekUntil = 0, ended = false;

    function status(m) { if (opts.onStatus) opts.onStatus(m); }
    function bufferedEnd(sb) {
      try { return sb && sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : 0; }
      catch (e) { return 0; }
    }
    function inBuffered(t) {
      try {
        if (!sbV || !sbV.buffered.length) return false;
        for (var i = 0; i < sbV.buffered.length; i++)
          if (t >= sbV.buffered.start(i) - 0.5 && t <= sbV.buffered.end(i) + 0.5) return true;
      } catch (e) {}
      return false;
    }
    async function appendInits(myGen) {
      var alive = function () { return myGen === gen && !stopped; };
      await appendWait(sbV, buildInit(vTrack), alive);
      if (sbA) await appendWait(sbA, buildInit(aTrack), alive);
    }
    async function feedLoop(myGen) {
      var alive = function () { return myGen === gen && !stopped; };
      try {
        while (alive() && feedIdx < segs.length) {
          var ahead = bufferedEnd(sbV) - (video.currentTime || 0);
          if (ahead > 40 && feedIdx > 0) { await sleep(1000); continue; }
          var seg = segs[feedIdx];
          abortCtl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          var signal = abortCtl ? abortCtl.signal : undefined;
          var vBytes = await fetchSamples(url, vTrack, seg.vFrom, seg.vTo, signal);
          if (!alive()) return;
          await appendWait(sbV, buildSegment(vTrack, seg.vFrom, seg.vTo, seq++, vBytes), alive);
          if (sbA && seg.aTo > seg.aFrom) {
            var aBytes = await fetchSamples(url, aTrack, seg.aFrom, seg.aTo, signal);
            if (!alive()) return;
            await appendWait(sbA, buildSegment(aTrack, seg.aFrom, seg.aTo, seq++, aBytes), alive);
          }
          feedIdx++;
          prune();
        }
        if (alive() && feedIdx >= segs.length && !ended) {
          ended = true;
          var waitEnd = setInterval(function () {
            if (stopped || (sbV && sbV.updating) || (sbA && sbA.updating)) return;
            clearInterval(waitEnd);
            try { if (ms.readyState === 'open') ms.endOfStream(); } catch (e) {}
          }, 500);
        }
      } catch (e) {
        if (alive() && opts.onFail) opts.onFail(e);
      }
    }
    function prune() {
      var t = video.currentTime || 0;
      if (t < 90) return;
      [sbV, sbA].forEach(function (sb) {
        try { if (sb && !sb.updating) sb.remove(0, t - 60); } catch (e) {}
      });
    }
    function sleep(ms2) { return new Promise(function (r) { setTimeout(r, ms2); }); }
    function restartAt(t) {
      gen++;
      var myGen = gen;
      ended = false;
      if (abortCtl) try { abortCtl.abort(); } catch (e) {}
      feedIdx = segmentForTime(segs, t);
      try { sbV && sbV.abort(); } catch (e) {}
      try { sbA && sbA.abort(); } catch (e) {}
      status('软解跳到 ' + Math.floor(t / 60) + ':' + ('0' + Math.floor(t % 60)).slice(-2) + ' 缓冲中…');
      appendInits(myGen).then(function () { if (myGen === gen) feedLoop(myGen); })
        .catch(function (e) { if (myGen === gen && opts.onFail) opts.onFail(e); });
    }
    function onSeeking() {
      if (stopped || Date.now() < suppressSeekUntil) return;
      var t = video.currentTime || 0;
      if (inBuffered(t)) return;
      // 目标段还没喂到且在已喂范围之后：正常顺喂即可，不重启
      if (feedIdx < segs.length && t >= (segs[feedIdx] ? segs[feedIdx].start : 0) &&
          t - bufferedEnd(sbV) < 20) return;
      restartAt(t);
    }
    video.addEventListener('seeking', onSeeking);

    return new Promise(function (resolve, reject) {
      ms.addEventListener('sourceopen', function () {
        (async function () {
          try { ms.duration = info.durationSec; } catch (e) {}
          sbV = ms.addSourceBuffer('video/mp4; codecs="' + vTrack.codecString + '"');
          try { sbV.timestampOffset = vTrack.editShiftSec; } catch (e) {}
          if (aTrack) {
            sbA = ms.addSourceBuffer('audio/mp4; codecs="' + aTrack.codecString + '"');
            try { sbA.timestampOffset = aTrack.editShiftSec; } catch (e) {}
          }
          var myGen = ++gen;
          await appendInits(myGen);
          suppressSeekUntil = Date.now() + 3000;
          if ((opts.startTime || 0) > 1) { try { video.currentTime = opts.startTime; } catch (e) {} }
          feedLoop(myGen);
          resolve(controller);
        })().catch(reject);
      });
      video.src = objectUrl;
    });
  }

  var api = {
    probe: probe, start: start,
    _parseMoov: parseMoov, _planSegments: planSegments,
    _buildInit: buildInit, _buildSegment: buildSegment, _boxes: boxes,
  };
  root.HevcSoft = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
