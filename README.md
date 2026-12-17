# TG 文件分享（Prisma 版）

文件本体存 Telegram，分享记录存 Prisma Postgres。网页上传或给机器人发文件，都生成分享链接；下载由服务端代理，不暴露 bot token。换 bot 后，频道/群里的文件可凭原消息恢复。

## 部署

1. **建 Prisma 数据库**：打开 https://console.prisma.io ，新建项目/数据库，在 Connect / Connection Strings 里复制**直连串** `postgres://…@db.prisma.io:5432/postgres?sslmode=require` 作为 `DATABASE_URL`。不要用 `prisma+postgres://accelerate…` 开头那条（Accelerate 串，普通 PrismaClient 用不了、也不能建表）。连接串不要发到聊天或仓库。
2. **建机器人**：@BotFather 新建 bot 拿 `BOT_TOKEN`；把 bot 拉进一个频道/群当管理员，拿到该会话 chat id 作为 `TG_STORAGE_CHAT_ID`（网页上传的文件存那里；重要文件建议发频道，换 bot 才能恢复）。
3. **部署本项目**到任意能跑 Node 20 的平台（Unikraft / Render / Railway / 自己服务器），设置环境变量（见 `.env.example`）：`DATABASE_URL`、`BOT_TOKEN`、`TG_STORAGE_CHAT_ID`、`BASE_URL`（对外地址）、`WEBHOOK_SECRET`、`ADMIN_PASSWORD`。
4. 首次启动前建表：`npm install && npx prisma db push`，然后 `npm start`（Dockerfile 已包含这两步）。
5. **绑定 webhook**（把域名换成你的，密钥与 `WEBHOOK_SECRET` 一致）：

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -d "url=https://你的域名/webhook" \
  -d "secret_token=<WEBHOOK_SECRET>"
```

## 用法

- 网页：打开首页先输管理密码登录（防别人偷跑流量，cookie 记住 30 天），上传文件 → 得到 `/s/<代码>` 分享链接，`/d/<代码>` 直接下载。分享/下载链接本身带随机码，可直接发给别人。
- 电报：给机器人发文件/图片/视频 → 回分享链接；`/list` 看自己的，`/delete <代码>` 删除。
- API：`POST /api/upload`（multipart 字段 `file`）、`GET /api/files`、`DELETE /api/files/:code`（请求头 `x-admin-password`）。

## 注意

- 网页上传自动分片（每片 4MB 逐片静默存电报，分片静默发送不刷屏、文件消息保留不删，下载时逐片拼接），突破电报 bot 20MB 下载限制；大小无上限（分片转存）；`MAX_UPLOAD_MB` 默认 0=无限制，设 >0 才限。
- 直接发给机器人超过 20MB 的文件，电报不让 bot 下载，下载地址可能打不开；大文件请用网页分片上传。
- 没配 `DATABASE_URL` 时用内存存储（重启就没），只适合本地演示；正式用必须配 Prisma。
- 密码/token 只放环境变量，不要写进代码、仓库或聊天。

## Unikraft 部署（免填环境变量）

实例用官方 Ubuntu 镜像，启动命令拉 `deploy/start-unikraft.sh`，挂 1GB 卷到 `/data`，443→3000。
部署后打开 `https://<实例域名>/setup`：设管理密码，填 Prisma `DATABASE_URL` 和机器人 `BOT_TOKEN`，
保存后自动建表、自动绑 webhook。存档会话不填的话，给机器人发 `/start` 会自动记私聊。

## 离线下载（电驴/磁力/直链/迅雷/全球视频网站）

首页「⚡ 离线下载」粘贴地址，或直接把地址发给电报机器人；服务器下好后自动分片转存电报，机器人回下载地址。`/offline` 看进度。

支持地址：
- `ed2k://|file|...` 电驴（njMule 引擎，Kad + eD2K 服务器；大文件暂不支持边下边转存）
- `magnet:?xt=urn:btih:...` 磁力、`magnet:?xt=urn:ed2k:...`（小文件 aria2，大文件 WebTorrent 顺序下载边下边转存）
- `http://` `https://` `ftp://` 直链（小文件 aria2，大文件流式边下边转存，断线按已转存偏移 Range 续传）
- `thunder://` 迅雷、`qqdl://` QQ旋风、`flashget://` 快车（自动解码后分流）
- 全球视频网站播放页（YouTube、TikTok、Instagram、X/Twitter、B站、优酷、爱奇艺、西瓜等，yt-dlp 解析，优选 HD ≤1080p）：**只支持公开、无 DRM、无需登录/付费的内容**，不带账号、不传 cookies；DRM/付费/会员/私密/直播/地区限制会明确拒绝，不绕过。分享文案（文字+链接）可直接粘贴，自动提取链接
- `.torrent` 种子文件：首页上传，或直接发给机器人

边下边转存：文件大于 700MB（或大于服务器可用空间）时自动启用，顺序下载、满 4MB 转存电报并释放空间，
磁盘/内存占用有上限，大于服务器卷的文件也能下（大小无上限，排队+边下边转存）。已转存分片记录存 Prisma，
重启/重试按已转存偏移续传；取消任务已转存分片保留在电报会话，可重试续传。多文件种子逐个转存。

注意：实例没有入站端口，电驴是 LowID、磁力靠 DHT/tracker 出站找源，冷门文件可能很慢或下不动。
aria2/njMule 引擎由 node 进程延迟安装，装失败不影响网页上传和边下边转存。
