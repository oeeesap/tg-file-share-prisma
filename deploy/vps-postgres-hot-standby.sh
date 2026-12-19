#!/usr/bin/env bash
# 美国 VPS PostgreSQL 热备（影子/应急，不切生产、不动 download-worker/Komari）
# 用法（用户在 VPS 终端一条命令）：
#   cd /opt/download-worker/app && git pull && bash deploy/vps-postgres-hot-standby.sh
# 脚本会隐藏输入 Aiven Service URI（不回显、不写日志），本机建库恢复快照，
# 只监听 127.0.0.1，每日 pg_dump 到 /var/backups/tg-ledger（保留14份）。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "请用 root 执行"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
if ! command -v psql >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq postgresql postgresql-client >/dev/null
fi
systemctl enable --now postgresql >/dev/null
install -d -m 700 /var/backups/tg-ledger /root/.tg-ledger
if [ ! -f /root/.tg-ledger/hot-standby.env ]; then
  PW="$(openssl rand -hex 24)"
  umask 077; printf 'TG_LEDGER_DB=tg_ledger\nTG_LEDGER_USER=tg_ledger\nTG_LEDGER_PASSWORD=%s\n' "$PW" > /root/.tg-ledger/hot-standby.env
fi
# shellcheck disable=SC1091
. /root/.tg-ledger/hot-standby.env
su postgres -c "psql -v ON_ERROR_STOP=1 -tc \"SELECT 1 FROM pg_roles WHERE rolname='$TG_LEDGER_USER'\" | grep -q 1 || psql -v ON_ERROR_STOP=1 -c \"CREATE ROLE $TG_LEDGER_USER LOGIN PASSWORD '$TG_LEDGER_PASSWORD' CONNECTION LIMIT 3\""
su postgres -c "psql -v ON_ERROR_STOP=1 -tc \"SELECT 1 FROM pg_database WHERE datname='$TG_LEDGER_DB'\" | grep -q 1 || createdb -O $TG_LEDGER_USER $TG_LEDGER_DB"
# 只监听本机（热备不对外暴露；将来切换时再按出口 IP 收紧开放）
PGCONF="$(su postgres -c "psql -Atc 'SHOW config_file'")"
grep -q "^listen_addresses = 'localhost'" "$PGCONF" || echo "listen_addresses = 'localhost'" >> "$PGCONF"
systemctl restart postgresql
read -r -s -p "粘贴 Aiven Service URI（隐藏输入，回车确认）: " AIVEN_URI; echo
[ -n "$AIVEN_URI" ] || { echo "没输入 URI，停止（未动生产）"; exit 1; }
TMP="$(mktemp /tmp/tg-ledger-aiven.XXXXXX.dump)"; trap 'rm -f "$TMP"' EXIT
# URI 只经环境传给 pg_dump，不进命令行/日志
PGSSLMODE=require PGDATABASE="$AIVEN_URI" pg_dump --format=custom --no-owner --no-privileges -f "$TMP" >/dev/null
unset AIVEN_URI
PGPASSWORD="$TG_LEDGER_PASSWORD" pg_restore --clean --if-exists --no-owner --no-privileges \
  -h 127.0.0.1 -U "$TG_LEDGER_USER" -d "$TG_LEDGER_DB" "$TMP" >/dev/null
cat > /usr/local/bin/tg-ledger-hot-backup <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
. /root/.tg-ledger/hot-standby.env
OUT="/var/backups/tg-ledger/tg-ledger-$(date +%Y%m%d-%H%M).dump"
PGPASSWORD="$TG_LEDGER_PASSWORD" pg_dump --format=custom --no-owner -h 127.0.0.1 -U "$TG_LEDGER_USER" -d "$TG_LEDGER_DB" -f "$OUT"
ls -t /var/backups/tg-ledger/tg-ledger-*.dump | tail -n +15 | xargs -r rm -f
EOS
chmod 700 /usr/local/bin/tg-ledger-hot-backup
printf '17 4 * * * root /usr/local/bin/tg-ledger-hot-backup\n' > /etc/cron.d/tg-ledger-hot-backup
/usr/local/bin/tg-ledger-hot-backup
PGPASSWORD="$TG_LEDGER_PASSWORD" psql -h 127.0.0.1 -U "$TG_LEDGER_USER" -d "$TG_LEDGER_DB" -Atc \
  "SELECT 'FileShare='||count(*) FROM \"FileShare\" UNION ALL SELECT 'offline_tasks='||count(*) FROM offline_tasks UNION ALL SELECT 'tv_channels='||count(*) FROM tv_channels"
echo "✅ VPS 热备就绪：本机 PostgreSQL 已恢复 Aiven 快照，每日备份 /var/backups/tg-ledger，生产未切换。"
