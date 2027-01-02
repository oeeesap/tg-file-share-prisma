#!/bin/sh
# Railway 荷兰外部播放组装线启动：只填 BOOTSTRAP_CFG 一项，
# 先签名拉 cfg 写缓存+env，再起服务。绝不 prisma db push
# （schema 子集会提示删生产表）；Prisma client 构建期已 generate。
set -u
cd "$(dirname "$0")/.." || exit 1
export DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR" 2>/dev/null || export DATA_DIR=/tmp/data
mkdir -p "$DATA_DIR" 2>/dev/null || true
node src/bootstrap-pull.js || true
[ -f "$DATA_DIR/bootstrap.env" ] && . "$DATA_DIR/bootstrap.env"
export WORKER_MODE="${WORKER_MODE:-download-worker}"
export ASSEMBLER="${ASSEMBLER:-1}"
export WORKER_ID="${WORKER_ID:-railway-nl}"
export ALLOW_AIVEN_PRODUCTION="${ALLOW_AIVEN_PRODUCTION:-1}"
export PORT="${PORT:-8080}"
unset STANDBY
exec node --max-old-space-size=384 src/server.js
