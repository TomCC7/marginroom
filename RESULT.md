# Revise inline 重设计：本地验证

基线：`d982628`（0.1.6）。本次仅修改仓库，不推送、不打 tag、不部署。

## 设计

- 进入修订时，从干净的源快照离线初始化一个原生 `contentEditable`，保留原有 `em`、`a`、`sup` 等作者格式。编辑开始后，不插入修订标记、不重写编辑区 HTML、不重设选区、不补偿滚动。退出时接回原有节点。
- 独立的「改动 / Diff」面板比较原文与当前草稿；自己的增删及其他审稿人的待处理建议只在面板里显示，不计入草稿正文。滚动/缩放只更新工具条定位。IME 组字期间不刷新派生内容，不把候选确认键当作提交或取消。
- iframe 仍为 `sandbox="allow-scripts"`。保留现有 `/api/revision` 请求字段、服务端 UTF-16 差异、冲突和幂等语义；草稿会话 ID 与重试收据 ID 分离。

## 实测

- `bun test/draft-diff.browser.mjs`：通过。真实 Chromium、1440/390 px、段落/列表首中尾；原生撤销/重做，emoji、跨行删除和多次 CDP IME 候选更新；验证编辑器和富文本节点身份、无 `innerHTML` 写入、IME Enter/Escape 不被截断，确认后 diff 精确。
- `bun test/inline-delete.browser.mjs`：通过。可丢弃 Bun/SQLite 实例，滚动锚定开启/关闭各一次；1200 个中文字符的中段删除和尾删，iframe 底部位置均为 3049→3049，外壳滚动未变；混合路径验证中文组字、删除中文、插入英文、尾删及光标，再用 Enter 持久化，独立读取精确 UTF-16 范围，逆序接受并重载核对正文。
- `bun test/continuous-revision.browser.mjs`：通过。普通与静态预览 × 1440/390 px 共 4 例，覆盖独立 diff 面板不越界、剪贴板与撤销、保存/重开、稳定 ID 和回复、过期及重叠冲突保留草稿。
- `bun test/maintenance.test.mjs`、`bun test/inherited-resolve.mjs`、`bun test/import-render-mode.browser.mjs`：通过。覆盖维护门禁与排空、历史批注状态/权限、保留沙箱、原始与修订导出图片的字节一致性。
- `bun run test`：API **9/9**；unit **20/22**，与干净基线重跑一致：原有建议目标锚点断言及 `viewer-ui` 的显式 dialog role 断言仍失败。增量 Gitleaks 无命中。

## 验证边界

中文输入以 Chromium CDP 驱动原生 composition；未人工验证 macOS/iOS 输入法候选窗或其他浏览器。派生 diff 超出既有计算预算时显示不可预览，保持草稿，服务端提交判定不变。
