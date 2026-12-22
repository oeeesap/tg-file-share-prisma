#!/usr/bin/env bash
# 美国 VPS 下载线恢复脚本（VPS 挂了在新机器快速恢复；也可原地修复）
# 用法（root）：
#   bash vps-download-worker-restore.sh
# 密钥/连接串：只从已有 worker.env、环境变量或交互隐藏输入读取，
# 绝不写进脚本/仓库/日志。Komari 等其他服务不动。转码保持暂停（不设 TRANSCODE_ENABLED=1）。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "请用 root 执行"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
APP_DIR="${APP_DIR:-/opt/download-worker/app}"
ENV_FILE="${ENV_FILE:-/opt/download-worker/worker.env}"
DATA_DIR_VAL="${DATA_DIR:-/opt/download-worker/data}"
REPO_URL="${REPO_URL:-https://github.com/oeeesap/tg-file-share-prisma.git}"

# 1) 依赖：Node>=20 / git / aria2 / ffmpeg / python3（yt-dlp、njmule 由程序自动下载到 DATA_DIR）
need=()
command -v git >/dev/null 2>&1 || need+=(git)
command -v aria2c >/dev/null 2>&1 || need+=(aria2)
command -v ffmpeg >/dev/null 2>&1 || need+=(ffmpeg)
command -v python3 >/dev/null 2>&1 || need+=(python3)
command -v curl >/dev/null 2>&1 || need+=(curl ca-certificates)
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 20 ]; then
  need+=(nodejs npm)
fi
if [ "${#need[@]}" -gt 0 ]; then
  apt-get update -qq
  apt-get install -y -qq "${need[@]}" >/dev/null
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "⚠️ 系统 Node 版本 $NODE_MAJOR < 20，请先装 Node 20+（如 NodeSource 官方源）再重跑本脚本"
  exit 1
fi

# 2) 代码：已有则 git pull（保留本地），没有则 clone
install -d -m 755 "$(dirname "$APP_DIR")" "$DATA_DIR_VAL"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only
else
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"
npm install --omit=dev --no-audit --no-fund >/dev/null
npx --yes prisma generate >/dev/null 2>&1 || true
echo "代码版本：$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"

# 3) 环境文件：已存在不覆盖；缺失时隐藏输入密钥（只填变量名清单见 VPS-DOWNLOAD-WORKER-BACKUP.md）
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  : > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  ask_secret() { # $1=变量名 $2=说明 $3=必填(1/0)
    local val="${!1:-}"
    if [ -z "$val" ]; then
      read -r -s -p "$2（隐藏输入${3:+，必填}，回车跳过）: " val; echo
    fi
    if [ -n "$val" ]; then printf '%s=%s\n' "$1" "$val" >> "$ENV_FILE"; unset val;
    elif [ "${3:-0}" = 1 ]; then echo "⚠️ $1 未填，服务起来后请在 /setup 补填（连接串+管理密码同填）"; fi
  }
  ask_secret DATABASE_URL "账本连接串 DATABASE_URL" 1
  ask_secret ADMIN_PASSWORD "管理密码 ADMIN_PASSWORD" 1
  ask_secret LINE_PROXY_SECRET "线路密钥 LINE_PROXY_SECRET" 0
  ask_secret BOT_TOKEN "机器人 token BOT_TOKEN（worker 一般可不填）" 0
  {
    echo "WORKER_MODE=download-worker"
    echo "ALLOW_AIVEN_PRODUCTION=1"
    echo "WORKER_ID=${WORKER_ID:-vps-us}"
    echo "PORT=${PORT:-80}"
    echo "DATA_DIR=$DATA_DIR_VAL"
    echo "RESTART_ON_SETUP=1"
    echo "LINK_HOST=${LINK_HOST:-https://yss.xccde.nyc.mn}"
  } >> "$ENV_FILE"
  echo "已写 $ENV_FILE（600 权限，含密钥勿外传/勿进仓库）"
else
  echo "保留已有 $ENV_FILE（不覆盖）"
fi

# 4) systemd unit：自动重启 + 开机自启（现有 unit 无自动重启也由此补上）
cat > /etc/systemd/system/download-worker.service <<EOF
[Unit]
Description=tg-file-share download worker (US VPS line)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) src/server.js
Restart=always
RestartSec=5
StartLimitIntervalSec=300
StartLimitBurst=20
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable download-worker >/dev/null
systemctl restart download-worker

# 5) 健康检查（本机 /ping + /health，不打印密钥）
PORT_VAL="$(grep -E '^PORT=' "$ENV_FILE" | tail -1 | cut -d= -f2)"; PORT_VAL="${PORT_VAL:-80}"
for i in $(seq 1 30); do
  if curl -fsS --max-time 5 "http://127.0.0.1:${PORT_VAL}/ping" >/dev/null 2>&1; then
    echo "✅ download-worker 已起来：/ping 通（端口 $PORT_VAL），systemctl status download-worker 可看状态"
    curl -fsS --max-time 10 "http://127.0.0.1:${PORT_VAL}/health" 2>/dev/null | head -c 400; echo
    echo "后续：确认 PyMonitor「美国VPS第三线」监控在线；若换了新 IP，更新监控地址（用 <ip>.sslip.io/ping 形式）和线路配置。"
    exit 0
  fi
  sleep 2
done
echo "⚠️ 60 秒内 /ping 未通，看日志：journalctl -u download-worker -n 50 --no-pager"
exit 1
