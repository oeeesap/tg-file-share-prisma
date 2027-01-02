'use strict';
/** 自动化采集识别流水线：扫描账本 → 文件名识别 → 合并去重 → TMDB 采集 → 自动分配。
* 纯逻辑 + 可注入 fetch/时钟，方便 mock 测试。TMDB key 只走环境变量，绝不写进代码。
* 无 TMDB_API_KEY 时全功能降级：抽帧封面 + 识别片名，不编造评分/简介。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- 文件名识别 ----------
const NOISE_RE = /\b(?:2160p|1080p|720p|480p|360p|4K|UHD|HDR10?\+?|DV|BluRay|BDRip|WEB-?DL|WEBRip|HDTV|DVDRip|REMUX|PROPER|REPACK|EXTENDED|UNRATED|x264|x265|H\.?264|H\.?265|HEVC|AV1|VP9|AAC|AC3|EAC3|DTS(?:-HD)?|TrueHD|Atmos|10bit|8bit|AMZN|NF|DSNP|HMAX|iTunes|2Audio|BlackTV)\b/gi;
const NOISE_CN = /中字|双字|国语|粤语|英语|日语|韩语|字幕|完整版|未删减|导演剪辑版|高清|超清|蓝光|原盘|国配|台配|简繁|繁简|内嵌|外挂|无水印/g;

function qualityOf(s) {
s = String(s || '');
if (/2160p|\b4K\b|UHD/i.test(s)) return '4K';
if (/1080p|FHD/i.test(s)) return '1080p';
if (/720p/i.test(s)) return '720p';
if (/480p/i.test(s)) return '480p';
if (/HDR/i.test(s)) return 'HDR';
return '';
}
const QUALITY_RANK = { '4K': 5, '1080p': 4, '720p': 3, '480p': 2, 'HDR': 1, '': 0};

function parseFileName(fileName) {
const raw = String(fileName || '');
let s = raw.replace(/\.[a-z0-9]{2,5}$/i, '');
// 季集（先提取，再从标题里去掉）
let season = null, episode = null;
let m = s.match(/\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i);
if (m) { season = +m[1]; episode = +m[2];}
if (episode == null && (m = s.match(/第\s*(\d{1,3})\s*季\s*第\s*(\d{1,4})\s*[集话回]/))) { season = +m[1]; episode = +m[2];}
if (episode == null && (m = s.match(/第\s*(\d{1,4})\s*[集话回]/))) { season = 1; episode = +m[1];}
if (episode == null && (m = s.match(/\bEP?\s*(\d{1,4})\b/i)) &&!/^(19|20)\d{2}$/.test(m[1])) { season = 1; episode = +m[1];}
if (season == null && (m = s.match(/\bSeason\s*(\d{1,2})\b/i))) season = +m[1];
const isSeries = episode!= null || season!= null || /全\s*\d+\s*集|完结/.test(s);
// 年份：括号年份优先，其次独立年份（避开集数位置）
let year = '';
m = s.match(/[（(\[]\s*((?:19|20)\d{2})\s*[）)\]]/) || s.match(/(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/);
if (m) year = m[1];
// 清洗标题
let t = s.replace(/\[[^\]]*\]/g, ' ').replace(/]*】/g, ' ');
t = t.replace(/\bS\d{1,2}[\s._-]*E\d{1,3}\b/gi, ' ')
.replace(/第\s*\d{1,3}\s*季\s*第\s*\d{1,4}\s*[集话回]/g, ' ')
.replace(/第\s*\d{1,4}\s*[集话回]/g, ' ')
.replace(/\bEP?\s*\d{1,4}\b/gi, ' ')
.replace(/\bSeason\s*\d{1,2}\b/gi, ' ')
.replace(/全\s*\d+\s*集|完结/g, ' ');
t = t.replace(/[（(\[]\s*(?:19|20)\d{2}\s*[）)\]]/g, ' ');
t = t.replace(/www\.[a-z0-9.-]+/gi, ' ').replace(/\b(?:CHS|CHT|ENG|GB|BIG5|JPN|KOR)\b/gi, ' ')
.replace(/[\u4e00-\u9fff]{1,8}字幕组/g, ' ');
t = t.replace(/[._]+/g, ' ');
// 英文名常在年份/清晰度之后跟噪音：先砍噪音词，再砍残留年份
t = t.replace(NOISE_RE, ' ').replace(NOISE_CN, ' ');
t = t.replace(/\b(?:19|20)\d{2}\b/g, ' ');
t = t.replace(/[\s&]+$/, '').replace(/\s*[-–—:：]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
// 标题里若混着中英文（如「沙丘2 Dune Part Two」），保留全称供 TMDB 搜索，展示优先中文段
const title = t || raw.replace(/\.[a-z0-9]{2,5}$/i, '') || '未命名';
const ext = (raw.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
const codec = /HEVC|x265|H\.?265/i.test(raw)? 'hevc': /AV1/i.test(raw)? 'av1'
: /VP9/i.test(raw)? 'vp9': /x264|H\.?264/i.test(raw)? 'h264': '';
return {
title, year, cat: isSeries? 'series': 'movie',
season: isSeries? (season || 1): null, episode,
episodeLabel: episode!= null? `S${season || 1}E${String(episode).padStart(2, '0')}`: '',
quality: qualityOf(raw), qualityRank: QUALITY_RANK[qualityOf(raw)] || 0,
ext, codec,
};
}

/** 归一化键：同剧/同电影合并用（去空格标点、大小写、季集后缀） */
function normKey(title) {
return String(title || '').toLowerCase()
.replace(/[\s\-–—_:：·・.,，。'"“”‘’()（）[\]]/g, '')
.replace(/第[一二三四五六七八九十\d]+季$/, '');
}
function workKeyOf(parsed) {
return parsed.cat + ':' + normKey(parsed.title) + (parsed.cat === 'movie' && parsed.year? ':' + parsed.year: '');
}
function workIdOf(key) { return crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);}

/**
* 合并去重：items 为已识别条目（code/fileName/title/year/cat/season/episode/qualityRank/sizeBytes/uniqueId/createdAt/kind/meta）
* 同剧多集合并一部（episodes 按季集排序，每集选最高画质版本为播放版、其余留 versions）；
* 同电影多版本合并（primary=最高画质，同画质取大文件）；同 uniqueId 或同名同大小视为重复只留一份显示。
*/
function groupWorks(items) {
const works = new Map();
const seenDup = new Set();
for (const it of items) {
if (it.kind!== 'video') continue;
// 重复判定多键并行：同 uniqueId / 同名同大小 / 同剧同季集同文件名（大小差几字节、uid 不同也算同一份）
const dupKeys = [];
if (it.uniqueId) dupKeys.push('uid:' + it.uniqueId);
if (it.sizeBytes) dupKeys.push('ns:' + normKey(it.fileName) + ':' + it.sizeBytes);
if (it.cat === 'series' && it.episode != null) dupKeys.push('ep:' + (it.workKey || workKeyOf(it)) + ':' + (it.season || 1) + ':' + it.episode + ':' + normKey(it.fileName));
const isDup = dupKeys.some(k => seenDup.has(k));
dupKeys.forEach(k => seenDup.add(k));
const key = it.workKey || workKeyOf(it);
if (!works.has(key)) {
works.set(key, {
id: workIdOf(key), key, cat: it.cat, title: it.displayTitle || it.title,
year: it.year || '', meta: it.meta || null, episodes: new Map(), versions: [],
codes: [], createdAt: it.createdAt, latestAt: it.createdAt,
});
}
const w = works.get(key);
if (!w.meta && it.meta) w.meta = it.meta;
if (it.displayTitle) w.title = it.displayTitle;
if (!w.year && it.year) w.year = it.year;
if (new Date(it.createdAt) > new Date(w.latestAt)) w.latestAt = it.createdAt;
if (new Date(it.createdAt) < new Date(w.createdAt)) w.createdAt = it.createdAt;
w.codes.push(it.code);
w.versions.push({...it, dup:!!isDup});
if (w.cat === 'series') {
const ek = (it.season || 1) + ':' + (it.episode == null? 'x' + it.code: it.episode);
if (!w.episodes.has(ek)) w.episodes.set(ek, []);
w.episodes.get(ek).push({...it, dup:!!isDup});
}
}
const out = [];
for (const w of works.values()) {
const byQuality = (a, b) => (b.qualityRank - a.qualityRank) || ((b.sizeBytes || 0) - (a.sizeBytes || 0));
// 全部版本按季集升序排（同集再按画质），没识别出集数的排最后；电影仍按画质
const epNum = v => (v.episode == null ? Number.MAX_SAFE_INTEGER : v.episode);
w.versions.sort(w.cat === 'series'
  ? (a, b) => ((a.season || 1) - (b.season || 1)) || (epNum(a) - epNum(b)) || byQuality(a, b)
  : byQuality);
const eps = [...w.episodes.entries()].map(([ek, rawList]) => {
const list = rawList.filter(v => !v.dup);
list.sort(byQuality);
const p = list[0];
return { season: p.season || 1, episode: p.episode, label: p.episodeLabel || ek, code: p.code, versions: list};
}).sort((a, b) => (a.season - b.season) || (epNum(a) - epNum(b)));
w.episodeList = eps;
w.episodeCount = eps.length;
w.primary = w.cat === 'series' && eps.length? eps[eps.length - 1].versions[0]: w.versions[0];
w.quality = w.primary? w.primary.quality: '';
w.hasBackdrop =!!(w.meta && w.meta.backdropPath);
w.hasPoster =!!(w.meta && w.meta.posterPath);
delete w.episodes;
out.push(w);
}
out.sort((a, b) => new Date(b.latestAt) - new Date(a.latestAt));
return out;
}

/** 大横幅自动选：最近完成优先，有背景图的加权；继续观看由前端覆盖 */
function pickHero(works) {
const videos = works.filter(w => w.primary);
if (!videos.length) return null;
const recent = videos.slice(0, 8);
return recent.find(w => w.hasBackdrop) || recent[0];
}

/** 画质自动选：容器/编码浏览器大概率播不了 → 兼容档；否则原画。不擅自降 720 */
function pickQuality(item) {
if (!item) return '';
if (/10bit|DTS|AC3|EAC3|TrueHD|Atmos/i.test(item.fileName || '')) return '1080';
if (['mkv', 'avi', 'ts', 'mov'].includes(item.ext)) return '1080';
// HEVC MP4 原画开播（2027-01-02 hevc.js 软解）：原生能播最好，解码错
// (code3/全线code4)播放页自动懒加载软解 MSE 原画，兼容档只作兜底。
if (item.codec === 'hevc' && (item.ext === 'mp4' || item.ext === 'm4v')) return '';
if (['hevc', 'av1', 'vp9'].includes(item.codec)) return '1080';
return '';
}

/** 线路自动选（纯逻辑，前端同款）：results=[{name,ms|null}]，手动选过则尊重手动 */
function pickFastestLine(results, manualName) {
if (manualName) {
const i = results.findIndex(r => r.name === manualName);
if (i >= 0) return i;
}
let best = -1, bestMs = Infinity;
results.forEach((r, i) => { if (r.ms!= null && r.ms < bestMs) { bestMs = r.ms; best = i;}});
return best >= 0? best: 0;
}

// ---------- 地区自动识别（TMDB 国家代码→中文；未匹配按文件名语言兜底） ----------
const COUNTRY_CN={US:'美国',GB:'英国',CN:'中国',HK:'香港',TW:'台湾',JP:'日本',KR:'韩国',FR:'法国',DE:'德国',IT:'意大利',ES:'西班牙',CA:'加拿大',AU:'澳大利亚',IN:'印度',RU:'俄罗斯',BR:'巴西',MX:'墨西哥',TR:'土耳其',TH:'泰国',SG:'新加坡',MY:'马来西亚',ID:'印度尼西亚',PH:'菲律宾',VN:'越南',NL:'荷兰',SE:'瑞典',DK:'丹麦',NO:'挪威',FI:'芬兰',PL:'波兰',CZ:'捷克',HU:'匈牙利',AT:'奥地利',CH:'瑞士',BE:'比利时',IE:'爱尔兰',NZ:'新西兰',ZA:'南非',AR:'阿根廷',CL:'智利',CO:'哥伦比亚',EG:'埃及',IR:'伊朗',IL:'以色列',AE:'阿联酋',UA:'乌克兰',GR:'希腊',PT:'葡萄牙',RO:'罗马尼亚',BG:'保加利亚',HR:'克罗地亚',RS:'塞尔维亚',IS:'冰岛',LU:'卢森堡',MT:'马耳他',CY:'塞浦路斯',EE:'爱沙尼亚',LV:'拉脱维亚',LT:'立陶宛',SK:'斯洛伐克',SI:'斯洛文尼亚',BA:'波黑',ME:'黑山',MK:'北马其顿',AL:'阿尔巴尼亚',GE:'格鲁吉亚',AM:'亚美尼亚',KZ:'哈萨克斯坦',UZ:'乌兹别克斯坦',PK:'巴基斯坦',BD:'孟加拉国',LK:'斯里兰卡',NP:'尼泊尔',MM:'缅甸',KH:'柬埔寨',LA:'老挝',BN:'文莱',QA:'卡塔尔',SA:'沙特阿拉伯',KW:'科威特',OM:'阿曼',JO:'约旦',LB:'黎巴嫩',IQ:'伊拉克',NG:'尼日利亚',KE:'肯尼亚',GH:'加纳',MA:'摩洛哥',DZ:'阿尔及利亚',TN:'突尼斯',PE:'秘鲁',VE:'委内瑞拉',UY:'乌拉圭',PY:'巴拉圭',BO:'玻利维亚',EC:'厄瓜多尔',CU:'古巴',JM:'牙买加',PR:'波多黎各',DO:'多米尼加',GT:'危地马拉',CR:'哥斯达黎加',PA:'巴拿马'};
function countriesOf(detail,hit){
  const codes=[];
  const push=c=>{c=String(c||'').toUpperCase();if(c&&!codes.includes(c))codes.push(c);};
  (detail.origin_country||hit.origin_country||[]).forEach(push);
  (detail.production_countries||[]).forEach(c=>push(c.iso_3166_1));
  if(detail.production_countries&&detail.production_countries[0]&&detail.production_countries[0].name&&!codes.length)
    return [detail.production_countries[0].name];
  return codes.map(c=>COUNTRY_CN[c]||c);
}
function fallbackRegions(fileName){
  const s=String(fileName||'');
  if(/粤语|港产|港片/.test(s))return['香港'];
  if(/台配|台剧/.test(s))return['台湾'];
  if(/国语|国配|国产|华语/.test(s))return['中国'];
  if(/日语|日剧|日漫|番剧/.test(s))return['日本'];
  if(/韩语|韩剧/.test(s))return['韩国'];
  return['其他'];
}

// ---------- TMDB ----------
const TMDB_IMG = 'https://image.tmdb.org/t/p/';
function tmdbScore(result, parsed) {
const name = result.title || result.name || '';
const orig = result.original_title || result.original_name || '';
const rYear = String(result.release_date || result.first_air_date || '').slice(0, 4);
const t = normKey(parsed.title);
// 标题常混中英文+噪音（夜曲 Nocturne CHS ENG www…）：中文段/英文段单独比对，
// 否则全称比对只得包含分、卡在阈值下，海报迟迟匹配不上（用户实测 62 部只匹配 18）。
const segs = [t,
normKey((parsed.title.match(/[\u4e00-\u9fff][\u4e00-\u9fff0-9·：: ]*/) || [])[0] || ''),
normKey((parsed.title.match(/[A-Za-z][A-Za-z0-9' :.-]*/) || [])[0] || ''),
].filter(s => s.length >= 2);
let score = 0;
if (segs.some(s => normKey(name) === s || normKey(orig) === s)) score += 60;
else if (segs.some(s => (normKey(name).length >= 6 && s.startsWith(normKey(name))) || (normKey(orig).length >= 6 && s.startsWith(normKey(orig))))) score += 50;
else if (segs.some(s => normKey(name).includes(s) || s.includes(normKey(name)) && normKey(name).length >= 2)) score += 35;
else if (orig && segs.some(s => normKey(orig).includes(s) || s.includes(normKey(orig)))) score += 30;
if (parsed.year && rYear) score += parsed.year === rYear? 30: (Math.abs(+parsed.year - +rYear) <= 1? 10: -25);
if (result.poster_path) score += 5;
score += Math.min(5, (result.popularity || 0) / 20);
return score;
}
const TMDB_THRESHOLD = 45;
function chooseTmdbMatch(results, parsed) {
if (!Array.isArray(results) ||!results.length) return null;
const scored = results.map(r => ({ r, score: tmdbScore(r, parsed)})).sort((a, b) => b.score - a.score);
return scored[0].score >= TMDB_THRESHOLD? scored[0]: null;
}

function createTmdbClient(opts = {}) {
const apiKey = String(opts.apiKey || process.env.TMDB_API_KEY || '').trim().replace(/^["']|["']$/g, '');
// 用户可能误填 Read Access Token（JWT 长串）：自动改走 Bearer，不要求重填
const bearer = apiKey.startsWith('eyJ') || apiKey.length > 60;
let lastError = null;
const fetchImpl = opts.fetchImpl || globalThis.fetch;
const minIntervalMs = opts.minIntervalMs!= null? opts.minIntervalMs: 350; // 限速 ~3 req/s 内
const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
let lastAt = 0, chain = Promise.resolve();
function throttled(fn) {
chain = chain.then(async () => {
const wait = Math.max(0, lastAt + minIntervalMs - Date.now());
if (wait) await sleep(wait);
lastAt = Date.now();
return fn();
});
return chain;
}
async function api(pathname, params) {
if (!apiKey) return null;
const u = new URL('https://api.themoviedb.org/3' + pathname);
if (!bearer) u.searchParams.set('api_key', apiKey);
u.searchParams.set('language', 'zh-CN');
for (const [k, v] of Object.entries(params || {})) if (v) u.searchParams.set(k, v);
// 只发片名+年份，不发用户其他信息；失败退避重试 2 次
let delay = 800;
for (let attempt = 0; attempt < 3; attempt++) {
try {
const headers = { accept: 'application/json' };
if (bearer) headers.Authorization = 'Bearer ' + apiKey;
const res = await throttled(() => fetchImpl(u.toString(), { headers }));
if (res.status === 401 || res.status === 403) {
lastError = 'tmdb-auth-' + res.status;
const e = new Error(lastError); e.tmdbAuth = true; throw e;
}
if (res.status === 429 || res.status >= 500) throw new Error('tmdb ' + res.status);
if (!res.ok) { lastError = 'tmdb-' + res.status; return null; }
lastError = null;
return await res.json();
} catch (e) {
if (attempt === 2) throw e;
await sleep(delay); delay *= 2;
}
}
return null;
}
/** 搜索+详情+演员；无 key 返回 null（降级），低置信返回 {matched:false} */
async function lookup(parsed) {
if (!apiKey) return null;
const types = parsed.cat === 'series'? ['tv', 'movie']: ['movie', 'tv']; // 文件名没季集标记的剧集很多（Dexter/新闻女王），只搜电影永远没海报
// 标题变体：全称 / 中文段 / 英文段，逐个搜（仍过置信阈值，不乱配）
const variants = [...new Set([
parsed.title,
(parsed.title.match(/[\u4e00-\u9fff][\u4e00-\u9fff0-9·：: ]*/) || [])[0]?.trim(),
(parsed.title.match(/[A-Za-z][A-Za-z0-9' :.-]*/) || [])[0]?.trim(),
].filter(Boolean))];
let hit = null, type = types[0];
for (const t of types) {
for (const q of variants) {
const params = { query: q, include_adult: 'false'};
if (parsed.year) params[t === 'movie'? 'year': 'first_air_date_year'] = parsed.year;
let data = await api('/search/' + t, params);
hit = chooseTmdbMatch(data && data.results, parsed);
if (!hit && parsed.year) {
data = await api('/search/' + t, { query: q, include_adult: 'false'});
hit = chooseTmdbMatch(data && data.results, parsed);
}
if (hit) { type = t; break; }
}
if (hit) break;
}
if (!hit) return { matched: false};
const id = hit.r.id;
const detail = await api(`/${type}/${id}`, { append_to_response: 'credits'}) || hit.r;
const cast = ((detail.credits && detail.credits.cast) || []).slice(0, 6).map(c => c.name).filter(Boolean);
return {
matched: true, tmdbId: id, tmdbType: type, score: Math.round(hit.score),
title: detail.title || detail.name || hit.r.title || hit.r.name || '',
originalTitle: detail.original_title || detail.original_name || '',
year: String(detail.release_date || detail.first_air_date || '').slice(0, 4),
overview: detail.overview || '',
rating: detail.vote_average? Math.round(detail.vote_average * 10) / 10: null,
genres: (detail.genres || []).map(g => g.name).filter(Boolean),
countries: countriesOf(detail, hit.r),
cast,
posterPath: detail.poster_path || hit.r.poster_path || '',
backdropPath: detail.backdrop_path || hit.r.backdrop_path || '',
};
}
return { enabled:!!apiKey, lookup, get lastError() { return lastError; }, bearer };
}

// ---------- 状态持久化 /data ----------
function statePath(dataDir) { return path.join(dataDir, 'automation-state.json');}
function loadState(dataDir) {
try {
const s = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
if (s && typeof s === 'object') return { entries: s.entries || {}, overrides: s.overrides || {}, lastScanAt: s.lastScanAt || 0, tmdbErr: s.tmdbErr || null };
} catch {}
return { entries: {}, overrides: {}, lastScanAt: 0};
}
function saveState(dataDir, state) {
fs.mkdirSync(dataDir, { recursive: true});
const tmp = statePath(dataDir) + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(state));
fs.renameSync(tmp, statePath(dataDir));
}

// ---------- TMDB 图片本地缓存（防外链失效；卷空间上限+最旧清理） ----------
function imageCacheDir(dataDir) { return path.join(dataDir, 'tmdb-images');}
function cachedImagePath(dataDir, tmdbPath, size) {
if (!tmdbPath) return '';
const safe = String(tmdbPath).replace(/[^A-Za-z0-9._-]/g, '');
return path.join(imageCacheDir(dataDir), size + safe);
}
async function cacheImage(dataDir, tmdbPath, size, opts = {}) {
if (!tmdbPath) return '';
const dest = cachedImagePath(dataDir, tmdbPath, size);
if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) return dest;
const fetchImpl = opts.fetchImpl || globalThis.fetch;
const res = await fetchImpl(TMDB_IMG + size + tmdbPath);
if (!res.ok) throw new Error('image ' + res.status);
const buf = Buffer.from(await res.arrayBuffer());
if (buf.length < 1024) throw new Error('image too small');
fs.mkdirSync(imageCacheDir(dataDir), { recursive: true});
fs.writeFileSync(dest + '.tmp', buf);
fs.renameSync(dest + '.tmp', dest);
pruneImageCache(dataDir, opts.maxBytes || Number(process.env.TMDB_IMAGE_CACHE_MB || 300) * 1048576);
return dest;
}
function pruneImageCache(dataDir, maxBytes) {
try {
const dir = imageCacheDir(dataDir);
const files = fs.readdirSync(dir).map(f => {
const p = path.join(dir, f); const st = fs.statSync(p);
return { p, size: st.size, mtime: st.mtimeMs};
}).sort((a, b) => a.mtime - b.mtime);
let total = files.reduce((a, f) => a + f.size, 0);
for (const f of files) {
if (total <= maxBytes) break;
try { fs.unlinkSync(f.p); total -= f.size;} catch {}
}
return total;
} catch { return 0;}
}

// ---------- 扫描流水线 ----------
/**
* scanOnce: 扫账本条目，对新文件/到期重试做识别+TMDB 采集，状态落盘，重启不重复。
* rows: 账本行；deps: {dataDir, tmdb, now, fetchImpl, log}
* 返回 {scanned, processed, matched, unmatched, failed, skipped}
*/
async function scanOnce(rows, deps = {}) {
const dataDir = deps.dataDir || '/tmp/movie-site-data';
const tmdb = deps.tmdb || createTmdbClient();
const now = deps.now || Date.now();
const state = deps.state || loadState(dataDir);
const stats = { scanned: 0, processed: 0, matched: 0, unmatched: 0, failed: 0, skipped: 0};
// 同一作品只采集一次：按 workKey 去重处理，状态记在每个 code 上
const workDone = new Map();
for (const row of rows) {
const code = row.shortCode;
if (!code) continue;
stats.scanned++;
const parsed = parseFileName(row.fileName);
const override = state.overrides[code] || {};
if (override.title) parsed.title = override.title;
const key = workKeyOf(parsed);
const entry = state.entries[code];
// 已匹配跳过；未匹配定期自动重匹配（旧条目无 nextRematchAt → 部署后首扫强制重试）
const backfillDue = entry && entry.status === 'done' && entry.matched && entry.meta && !Array.isArray(entry.meta.countries) && tmdb.enabled;
const rematchDue = (backfillDue || (entry && entry.status === 'done' && !entry.matched)) && tmdb.enabled
&& (entry.nextRematchAt == null || Math.min(entry.nextRematchAt, (entry.at || 0) + 600e3) <= now);
if (entry && entry.status === 'done' && !override.rematch && !rematchDue) { stats.skipped++; continue;}
if (entry && entry.status === 'failed' && entry.nextRetryAt > now &&!override.rematch) { stats.skipped++; continue;}
stats.processed++;
try {
let meta = workDone.get(key);
if (meta === undefined) {
meta = tmdb.enabled? await tmdb.lookup(parsed): null;
if (meta && meta.matched) {
// 海报/背景本地缓存（失败不拖垮识别，保留路径下次补）
for (const [field, size] of [['posterPath', 'w780'], ['backdropPath', 'w1280']]) {
if (meta[field]) {
try { await cacheImage(dataDir, meta[field], size, deps);}
catch { /* 图片下次扫描补缓存 */}
}
}
}
workDone.set(key, meta);
}
if (backfillDue && !(meta && meta.matched)) meta = {...entry.meta, countries: []}; // 回填失败保留原海报
const matched =!!(meta && meta.matched);
if (matched) stats.matched++; else stats.unmatched++;
state.entries[code] = {
status: 'done', workKey: key, parsed, meta: matched? meta: null,
matched, tmdbEnabled:!!tmdb.enabled, at: now, attempts: (entry && entry.attempts || 0) + 1,
nextRematchAt: matched ? null : now + 600e3, // 未匹配 10 分钟后自动重匹配（原 1 小时太久，用户反馈）
};
if (override.rematch) delete state.overrides[code].rematch;
} catch (e) {
stats.failed++;
const attempts = (entry && entry.attempts || 0) + 1;
const backoff = Math.min(6 * 3600e3, 60e3 * Math.pow(2, attempts - 1)); // 1m→…→6h 封顶
state.entries[code] = {
status: 'failed', workKey: key, parsed, attempts,
error: String(e.message || e).slice(0, 120), nextRetryAt: now + backoff, at: now,
};
}
}
state.lastScanAt = now;
state.tmdbErr = tmdb.lastError || null;
stats.tmdbErr = state.tmdbErr;
saveState(dataDir, state);
return { stats, state};
}

/** 把账本行 + 自动化状态合成渲染条目（识别结果/TMDB 元数据/手动纠错优先） */
function enrichItems(rows, state, helpers) {
const now = Date.now();
return rows.filter(r =>!r.expiresAt || new Date(r.expiresAt) > now).map(r => {
const parsed = parseFileName(r.fileName);
const entry = state && state.entries[r.shortCode];
const override = (state && state.overrides[r.shortCode]) || {};
const meta = entry && entry.meta? entry.meta: null;
const title = override.title || parsed.title;
return {
code: r.shortCode, fileName: r.fileName,
title, displayTitle: (meta && meta.title) || title,
year: (meta && meta.year) || parsed.year, quality: parsed.quality, qualityRank: parsed.qualityRank,
episode: parsed.episode, season: parsed.season, episodeLabel: parsed.episodeLabel,
cat: parsed.cat, ext: parsed.ext, codec: parsed.codec,
kind: helpers.mediaKind(r.fileName, r.mimeType),
sizeBytes: Number(r.sizeBytes || 0), sizeLabel: helpers.fmtSize(r.sizeBytes),
uniqueId: r.telegramFileUniqueId || '', createdAt: r.createdAt, downloadWorker: r.downloadWorker || null,
meta, workKey: workKeyOf({...parsed, title}),
autoQuality: pickQuality({...parsed, fileName: r.fileName}),
};
});
}

module.exports = {
parseFileName, normKey, workKeyOf, workIdOf, groupWorks, pickHero, pickQuality, pickFastestLine,
tmdbScore, chooseTmdbMatch, TMDB_THRESHOLD, createTmdbClient,
loadState, saveState, cacheImage, cachedImagePath, pruneImageCache,
scanOnce, enrichItems, QUALITY_RANK, countriesOf, fallbackRegions, COUNTRY_CN,
};
