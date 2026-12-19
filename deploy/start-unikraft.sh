#!/bin/bash
# tg-file-share-prisma Unikraft 启动脚本（官方 Ubuntu 镜像）
# 配置不用填环境变量：部署后打开 https://<实例域名>/setup
# 填 Prisma DATABASE_URL + 机器人 BOT_TOKEN，存持久卷 /data，自动建表+绑 webhook。
set -x
DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR" /tmp/app
# 先清持久卷上的引擎缓存残留（下载目录也在卷上，1GB 要留给离线文件）
rm -f "$DATA_DIR/offline/njmule.tar.xz"
rm -rf "$DATA_DIR"/njmule/njmule-*-static
# Node 运行时装到 /tmp，不占持久卷（之前占卷约 120MB，离线下载因此磁盘不足退出码 9）
if [ ! -x /tmp/node/bin/node ]; then
  cd /tmp && curl -fsSL https://nodejs.org/dist/v20.19.5/node-v20.19.5-linux-x64.tar.gz -o node.tar.gz \
    && tar -xzf node.tar.gz && rm -rf /tmp/node && mv node-v20.19.5-linux-x64 /tmp/node && rm -f node.tar.gz
fi
if [ -x /tmp/node/bin/node ] && /tmp/node/bin/node -v >/dev/null 2>&1; then
  export PATH="/tmp/node/bin:$PATH"
  rm -rf "$DATA_DIR/node" # /tmp 的能用就删卷上的旧副本，把空间还给离线下载
elif [ -x "$DATA_DIR/node/bin/node" ]; then
  export PATH="$DATA_DIR/node/bin:$PATH" # /tmp 装失败时兜底用卷上的旧副本
else
  cd /tmp && curl -fsSL https://nodejs.org/dist/v20.19.5/node-v20.19.5-linux-x64.tar.gz -o node.tar.gz \
    && tar -xzf node.tar.gz && rm -rf "$DATA_DIR/node" && mv node-v20.19.5-linux-x64 "$DATA_DIR/node" && rm -f node.tar.gz
  export PATH="$DATA_DIR/node/bin:$PATH"
fi
# 离线引擎由 node 进程延迟安装（src/offline.js），启动脚本不装，避免 apt/npm 抢内存 OOM
cd /tmp && curl -fsSL https://codeload.github.com/oeeesap/tg-file-share-prisma/tar.gz/refs/heads/main -o app.tgz \
  && tar -xzf app.tgz && rm -rf /tmp/app && mv tg-file-share-prisma-main /tmp/app
cd /tmp/app
npm install --omit=dev --ignore-scripts
npm install prisma@^6 --no-save --ignore-scripts
npx prisma generate
# /tmp 是 tmpfs 占内存：清缓存+删用不上的大文件，把内存还给下载引擎
# （2026-12-16 实测 tmp 已用约 462MB，node RSS 再涨就 OOM 约 30 分钟重启一次）
npm cache clean --force >/dev/null 2>&1; rm -rf /root/.npm /tmp/app.tgz
# Prisma 其他数据库的 wasm 引擎用不上（本项目只用 Postgres），约 43MB
rm -f /tmp/app/node_modules/@prisma/client/runtime/*cockroachdb* \
      /tmp/app/node_modules/@prisma/client/runtime/*mysql* \
      /tmp/app/node_modules/@prisma/client/runtime/*sqlite* \
      /tmp/app/node_modules/@prisma/client/runtime/*sqlserver* 2>/dev/null
find /tmp/app/node_modules -name '*.map' -delete 2>/dev/null
# Node 头文件/文档/corepack 运行时用不上
rm -rf /tmp/node/include /tmp/node/share /tmp/node/lib/node_modules/corepack 2>/dev/null
df -h /tmp /data || true
export DATA_DIR PORT="${PORT:-3000}" RESTART_ON_SETUP=1
while true; do
  # 从 /setup 保存的配置里读 DATABASE_URL（环境变量优先）
  if [ -z "$DATABASE_URL" ] && [ -f "$DATA_DIR/tg-file-share-config.json" ]; then
    DATABASE_URL=$(node -e "try{console.log(require('$DATA_DIR/tg-file-share-config.json').databaseUrl||'')}catch{console.log('')}")
    export DATABASE_URL
    case "$DATABASE_URL" in *aivencloud.com*)
      if [ "$ALLOW_AIVEN_PRODUCTION" != "1" ]; then echo "生产误填 Aiven 影子串，已忽略，等待 /setup 重填 Supabase"; unset DATABASE_URL; fi ;;
    esac
  fi
  if [ -n "$DATABASE_URL" ]; then
    npx prisma db push --skip-generate || echo "警告: prisma db push 失败，检查 DATABASE_URL"
  else
    echo "未配置 DATABASE_URL：打开 /setup 填 Prisma 连接串"
  fi
  # 限堆防 OOM 拖垮整实例；node 崩了原地重启（不退出实例，避免每次崩溃都重装 npm/apt 吃光 1GB 内存循环）
  node --max-old-space-size=256 src/server.js
  code=$?
  if [ "$code" = "42" ]; then echo "配置已更新，重启生效"; continue; fi
  echo "node 退出 code=$code，5 秒后原地重启（任务在库里，重启后走排队恢复）"
  sleep 5
done
