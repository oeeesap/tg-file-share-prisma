# 影视站备份 / 换机恢复清单

> 不含任何密钥、连接串、token 值。配置值在各 /setup 与账本 app_config 里，恢复时照清单逐项填。

## 现在跑在哪
- VPS 13.48.6.124，Docker 容器 movie-site，端口 3000
- 对外域名 ysdd.xccde.nyc.mn 永不变（Cloudflare Worker ysdd-proxy 上游指向源站，换机只改上游）
- 代码：GitHub oeeesap/tg-file-share-prisma 的 movie-site/src/（server.js / automation.js / movie-site.js 等）
- 数据不在 VPS 上：账本在 Aiven Postgres（+4 个影子轮换），海报图片分片存电报主/备份频道，账本只存映射；VPS 本地只有热缓存，丢了可重建

## 热更新（小修小改）
1. 改代码先推 GitHub main
2. EdgeSSH 连影视站 VPS，从 GitHub main 拉 movie-site/src/*.js
3. `docker cp` 进容器 /app/src/（宿主机 /opt/movie-site/app 没挂载，只改宿主机没用）
4. `docker restart movie-site`
5. 查 https://ysdd.xccde.nyc.mn/ping：ok、db=aiven、matched、posterShards/posterShardWanted
- 不要用 /api/hot-reload（那是旧 Unikraft /tmp/app 布局，VPS 容器是 /app）

## VPS 挂了 / 换机重建
1. 新机器装 Docker，拉 GitHub main 的 movie-site/ 构建运行，端口 3000
2. 环境/配置逐项填（值从旧 /setup、主控 /setup、账本 app_config 取，不写进仓库）：
   - 账本连接串（Aiven 生产串，/setup 保存时同时填管理密码）
   - TMDB_API_KEY（影视站 /setup）
   - REFRESH_KEY（与主控 /setup 的即时触发密钥同一个）
   - SOURCE_BASE = https://yss.xccde.nyc.mn
   - 双机器人 token / 频道配置（海报分片存取，账本 app_config 有备份可恢复）
3. Cloudflare ysdd-proxy Worker 上游改指新源站（域名不变）
4. 验证 /ping：dbRows 有数、matched 正常、posterShards 朝 posterShardWanted 涨
5. 主控 /setup 影视站地址仍填 https://ysdd.xccde.nyc.mn（不用改），即时触发实测 200

## 注意
- 海报绝不进账本存图片字节，只存频道分片映射
- 影视 VPS 同时跑 vps-film 磁力下载线（cap3、限流量、播放优先），换机时下载线单独恢复，见 deploy/vps-film-worker.sh
- 磁盘曾只剩约 685MB，定期看 df，残留只清失败/暂停/取消的
