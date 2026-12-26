#!/bin/bash
# LightVela 香港下载线 vela-hk（2026-12-26 用户批准正式线，cap3 只下载）
# 机器：LightVela 云桌面 root，2核/7.4G/45G，香港腾讯出口，UDP 通，24小时不休眠
# 用法：WORKER_ID=vela-hk PORT=8081 bash deploy/vela-download-worker.sh
# 首次运行后打开 /setup，填生产连接串 + 管理密码（同一次保存一起填）。
# 密钥不写进脚本；配置存 /root/vela-data（/tmp 只有 382M tmpfs，绝不放数据）。
set -u
cd "$(dirname "$0")/.." 2>/dev/null || true
if [ ! -f src/server.js ]; then
  echo "未找到 src/server.js，请先 git clone https://github.com/oeeesap/tg-file-share-prisma.git 并在仓库根目录运行"
  exit 1
fi
command -v aria2c >/dev/null 2>&1 || echo "提示: 未检测到 aria2c，程序会尝试后台安装；装不上时磁力走 WebTorrent 兜底"
command -v ffmpeg >/dev/null 2>&1 || echo "提示: 未检测到 ffmpeg（本线不转码，不影响下载）"
if [ ! -d node_modules ]; then
  npm install --omit=dev --ignore-scripts
  npm install prisma@^6 --no-save --ignore-scripts
  npx prisma generate
fi
export WORKER_MODE=download-worker
export WORKER_ID="${WORKER_ID:-vela-hk}"
# 本线只下载不转码（转码已停，2026-12-23）
unset TRANSCODE_WORKER TRANSCODE_ENABLED
DEFAULT_DATA_DIR="/root/vela-data"
export DATA_DIR="${DATA_DIR:-$DEFAULT_DATA_DIR}"
export PORT="${PORT:-8081}"
export RESTART_ON_SETUP=1
export ALLOW_AIVEN_PRODUCTION=1
mkdir -p "$DATA_DIR"
echo "香港线 vela-hk 启动: WORKER_ID=$WORKER_ID cap=3 转码=不启用 PORT=$PORT DATA_DIR=$DATA_DIR"
echo "首次请打开 /setup 填生产连接串+管理密码（一起填）"
# 自动拉新代码（2026-12-22：idx/tw 跑了 10 小时旧代码，磁力修复推了
# GitHub 线上没生效）：每轮启动前 pull，后台每 30 分钟查远端，
# 有新提交就杀 node，循环拉取后重启（任务在账本，断点续传）。
pull_code() {
  if [ -d .git ]; then git pull --ff-only >/dev/null 2>&1 || echo "git pull 失败，继续用现有代码"; fi
}
(
  while true; do
    sleep 1800
    if [ -d .git ] && git fetch -q origin main 2>/dev/null; then
      local_head=$(git rev-parse HEAD 2>/dev/null)
      remote_head=$(git rev-parse origin/main 2>/dev/null)
      if [ -n "$remote_head" ] && [ "$local_head" != "$remote_head" ]; then
        echo "发现新代码 $remote_head，重启下载线拉取更新"
        pkill -f "node --max-old-space-size=1024 src/server.js" || true
      fi
    fi
  done
) &
while true; do
  pull_code
  node --max-old-space-size=1024 src/server.js
  code=$?
  if [ "$code" = "42" ]; then echo "配置已更新，重启生效"; continue; fi
  echo "node 退出 code=$code，5 秒后重启（任务在账本里，断点续传）"
  sleep 5
done
