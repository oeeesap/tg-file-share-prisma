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
module.exports = { BAD_KEY, SEED, normIdx, normalizeRegistry, withSeed,
  badFor, effectiveBad, markBad, clearBad, readRegistry, writeRegistry };
