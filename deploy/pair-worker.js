#!/usr/bin/env node
'use strict';
// 新下载线配对领配置（device-code 式，Node 无依赖）：
// 本机生成 8 位 code 并打印，本地签名批准后轮询领走整套 cfg 写盘。
// cfg 含连接串/token：绝不打印内容，只打印 PAIR_CODE / PAIR_OK。
// 用法：DATA_DIR=/root/vela-data node deploy/pair-worker.js
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BASE = (process.env.PAIR_BASE || 'https://yss.xccde.nyc.mn').replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || '/root/vela-data';
const TIMEOUT_MS = Number(process.env.PAIR_TIMEOUT_MS || 10 * 60 * 1000);
const INTERVAL_MS = Number(process.env.PAIR_INTERVAL_MS || 5000);
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function genCode() {
  let code = '';
  while (code.length < 8) {
    for (const b of crypto.randomBytes(16)) {
      if (b >= 252) continue; // 252=36*7，去模偏差
      code += ALPHABET[b % 36];
      if (code.length === 8) break;
    }
  }
  return code;
}

async function main() {
  const code = genCode();
  console.log('PAIR_CODE=' + code);
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + '/api/pair-claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await r.json().catch(() => null);
      if (r.ok && body && !body.pending) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const file = path.join(DATA_DIR, 'tg-file-share-config.json');
        fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
        try { fs.chmodSync(file, 0o600); } catch {}
        console.log('PAIR_OK');
        return;
      }
    } catch { /* 网络抖动继续轮询到超时 */ }
    await new Promise(rs => setTimeout(rs, INTERVAL_MS));
  }
  console.error('PAIR_TIMEOUT');
  process.exit(1);
}

main().catch(() => { console.error('PAIR_TIMEOUT'); process.exit(1); });
