# 新加坡下载线 — 备份清单与恢复手册

> 2026-12-20 建，参照 VPS 备份（`VPS-DOWNLOAD-WORKER-BACKUP.md`）。
> **本文不含任何密码/token/连接串的值**，只记变量名和步骤。
> 账号全称与实例地址记在记事本（`记事本-账号与部署.md`），不进公开仓。

## 这条线是什么
- Unikraft 新加坡（sin 区）第二条下载线，账号为 Unikraft ④（66666cnn 开头，安全连接 `custom.unikraft4`）
- 实例名 `tg-download-worker`，uuid `7fbdf46b-a555-4636-8e84-2e9f380039ac`，规格 1GB 内存 / 1GB 持久卷
- `WORKER_MODE=download-worker`、`WORKER_ID=sin`，同时下载 2 条（cap2；三线合计华盛顿1+新加坡2+VPS2=5）
- 根路径伪装「山茶手记」小站；只跑下载 worker，不绑机器人 webhook（华盛顿主控绑）、不转码、不发完成通知（华盛顿统一发，防双发）
- 电驴优先自动分到这条线；首页「下载机器」可选自动/华盛顿/新加坡/美国VPS；闲置线自动捡活、同地址跨线去重
- 对外 https 443，程序端口 `PORT`（默认 3000）；只对外 `/ping`、`/health`、`/setup`（可重入）和伪装根路径
- **数据不在本机**：分片在电报双频道、账本在云 Postgres，这条线只是工人，挂了不丢已下内容，任务租约过期后其他线接管、恢复后断点继续
- PyMonitor 监控：分组「外部线路」、名称「新加坡电驴线」、URL 为实例地址加 `/ping`

## 需要备份什么（清单）
| 项 | 在哪 | 备份方式 |
|---|---|---|
| 账号 | Unikraft ④（66666cnn 开头） | 记事本登记；token 在安全连接 `custom.unikraft4`，**永不进仓库/聊天/记事本** |
| 实例规格 | sin 区、1GB 内存、1GB 卷、实例名 `tg-download-worker` | 本文 + 记事本；重建照此规格 |
| 环境变量（密钥类） | 实例 env / 卷上 `/data` 配置 json | 值只存在实例与管理员手里；恢复时在 /setup 或 env 重填，**永不进仓库** |
| 启动方式 | 官方 Ubuntu 镜像 + 仓库 `deploy/start-unikraft.sh` | 脚本在 GitHub，恢复时引用；启动自动拉 GitHub main 最新代码 |
| 代码版本 | GitHub `oeeesap/tg-file-share-prisma` main | 恢复自动拉最新；记下当时 commit 短哈希便于对齐三线 |
| 持久卷 `/data` | 配置 json、流量计数、引擎缓存、下载残留 | 配置可重填、缓存可再生；流量计数要保就先打包卷数据（所有数据不能随便清除） |
| 监控 | PyMonitor「新加坡电驴线」`/ping` | 换地址后改监控（PyMonitor 无编辑：加新删旧，名称带邮箱头） |
| 线路配置 | 源站/影视站 custom lines 里的新加坡线地址 | 换地址后在 /setup 或线路配置更新，地址不进公开仓 |

### env 变量名清单（只有名字，没有值）
必填：`WORKER_MODE=download-worker`、`WORKER_ID=sin`、`DATABASE_URL`（账本连接串）、`ADMIN_PASSWORD`
常用：`PORT`（默认 3000）、`DATA_DIR=/data`、`RESTART_ON_SETUP=1`、`LINK_HOST`
按需：`LINE_PROXY_SECRET`、`TG_STORAGE_CHAT_ID`、`TG_BACKUP_CHAT_ID`、`TG_ADDRESS_CHAT_ID`、`MAX_UPLOAD_MB`、`STREAM_THRESHOLD_MB`、`TRAFFIC_LINE_DAILY_GB`、`TRAFFIC_LINE_MONTHLY_GB`
一般不填：`BOT_TOKEN` / `BOT_TOKEN_2`（worker 不绑 webhook，完成通知华盛顿统一发）
不要设：`TRANSCODE_ENABLED=1`（转码暂停中，用户决定恢复前不设）、`STANDBY`（那是源站备用机用的）

## 恢复步骤

### A. 同账号重建（实例挂了/被删，账号还在）
1. 用 Unikraft ④ 账号（先确认账号，别串号）在 **sin 区**新建实例：名 `tg-download-worker`，1GB 内存，挂 1GB 持久卷到 `/data`
2. 镜像用官方 Ubuntu，启动命令指向仓库 `deploy/start-unikraft.sh`（启动会自动拉 GitHub main 代码、装 Node 运行时到 /tmp）
3. 设 env：`WORKER_MODE=download-worker`、`WORKER_ID=sin`（其余按上面变量名清单，密钥值从安全保存取）
4. 打开 `https://<新实例域名>/setup` 填账本连接串（**连接串和管理密码必须同一次保存一起填**，否则不保存；生产格不要填 Aiven 影子串，会被拒绝）
5. 验证：`bash deploy/singapore-download-worker-verify.sh https://<新实例域名>`，或手动看 `/ping` 通、`/health` 里 `workerId=sin`、`workerMode=true`、active 恢复 2
6. 确认领任务：源站 health 三线 active 恢复、downloading 回到 5；扔一个测试地址看新加坡线领到（电驴优先）
7. 善后：PyMonitor「新加坡电驴线」监控改新地址（加新删旧，名称带邮箱头）；源站/影视站线路配置更新新地址；记事本更新地址与 uuid

### B. 换账号重建（原账号没了）
1. 新 Unikraft 账号先登记记事本、建安全连接，登录前先确认用哪个账号
2. 其余同 A 的 1–7 步；区域仍选 sin（新加坡出口对 YouTube 解析、电驴找源有实际价值，不要随便换区）
3. 旧账号的监控、线路配置按新地址更新，旧实例确认无用后再处理，不擅自删数据

### C. 只是进程/实例卡住（最常见）
- 先看 `/ping`、`/health` 是否超时；Unikraft 多区网络抖动时实例本身没事，不要反复重启
- 确认卡死再重启实例：重启后自动拉最新代码、按已存偏移断点续传、重启前下载中的任务优先恢复原线
- 重启后用验证脚本确认 active=2、downloading 回 5

## 日常自愈（已内置）
- 启动脚本内 node 崩溃原地 5 秒重启，不退出实例（避免重装吃光 1GB 内存循环）
- 任务租约过期后其他线接管，本线恢复后自动重新领任务，已转存分片保留
- 主控低频规则同样适用：这条线后台轮询已降频，播放/下载优先，转码保持暂停
