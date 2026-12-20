# IDX 下载线 — 备份清单与恢复手册

> 2026-12-20 建，参照新加坡/VPS/华盛顿备份手册。
> **本文不含任何密码/token/连接串的值，也不含完整预览地址**，只记变量名和步骤。
> 账号全称与预览地址记在记事本（`记事本-账号与部署.md`），不进公开仓。

## 这条线是什么
- Firebase Studio（IDX）第四条下载线，试用定位（可丢弃工人），账号为 xielin1919 开头的小号
- 工作区名 `mg`（该账号现有 Node 工作区；新建工作区已被 Firebase Studio 禁用，只能用现有工作区）
- `WORKER_MODE=download-worker`、`WORKER_ID=idx`，同时下载 3 条（cap3，2026-12-20晚用户批准2→3；五线合计华盛顿1+新加坡2+美国VPS2+IDX3+idx路线-tw3=11）
- 配置高、带宽大，实测下载明显快于其他线；稳定后可考虑 cap 提到 3–4（改代码 `WORKER_CAPS.idx` + IDX 工作区 `git pull` 重启预览）
- 跑下载 worker + 转码（2026-12-20 用户批准转码搬 IDX 慢慢转：脚本设 TRANSCODE_WORKER=idx，单任务、下载满暂停 ffmpeg 让路、每 5 分钟扫账本入队；华盛顿保持暂停），不绑机器人 webhook（华盛顿主控绑）、不发完成通知（华盛顿统一发，防双发）
- **数据不在本机**：分片在电报双频道、账本在云 Postgres，这条线只是工人，挂了不丢已下内容，任务租约过期后其他线接管、恢复后断点继续
- **掉线保活由用户自己安排**（与原有保活同一套），Muse 不负责唤醒/保活这条线

## 端口红线（最重要）
- 工作区 **8080 被原有 xray 进程占用**（`.idx/dev.nix` 的 onStart 启动，属原有保活/代理）
- **绝不能停 xray、不能改 onStart、不能影响原有保活**
- 下载线固定用 **8081**：`PORT=8081 bash deploy/idx-download-worker.sh`
- 两个端口各干各的，互不影响；重启下载线只重启 8081 的 node 进程（脚本循环会自动拉起）

## 需要备份什么（清单）
| 项 | 在哪 | 备份方式 |
|---|---|---|
| 账号 | xielin1919 开头小号 | 记事本登记全称；登录前先确认账号，别串号；密码走安全卡/已保存登录，**永不进仓库/聊天/记事本** |
| 工作区 | `mg`（Node 工作区） | 本文 + 记事本；换账号时在新账号现有工作区重建（新建已被禁用） |
| `.idx/dev.nix` 改动 | 工作区内 | 见下节：packages 加 `pkgs.aria2`（建议再加 `pkgs.ffmpeg` 供转码，缺了程序会下载静态包兜底）、previews 加 web 预览指向 8081；改前备份原文件（如 `/tmp/dev.nix.bak`），**保留原有包和 onStart/xray 配置不动** |
| 代码 | GitHub `oeeesap/tg-file-share-prisma` main | 工作区内 `git clone` / `git pull` 拉取；记下当时 commit 短哈希便于对齐四线 |
| 启动脚本 | 仓库 `deploy/idx-download-worker.sh` | 在 GitHub，恢复时直接用；密钥不进脚本 |
| 配置（密钥类） | 工作区 `.idx-worker-data/` | 值只存在工作区与管理员手里；恢复时在 /setup 重填，**永不进仓库** |
| 监控 | PyMonitor「xielin1919-IDX下载线」 | 分组「外部线路」，监控预览 `/ping`，有效状态码 **200-399**（见下节）；换预览地址后改监控（PyMonitor 无编辑：加新删旧，名称带邮箱头） |

### dev.nix 改动要点（只加两处，其余不动）
1. `packages` 里加 `pkgs.aria2`（保留原有包）。重建环境后确认 `which aria2c` 有输出（实测 aria2 1.37.0）；装不上时磁力走 WebTorrent 兜底，需实测
2. `idx.previews.previews` 加 web 预览：
   - command：`cd tg-file-share-prisma && PORT=8081 bash deploy/idx-download-worker.sh`
   - env：`PORT=8081`
   - **不要动 onStart（xray 保活）和原有 previews/包**
3. 改完重建环境，预览自动启动；日志应见 `Server started at port 8081`；`ss` 确认 8080 仍为 xray、8081 为 node

### env 变量名清单（只有名字，没有值）
脚本已设：`WORKER_MODE=download-worker`、`WORKER_ID=idx`、`PORT=8081`、`DATA_DIR=<工作区>/.idx-worker-data`、`RESTART_ON_SETUP=1`
/setup 填：生产账本连接串、`ADMIN_PASSWORD`（管理密码）
一般不填：`BOT_TOKEN` / `BOT_TOKEN_2`（worker 不绑 webhook，完成通知华盛顿统一发）
转码：脚本已设 `TRANSCODE_WORKER=idx`（只 IDX 转）；不要在华盛顿设 `TRANSCODE_ENABLED=1`（主控保持暂停）、`STANDBY`（那是源站备用机用的）

## 监控状态码（200-399，不要改成仅 302）
- 预览地址需带对应账号的 `authuser` 参数，未登录访问会 302 跳 Google 登录
- PyMonitor 检测器会跟随重定向、以最终状态码判定（实测显示 HTTP 200 在线），所以有效状态码保持 **200-399**
- 改成仅 302 会误报离线；真掉线时返回 401/404/5xx 或超时，200-399 已能判离线
- 注意这是粗监控：只能证明工作站网关有响应，不能百分百证明 worker 活着；判离线时先看源站 health 的 downloading 是否掉到 5，再决定是否处理
- 预览地址可能随工作区重启变化，以实际为准，变了就更新监控和记事本

## 恢复步骤

### A. 同账号同工作区恢复（进程挂了/工作区重启/代码更新）
1. 登录 xielin1919 小号（先确认账号，别串号；不要反复重试登录，防 Google 风控），打开工作区 `mg`
2. 终端进仓库：`cd ~/mg/tg-file-share-prisma && git pull`（首次没有仓库则 `git clone https://github.com/oeeesap/tg-file-share-prisma.git` 后进入）
3. 确认 `.idx/dev.nix` 两处改动还在（aria2 包 + 8081 previews）；不在就按上节补，**不动 onStart/xray**
4. 启动/重启预览（8081）；只重启 8081 的 node，**不要碰 8080 xray**
5. 若配置丢失，打开预览 `/setup`（带对应 `authuser` 参数）填生产连接串 + 管理密码，**两个字段同一次保存一起填**，否则不保存；生产格不要填 Aiven 影子串，会被拒绝。手机浏览器账号对不上会 401，可在已登录该小号的浏览器里接管填写
6. 验证：预览 `/health` 里 `workerId=idx`、`workerMode=true`、`cap=2`、active 恢复 2、prisma 通；源站 health 总 downloading 回到 **7**
7. 善后：预览地址变了就更新 PyMonitor「xielin1919-IDX下载线」监控（加新删旧，名称带邮箱头）和记事本

### B. 换账号重建（原小号没了/工作区没了）
1. 新账号先登记记事本，登录前先确认用哪个账号；新建工作区已被禁用，用该账号现有 Node 工作区
2. 其余同 A 的 2–7 步；注意新工作区若已有 8080 占用（保活/代理），下载线仍用 8081，不要停原有进程；若 8080 空闲也建议保持 8081，与本文和监控一致
3. 监控名称换新账号邮箱头（如 `<新邮箱头>-IDX下载线`），旧监控确认无用后再删；记事本更新账号/工作区/预览地址
4. cap 仍由代码 `WORKER_CAPS.idx` 决定（当前 2），换账号不用改代码

### C. 只是掉线/工作区睡了（最常见）
- 保活由用户自己安排，Muse 不唤醒、不重启保活进程
- 先看 PyMonitor 监控和源站 health downloading：掉到 5 说明 IDX 线不在领任务，其他三线照常下，不丢数据
- 工作区恢复后按 A 的 4–6 步确认 active 回 2、downloading 回 7；任务租约过期期间被其他线接管的不会重复下（同地址跨线去重）

## 日常自愈（已内置）
- 启动脚本内 node 崩溃原地 5 秒重启；/setup 保存后退出码 42 自动重启生效
- 任务租约过期后其他线接管，本线恢复后自动重新领任务，已转存分片保留、断点续传
- 主控低频规则同样适用：后台轮询已降频，播放/下载优先，转码在 IDX 慢慢转、下载满自动暂停让路
- 所有数据不能随便清除：`.idx-worker-data/` 里的配置和计数不要随手删，清理先经用户同意

## 台湾 IDX 第五下载线「idx路线-tw」（2026-12-20 新增，2026-12-20 晚已上线验证）

### 身份与定位
- 账号：xielin5533 开头账号（全称只记记事本，不进公开仓）；登录前先确认账号，**不能进错**
- 工作区：`tw`（出口区域台湾 TW，已实测确认）；**播放线路在另一个 `us` 工作区，不要进 us、不要动 us**
- `WORKER_ID=idx-tw`、**cap3**（用户批准同时开 3 任务），五线合计华盛顿1+新加坡2+美国VPS2+IDX(1919)2+台湾3=**10**
- 面板标签「idx路线-tw」+台湾国旗图片徽章，selector 可手动选；自动分流按心跳/负载参与，掉线后任务租约过期由其他线接管，恢复后断点继续，不丢已转存分片
- 启动：`WORKER_ID=idx-tw PORT=8081 bash deploy/idx-download-worker.sh`；数据目录默认 `.idx-tw-worker-data/`（配置/计数在此，**不要随手删**）
- **转码不启用**：脚本仅 `WORKER_ID=idx`（1919 线）设 `TRANSCODE_WORKER=idx`，idx-tw 明确 unset，转码只在 1919 慢慢转
- 不绑机器人 webhook、不发完成通知（华盛顿主控统一发）；掉线保活用户自己安排，Muse 不唤醒

### 端口红线（tw 工作区）
- **8080 = 原有 xray 保活/代理**（`.idx/dev.nix` 的 `workspace.onStart` 拉起，含 idx-keepalive 与 xray 两项）
- **绝不能停 8080、不能改 onStart、不能删保活**；其他项目文件也不删
- 下载线固定 **8081**；重启只重启 8081 预览/node，脚本循环自动拉起；`ss` 核对 8080 仍为原 xray、8081 为 node

### dev.nix 改动（只加两处，其余不动）
1. `packages` 加 `pkgs.aria2`、`pkgs.ffmpeg`（保留原有包/注释）
2. `idx.previews` 加 web 预览：
   - command：`bash -lc "cd tg-file-share-prisma && WORKER_ID=idx-tw PORT=8081 bash deploy/idx-download-worker.sh"`
   - manager：`web`；env：`WORKER_ID=idx-tw`、`PORT=8081`
   - **保留 `workspace.onStart`（idx-keepalive + xray）原样不动**
3. 改完重建环境（Rebuild Environment），确认 aria2c 可用、8081 node 监听、8080 原进程未停

### 磁盘满处理（2026-12-20 实测）
- tw 工作区曾 `/home` 100% 满导致 clone 失败：大头为 `~/.local/share/docker` 约 9G 缓存、安卓模拟器约 5.2G
- 用户批准后**只删 `~/.local/share/docker`** 释放约 9G；**模拟器保留、tw 其他项目保留、保活保留**
- 恢复时再遇磁盘满：先查占用大头，清理前经用户确认，只删明确缓存，不碰保活/其他项目/`.idx-tw-worker-data/`

### /setup 配置（同填）
- 预览 `/setup`（带对应账号 `authuser` 参数；完整预览地址只记记事本，不进公开仓）
- **生产账本连接串 + 管理密码同一次保存一起填**，只填一个不保存；生产格不要填 Aiven 影子串
- 手机浏览器账号对不上会 401/一串英文：接管已登录该账号的浏览器填写（用户偏好）
- 连接串/密码值永不进仓库、聊天、记事本

### 监控（Workers 版）
- PyMonitor **Workers 版**（默认监控都加 Workers 版，不加 Deplexo 原版）「外部线路」组
- 名称：`xielin5533-idx路线-tw`（带邮箱头）；地址为预览 `/ping`（带 authuser，完整地址记记事本）
- 有效状态码 **200-399**（检测器跟随重定向以最终码判定，不要改仅 302）；401/404/5xx/超时判真掉线
- 已验证在线 HTTP 200；预览地址变了就加新删旧（PyMonitor 无编辑入口），名称仍带邮箱头

### 恢复路径
1. **进程挂/代码更新**：登录 xielin5533 账号 → 只进 `tw` 工作区（勿进 us）→ `cd ~/tw/tg-file-share-prisma && git pull` → 只重启 8081 预览 → 验证 `/health`：`workerId=idx-tw`、`cap=3`、active 领满 3、`transcode.paused=true`；源站 totalCap=11；`ss` 确认 8080 xray 原进程仍在
2. **配置丢失**：打开预览 `/setup` 重填生产连接串+管理密码同填保存，重启 8081 后按上验证
3. **dev.nix 改动丢失**：按上节补 aria2/ffmpeg + 8081 previews，**不动 onStart**，重建环境后验证
4. **磁盘满**：按上节查占用、经用户确认只删缓存（如 docker 缓存），保活/模拟器/其他项目不动
5. **工作区睡了/掉线**：保活用户安排；先看 Workers 监控与源站 downloading，其他四线照常下；恢复后按 1 验证 active 回 3
6. **换账号重建**：新账号先登记记事本，新建工作区已被禁用、用现有工作区；其余同 1–3，监控名称换新邮箱头，记事本更新账号/工作区/预览地址；cap 由代码 `WORKER_CAPS['idx-tw']=3` 决定，换账号不改代码
