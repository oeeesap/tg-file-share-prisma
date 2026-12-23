# Appwrite 备用面板（只读账本版）

- 账号 xch888111@gmail.com，悉尼区新项目（与纽约播放线分开）
- Appwrite Function，Node 运行时，入口 src/main.js，执行权限 Any（根路径伪装页，/panel 密码门）
- 环境变量（控制台填，不进仓库）：DATABASE_URL=Aiven 生产串、PANEL_PASSWORD=面板密码
- 只读：任务计数/进行中任务/线路心跳/最近分享；不写账本、不调度下载
- /ping 返回 ok，加 Workers PyMonitor 外部线路组，名带 xch888111
