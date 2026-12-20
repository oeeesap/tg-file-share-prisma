#!/usr/bin/env bash
# 新加坡下载线恢复后验证（只读，不改任何配置、不打印密钥）
# 用法：bash singapore-download-worker-verify.sh https://<实例域名>
set -u
BASE="${1:-${SIN_WORKER_URL:-}}"
[ -n "$BASE" ] || { echo "用法: bash $0 https://<实例域名>（或设 SIN_WORKER_URL）"; exit 2; }
BASE="${BASE%/}"
echo "== /ping =="
curl -s -o /dev/null -w 'ping %{http_code} %{time_total}s\n' --max-time 15 "$BASE/ping" || echo "ping 失败"
echo "== /health =="
curl -s --max-time 15 "$BASE/health" -o /tmp/sin-health.json -w 'health %{http_code} %{time_total}s\n' || { echo "health 失败"; exit 1; }
python3 - <<'PY'
import json
try:
    d = json.load(open('/tmp/sin-health.json'))
except Exception as e:
    print('health 不是 JSON:', e); raise SystemExit(1)
o = d.get('offline', {})
print('ok', d.get('ok'), 'workerId', d.get('workerId'), 'workerMode', d.get('workerMode'))
print('tasks', o.get('tasks'), 'active', o.get('active'))
ok = d.get('ok') and d.get('workerId') == 'sin' and d.get('workerMode')
print('✅ 新加坡线身份正确' if ok else '⚠️ 身份不对，检查 WORKER_MODE=download-worker / WORKER_ID=sin')
PY
echo "后续：看源站 health 三线 active、downloading 是否回 5；PyMonitor「新加坡电驴线」是否在线。"
