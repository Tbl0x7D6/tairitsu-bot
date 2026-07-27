# Naive UI 文档基线

本项目的管理界面固定使用 Naive UI 2.44.1。版本、上游 commit 与预期文档数量记录在 `naive-ui.lock.json`。

运行以下命令可将上游中文指南、全部中文组件文档与演示源码下载到 `.cache/naive-ui-docs/2.44.1/`：

```bash
pnpm docs:naive-ui
```

缓存不提交到 Git。下载脚本会验证 tag 对应的 commit、文档数量以及 `web/package.json` 中的 Naive UI 版本，并生成带 SHA-256 的 `manifest.json` 与 `INDEX.md`。

## 前端组件选型

- 应用环境：Config Provider、Global Style、Message Provider、Dialog Provider。
- 页面骨架：Layout、Split、Tabs、Space、Flex。
- 运行列表：Input、Virtual List、List、Thing、Checkbox、Tag、Badge、Time、Popconfirm。
- 运行详情：Page Header、Select、Card、Descriptions、Collapse、Code、Data Table、Empty、Spin、Result、Alert。
- 记忆管理：Dynamic Input、Date Picker、Input、Button、Tabs、Virtual List、Popconfirm。

所有颜色、明暗主题、边框、阴影与字体均使用 Naive UI 默认值。项目样式只负责满高布局、滚动边界与长文本换行。
