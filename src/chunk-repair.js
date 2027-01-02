'use strict';
// 补片模式（2027-01-02 用户批准）：播放校验失败/取不到的分片登记到账本
// app_config bad-chunks；同源地址重扔时不被去重挡，只下载坏片回填
// FileShare.chunks[index]，其余片不重下。
const BAD_KEY = 'bad-chunks';
// 已实测坏片种子：秘蜜S1E01 chunk33 主+镜像都取不到（2027-01-02）
const SEED = { OAWiy2X9: [33] };
const normIdx = a => [...new Set((Array.isArray(a) ? a : [])
  .map(Number).filter(n => Number.isInteger(n) && n >= 0))].sort((x, y) => x - y);
function normalizeRegistry(v) {
  const out = {};
  if (v && typeof v === 'object')
    for (const [k, a] of Object.entries(v)) {
      if (k === '__fixed' && a && typeof a === 'object') {
        out.__fixed = {};
        for (const [c, idx] of Object.entries(a)) { const n = normIdx(idx); if (n.length) out.__fixed[c] = n; }
        continue;
      }
      const n = normIdx(a); if (n.length) out[k] = n;
    }
  return out;
}
function withSeed(reg) {
  const out = normalizeRegistry(reg);
  for (const [k, a] of Object.entries(SEED))
    out[k] = normIdx([...(out[k] || []), ...a]);
  return out;
}
const badFor = (reg, code) => normIdx(withSeed(reg)[code]);
function markBad(reg, code, index) {
  const out = normalizeRegistry(reg);
  out[code] = normIdx([...(out[code] || []), index]);
  return out;
}
function clearBad(reg, code, indices) {
  const out = normalizeRegistry(reg);
  const drop = new Set(normIdx(indices));
  // 种子片修好后也要能清：记录已修种子到 __fixed，withSeed 不再加回
  const fixed = normIdx([...(out.__fixed?.[code] || []), ...indices]);
  out.__fixed = { ...(out.__fixed || {}), [code]: fixed };
  const left = (out[code] || []).filter(i => !drop.has(i));
  if (left.length) out[code] = left; else delete out[code];
  return out;
}
function effectiveBad(reg, code) {
  const fixed = new Set(normIdx(reg?.__fixed?.[code]));
  return badFor(reg, code).filter(i => !fixed.has(i));
}
async function readRegistry(prisma) {
  if (!prisma) return {};
  try {
    await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
    const rows = await prisma.$queryRawUnsafe('SELECT value FROM app_config WHERE key=$1', BAD_KEY);
    return normalizeRegistry(JSON.parse(rows?.[0]?.value || '{}'));
  } catch { return {}; }
}
async function writeRegistry(prisma, reg) {
  if (!prisma) return false;
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)');
  await prisma.$executeRawUnsafe(
    'INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
    BAD_KEY, JSON.stringify(reg));
  return true;
}
// 全季打包磁力匹配坏片单集：标题相同、集号不冲突（打包名无集号可匹配单集）
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
const episodeOf = s => { const m = String(s || '').match(/s(\d{1,2})e(\d{1,3})/i); return m ? `s${+m[1]}e${+m[2]}` : ''; };
function titleOf(s) {
  const base = String(s || '').split(/[\\/]/).pop();
  return normName(base.split(/\.s\d{1,2}e\d{1,3}/i)[0].split('.')[0]);
}
function matchBadShare(parsedName, shares) {
  const pTitle = titleOf(parsedName), pEp = episodeOf(parsedName);
  if (!pTitle) return null;
  const hits = (shares || []).filter(sh => {
    const t = titleOf(sh.fileName || sh.name);
    if (!t || !(pTitle.includes(t) || t.includes(pTitle))) return false;
    const ep = episodeOf(sh.fileName || sh.name);
    return !pEp || !ep || pEp === ep;
  });
  return hits.length === 1 ? hits[0] : (hits.find(sh => episodeOf(sh.fileName || sh.name) === pEp) || null);
}
function pickRepairFile(files, repair) {
  const wantSize = Number(repair?.size || 0), wantName = normName(String(repair?.fileName || '').split(/[\\/]/).pop());
  const bySize = (files || []).filter(f => wantSize && Number(f.length) === wantSize);
  if (bySize.length === 1) return bySize[0];
  const pool = bySize.length ? bySize : (files || []);
  return pool.find(f => normName(String(f.path || f.name || '').split(/[\\/]/).pop()) === wantName) || null;
}
// 下载完成自动校正（2027-01-02 用户批准）：逐片记录校验
// 片数/每片size/尾片size/fileId/sha256，任一不对即坏片自动补。
function verifyChunkRecords(chunks, total, chunkBytes) {
  const bad = [];
  const n = total > 0 ? Math.ceil(total / chunkBytes) : 0;
  if (!Array.isArray(chunks) || !n) return { bad: [0], count: 0, expect: n };
  for (let i = 0; i < n; i++) {
    const c = chunks[i];
    const expect = Math.min(chunkBytes, total - i * chunkBytes);
    if (!c || !c.fileId || Number(c.size) !== expect || !/^[0-9a-f]{64}$/i.test(String(c.sha256 || '')))
      bad.push(i);
  }
  if (chunks.length > n) for (let i = n; i < chunks.length; i++) bad.push(i);
  return { bad: normIdx(bad), count: chunks.length, expect: n };
}
module.exports = { BAD_KEY, SEED, normIdx, normalizeRegistry, withSeed,
  badFor, effectiveBad, markBad, clearBad, readRegistry, writeRegistry,
  matchBadShare, pickRepairFile, verifyChunkRecords };
