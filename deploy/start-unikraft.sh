#!/bin/bash
# tg-file-share-prisma Unikraft 启动脚本（官方 Ubuntu 镜像）
# 配置不用填环境变量：部署后打开 https://<实例域名>/setup
# 填 Prisma DATABASE_URL + 机器人 BOT_TOKEN，存持久卷 /data，自动建表+绑 webhook。
set -x
DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR" /tmp/app
if [ ! -x "$DATA_DIR/node/bin/node" ]; then
  cd /tmp && curl -fsSL https://nodejs.org/dist/v20.19.5/node-v20.19.5-linux-x64.tar.gz -o node.tar.gz \
    && tar -xzf node.tar.gz && rm -rf "$DATA_DIR/node" && mv node-v20.19.5-linux-x64 "$DATA_DIR/node"
fi
export PATH="$DATA_DIR/node/bin:$PATH"
# 离线下载引擎后台安装，不挡面板启动：aria2(磁力/种子/直链) + njMule 静态包(电驴)
(
  sleep 180 # 等面板先起来，apt 和 npm 同时跑会 OOM（1GB 内存实测 kernel panic）
  if ! command -v aria2c >/dev/null 2>&1; then
    (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends aria2) \
      || echo "警告: aria2 安装失败，磁力/种子/直链离线不可用，网页上传不受影响"
  fi
  if [ ! -x "$DATA_DIR/njmule/njmule" ]; then
    mkdir -p "$DATA_DIR/njmule" && cd /tmp \
      && curl -fsSL https://github.com/njMule/njMule/releases/download/v0.9.0/njmule-0.9.0-linux-x64-static.tar.xz -o njmule.tar.xz \
      && python3 -c "import tarfile; tarfile.open('/tmp/njmule.tar.xz').extractall('$DATA_DIR/njmule', filter='data')" \
      && mv "$DATA_DIR/njmule/njmule-0.9.0-linux-x64-static/njmule" "$DATA_DIR/njmule/njmule" \
      && chmod +x "$DATA_DIR/njmule/njmule" \
      || echo "警告: njMule 下载失败，电驴离线不可用，网页上传不受影响"
  fi
  echo "离线引擎安装完成: aria2=$(command -v aria2c || echo 无) njmule=$(ls $DATA_DIR/njmule/njmule 2>/dev/null || echo 无)"
) &
cd /tmp && curl -fsSL https://codeload.github.com/oeeesap/tg-file-share-prisma/tar.gz/refs/heads/main -o app.tgz \
  && tar -xzf app.tgz && rm -rf /tmp/app && mv tg-file-share-prisma-main /tmp/app
cd /tmp/app
npm install --omit=dev --ignore-scripts
npm install prisma@^6 --no-save --ignore-scripts
npx prisma generate
export DATA_DIR PORT="${PORT:-3000}" RESTART_ON_SETUP=1
while true; do
  # 从 /setup 保存的配置里读 DATABASE_URL（环境变量优先）
  if [ -z "$DATABASE_URL" ] && [ -f "$DATA_DIR/tg-file-share-config.json" ]; then
    DATABASE_URL=$(node -e "try{console.log(require('$DATA_DIR/tg-file-share-config.json').databaseUrl||'')}catch{console.log('')}")
    export DATABASE_URL
  fi
  if [ -n "$DATABASE_URL" ]; then
    npx prisma db push --skip-generate || echo "警告: prisma db push 失败，检查 DATABASE_URL"
  else
    echo "未配置 DATABASE_URL：打开 /setup 填 Prisma 连接串"
  fi
  node src/server.js
  code=$?
  if [ "$code" = "42" ]; then echo "配置已更新，重启生效"; continue; fi
  exit $code
done
