---
status: completed
---

# Plan: UI Polish & In-Workspace Thread Tree Upgrade

Design: [Summary Card Total Design](../../designs/summary-card.md), [Quota](../../designs/blocks/quota.md), [Issues & PRs](../../designs/blocks/issues-and-prs.md), [Tasks & Threads](../../designs/blocks/tasks-and-threads.md)
Issues: #7, #8, #9, #10

## Goal

一次性落地实测验收后确认的 4 项界面与数据升级：
1. **Issue #7（Quota 单行紧凑排布）**：缩写过长的模型分组名并恢复单行三列对齐横条，完整分组名保留在 tooltip。
2. **Issue #8（Issues & PRs 排序与折叠）**：GraphQL 补齐 `createdAt` 字段并按创建时间倒序排列；所有未关闭项（`OPEN` / `DRAFT` / 离线未知态）默认常驻展开，已关闭或已合并项（`CLOSED` / `MERGED`）默认底部折叠。
3. **Issue #9（Issues & PRs 单行样式与图标配色）**：每条 Issue/PR 改为单行三段式（左：带内联 SVG 图标与语义色的状态标签；中：截断标题 + 固定尾部 `#N` 编号；右：评论未读 / CI 状态）；移除怪异字母 `v`/`^` 折叠符；将刷新按钮与标题行齐平，且仅在 Issue 组与 PR 组同时存在时渲染分隔线。
4. **Issue #10（Thread Tree 接入 `orchestration.db`）**：只读接入本机 `orchestration.db`（`.db` + `-wal` 双指纹缓存与 `INDEXED BY` 原生索引查询），仅展示当前工作区内（严格按 `worktree_id` / `location.workspaceId` 过滤）的父子线程（含 `worker-start` 派发与 `forkedFrom` 分叉）及会话内子代理；多轮 follow-up 按子线程去重；活跃子线程默认展开，已完成（`done`）子线程默认底部折叠；并将所有同工作区家族树成员从 `Side chats` 排除。

## Global Constraints

- **进程数**：单 Orca Worker 进程 + 独立 HTML Panel 沙箱。
- **用户数**：单机本地桌面用户，仅读取本机 Orca 现成状态，不跨机同步。
- **调用频率**：`Tasks & Threads` 轮询 2.5 s（WAL 指纹未变时 0 ms 缓存命中）；`Issues & PRs` 缓存 120 s；`Quota` 缓存 105 s；面板关闭后随 `ui.presence` 休眠。
- **失败代价**：单区块异常仅在区块内降级，不得影响其他 6 个区块；绝不执行 SQLite 写锁或全表扫描；面板侧零 `node:*` 传递导入；公开仓库零私有信息。

## Technical Contracts

### Track A — Quota Compact Single-Line (`Issue #7`)

- `src/panel/components/meter-bar.ts` & `src/blocks/quota/view.ts`：
  - `MeterBarOptions` 新增可选字段 `readonly ariaLabel?: string`，进度条 `aria-label` 设为 `options.ariaLabel ?? options.label`，保持向后兼容。
  - `src/blocks/quota/view.ts` 新增纯函数 `formatCompactQuotaLabel(label: string): string`：
    - 规范缩写常见长分组名：
      - `Gemini Models · Five Hour` → `Gemini 5h`
      - `Gemini Models · Weekly` → `Gemini 7d`
      - `Claude and GPT models · Five Hour` → `Claude/GPT 5h`
      - `Claude and GPT models · Weekly` → `Claude/GPT 7d`
      - 通用规则：`/\s*·\s*Five Hour$/i` → ` 5h`，`/\s*·\s*Weekly$/i` → ` 7d`，`/\s+models\b/i` → 移除冗余 `models`。
    - 传入 `label: formatCompactQuotaLabel(bar.label)`、`ariaLabel: bar.label`，并将完整 `bar.label` 置于 `tooltip` 首段（如 `${bar.label} · Resets: ...`），无障碍名称与悬停提示均保留完整分组名。
- `src/panel/styles.css`：
  - `.sc-quota .sc-meter-row` 恢复单行三列网格：`grid-template-columns: 90px minmax(48px, 1fr) 92px; column-gap: 8px;`，移除双行 `grid-row` 覆盖，使多条进度条左右精确对齐。

### Track B — Issues & PRs Ordering, Folding, Single-Row Icons (`Issue #8`, `Issue #9`)

- `src/core/github-cache.ts`：
  - 在 `GitHubIssueMetadata` 与 `GitHubPrMetadata` 新增 `readonly createdAt: string | null`。
  - 在 `buildBatchGraphQlQuery` 的 `issue(...)` 和 `pullRequest(...)` 字段清单各增加 `createdAt`（0 额外请求）。
  - 解析时读取 `typeof node.createdAt === 'string' ? node.createdAt : null`。
- `src/blocks/issues-and-prs/types.ts` & `collector.ts`：
  - `IssueItemViewModel` 与 `PrItemViewModel` 新增 `readonly createdAt: string | null`。
  - 新增纯判定函数 `isOpenIssue(item)`（`state !== 'CLOSED'`）与 `isOpenPr(item)`（`state !== 'MERGED' && state !== 'CLOSED'`），离线未知态（`state === null`）视为未关闭以避免丢失。
  - 排序规则：未关闭项排在已关闭项之前；同组内按 `createdAt` 降序（缺 `createdAt` 回退 `updatedAt` 降序，再回退 `number` 降序）。
- `src/blocks/issues-and-prs/view.ts`：
  - 单行三段式 DOM（`.sc-ip-item`）：
    - 左段（`.sc-ip-badge`）：内置安全创建的小型 SVG 图标（`createElementNS('http://www.w3.org/2000/svg', ...)`，测试 Fake DOM 缺失 `createElementNS` 时优雅回退 `<span>` 图标）+ 短状态文本（`Open` / `Closed` / `Draft` / `Merged` / `Issue` / `PR`）。
    - 中段（`.sc-ip-main`）：`<span class="sc-ip-title">`（单行省略）+ `<span class="sc-ip-num">`（`flex-shrink: 0`，固定显示 `#N` 或非 GitHub 标签，绝不被长标题挤出）。
    - 右段（`.sc-ip-meta`）：Issue 仅在 `commentCount > 0` 时展示评论数与未读 `+K*`；PR 仅在有 `ciStatus` 时展示语义色 CI 标记；无附加信息时省略。
  - 折叠策略：
    - 每组将未关闭项全部直接渲染；已关闭/已合并项默认折叠，在组底部展示简洁按钮 `Show N closed` / `Hide closed`（不带 `v`/`^` 字母）。
    - 保持 `data-action="toggle-issues"` / `data-action="toggle-prs"` 与按 `scopeKey` 有界记忆展开态。
  - 顶部刷新按钮：保留 `data-action="refresh"`，配合 `.sc-block` 相对定位与 `.sc-ip-toolbar` 绝对右上对齐，与 `ISSUES & PRS` 标题同一行，不占多余空行。
  - 组间分隔线：仅在 `.sc-ip-group-issues + .sc-ip-group-prs` 时添加上边框。
  - Tooltip 保留完整标题、创建时间、更新时间、负责人与平台信息。

### Track C — Thread Tree via `orchestration.db` Scoped to Current Workspace (`Issue #10`)

- `src/blocks/tasks-and-threads/orchestration-db.ts`（新建只读模块）：
  - 路径解析：`resolveOrchestrationDb(userDataDir)` → `path.join(userDataDir, 'orchestration.db')`。
  - 复用 `src/core/sqlite-readonly.ts`：`withReadOnlyDatabase`（`readOnly: true`、`timeout: 250`）与 `.db` + `-wal` 双指纹缓存（`OrchestrationDbReader`），对外暴露 `getFingerprint()`（轻量 `statSync` `.db` + `-wal`）供双库联合失效使用。
  - Schema & Index 探测：`PRAGMA table_info` 检查 `dispatch_contexts` / `worker_dispatches` / `tasks`，`PRAGMA index_list(dispatch_contexts)` 检查 `idx_dispatch_creator_orca_session_id`、`idx_dispatch_assignee_orca_session_id` 与可选的 `idx_dispatch_active_creator_orca_session`；缺库或缺少必选索引时静默返回空结果，绝不触发全表扫描。
  - **严格同工作区隔离契约（无例外）**：
    - `currentWorkspaceId` 优先取 `chatState.workspaceId` 与当前 `agent_session_records.location.workspaceId`（两者均存在且互相冲突时视为工作区不确定，直接止步不建跨工作区边）；当会话库未记录时，不盲目用不同格式的 `scope.workspaceId` 硬匹配，而是按 `::${scope.workspacePath}` 精确比对 `worktree_id` 后缀。若仍无法确认当前工作区，**直接跳过 `orchestration.db` 与跨边遍历**。
    - 向上查父线程（有界 `MAX_LINEAGE_DEPTH = 16` + 环路检测）：使用 `INDEXED BY idx_dispatch_assignee_orca_session_id` 查 `creator_orca_session_id`，要求当前节点 `wd.worktree_id` 匹配 `currentWorkspaceId`，并核验父节点在 `agent_session_records.location.workspaceId`（或 `journal_chat_state.workspace_id`）中的工作区同样**明确存在且等于 `currentWorkspaceId`**；工作区缺失或不一致立即止步，绝不越过工作区边界。
    - 向下查子线程（活跃优先 + 有界预算）：
      1. **先查活跃派发**（保证长时运行中的活跃子线程绝不被大量历史完成记录挤掉）：若存在 `idx_dispatch_active_creator_orca_session`，以 `INDEXED BY idx_dispatch_active_creator_orca_session WHERE creator_orca_session_id = ? AND status IN ('pending', 'dispatched')` 最多读取 50 条。
      2. **再查近期历史派发**：以 `INDEXED BY idx_dispatch_creator_orca_session_id WHERE creator_orca_session_id = ? ORDER BY dc.rowid DESC LIMIT 100` 补充近期记录；超上限时标记 `truncated: true`。
      3. **严格工作区全源核验**：每条向下派发须满足 `wd.worktree_id === currentWorkspaceId`，且同时核查子会话在 `agent_session_records.location.workspaceId` 与 `journal_chat_state.workspace_id` 中的全部已知工作区来源——至少有一个来源可核验（含 `wd.worktree_id`），且**所有已知来源均须等于 `currentWorkspaceId`**；任一来源冲突或缺失 `wd.worktree_id` 一律拒绝（并补充“记录缺 `location` 但 `journal_chat_state.workspace_id` 为 B”的反例单测）。
      4. **按子线程去重**：按 `assignee_orca_session_id` 合并多轮 `follow_up_of_dispatch_id`，活跃状态优先，其次保留最新 `rowid` 的标题与状态；状态映射：`starting`/`ready` 或 `status in ('pending','dispatched')` → `'working'`，其余终态 → `'done'`（随后再由实时 `agents.list` 覆盖 `waiting`/`blocked`）。
- **双库读取顺序与联合缓存失效（`src/blocks/tasks-and-threads/collector.ts`）**：
  - 每次采集固定顺序：（1）并发读 `agents.list`；（2）仅在 `canReadLocalSessionDb` 时，先对 `orchestrationDbReader.getFingerprint()` 取 `.db` + `-wal` 指纹 `orchFp`（纯 `statSync`，< 0.1 ms）；（3）将 `orchFp` 拼入 `SessionDbReader.readSessionCycle` 的 `cacheTag`（`combined:${candidateSig}:${orchFp}`），确保仅 `orchestration.db-wal` 变化而 `agent-session-domain.db` 未变时立即失效重算，零 30 秒旧缓存滞留；（4）在 `readSessionCycle` 内先解析会话库与同工作区 `currentWorkspaceId`，再在同一周期外或内调用 `orchestrationDbReader` 读取并按 `sessionId` 合并树与排除名单。
  - **节点预算与排除名单解耦**：`MAX_TREE_NODES`（40）优先分配给活跃子线程，剩余额度按最新顺序分配给已完成子线程，超限时设置 `truncated: true` 与 `incompleteReason`；`Side chats` 的同工作区血缘排除名单独立纳入全部已确认同工作区的编排与分叉血缘会话 ID（及其原生会话 ID），不受 40 节点展示上限影响，并对缺失/冲突工作区的边执行相同的止步规则。
- `src/blocks/tasks-and-threads/thread-tree-collector.ts`：
  - `parseSessionRecord` 同步解析 `location.workspaceId`。
  - 当传入有效 `currentWorkspaceId` 时，`forkedFrom` 祖先、分叉子孙与 `findLineageExcludedSessionIds` 均严格要求对端节点的工作区**明确存在且等于 `currentWorkspaceId`**，缺失或冲突时立即停止遍历该边（仅当调用方显式未传入 `currentWorkspaceId` 时保留向后兼容的纯会话单测行为）。
- `src/blocks/tasks-and-threads/view.ts`：
  - 渲染 `Thread Tree` 子节点时按活跃优先拆分：活跃节点（自身 `working` / `waiting` / `unknown` 或任意后代活跃）默认展开置顶；已完成（`done` 且子树全完成）的历史子线程默认折叠在该节点底部的紧凑按钮下（`Show N completed` / `Hide completed`），点击原地展开/收起，按 `scopeKey` 重置。
  - 同时将 `Current Task` 折叠箭头从字母 `v`/`>` 替换为更干净的 `▾`/`▸`。
- `src/worker/index.ts`：
  - 在默认 `createTasksAndThreadsCollector` 注入共享的 `OrchestrationDbReader` 实例，并在 `dispose()` 时释放缓存。

## 执行批次

按文件归属与依赖关系分为 2 批：第 1 批 3 路完全无文件重叠的模块级并行实施，第 2 批由主代理完成共享样式与 Worker 接线集成及全量验证。

### Batch 1 — 并行模块实施（3 个独立 Worker，文件边界严格不重叠）

- **Worker A（Track A · Issue #7）**：
  - 拥有文件：`src/panel/components/meter-bar.ts`、`src/blocks/quota/view.ts`、`tests/blocks/quota.test.ts`、`tests/panel/error-boundary.test.ts`（如需补 `ariaLabel` 用例）
  - 产出：`MeterBarOptions.ariaLabel` 支持、长分组名缩写函数、完整名称保留在 `aria-label` 与 tooltip，及对应单测覆盖。
- **Worker B（Track B · Issues #8, #9）**：
  - 拥有文件：`src/core/github-cache.ts`、`tests/core/github-cache.test.ts`、`src/blocks/issues-and-prs/types.ts`、`src/blocks/issues-and-prs/collector.ts`、`src/blocks/issues-and-prs/view.ts`、`tests/blocks/issues-and-prs.test.ts`
  - 产出：GraphQL `createdAt` 采集、`createdAt` 倒序 + 未关闭展开 / 已关闭折叠、单行三段式 DOM（含内联 SVG 图标与优雅降级、固定尾部 `#N`）、去 `v`/`^` 按钮、无 Node 导入单测验证。
- **Worker C（Track C · Issue #10）**：
  - 拥有文件：`src/blocks/tasks-and-threads/orchestration-db.ts`（新建）、`src/blocks/tasks-and-threads/thread-tree-collector.ts`、`src/blocks/tasks-and-threads/collector.ts`、`src/blocks/tasks-and-threads/view.ts`、`tests/blocks/thread-tree.test.ts`、`tests/blocks/tasks-and-threads-view.test.ts`
  - 产出：只读 `OrchestrationDbReader`（含 `.db` + `-wal` 双指纹、索引校验、`INDEXED BY` 活跃优先查询）、严格同工作区隔离（含缺失/冲突/跨工作区中间节点/远端零读取测试）、双库联合 WAL 失效测试、父子合并与多轮 follow-up 去重、`Side chats` 血缘排除、完成态子线程默认折叠，以及 `EXPLAIN QUERY PLAN` 与截断保留活跃线程单测。
- **批后统一验证（主代理）**：检查所有 Worker 改动仅在各自文件边界内，`npx tsc --noEmit` 与全量单测通过。

### Batch 2 — 串行集成、共享样式与实机验证（主代理）

- 修改共享文件：`src/panel/styles.css`、`src/worker/index.ts`、`AGENTS.md`（同步目录树新增 `orchestration-db.ts`）。
- 全量验证：
  - `npx tsc --noEmit`
  - `orca plugin validate . --json` 与 `orca plugin check . --json`
  - `orca plugin test . --json`（覆盖全部 core / panel / blocks 单测与零 `node:*` 面板导入校验）
  - `python3 "<docs-manager>/scripts/check_docs.py" --structure .`
  - 公开边界扫描（零私有/个人/公司字面值）与 `git diff --check`
- 按逻辑单元本地提交，执行第 1 级只读代码外审（Codex `gpt-6.3-astra` / high，上限 2 轮），修复确认问题后归档本计划文档至 `docs/plans/_archive/`。
- 实机视觉与主题验收：
  - 在本机 Orca 桌面端 `orca plugin dev reload` 实机重载并 `orca plugin shot` 复拍验证 6 大区块（单行对齐 Quota、`Issues & PRs` 展开 open + 折叠 closed + 图标配色 + 标题齐平刷新按钮、`Thread Tree` 展示同工作区派发子线程且折叠已完成项）。
  - 额外核验仅 PR 分组的工作区无顶部多余空行与上边框，并核验 `Quota`、`Issues & PRs`、`Thread Tree` 在深色与浅色主题下的配色对比度与视觉效果。
  - 最后推送分支并正式提审 PR（`Closes #7`、`Closes #8`、`Closes #9`、`Closes #10`）。
