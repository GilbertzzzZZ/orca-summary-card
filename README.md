# Orca Summary Card

[Orca](https://github.com/stablyai/orca) 插件（插件 ID：`summary-card`）：用右侧栏的一张统一卡片和底部状态栏，实时汇总当前 thread 的工作区仓库、线程家族树与当前任务、关联 Issue 与 PR、上下文窗口占用、AI Provider 额度以及宿主机资源与历史趋势。

## 功能概览

- **Workspace Repos**：展示当前 `Workspace` 与 `Chat` 身份、主仓库与可折叠平级附加仓库、自适应仓库/分支行、分支 PR 标签（含可选 CI 状态图标）以及整体可点击的领先/落后、工作区状态与代码变更按钮。
- **Tasks & Threads**：统一展示始终锚定 L1 根节点的当前工作区 `Thread Tree`（收纳派发子线程、带 `Fork` 标记的分叉对话、会话内子代理与独立根对话，支持聚焦、终端恢复与新 worktree 恢复）及默认收起的 `Current Task` 步骤清单。
- **Issues & PRs**：聚合 Orca 关联事项与共享缓存查得的仓库分支 PR，按创建时间倒序排列，未关闭项常驻展开、全关闭时默认展示最新 1 条，右侧展示评论数与语义化 CI 状态图标。
- **Context**：读取本机 Orca 会话库展示当前对话的上下文窗口占用、模型与推理档位、自动压缩阈值线，点击展开原生分类占比或非零 Token 明细。
- **AI Provider**：以 Orca 原生 16×16 品牌图标与无框高斯模糊账号展示当前活跃 Provider 额度、周期倒计时与 `Remaining` / `Used` 口径切换。
- **Host**：展示本机名称、芯片规格与 `CPU`、`GPU`、`Memory`、`Disk` 实时进度条，支持单条与一键展开 68px 交互式历史趋势图（10 档时间范围、`10m` 至 `28d` 本地分片持久化）。
- **Status Bar**：底部状态栏常驻最紧张额度余量与等待回复数量，点击切换右侧栏显隐。

## 开发与校验

本插件采用 Orca 原生零构建 TypeScript 架构（`orca-plugin.json` 直接指向 `.ts` 入口，安装即可运行）：

```sh
npm run typecheck
npm run validate
npm test
```

## 文档入口

- 仓库原则、架构与公开边界：[AGENTS.md](AGENTS.md)
- 整体设计与 7 区块索引：[Summary Card 整体设计](docs/designs/summary-card.md)
- 跨区块视觉规范与交互矩阵：[UI 呈现与整体交互设计](docs/designs/ui-and-interaction.md)
- 现有插件与 Orca 能力调研：[调研记录](docs/references/orca-plugin-research.md)
- 许可证：[MIT](LICENSE)
