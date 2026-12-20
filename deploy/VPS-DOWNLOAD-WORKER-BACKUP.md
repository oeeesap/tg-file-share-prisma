# 美国 VPS 下载线 — 备份清单与恢复手册

> 2026-12-20 建。VPS 不稳时的快速恢复准备。**本文不含任何密码/token/连接串的值**，只记变量名和步骤。

## 这条线是什么
- 美国 VPS（现 18.191.144.218，root），第三条下载线，`WORKER_ID=vps-us`，同时下载 2 条
- 代码 `/opt/download-worker/app`（GitHub `oeeesap/tg-file-share-prisma` main），systemd 服务 `download-worker`，端口 80
- 根路径伪装「山茶手记」小站；只跑下载 worker，不绑机器人 webhook（华盛顿主控绑）、不转码、不发完成通知
- **Komari 探针与本服务无关，恢复时不要动它**
- 数据不在 VPS 本机：分片在电报双频道、账本在云 Postgres，VPS 只是工人，挂了不丢已下内容，排队任务会被其他线接管/恢复后继续

## 需要备份什么（清单）
| 项 | 在哪 | 备份方式 |
|---|---|---|
| 环境变量（密钥类） | `/opt/download-worker/worker.env`（600） | 值只存在 VPS 本机 + 管理员手里；恢复时隐藏输入重填，**永不进仓库/聊天/记事本** |
| systemd unit | `/etc/systemd/system/download-worker.service` | 恢复脚本自动重写（含 `Restart=always`/`RestartSec=5`/开机自启） |
| 代码版本 | GitHub main | 恢复脚本 clone/pull 最新；记下当时 commit 短哈希便于对齐三线 |
| 数据目录 | `/opt/download-worker/data`（yt-dlp/njmule/ffmpeg 缓存、流量计数、配置 json） | 可再生为主；流量计数清零可接受时不用备，要保计数就整目录打包带走 |
| 监控 | PyMonitor「美国VPS第三线」`http://<ip>.sslip.io/ping`（裸 IP 会被 Workers 探 403） | 换 IP 后改监控地址（PyMonitor 无编辑：加新删旧） |
| 线路配置 | 源站/影视站 custom lines 里的 VPS 线地址 | 换 IP 后在 /setup 或线路配置里更新，地址不进公开仓 |

### env 变量名清单（只有名字，没有值）
必填：`DATABASE_URL`（账本连接串）、`ADMIN_PASSWORD`
常用：`WORKER_MODE=1`、`WORKER_ID=vps-us`、`PORT=80`、`DATA_DIR=/opt/download-worker/data`、`RESTART_ON_SETUP=1`、`LINK_HOST`
按需：`LINE_PROXY_SECRET`、`BOT_TOKEN`（worker 一般不填）、`TG_STORAGE_CHAT_ID`、`TG_BACKUP_CHAT_ID`、`TG_ADDRESS_CHAT_ID`、`MAX_UPLOAD_MB`、`STREAM_THRESHOLD_MB`、`TRAFFIC_LINE_DAILY_GB`、`TRAFFIC_LINE_MONTHLY_GB`
不要设：`TRANSCODE_ENABLED=1`（转码暂停中，用户决定恢复前不设）、`STANDBY`（那是源站备用机用的）

## 恢复步骤（新机器，约几分钟）
1. 新 VPS 装好系统（Debian/Ubuntu，root 登录），确认 80 端口可用
2. 拉恢复脚本并执行（脚本在仓库 `deploy/` 下）：
   `git clone --depth 1 https://github.com/oeeesap/tg-file-share-prisma.git /tmp/tg && bash /tmp/tg/deploy/vps-download-worker-restore.sh`
   脚本会：装依赖（Node>=20/git/aria2/ffmpeg/python3）→ clone 代码到 `/opt/download-worker/app` → 隐藏输入密钥写 `worker.env`（600）→ 写 systemd unit（自动重启+开机自启）→ 启动并 curl 本机 `/ping`、`/health` 验证
3. 若连接串当时没填：打开 `http://<新IP>/setup` 补填（**连接串和管理密码必须同一次保存一起填**，否则不保存）
4. 验证：`systemctl status download-worker` 为 active；源站 health 里三线 active 恢复、downloading 回到 5
5. 换 IP 的善后：PyMonitor 监控改新地址（`<新IP>.sslip.io/ping`）；源站/影视站线路配置里的 VPS 地址更新；记事本更新 IP

## 日常自愈（已内置）
- systemd `Restart=always` + `RestartSec=5`：进程崩了 5 秒自动拉起；开机自启
- 任务租约过期后其他线接管，VPS 恢复后自动重新领任务，断点/已转存分片保留
- 掉线排查顺序：`systemctl status download-worker --no-pager` → `journalctl -u download-worker -n 50 --no-pager` → `df -h` → `free -m`
