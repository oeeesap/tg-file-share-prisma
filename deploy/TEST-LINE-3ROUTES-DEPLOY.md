# 测试线三路线部署清单（2026-12-22 已备好代码，等主聊天批准后执行）

代码已改好并本地验证，未推送、未部署（后台写入被权限拦）：
- `src/test-line.js`：限量 50MB/5 分钟；三路线 sfo=uk-test / sin=uk-test-sin / was=uk-test-was；面板选哪条哪条领、没选不领；切换保留地址、计数清零重测；选择存账本 `test_line_route`。
- `src/server.js`：测试卡移到页面靠上（线路卡后、存储/上传/离线下载卡前），加路线下拉，文案 50MB。
- `src/offline.js`：uk-test-sin / uk-test-was cap=0。
- `scripts/test-line-panel-test.js`：已更新，PASS。
- 主控混淆包已重建切分到 `~/workspace/projects/panel-lite-bundle/panel/app/part00-11.js`（esbuild bundle+minify，externals: @prisma/client/express/multer/webtorrent，域名已脱敏为 example.com，node --check 通过，拼接校验通过）。

## 执行顺序（批准后）
1. 推主仓 oeeesap/tg-file-share-prisma main：src/test-line.js、src/server.js、src/offline.js、scripts/test-line-panel-test.js（snapshot push，head 应为 10dfd885ecc7f941069259b4e135875eceb6c93a，推后更新 sync 记录）。
2. 推 panel-lite 分支 oeeesap/nav-item-cf-v2：panel/app/part00-11.js（head 应为 cec8a9161f073adbeb8713e1eee3ec1530bb7ab0，推后更新 sync 记录）。
3. Unikraft 对应账号（记事本登记，custom.unikraft5 API，勿进官网）：
   - sin 建卷 web-test-sin-data 1024MB + 实例 web-test-sin；was 建卷 web-test-was-data 1024MB + 实例 web-test-was。
   - 规格 1024MB/1vCPU，restart always，service 443 tls/http -> 3000，卷挂 /data。
   - env：PORT=3000、DATA_DIR=/data、WORKER_ID=uk-test-sin（was 同理 uk-test-was）、WORKER_MODE=download-worker、LINK_HOST=yss.xccde.nyc.mn、ALLOW_AIVEN_PRODUCTION=1、RESTART_ON_SETUP=1、STANDBY=0。
   - args 用 /bin/bash -c 启动脚本：装 Node 20 到 /data（已装跳过）-> 拉 GitHub main tarball -> 覆盖 src/prisma/package.json/package-lock.json 到 /data/app（保留 node_modules 与配置）-> 依赖哈希变了才 npm install + prisma generate -> 循环 node src/server.js，退出码 42 时重跑启动脚本拉新代码。参照 sfo 现有 web-test-lite 的启动方式改 WORKER_ID 即可。
   - 账本串在 sfo 的 /data 配置里、env 里没有，API 复制不了：新实例需用户打开各自 /setup 填最上面生产格 Aiven 生产串 + 管理密码同填保存（别点影子卡），一次只推一个链接。
4. 重启 sfo web-test-lite 拉新代码（用户那条测试已 done-limit 跑完，可重启）；重启 dal web-panel-lite 拉新包。下载线 fr/idx/tw/vps-film/cf-http 不动。
5. 实测：sfo health testLine.limitMB=50、routes=[sfo,sin,was]、cap=0、db=aiven；yss health ok、cap=0、双 webhook pending=0、根路径伪装页 200、/panel 302 到登录；面板测试卡在离线下载卡之前、三路线可选。
6. 找源实测：面板选旧金山，测 Sintel 公开种 magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10（scripts/test-line.js 里带 tracker 的完整串），看 peers/速度/峰值/已下 MB，50MB 自动停。sin/was 等用户填串后再各测同一条对比。
7. Workers PyMonitor（外部线路组，/ping，200-399）：<账号头>-uk-test-sfo / <账号头>-uk-test-sin / <账号头>-uk-test-was，确认在线。
8. 记事本 + 部署清单补记三条测试线（账号/区域/地址/50MB，不记密码/token/连接串）。

## 已实测证据（2026-12-22 18:52-18:56）
- sfo web-test-lite health ok、db=aiven、cap=0；用户刚跑完一条磁力：215MB/152 秒、峰值 4506KB/s、源 2-3、done-limit。这条找源不慢，供数也够；慢的个例更像源少/供数问题，待 Sintel 对照测。
- yss health ok、db=aiven、cap=0、双 webhook pending=0、根 200、/panel 302。
- sin 区当前无实例、was 区只有 uptime-kuma（勿动）；华盛顿区域代码是 was（不是 iad）。
