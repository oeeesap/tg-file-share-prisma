#!/usr/bin/env bash
# 🎬 影视 VPS 磁力下载线（vps-film，cap3）部署脚本
# 背景：IDX 出口挡 UDP，磁力 peers 全 0；影视 VPS UDP/TCP 全通，
# 磁力/ed2k/torrent 优先分这条线，http 仍走 IDX 三线+cf-http。
# 用法（影视 VPS 上，ubuntu/sudo）：
#   curl -fsSL https://raw.githubusercontent.com/oeeesap/tg-file-share-prisma/main/deploy/vps-film-worker.sh -o /tmp/vps-film-worker.sh
#   sudo bash /tmp/vps-film-worker.sh
# 起来后打开 http://<VPS-IP>:8083/setup（或 SSH 隧道转发 8083），
# 在顶部生产账本格填 Aiven 连接串 + 管理密码（同一次保存一起填，
# 不要填影子卡）。密钥不写进脚本/仓库。
# 磁盘小（影视站同机）：边下边转存 4MB 分片，程序在空闲<180MB 时
# 自动清失败/暂停/取消残留；本脚本另装每日残留清理 timer 兜底
# （只清 3 天前未活动任务目录，绝不碰已完成/分享数据，数据在频道+账本）。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "请用 sudo/root 执行"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
APP_DIR="${APP_DIR:-/opt/vps-film-worker/app}"
ENV_FILE="${ENV_FILE:-/opt/vps-film-worker/worker.env}"
DATA_DIR_VAL="${DATA_DIR:-/opt/vps-film-worker/data}"
REPO_URL="${REPO_URL:-https://github.com/oeeesap/tg-file-share-prisma.git}"
PORT_VAL="${PORT:-8083}"

# 1) 依赖：Node>=20 / git / aria2（磁力主力）/ ffmpeg / python3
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
  apt-get clean; rm -rf /var/lib/apt/lists/*
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || { echo "⚠️ Node $NODE_MAJOR < 20，请先装 Node 20+ 再重跑"; exit 1; }

# 2) 代码：已有 git pull，没有 clone（浅克隆省磁盘）
install -d -m 755 "$(dirname "$APP_DIR")" "$DATA_DIR_VAL"
if [ -d "$APP_DIR/.git" ]; then git -C "$APP_DIR" pull --ff-only
else git clone --depth 1 "$REPO_URL" "$APP_DIR"; fi
cd "$APP_DIR"
npm install --omit=dev --no-audit --no-fund >/dev/null
npm install prisma@^6 --no-save --ignore-scripts >/dev/null 2>&1 || true
npx prisma generate >/dev/null 2>&1 || true
echo "代码版本：$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
df -h "$DATA_DIR_VAL" | tail -1

# 3) 环境文件：已存在不覆盖（连接串在 /setup 填，存 DATA_DIR 配置里）
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  cat > "$ENV_FILE" <<EOF
WORKER_MODE=download-worker
WORKER_ID=vps-film
PORT=$PORT_VAL
DATA_DIR=$DATA_DIR_VAL
RESTART_ON_SETUP=1
ALLOW_AIVEN_PRODUCTION=1
LINK_HOST=https://yss.xccde.nyc.mn
EOF
  chmod 600 "$ENV_FILE"
  echo "已写 $ENV_FILE"
else echo "保留已有 $ENV_FILE（不覆盖）"; fi

# 4) systemd 服务 + 30 分钟自动拉新代码 timer + 每日残留清理 timer
cat > /etc/systemd/system/vps-film-worker.service <<EOF
[Unit]
Description=tg-file-share vps-film magnet download worker (cap3)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) --max-old-space-size=512 src/server.js
Restart=always
RestartSec=5
StartLimitIntervalSec=300
StartLimitBurst=20
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
cat > /usr/local/bin/vps-film-worker-update.sh <<EOF
#!/bin/bash
# 有新提交才拉取重启（任务在账本，断点续传）；无新代码不动服务
cd "$APP_DIR" || exit 0
git fetch -q origin main 2>/dev/null || exit 0
[ "\$(git rev-parse HEAD)" = "\$(git rev-parse origin/main)" ] && exit 0
git pull --ff-only -q && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1
systemctl restart vps-film-worker
EOF
cat > /usr/local/bin/vps-film-worker-clean.sh <<EOF
#!/bin/bash
# 磁盘兜底：只清 3 天前未活动的任务残留目录（incoming/temp），
# 已完成文件在电报频道、账本在 Aiven，本地残留可清；不碰 data 根配置。
find "$DATA_DIR_VAL/offline/incoming" "$DATA_DIR_VAL/offline/temp" \\
  -mindepth 1 -maxdepth 1 -mtime +3 -exec rm -rf {} + 2>/dev/null || true
EOF
chmod +x /usr/local/bin/vps-film-worker-update.sh /usr/local/bin/vps-film-worker-clean.sh
for unit in update clean; do
  cat > /etc/systemd/system/vps-film-worker-$unit.service <<EOF
[Unit]
Description=vps-film-worker $unit
[Service]
Type=oneshot
ExecStart=/usr/local/bin/vps-film-worker-$unit.sh
EOF
done
cat > /etc/systemd/system/vps-film-worker-update.timer <<'EOF'
[Unit]
Description=vps-film-worker auto update check
[Timer]
OnBootSec=10min
OnUnitActiveSec=30min
[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/vps-film-worker-clean.timer <<'EOF'
[Unit]
Description=vps-film-worker residual cleanup
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable vps-film-worker vps-film-worker-update.timer vps-film-worker-clean.timer >/dev/null
systemctl restart vps-film-worker
systemctl start vps-film-worker-update.timer vps-film-worker-clean.timer

# 5) 健康检查
for i in $(seq 1 30); do
  if curl -fsS --max-time 5 "http://127.0.0.1:${PORT_VAL}/ping" >/dev/null 2>&1; then
    echo "✅ 🎬 影视VPS线已起来：http://127.0.0.1:${PORT_VAL}/ping 通"
    echo "下一步：打开 /setup（端口 $PORT_VAL），顶部生产账本格填 Aiven 连接串+管理密码一起保存；"
    echo "填好后主控 health 应见 vpsFilmLastSeenAgoS 有数，磁力自动优先分这条线。"
    echo "监控：PyMonitor 外部线路组加 <ip>.sslip.io:${PORT_VAL}/ping，名带账号头。"
    exit 0
  fi
  sleep 2
done
echo "⚠️ 60 秒内 /ping 未通，看日志：journalctl -u vps-film-worker -n 50 --no-pager"
exit 1
