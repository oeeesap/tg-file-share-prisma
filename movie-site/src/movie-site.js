'use strict';
/** 个人影视站（独立部署版）：读 Prisma FileShare 账本做海报墙，数据不搬家。
* 纯逻辑（片名清洗/分类/渲染）独立成模块，方便 scripts/movie-site-test.js 测。
* 封面由 server.js 用 ffmpeg 从源站 /p/ 抽帧缓存，失败时这里给渐变占位。 */

const dwBadge = wkr => wkr==='sin'?'<span class="dwbadge sin"><img src="https://flagcdn.com/w40/sg.png" alt="">新加坡线下</span>':wkr==='vps-us'?'<span class="dwbadge vps"><img src="https://flagcdn.com/w40/us.png" alt="">美国VPS线下</span>':wkr==='was'?'<span class="dwbadge was"><img src="https://flagcdn.com/w40/us.png" alt="">华盛顿线下</span>':'';
const EPISODE_RE = /(?:\bS\d{1,2}E\d{1,3}\b|第\s*\d{1,4}\s*[集话回]|\bEP?\d{1,4}\b|Season\s*\d+|全\d+集)/i;

function classify(fileName) {
return EPISODE_RE.test(String(fileName || ''))? 'series': 'movie';
}

function episodeLabel(fileName) {
const s = String(fileName || '');
const m = s.match(/\bS(\d{1,2})E(\d{1,3})\b/i) || s.match(/第\s*(\d{1,4})\s*([集话回])/) || s.match(/\bEP?(\d{1,4})\b/i);
if (!m) return '';
if (m[2] && /^\d+$/.test(m[2])) return `S${m[1]}E${m[2]}`;
return m[2]? `第${m[1]}${m[2]}`: `EP${m[1]}`;
}

function yearOf(fileName) {
const m = String(fileName || '').match(/(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/);
return m? m[1]: '';
}

function qualityOf(fileName) {
const s = String(fileName || '');
if (/2160p|4K|UHD/i.test(s)) return '4K';
if (/1080p|FHD/i.test(s)) return '1080p';
if (/720p/i.test(s)) return '720p';
if (/480p/i.test(s)) return '480p';
if (/HDR/i.test(s)) return 'HDR';
return '';
}

/** 干净片名：去扩展名、清晰度/编码/来源等噪音；提取不到就回原名去扩展名，不编造 */
function cleanTitle(fileName) {
let s = String(fileName || '').replace(/\.[a-z0-9]{2,5}$/i, '');
s = s.replace(/\[[^\]]*\]/g, ' ').replace(/【[^】]*】/g, ' '); // [字幕组] 等
s = s.replace(/[._]+/g, ' ');
s = s.replace(/\b(?:2160p|1080p|720p|480p|360p|4K|UHD|HDR10?\+?|BluRay|BDRip|WEB-?DL|WEBRip|HDTV|DVDRip|REMUX|x264|x265|H\.?264|H\.?265|HEVC|AV1|AAC|AC3|DTS(?:-HD)?|TrueHD|Atmos|10bit|8bit|中字|双字|国语|粤语|英语|字幕|完整版|未删减|高清|超清|蓝光|原盘)\b/gi, ' ');
s = s.replace(/中字|双字|国语|粤语|完整版|未删减|高清|超清|蓝光|原盘/g, ' ');
  s = s.replace(/\b(?:19|20)\d{2}\b/g, ' '); // 年份单独显示
s = s.replace(/\s*[-–—]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
// 剧集保留集数信息在标题尾巴太长：SxxExx 单独做徽章，标题里去掉
s = s.replace(/\bS\d{1,2}E\d{1,3}\b/gi, ' ').replace(/\s{2,}/g, ' ').trim();
return s || String(fileName || '').replace(/\.[a-z0-9]{2,5}$/i, '') || '未命名';
}

const esc = s => String(s?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

function hueOf(str) {
let h = 0;
for (const ch of String(str || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
return h;
}

/** 抽帧失败/还没生成时的占位封面：军蓝系渐变+片名，不用假海报 */
function placeholderSvg(title, landscape) {
const h = hueOf(title);
const t = esc(String(title || '影视').slice(0, 18));
if (landscape) return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">`
+ `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
+ `<stop offset="0" stop-color="hsl(${h},65%,22%)"/><stop offset=".55" stop-color="hsl(${(h + 40) % 360},70%,14%)"/>`
+ `<stop offset="1" stop-color="hsl(${(h + 90) % 360},75%,26%)"/></linearGradient></defs>`
+ `<rect width="1280" height="720" fill="url(#g)"/>`
+ `<text x="640" y="380" text-anchor="middle" fill="#eaf2ff" font-size="54" font-weight="700" font-family="sans-serif">${t}</text></svg>`;
return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="720" viewBox="0 0 480 720">`
+ `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
+ `<stop offset="0" stop-color="hsl(${h},65%,22%)"/><stop offset=".55" stop-color="hsl(${(h + 40) % 360},70%,14%)"/>`
+ `<stop offset="1" stop-color="hsl(${(h + 90) % 360},75%,26%)"/></linearGradient></defs>`
+ `<rect width="480" height="720" fill="url(#g)"/>`
+ `<circle cx="240" cy="300" r="54" fill="none" stroke="rgba(186,230,253,.85)" stroke-width="5"/>`
+ `<path d="M222 272 L282 300 L222 328 Z" fill="rgba(224,242,254,.95)"/>`
+ `<text x="240" y="470" text-anchor="middle" fill="#eaf2ff" font-size="34" font-weight="700" font-family="sans-serif">${t}</text></svg>`;
}

function fmtDate(d) {
const t = new Date(d);
if (isNaN(t)) return '';
const p = n => String(n).padStart(2, '0');
return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}


// ---------- 自动分类筛选（TMDB 类型/地区/年份自动识别，未匹配按文件名兜底，不需人工区分） ----------
const GENRE_SPLIT={'动作冒险':['动作','冒险'],'科幻奇幻':['科幻','奇幻'],'战争政治':['战争'],'儿童':['家庭'],'新闻':['纪录']};
function normGenres(meta){
  const out=[];
  for(const g of (meta&&meta.genres)||[]){
    for(const x of (GENRE_SPLIT[g]||[g])) if(x&&!out.includes(x)) out.push(x);
  }
  return out;
}
function workCategory(w){
  const g=normGenres(w.meta);
  if(g.includes('动画'))return '动漫';
  if(g.includes('纪录'))return '纪录片';
  if(g.includes('真人秀')||g.includes('脱口秀'))return '综艺';
  return w.cat==='series'?'剧集':'电影';
}
function workRegions(w){
  const c=w.meta&&Array.isArray(w.meta.countries)?w.meta.countries.filter(Boolean):[];
  if(c.length)return c;
  const fn=(w.primary&&w.primary.fileName)||w.title||'';
  if(/粤语|港产|港片/.test(fn))return['香港'];
  if(/台配|台剧/.test(fn))return['台湾'];
  if(/国语|国配|国产|华语/.test(fn))return['中国'];
  if(/日语|日剧|日漫|番剧/.test(fn))return['日本'];
  if(/韩语|韩剧/.test(fn))return['韩国'];
  return['其他'];
}
function workYearBucket(w){
  const y=parseInt(w.year,10);
  if(!y)return '更早';
  return y>=2015?String(y):'更早';
}
function filterFacets(workList){
  const count=(fn)=>{const m=new Map();for(const w of workList)for(const v of fn(w))m.set(v,(m.get(v)||0)+1);return m;};
  const byCount=m=>[...m.entries()].sort((a,b)=>b[1]-a[1]).map(e=>e[0]);
  const cats=['电影','剧集','动漫','纪录片','综艺'].filter(c=>workList.some(w=>workCategory(w)===c));
  const genres=byCount(count(w=>normGenres(w.meta)));
  const regionOrder=['美国','中国','香港','台湾','英国','韩国','日本','法国','德国','加拿大','澳大利亚','印度','泰国','新加坡'];
  const regions=byCount(count(workRegions)).sort((a,b)=>{
    const ia=regionOrder.indexOf(a),ib=regionOrder.indexOf(b);
    if(a==='其他')return 1; if(b==='其他')return -1;
    return (ia<0?99:ia)-(ib<0?99:ib);
  });
  const years=[...new Set(workList.map(workYearBucket))].sort((a,b)=>
    a==='更早'?1:b==='更早'?-1:+b-+a);
  return {cats,genres,regions,years};
}


// ---------- 精准搜索：标题/原名/文件名优先，相关度排序 ----------
function normSearch(s){return String(s||'').normalize('NFKC').toLowerCase().replace(/[\s\-_·:：,，.。!！?？'"“”‘’()（）\[\]【】\/\\|]+/g,'');}
function isSubseq(q,t){let i=0;for(const ch of t){if(ch===q[i])i++;if(i>=q.length)return true;}return i>=q.length;}
function searchWorks(workList,q){
  const raw=String(q||'').trim(); if(!raw)return workList.slice();
  const nq=normSearch(raw); if(!nq)return [];
  const tokens=raw.toLowerCase().split(/[\s\-_·:：,，.。\/\\|]+/).map(normSearch).filter(Boolean);
  const scored=[];
  for(const w of workList||[]){
    const meta=w.meta||{};
    const fields=[
      [normSearch(w.title),70],[normSearch(meta.title),70],[normSearch(meta.originalTitle),55],
      ...((w.versions||[]).map(v=>[normSearch(v.fileName),38])),
      [normSearch(w.primary&&w.primary.fileName),38],
      [normSearch((meta.cast||[]).join(' ')),22],
      [normSearch((meta.genres||[]).join(' ')),14],
      [normSearch(w.year),18],
      ...(nq.length>=3?[[normSearch(meta.overview),6]]:[]),
    ].filter(([t])=>t);
    const combined=fields.map(f=>f[0]).join(' ');
    let score=0;
    for(const [t,weight] of fields){
      if(t===nq)score=Math.max(score,weight+80);
      else if(t.startsWith(nq))score=Math.max(score,weight+45);
      else if(t.includes(nq))score=Math.max(score,weight+25);
    }
    if(tokens.length>1){
      if(!tokens.every(t=>combined.includes(t)))continue;
      score+=35+tokens.reduce((a,t)=>a+(fields.some(([f])=>f.includes(t))?8:0),0);
    }else if(!score){
      // 模糊子序列只作兜底（如漏字/顺序略差），排在精确包含之后
      if(nq.length>=2&&fields.slice(0,6).some(([t])=>isSubseq(nq,t)))score=12;
      else continue;
    }
    if(score)scored.push({w,score});
  }
  return scored.sort((a,b)=>b.score-a.score||((b.w.meta&&b.w.meta.rating)||0)-((a.w.meta&&a.w.meta.rating)||0)).map(x=>x.w);
}

/**
* items: [{code,fileName,title,year,quality,episode,cat,kind,sizeLabel,createdAt}]
* cat: home|movie|series|library; q: 搜索词
*/
function renderCinemaPage({ brand = '极速影音中心', brandSub = '离线下载 · 高清播放 · 电视直播', items, works, heroWork, logo, cat = 'home', q = '', sourceBase = '', notice = ''}) {
const tvHref = '/tv'; // 新版电视台在本站（用户 2026-12-19），旧版源站 /tv 不动
const homeHref = sourceBase ? sourceBase.replace(/\/+$/, '') + '/' : '#';
const videos = items.filter(i => i.kind === 'video');
// works 为合并后作品（同剧多集/同电影多版本只一张卡）；没传时退化为逐文件
const workList = Array.isArray(works) ? works : videos.map(i => ({ id: i.code, cat: i.cat, title: i.title, year: i.year, quality: i.quality, primary: i, meta: i.meta || null, episodeCount: i.episode ? 1 : 0, codes: [i.code] }));
const movies = workList.filter(w => w.cat === 'movie');
const series = workList.filter(w => w.cat === 'series');
const hero = heroWork || workList[0] || null;
const searching =!!q;
const shown = searching? workList
: cat === 'movie'? movies
: cat === 'series'? series
: cat === 'library'? workList
: null; // home 用分排

const card = w => { const i = w.primary || w; const meta = w.meta || i.meta || null;
const rating = meta && meta.rating ? '★ ' + meta.rating : '';
return `<a class="poster" data-fcat="${esc(workCategory(w))}" data-fgenre="${esc(normGenres(meta).join(','))}" data-fregion="${esc(workRegions(w).join(','))}" data-fyear="${esc(workYearBucket(w))}" href="/detail/${esc(w.id || i.code || w.code)}" title="${esc(w.title)}">
<span class="ph"><span class="ph-title">${esc(w.title)}</span>
<img loading="lazy" decoding="async" fetchpriority="low" width="342" height="513" alt="" src="/poster/${esc(i.code)}?v=${esc(i.posterVer || 2)}&s=card" onerror="this.remove()">
${w.quality? `<span class="qbadge">${esc(w.quality)}</span>`: ''}
${w.cat === 'series' && w.episodeCount? `<span class="epbadge">${w.episodeCount} 集</span>`: ''}
<span class="pbar2" data-prog="${esc(i.code)}" hidden><i></i></span></span>
<span class="ptitle">${esc(w.title)}</span>
<span class="pmeta">${[w.year, rating, (meta && meta.genres || []).slice(0,2).join('/')].filter(Boolean).join(' · ') || '&nbsp;'}</span>${dwBadge(i.downloadWorker)}</a>`; };

const row = (title, sub, list) => list.length? `<section class="rowsec">
<div class="rowhead"><h2>${title}</h2><small>${sub}</small></div>
<div class="rail">${list.slice(0, 18).map(card).join('')}</div></section>`: '';

const grid = list => list.length
? `<div class="grid">${list.map(card).join('')}</div>`
: `<div class="empty">这里还没有片子。<br><a class="btn" href="${esc(homeHref)}">去离线下载</a></div>`;

const heroHtml = hero &&!searching && cat === 'home'? `<section class="hero" id="hero">
<img class="hero-bg" id="heroBg" fetchpriority="high" decoding="async" alt="" src="/backdrop/${esc(hero.primary.code)}?v=${esc(hero.primary.posterVer || 2)}" onerror="this.onerror=null;this.src='/poster/${esc(hero.primary.code)}?v=${esc(hero.primary.posterVer || 2)}'">
<div class="hero-shade"></div>
<div class="hero-in">
<div class="hero-kicker">今日推荐 · 最近完成</div>
<h1 id="heroTitle">${esc(hero.title)}</h1>
<div class="hero-meta" id="heroMeta">${[hero.year, hero.quality, hero.meta && hero.meta.rating ? '★ ' + hero.meta.rating : '', (hero.meta && hero.meta.genres || []).join(' / ')].filter(Boolean).map(esc).join(' · ')}</div>
${hero.meta && hero.meta.overview ? `<p class="hero-overview">${esc(hero.meta.overview.slice(0, 160))}</p>` : ''}
<div class="hero-btns"><a class="btn big" id="heroPlay" href="/watch/${esc(hero.primary.code)}">▶ 立即播放</a>
<a class="btn ghost big" href="/detail/${esc(hero.id)}">详情</a>
<a class="btn ghost big" href="/?cat=library">＋ 我的片库</a></div>
<div class="continue" id="continueBox" hidden>
<small id="continueTxt"></small>
<div class="cbar"><i id="continueFill"></i></div>
</div>
</div></section>`: '';

const recent = items.slice(0, 6);
const recentHtml =!searching && cat === 'home' && recent.length? `<section class="rowsec">
<div class="rowhead"><h2>最近下载完成</h2><small>共 ${items.length} 个文件 · 下载完自动上架</small></div>
<div class="recent">${recent.map(i => `<a class="ritem" href="/watch/${esc(i.code)}">
<span class="rthumb"><span class="ph-title sm">${esc(i.title)}</span>${i.kind === 'video'? `<img loading="lazy" decoding="async" fetchpriority="low" width="342" height="513" alt="" src="/poster/${esc(i.code)}?v=${esc(i.posterVer || 2)}&s=card" onerror="this.remove()">`: ''}</span>
<span class="rinfo"><b>${esc(i.title)}</b><small>${esc(i.sizeLabel)} · ${esc(fmtDate(i.createdAt))}</small></span>
<span class="done">✓ 已完成</span></a>`).join('')}</div></section>`: '';

const menu = [['home', '首页', '/'], ['movie', '电影', '/?cat=movie'],
['series', '剧集', '/?cat=series'], ['tv', '电视直播', tvHref], ['library', '我的片库', '/?cat=library']]
.map(([k, label, href]) => `<a href="${href}" class="${!searching && cat === k? 'on': ''}">${label}</a>`).join('');


const facets=filterFacets(workList);
const fRow=(label,key,vals)=>vals.length?`<div class="frow"><span class="flab">${label}：</span><div class="fopts"><button type="button" class="fopt on" data-fkey="${key}" data-fval="">全部</button>${vals.map(v=>`<button type="button" class="fopt" data-fkey="${key}" data-fval="${esc(v)}">${esc(v)}</button>`).join('')}</div></div>`:'';
const filterHtml=workList.length?`<section class="fpanel" id="filterPanel" aria-label="自动分类筛选">
${fRow('分类','cat',facets.cats)}${fRow('类型','genre',facets.genres)}${fRow('地区','region',facets.regions)}${fRow('年代','year',facets.years)}
<div class="fbar"><span id="filterCount"></span><button type="button" class="fopt" id="filterReset">清除筛选</button></div></section>
<section class="rowsec" id="filterResult" hidden><div class="rowhead"><h2>筛选结果</h2><small id="filterResultCount"></small></div><div class="grid" id="filterGrid"></div><div class="empty" id="filterEmpty" hidden>这个组合下还没有片子，换个条件试试。</div></section>`:'';

const body = searching
? `<section class="rowsec"><div class="rowhead"><h2>搜索「${esc(q)}」</h2><small>${shown.length} 个结果</small></div>${shown.length?grid(shown):'<div class="empty">没找到相关片子，换个片名试试。</div>'}</section>`
: cat === 'home'
? (workList.length
? row('热门电影', '最近完成', movies) + row('热播剧集', '正在追', series)
+ (movies.length || series.length? '': grid(items))
: `<div class="empty">片库还是空的，下载完成的片子会自动上架到这里。<br><a class="btn" href="${esc(homeHref)}">去离线下载</a></div>`)
: `<section class="rowsec"><div class="rowhead"><h2>${cat === 'movie'? '电影': cat === 'series'? '剧集': '我的片库'}</h2><small>${shown.length} 部</small></div>${grid(shown)}</section>`;

// 继续观看数据：只给前端 code->标题，进度在 localStorage 里
const progData = JSON.stringify(Object.fromEntries(workList.map(w => [w.primary.code, w.title])));

return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" type="image/webp" href="${logo}"><title>${esc(brand)}</title>
<style>*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#eaf2ff;min-height:100vh;background:radial-gradient(1000px 560px at 85% -10%,rgba(29,78,137,.9),transparent 60%),radial-gradient(760px 500px at -10% 30%,rgba(14,116,144,.38),transparent 55%),linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
a{color:#7cc4ff;text-decoration:none}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:18px;padding:calc(10px + env(safe-area-inset-top)) calc(22px + env(safe-area-inset-right)) 10px calc(22px + env(safe-area-inset-left));background:rgba(6,18,36,.78);border-bottom:1px solid rgba(140,190,255,.22);backdrop-filter:blur(8px)}
.brand{display:flex;align-items:center;gap:9px;color:#fff;font-size:19px;font-weight:800;white-space:nowrap}
.brand img{width:30px;height:30px;border-radius:8px;box-shadow:0 3px 10px rgba(2,132,199,.4)}
.brand small{display:block;font-size:11px;font-weight:500;color:#9db8d6;letter-spacing:.14em}
.menu{display:flex;gap:4px;margin:0 auto}
.menu a{color:#dbeafe;font-size:15px;padding:8px 14px;border-radius:999px;white-space:nowrap}
.menu a.on{color:#fff;font-weight:800;box-shadow:inset 0 -2px 0 #38bdf8}
.menu a:hover{background:rgba(56,189,248,.18)}
.search{display:flex;align-items:center;gap:6px}
.search input{width:190px;padding:9px 14px;border-radius:999px;border:1px solid rgba(140,190,255,.35);background:rgba(2,12,27,.55);color:#fff;font-size:14px;outline:none}
.search input:focus{border-color:#38bdf8}
.homelink{color:#cfe6ff;font-size:13px;padding:7px 12px;border-radius:999px;border:1px solid rgba(140,190,255,.3);background:rgba(255,255,255,.05);white-space:nowrap}
.wrap{max-width:1320px;margin:0 auto;padding:18px calc(22px + env(safe-area-inset-right)) calc(56px + env(safe-area-inset-bottom)) calc(22px + env(safe-area-inset-left))}
.nowline{display:flex;align-items:center;gap:14px;margin:8px 0 16px}
.nowline h2{font-size:26px;margin:0}
.eq{display:inline-flex;align-items:center;gap:11px}
.eq i{width:13px;height:13px;border-radius:50%;animation:dotpulse 1.1s ease-in-out infinite;animation-play-state:running!important}
.eq i:nth-child(1){background:#f43f5e;box-shadow:0 0 12px 2px rgba(244,63,94,.9)}
.eq i:nth-child(2){background:#f59e0b;box-shadow:0 0 12px 2px rgba(245,158,11,.9);animation-delay:.18s}
.eq i:nth-child(3){background:#10b981;box-shadow:0 0 12px 2px rgba(16,185,129,.9);animation-delay:.36s}
.eq i:nth-child(4){background:#8b5cf6;box-shadow:0 0 12px 2px rgba(139,92,246,.9);animation-delay:.54s}
@keyframes dotpulse{0%,100%{transform:translateY(0) scale(.85);opacity:.6}50%{transform:translateY(-3px) scale(1.25);opacity:1}}
.hero{position:relative;border-radius:20px;overflow:hidden;border:1px solid rgba(140,190,255,.3);min-height:340px;display:flex;align-items:flex-end;background:linear-gradient(120deg,#0a2a52,#123a6e 55%,#0b3b4d);box-shadow:0 18px 44px rgba(0,0,0,.4)}
.hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center 30%}
.hero-shade{position:absolute;inset:0;background:linear-gradient(90deg,rgba(3,10,24,.88) 0%,rgba(3,10,24,.55) 46%,transparent 78%),linear-gradient(0deg,rgba(3,10,24,.75),transparent 55%)}
.hero-in{position:relative;padding:34px 38px;max-width:640px}
.hero-kicker{color:#7dd3fc;font-size:13px;font-weight:700;letter-spacing:.12em}
.hero h1{font-size:44px;margin:8px 0 6px;line-height:1.15;text-shadow:0 4px 22px rgba(0,0,0,.6)}
.hero-meta{color:#cfe6ff;font-size:14px;margin-bottom:10px}.hero-overview{color:#dbeafe;font-size:14px;line-height:1.65;margin:0 0 18px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.hero-btns{display:flex;gap:10px;flex-wrap:wrap}
.btn{background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;border:1px solid rgba(186,230,253,.4);border-radius:999px;padding:11px 22px;display:inline-flex;align-items:center;gap:6px;font-size:15px;font-weight:700;box-shadow:0 8px 20px rgba(2,132,199,.4)}
.btn.ghost{background:rgba(255,255,255,.08);color:#eaf2ff;box-shadow:none}
.continue{margin-top:20px;max-width:520px}
.continue small{color:#cfe6ff}
.cbar{height:6px;border-radius:99px;background:rgba(140,190,255,.25);overflow:hidden;margin-top:6px}
.cbar i{display:block;height:100%;background:linear-gradient(90deg,#0284c7,#38bdf8);border-radius:99px}
.rowsec{content-visibility:auto;contain-intrinsic-size:auto 420px;margin-top:30px;content-visibility:auto;contain-intrinsic-size:auto 340px}
.rowhead{display:flex;align-items:baseline;gap:12px;margin-bottom:14px}
.rowhead h2{font-size:21px;margin:0}
.rowhead small{color:#9db8d6}
.rail{display:flex;gap:14px;overflow-x:auto;padding:4px 2px 12px;scrollbar-width:none}
.rail::-webkit-scrollbar{display:none}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:16px 14px}
.poster{flex:0 0 158px;color:#eaf2ff;display:block}
.grid.poster{flex:none}
.ph{position:relative;display:block;aspect-ratio:2/3;border-radius:14px;overflow:hidden;border:1px solid rgba(140,190,255,.3);background:linear-gradient(155deg,#123a6e,#0a1f38 60%,#0b3b4d);box-shadow:0 10px 26px rgba(0,0,0,.38)}
.ph img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.ph-title{position:absolute;inset:auto 10px 12px;color:#dbeafe;font-weight:700;font-size:15px;line-height:1.35;text-shadow:0 2px 10px rgba(0,0,0,.7)}
.ph-title.sm{font-size:11px;inset:auto 6px 6px}
.qbadge,.epbadge{position:absolute;top:8px;font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px;background:rgba(2,12,27,.72);color:#7dd3fc;border:1px solid rgba(125,211,252,.5);z-index:2}
.qbadge{left:8px}.epbadge{right:8px;color:#fcd34d;border-color:rgba(252,211,77,.5)}
.dwbadge{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;margin-top:4px;border-radius:999px;font-size:10.5px;font-weight:700;white-space:nowrap}
.dwbadge img{width:15px;height:10px;object-fit:cover;border-radius:2px}
.dwbadge.was{color:#dbeafe;background:rgba(37,99,235,.35);border:1px solid rgba(147,197,253,.55)}
.dwbadge.sin{color:#dcfce7;background:rgba(22,163,74,.35);border:1px solid rgba(134,239,172,.55)}
.dwbadge.vps{color:#f3e8ff;background:rgba(147,51,234,.35);border:1px solid rgba(216,180,254,.55)}
.pbar2{position:absolute;left:0;right:0;bottom:0;height:5px;background:rgba(2,12,27,.65);z-index:2}
.pbar2 i{display:block;height:100%;background:#38bdf8}
.ptitle{display:block;margin-top:9px;font-size:14.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pmeta{display:block;color:#9db8d6;font-size:12.5px;margin-top:2px}
.poster:hover.ph{border-color:rgba(125,211,252,.75)}
.recent{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.ritem{display:flex;gap:12px;align-items:center;padding:10px;border-radius:14px;border:1px solid rgba(140,190,255,.22);background:rgba(255,255,255,.045);color:#eaf2ff}
.rthumb{position:relative;flex:0 0 92px;aspect-ratio:16/10;border-radius:10px;overflow:hidden;background:linear-gradient(155deg,#123a6e,#0b3b4d)}
.rthumb img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.rinfo{min-width:0;flex:1}
.rinfo b{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14.5px}
.rinfo small{color:#9db8d6}
.done{color:#4ade80;font-size:12.5px;font-weight:700;white-space:nowrap}
.empty{text-align:center;color:#cfe6ff;padding:56px 16px;border:1px dashed rgba(140,190,255,.35);border-radius:18px;line-height:2.2}

.fpanel{margin:18px 0 4px;padding:14px 16px;border-radius:16px;border:1px solid rgba(140,190,255,.28);background:linear-gradient(135deg,rgba(10,31,68,.72),rgba(8,47,86,.55));box-shadow:0 10px 28px rgba(0,0,0,.28)}
.frow{display:flex;align-items:flex-start;gap:8px;padding:7px 0}
.frow+.frow{border-top:1px solid rgba(140,190,255,.12)}
.flab{flex:0 0 52px;color:#9db8d6;font-size:14px;font-weight:700;padding-top:7px}
.fopts{display:flex;flex-wrap:wrap;gap:7px}
.fopt{padding:7px 14px;border-radius:999px;border:1px solid rgba(140,190,255,.32);background:rgba(2,20,45,.45);color:#dbeafe;font-size:14px;cursor:pointer;min-height:36px}
.fopt.on{background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;font-weight:800;border-color:rgba(186,230,253,.85);box-shadow:0 0 12px rgba(56,189,248,.65)}
.fbar{display:flex;align-items:center;gap:12px;margin-top:8px;color:#9db8d6;font-size:13px}
.fbar .fopt{margin-left:auto}
@media(max-width:560px){.fpanel{padding:10px 12px}.flab{flex-basis:44px;font-size:13px}.fopt{padding:6px 11px;font-size:13px}}
@media(max-width:820px){.menu{display:none}.search input{width:130px}.hero h1{font-size:32px}.hero-in{padding:24px 20px}.hero{min-height:280px}}
@media(orientation:landscape) and (max-height:620px){
.topbar{gap:12px;padding-top:calc(6px + env(safe-area-inset-top));padding-bottom:6px}
.menu{display:flex}.menu a{font-size:14px;padding:6px 10px}.brand{font-size:16px}.brand small{display:none}.brand img{width:26px;height:26px}
.search input{width:150px;padding:7px 12px}.homelink{padding:6px 10px}
.wrap{max-width:none;padding-top:10px}.nowline{margin:2px 0 10px}.nowline h2{font-size:20px}.eq i{width:10px;height:10px}
.hero{min-height:calc(100vh - 118px);min-height:calc(100dvh - 118px);border-radius:16px}
.hero-in{padding:20px 28px;max-width:680px}.hero h1{font-size:34px}.hero-overview{-webkit-line-clamp:2;margin-bottom:12px}
.rowsec{content-visibility:auto;contain-intrinsic-size:auto 420px;margin-top:20px}.poster{flex-basis:136px}.grid{grid-template-columns:repeat(auto-fill,minmax(128px,1fr))}
.recent{grid-template-columns:repeat(auto-fill,minmax(280px,1fr))}
}
@media(orientation:landscape) and (min-width:821px){.wrap{max-width:1440px}.poster{flex-basis:168px}}
@media(max-width:560px){.wrap{padding:12px 12px 44px}.topbar{padding:9px 12px;gap:10px}.brand{font-size:16px}.brand small{display:none}
.search input{width:104px}.poster{flex-basis:126px}.grid{grid-template-columns:repeat(auto-fill,minmax(118px,1fr))}
.nowline h2{font-size:21px}.eq i{width:10px;height:10px}.recent{grid-template-columns:1fr}}
</style></head><body>
<header class="topbar">
<a class="brand" href="/"><img src="${logo}" alt="${esc(brand)}"><span>${esc(brand)}<small>${esc(brandSub)}</small></span></a>
<nav class="menu">${menu}</nav>
<form class="search" action="/" method="get"><input name="q" value="${esc(q)}" placeholder="搜索电影、剧集…"></form>
<a class="homelink" href="${esc(homeHref)}">⚡ 离线下载</a><a class="homelink" href="/logout">退出</a>
</header>
<main class="wrap">
<div class="nowline"><h2>正在播放</h2><span class="eq"><i></i><i></i><i></i><i></i></span></div>
${notice ? `<div class="empty" style="padding:18px;margin-bottom:16px">${esc(notice)}</div>` : ''}
${heroHtml}
${filterHtml}
<div id="filterHome">${body}
${recentHtml}</div>
</main>
<script>
(function(){
var titles=${progData};
var prog={};try{prog=JSON.parse(localStorage.getItem('watch-progress')||'{}');}catch(e){}
// 海报卡进度条
document.querySelectorAll('[data-prog]').forEach(function(el){
var p=prog[el.getAttribute('data-prog')];
if(p&&p.d>0&&p.t>5&&p.t<p.d*0.98){el.hidden=false;el.firstElementChild.style.width=Math.min(100,p.t/p.d*100)+'%';}
});
// 继续观看：最近看过且没看完的一部，顶到大横幅
var best=null;
Object.keys(prog).forEach(function(code){var p=prog[code];
if(titles[code]&&p.d>0&&p.t>5&&p.t<p.d*0.98&&(!best||p.at>best.p.at))best={code:code,p:p};});
var box=document.getElementById('continueBox');
if(best&&box){
var fmt=function(s){s=Math.floor(s);var h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;
var p2=function(n){return (n<10?'0':'')+n;};return (h?h+':'+p2(m):m)+':'+p2(x);};
document.getElementById('heroTitle').textContent=titles[best.code];
document.getElementById('heroMeta').textContent='继续观看';
var play=document.getElementById('heroPlay');
play.textContent='▶ 继续观看';play.href='/watch/'+best.code+'#t='+Math.floor(best.p.t);
var bg=document.getElementById('heroBg');
if(bg){bg.onerror=function(){bg.remove();};bg.src='/poster/'+best.code+'?v='+(best.posterVer||2);}
document.getElementById('continueTxt').textContent='已观看 '+fmt(best.p.t)+' / '+fmt(best.p.d);
document.getElementById('continueFill').style.width=Math.min(100,best.p.t/best.p.d*100)+'%';
box.hidden=false;
}
})();
// 自动分类筛选：四行组合实时过滤海报墙（分类/类型/地区/年代，全部=不限）
(function(){
var panel=document.getElementById('filterPanel');if(!panel)return;
var sel={cat:'',genre:'',region:'',year:''};
var cards=[].slice.call(document.querySelectorAll('#filterHome .poster'));
var seen={};cards=cards.filter(function(c){var h=c.getAttribute('href');if(seen[h])return false;seen[h]=1;return true;});
var result=document.getElementById('filterResult'),grid=document.getElementById('filterGrid'),
empty=document.getElementById('filterEmpty'),home=document.getElementById('filterHome'),
hero=document.getElementById('hero'),count=document.getElementById('filterCount'),
rcount=document.getElementById('filterResultCount');
function match(c){
  if(sel.cat&&c.dataset.fcat!==sel.cat)return false;
  if(sel.genre&&(c.dataset.fgenre||'').split(',').indexOf(sel.genre)<0)return false;
  if(sel.region&&(c.dataset.fregion||'').split(',').indexOf(sel.region)<0)return false;
  if(sel.year&&c.dataset.fyear!==sel.year)return false;
  return true;
}
function apply(){
  var active=sel.cat||sel.genre||sel.region||sel.year;
  var hit=cards.filter(match);
  count.textContent=active?('已选 '+[sel.cat,sel.genre,sel.region,sel.year].filter(Boolean).join(' · ')):'自动识别分类，点选即筛';
  if(!active){result.hidden=true;home.hidden=false;if(hero)hero.hidden=false;return;}
  grid.innerHTML='';hit.forEach(function(c){grid.appendChild(c.cloneNode(true));});
  rcount.textContent=hit.length+' 部';empty.hidden=hit.length>0;grid.hidden=!hit.length;
  result.hidden=false;home.hidden=true;if(hero)hero.hidden=true;
}
panel.addEventListener('click',function(e){
  var b=e.target.closest?e.target.closest('.fopt'):null;if(!b)return;
  if(b.id==='filterReset'){sel={cat:'',genre:'',region:'',year:''};
    panel.querySelectorAll('.fopt[data-fkey]').forEach(function(x){x.classList.toggle('on',x.dataset.fval==='');});
    apply();return;}
  var k=b.dataset.fkey;if(!k)return;
  sel[k]=b.dataset.fval;
  panel.querySelectorAll('.fopt[data-fkey="'+k+'"]').forEach(function(x){x.classList.toggle('on',x===b);});
  apply();
});
apply();
})();

</script></body></html>`;
}


/** 详情页：简介/评分/类型/演员（TMDB 有才显示）、剧集选集、全部版本、手动纠错 */
function renderDetailPage({ brand = '极速影音中心', work, logo, sourceBase = '' }) {
  const w = work, meta = w.meta || null, p = w.primary;
  const homeHref = sourceBase ? sourceBase.replace(/\/+$/, '') + '/' : '#';
  const eps = (w.episodeList || []).map(e =>
    `<a class="ep" href="/watch/${esc(e.code)}">${esc(e.label)}${e.versions.length > 1 ? ` <small>${e.versions.length} 版本</small>` : ''}</a>`).join('');
  const vers = (w.versions || []).filter(v => !v.dup).map(v =>
    `<a class="ver" href="/watch/${esc(v.code)}"><b>${esc(v.episodeLabel || v.quality || '原画')}</b><small>${esc([v.quality, v.sizeLabel, v.fileName].filter(Boolean).join(' · '))}</small></a>`).join('');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" type="image/webp" href="${logo}"><title>${esc(w.title)} · 影视站</title>
<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#eaf2ff;min-height:100vh;background:radial-gradient(1000px 560px at 85% -10%,rgba(29,78,137,.9),transparent 60%),linear-gradient(165deg,#050f1d,#0a1f38 55%,#061426)}
a{color:#7cc4ff;text-decoration:none}
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:14px;padding:calc(10px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) 10px calc(20px + env(safe-area-inset-left));background:rgba(6,18,36,.78);border-bottom:1px solid rgba(140,190,255,.22);backdrop-filter:blur(8px)}
.brand{display:flex;align-items:center;gap:9px;color:#fff;font-size:18px;font-weight:800}.brand img{width:30px;height:30px;border-radius:8px}
.wrap{max-width:1180px;margin:0 auto;padding:18px calc(16px + env(safe-area-inset-right)) calc(56px + env(safe-area-inset-bottom)) calc(16px + env(safe-area-inset-left))}
.hero{position:relative;border-radius:20px;overflow:hidden;border:1px solid rgba(140,190,255,.3);min-height:320px;display:flex;align-items:flex-end;background:linear-gradient(120deg,#0a2a52,#123a6e 55%,#0b3b4d)}
.hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center 30%}
.hero-shade{position:absolute;inset:0;background:linear-gradient(90deg,rgba(3,10,24,.9),rgba(3,10,24,.5) 55%,transparent),linear-gradient(0deg,rgba(3,10,24,.8),transparent 55%)}
.hero-in{position:relative;padding:30px 34px;max-width:700px}
h1{font-size:40px;margin:0 0 8px}.meta{color:#cfe6ff;font-size:14px;margin-bottom:12px}
.overview{color:#dbeafe;line-height:1.75;font-size:15px}
.cast{color:#9db8d6;font-size:13.5px;margin-top:10px}
.btn{background:linear-gradient(92deg,#0284c7,#38bdf8);color:#fff;border-radius:999px;padding:11px 24px;display:inline-flex;font-size:15px;font-weight:700;margin-top:16px}
h2{font-size:20px;margin:30px 0 14px}
.eps{display:flex;flex-wrap:wrap;gap:9px}
.ep{padding:9px 16px;border-radius:12px;border:1px solid rgba(140,190,255,.35);background:rgba(255,255,255,.05);color:#eaf2ff;font-weight:650}
.ep small{color:#9db8d6;font-weight:400}
.ver{display:flex;flex-direction:column;gap:2px;padding:11px 14px;border-radius:12px;border:1px solid rgba(140,190,255,.22);background:rgba(255,255,255,.04);color:#eaf2ff;margin-bottom:9px}
.ver small{color:#9db8d6;word-break:break-all}
.dwbadge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700}
.dwbadge img{width:15px;height:10px;object-fit:cover;border-radius:2px}
.dwbadge.was{color:#dbeafe;background:rgba(37,99,235,.35);border:1px solid rgba(147,197,253,.55)}
.dwbadge.sin{color:#dcfce7;background:rgba(22,163,74,.35);border:1px solid rgba(134,239,172,.55)}
.dwbadge.vps{color:#f3e8ff;background:rgba(147,51,234,.35);border:1px solid rgba(216,180,254,.55)}
.fix{margin-top:34px;padding:18px;border-radius:16px;border:1px dashed rgba(140,190,255,.35)}
.fix input{padding:10px 13px;border-radius:10px;border:1px solid rgba(140,190,255,.35);background:rgba(2,12,27,.55);color:#fff;font-size:14px;margin-right:8px}
.fix button{padding:10px 18px;border:0;border-radius:999px;background:rgba(56,189,248,.25);color:#eaf2ff;cursor:pointer;font-weight:700}
.fix small{color:#9db8d6;display:block;margin-top:8px;line-height:1.6}
@media(orientation:landscape) and (max-height:620px){
.topbar{padding-top:calc(6px + env(safe-area-inset-top));padding-bottom:6px}.wrap{max-width:none;padding-top:10px}
.hero{min-height:calc(100vh - 96px);min-height:calc(100dvh - 96px);border-radius:16px}
.hero-in{padding:20px 28px;max-width:760px}h1{font-size:32px}.overview{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.eps{gap:8px}.ep{padding:8px 14px}
}
@media(max-width:560px){h1{font-size:30px}.hero-in{padding:22px 18px}}
</style></head><body>
<header class="topbar"><a class="brand" href="/"><img src="${logo}" alt=""><span>${esc(brand)}</span></a>
<a href="/" style="margin-left:auto">🎬 影视站</a><a href="${esc(homeHref)}">⚡ 离线下载</a><a href="/logout">退出</a></header>
<main class="wrap">
<section class="hero">
<img class="hero-bg" alt="" src="/backdrop/${esc(p.code)}?v=${esc(p.posterVer || 2)}" onerror="this.onerror=null;this.src='/poster/${esc(p.code)}?v=${esc(p.posterVer || 2)}'">
<div class="hero-shade"></div><div class="hero-in">
<h1>${esc(w.title)}</h1>
<div class="meta">${[w.year, w.quality, meta && meta.rating ? '★ ' + meta.rating : '', (meta && meta.genres || []).join(' / '), w.cat === 'series' ? w.episodeCount + ' 集' : ''].filter(Boolean).map(esc).join(' · ')}</div>
${p && p.downloadWorker ? `<div style="margin:6px 0">${dwBadge(p.downloadWorker)}</div>` : ''}
${meta && meta.overview ? `<p class="overview">${esc(meta.overview)}</p>` : ''}
${meta && meta.cast && meta.cast.length ? `<p class="cast">主演：${esc(meta.cast.join(' / '))}</p>` : ''}
<a class="btn" href="/watch/${esc(p.code)}">▶ ${w.cat === 'series' ? '播放最新集' : '立即播放'}</a>
</div></section>
${eps ? `<h2>选集</h2><div class="eps">${eps}</div>` : ''}
<h2>全部版本</h2>${vers}
<div class="fix"><b>识别错了？手动纠错</b>
<form id="fixForm" style="margin-top:12px">
<input name="title" placeholder="正确片名" value="${esc(w.title)}" size="26">
<button type="submit">改片名并重新匹配</button></form>
<small>改完会自动重新去 TMDB 采集海报简介；匹配不到就回退抽帧封面，不会乱配。</small>
<p id="fixOut"></p>
<div style="margin-top:16px;border-top:1px dashed rgba(140,190,255,.25);padding-top:14px">
<b>没有海报？自己上传一张</b>
<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
<input type="file" id="posterFile" accept="image/jpeg,image/png,image/webp" style="color:#cfe6ff;font-size:13px">
<button type="button" id="posterUp">上传自定义海报</button>
<button type="button" id="posterRm" style="background:rgba(255,255,255,.08)">恢复默认海报</button>
</div>
<small>JPG/PNG/WebP，最大 4MB。上传后存电报频道备份，换机也不丢；竖版图效果最好。</small>
<p id="posterOut"></p></div></div>
</main>
<script>
fixForm.onsubmit=async e=>{e.preventDefault();fixOut.textContent='提交中…';
const r=await fetch('/fix',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({codes:${JSON.stringify(w.codes)},title:fixForm.title.value.trim()})});
const j=await r.json().catch(()=>({}));
fixOut.textContent=j.ok?'已提交，重新识别中，稍后刷新':'失败：'+(j.error||r.status);
if(j.ok)setTimeout(()=>location.reload(),2500);};
posterUp.onclick=async()=>{
const f=posterFile.files[0];
if(!f){posterOut.textContent='先选一张图片';return;}
if(f.size>4*1024*1024){posterOut.textContent='图片太大了，最大 4MB';return;}
posterOut.textContent='上传中…';
const dataUrl=await new Promise(r=>{const fr=new FileReader();fr.onload=()=>r(fr.result);fr.readAsDataURL(f);});
const r=await fetch('/custom-poster',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({codes:${JSON.stringify(w.codes)},dataBase64:dataUrl})});
const j=await r.json().catch(()=>({}));
posterOut.textContent=j.ok?'海报已保存，刷新中…':'失败：'+(j.error||r.status);
if(j.ok)setTimeout(()=>location.reload(),1200);};
posterRm.onclick=async()=>{
posterOut.textContent='恢复中…';
const r=await fetch('/custom-poster',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({codes:${JSON.stringify(w.codes)},remove:true})});
const j=await r.json().catch(()=>({}));
posterOut.textContent=j.ok?'已恢复默认，刷新中…':'失败：'+(j.error||r.status);
if(j.ok)setTimeout(()=>location.reload(),1200);};
</script></body></html>`;
}

module.exports = { classify, episodeLabel, yearOf, qualityOf, cleanTitle, placeholderSvg, renderCinemaPage, renderDetailPage, hueOf, normGenres, workCategory, workRegions, workYearBucket, filterFacets, searchWorks, normSearch};
