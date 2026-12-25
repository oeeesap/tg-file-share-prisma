// 删除二次确认回归（用户 2026-12-25 防误删）：/setup 与 /panel 全部删除/清除操作必须 confirm
const fs = require('fs'); const assert = require('assert');
const s = fs.readFileSync('src/server.js', 'utf8');
const must = [
  // /setup 外部线路删除：带名字+域名+不可恢复
  "data-linehost=", "确定删除外部线路「", "删了不可恢复，播放/电视台里这条线就没了",
  // /setup 影子槽 clear 清除
  "确定清除影子槽「", "本槽连接串会被删掉",
  // /setup 影子槽 API 覆盖已配置槽
  "API 自动填入会覆盖本槽现有连接串",
  // /setup 主表单 clear：第二机器人解除 + 第二层清除 + 改管理密码
  "解除第二入口机器人接入", "清除面板第二层锁", "清除后不可恢复，要用得重新设置", "确定更换管理密码吗",
  // /setup 切生产/回滚双确认、备份恢复确认（已有）
  "再次确认：", "确定从服务器本地备份", "确定恢复账本吗",
  // /panel 任务删除/取消、清理剔除、测试线删除（已有，文案核对）
  "确定删除任务「", "确定取消任务「", "确定剔除这 ", "确定删除测试线这个地址吗？删了不可恢复",
];
for (const m of must) assert(s.includes(m), 'missing: ' + m);
// 每个删除入口都必须被 confirm 守住：delline 处理器内 confirm 在 DELETE fetch 之前
const del = s.slice(s.indexOf("closest('[data-delline]')"));
assert(del.indexOf('confirm(') < del.indexOf("method:'DELETE'"), 'delline confirm before DELETE');
console.log('DELETE_CONFIRM PASS');
