---
status: completed
---

# 批次 4 实施 Plan：关联事项与分支 PR 联动（PR 4）

Design: ../../designs/blocks/issues-and-prs.md, ../../designs/blocks/workspace-repos.md

## 已确认默认口径（2026-12-28）

1. 关联事项范围按当前 thread 优先、同工作区其余折叠展示。
2. 包含对话中仅提及过的 PR 且未合并置顶。
3. Issue 同时展示总评论数与未读新评论提醒。

## 目标与范围

在批次 2（权威 `sessionId`）与批次 3（区块 2 仓库列表）就绪后，引入唯一的外部网络缓存层（共享批量 `gh api graphql`），落地区块 3（关联 Issue 在上、PR 在下）并为区块 2 第二行挂载已确认的非默认分支 PR 标签，同时确保无网络、未登录 `gh` 或限流时无缝回退到 Orca 原生关联链接。

## Global Constraints

- **常驻进程与短时子进程**：复用单常驻 worker；短时调用 `orca reference list --worktree` 与批量 `gh api graphql`，统一接入底座并发池并按作用域单飞行去重。
- **鉴权与路径兼容**：Worker 环境变量会过滤 `GH_TOKEN` / `GITHUB_TOKEN`，`gh` 须依赖本机 `gh auth login` 凭据存储，并由 `src/core/orca-cli.ts` 处理 macOS GUI 进程 `/opt/homebrew/bin` 与 `/usr/local/bin` 路径回退。
- **用户数**：个人桌面端单用户。
- **调用频率与零额外请求约束**：`orca reference list --worktree` 随 `workspace.changed` 刷新（约 30–60 ms）；GitHub GraphQL 详情走 **90–180 秒 TTL 异步缓存**（stale-while-revalidate）加手动刷新按钮；区块 2 第二行分支 PR 仅在区块 3 存在同仓库批量查询时顺带附带 `headRefName` 匹配字段（若工作区无任何关联事项且仅有展开的非默认分支，默认不触发额外独立网络请求，严格兑现零额外请求约束）。
- **手势安全边界**：所有外部链接点击一律在 Panel 的用户 `click` 同步链路内直接调用 `window.orca.shell.openExternal(url)`，仅当返回 `{ opened: true }` 后才更新 Issue 已读评论数基线。
- **失败代价**：GitHub 离线、Token 过期或单条链接 404 时，区块 3 自动回退显示 Orca 原生编号链接，区块 2 自动隐藏分支 PR 标签而不影响两行 Git 状态。

## 交付文件与模块边界

- **共享 GitHub 异步缓存服务（`src/core/github-cache.ts`）**：
  - 冻结批量查询输入契约：接收工作区内的 GitHub Issue / PR 列表，以及可选的已展开非默认分支匹配键（`owner/repo + headRefName`），合并为单次 `gh api graphql` 批量请求（单次约 1.1 s）。
  - 内置 90–180 秒 TTL 缓存、按作用域单飞行去重、限流退避与 `offline` 状态标记；无关联事项且无显式手动刷新时不发起额外后台请求。
- **区块 3（`src/blocks/issues-and-prs/`）**：
  - `types.ts`：Issue 与 PR 展示模型及离线降级结构。
  - `reference-reader.ts`：调用 `orca reference list --worktree <selector> --json`，按规则归一化工作区选择器（`identity:` 与 `folder:` 原样透传，其余补 `id:` 前缀）；处理 `origins` / `sessionId` 缺失时自动归入工作区折叠组，处理 `url` 缺失时保留只读编号；按当前 thread 优先与同工作区折叠分组排序（未合并或失败 PR 优先、有未读新评论 Issue 优先）；远程工作区第一版不跨机透传 `--environment`。
  - `read-state.ts`：基于 `storage.get` / `storage.set` 维护各 Issue 的有界已读评论数基线，计算未读新增评论数 `+K*`，仅在收到 Panel 确认 `opened === true` 后写入更新。
  - `collector.ts`：组合 `reference-reader`、`github-cache` 与 `read-state`，实现离线优雅回退。
  - `view.ts`：固定上 Issue 下 PR 布局、默认各露 1 条其余 `Show N more` 折叠、0 评论隐藏评论图标；在 Panel 点击同步事件内直调 `window.orca.shell.openExternal(url)`（缺 `url` 时禁用点击），确认 `opened === true` 后同步更新已读态。
- **区块 2 分支 PR 联动（增量改动 `src/blocks/workspace-repos/`）**：
  - `types.ts`、`collector.ts`、`view.ts`：由 `collector.ts` 只读消费 `github-cache` 中非默认分支且已展开仓库的 PR 匹配结果，在 `view.ts` 第二行渲染可点击 `[PR #N]`（同样在 Panel 点击同步链路内直调 `window.orca.shell.openExternal`）。
- **测试（`tests/core/` 与 `tests/blocks/`）**：
  - `tests/core/github-cache.test.ts`：验证批量 GraphQL 查询拼装、附带 `headRefName` 查询、无关联事项零请求约束、TTL 命中、单飞行去重与离线退避。
  - `tests/blocks/issues-and-prs.test.ts`：验证 `--worktree` 选择器归一化（普通 worktree、文件夹工作区、无关联记录）、缺失 `origins`/`sessionId`/`url` 容错、Issue 在上 PR 在下排序、折叠计数、0 评论隐藏、用户取消打开（`opened: false`）不误清未读红点，以及 GitHub 离线回退原生链接。
  - `tests/blocks/workspace-repos.test.ts`：补充非默认分支消费缓存展示 `[PR #N]`、默认分支与收起附加仓不展示以及离线隐藏的用例。

## 执行批次

本批次拆分为 1 个串行缓存底座批 + 1 个 2 路并行功能批 + 1 个串行联调批：

1. **批 4.1（串行，共享异步缓存层与分支查询契约）**：
   - 文件边界：`src/core/github-cache.ts`、`tests/core/github-cache.test.ts`。
   - 批后主代理验证：批量 GraphQL 拼装、零额外请求边界与离线退避测试通过，分支查询接口冻结完成。
2. **批 4.2（2 路并行，区块 3 与区块 2 分支 PR 联动）**：
   - 子任务 A（区块 3 完整实现）：`src/blocks/issues-and-prs/*`、`tests/blocks/issues-and-prs.test.ts`。
   - 子任务 B（区块 2 分支 PR 联动）：`src/blocks/workspace-repos/types.ts`、`src/blocks/workspace-repos/collector.ts`、`src/blocks/workspace-repos/view.ts`、`tests/blocks/workspace-repos.test.ts`。
   - 批后主代理验证：全量单元测试通过，确认两路改动文件零重叠。
3. **批 4.3（串行，接入底座与实机联调）**：
   - 文件边界：`src/worker/index.ts`、`src/panel/index.ts`。
   - 批后主代理验证：在含关联 Issue 与 PR 的真实工作区验证 `--worktree` 取数、展示顺序、折叠、Panel 点击打开浏览器（含取消时不误清未读）、分支 PR 联动，以及断网模拟下的降级回退。
