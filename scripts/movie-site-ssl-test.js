'use strict';
/* 影视站账本 SSL：Aiven 自签证书链必须 rejectUnauthorized:false，
 * 且连接串 sslmode 不能覆盖 ssl 选项（2026-12-22 换 Aiven 后 self-signed 报错） */
const assert = require('assert');
const fs = require('fs');
const s = fs.readFileSync(__dirname + '/../movie-site/src/server.js', 'utf8');
const m = s.match(/\/\/ db-ssl-helper:start([\s\S]*?)\/\/ db-ssl-helper:end/);
assert(m, 'dbPoolConfig helper missing');
const dbPoolConfig = new Function(m[1] + '; return dbPoolConfig;')();

// Aiven 带 sslmode=require（线上实际串形态）
let c = dbPoolConfig('postgres://avnadmin:pw@tg-ledger-x.d.aivencloud.com:15515/defaultdb?sslmode=require');
assert.deepStrictEqual(c.ssl, { rejectUnauthorized: false });
assert(!/sslmode/.test(c.connectionString), 'sslmode must be stripped so pg cannot override ssl');
assert(c.connectionString.includes('aivencloud.com'));
// Aiven 不带 sslmode 也开 ssl
c = dbPoolConfig('postgres://avnadmin:pw@tg-ledger-x.d.aivencloud.com:15515/defaultdb');
assert.deepStrictEqual(c.ssl, { rejectUnauthorized: false });
// 任意 sslmode 值都开
for (const mode of ['require', 'verify-ca', 'verify-full', 'prefer']) {
  c = dbPoolConfig('postgres://u:p@db.example.com:5432/db?sslmode=' + mode);
  assert.deepStrictEqual(c.ssl, { rejectUnauthorized: false }, mode);
  assert(!/sslmode/.test(c.connectionString), mode);
}
// sslcert 等一并剥掉
c = dbPoolConfig('postgres://u:p@x.aivencloud.com:1/db?sslmode=require&sslrootcert=/tmp/ca.pem');
assert(!/sslrootcert|sslmode/.test(c.connectionString));
// 本地无 ssl 不开；sslmode=disable 不开（非 Aiven）
assert.strictEqual(dbPoolConfig('postgres://u:p@localhost:5432/db').ssl, undefined);
assert.strictEqual(dbPoolConfig('postgres://u:p@db.example.com/db?sslmode=disable').ssl, undefined);
// 旧 Prisma/Supabase 仍开
assert(dbPoolConfig('postgres://u:p@db.prisma.io:5432/db').ssl);
assert(dbPoolConfig('postgres://u:p@x.supabase.co:6543/db').ssl);
// 文案不再写 Prisma 直连串；self-signed 归 ssl 类
assert(!s.includes('Prisma DATABASE_URL') && !s.includes('Prisma 直连串'), 'stale Prisma wording');
assert(s.includes('self-signed'), 'dbErrKind must classify self-signed as ssl');
assert(s.includes("'aiven'"), 'DB_HOST_KIND aiven');
console.log('MOVIE_SITE_SSL_TEST_PASS');
