---
status: active
---

# Plan: UI Polish & In-Workspace Thread Tree Upgrade

Design: [Quota](../designs/blocks/quota.md), [Issues & PRs](../designs/blocks/issues-and-prs.md), [Tasks & Threads](../designs/blocks/tasks-and-threads.md)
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
- **调用频率**：`Tasks & Threads` 轮询 2.5 s（WAL 指纹未变时 0 ms 缓存命中）；`Issues & PRs` 缓存 120 s；`Quota` 缓存 90 s；面板关闭后随 `ui.presence` 休眠。
- **失败代价**：单区块异常仅在区块内降级，不得影响其他 6 个区块；绝不执行 SQLite 写锁或全表扫描；面板侧零 `node:*` 传递导入；公开仓库零私有信息。

## Technical Contracts

### Track A — Quota Compact Single-Line (`Issue #7`)

- `src/blocks/quota/view.ts`：
  - 新增纯函数 `formatCompactQuotaLabel(label: string): string`：
    - 规范缩写常见长分组名：
      - `Gemini Models · Five Hour` → `Gemini 5h`
      - `Gemini Models · Weekly` → `Gemini 7d`
      - `Claude and GPT models · Five Hour` → `Claude/GPT 5h`
      - `Claude and GPT models · Weekly` → `Claude/GPT 7d`
      - 通用规则：`/\s*·\s*Five Hour$/i` → ` 5h`，`/\s*·\s*Weekly$/i` → ` 7d`，`/\s+models\b/i` → 移除冗余 `models`。
    - 将原始完整 `bar.label` 置于 `tooltip` 首段（如 `${bar.label} · Resets: ...`）及 `aria-label`（通过 `MeterBar` 保留完整信息或简洁显示），避免信息丢失。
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
  - 复用 `src/core/sqlite-readonly.ts`：`withReadOnlyDatabase`（`readOnly: true`、`timeout: 250`）与 `.db` + `-wal` 双指纹缓存（`OrchestrationDbReader`）。
  - Schema & Index 探测：`PRAGMA table_info` 检查 `dispatch_contexts` / `worker_dispatches` / `tasks`，`PRAGMA index_list(dispatch_contexts)` 检查 `idx_dispatch_creator_orca_session_id` 与 `idx_dispatch_assignee_orca_session_id`；缺库或缺少索引时静默返回空结果，绝不触发全表扫描。
  - 严格同工作区过滤：
    - 传入 `currentWorkspaceId`（来自 `chatState.workspaceId` 或当前 `record.location.workspaceId`，或回退匹配 `scope.workspacePath`）。若无法确认当前工作区，跳过编排库关联以避免跨工作区混入。
    - 向上查父线程（有界 `MAX_LINEAGE_DEPTH = 16` + 环路检测）：使用 `INDEXED BY idx_dispatch_assignee_orca_session_id` 查 `creator_orca_session_id`，要求当前节点 `wd.worktree_id` 匹配 `currentWorkspaceId`，并核验父节点所在工作区同样匹配 `currentWorkspaceId`（通过 `agent_session_records` 的 `location.workspaceId` 或 `journal_chat_state.workspace_id`）；遇跨工作区即止步。
    - 向下查子线程（递归深度受 `MAX_DESCENDANT_NEST_DEPTH` 与 `MAX_TREE_NODES` 限制）：使用 `INDEXED BY idx_dispatch_creator_orca_session_id` 查 `ORDER BY dc.rowid DESC LIMIT 100`，仅保留 `wd.worktree_id === currentWorkspaceId` 的记录；按 `assignee_orca_session_id` 去重（保留最新一条 dispatch 的标题与状态，折叠多轮 follow-up）；映射状态：`starting`/`ready` 或 `status in ('pending','dispatched')` → `'working'`，其余终态 → `'done'`。
- `src/blocks/tasks-and-threads/thread-tree-collector.ts` & `collector.ts`：
  - `parseSessionRecord` 同步解析 `location.workspaceId`，对 `forkedFrom` 祖先与子孙同样实施同工作区过滤（仅在两边均记录了 `workspaceId` 且不相等时排除，兼容缺少 `location` 的旧记录/测试夹具）。
  - 合并同工作区的编排父子线程与分叉父子线程（按 `sessionId` 去重，保留实时 `agents.list` 状态覆盖与会话内子代理节点）。
  - 将 `orchestration.db` 识别出的全部同工作区家族树成员（及其在 `agent_session_records` 中的原生会话 ID）一并纳入 `lineageIds`，严格从 `Side chats` 排除。
- `src/blocks/tasks-and-threads/view.ts`：
  - 渲染 `Thread Tree` 子节点时按活跃优先拆分：活跃节点（自身 `working` / `waiting` / `unknown` 或任意后代活跃）默认展开置顶；已完成（`done` 且子树全完成）的历史子线程默认折叠在该节点底部的紧凑按钮下（`Show N completed` / `Hide completed`），点击原地展开/收起，按 `scopeKey` 重置。
  - 同时将 `Current Task` 折叠箭头从字母 `v`/`>` 替换为更干净的 `▾`/`▸`。
- `src/worker/index.ts`：
  - 在默认 `createTasksAndThreadsCollector` 注入共享的 `OrchestrationDbReader` 实例，并在 `dispose()` 时释放缓存。

## 执行批次

按文件归属与依赖关系分为 2 批：第 1 批 3 路完全无文件重叠的模块级并行实施，第 2 批由主代理完成共享样式与 Worker 接线集成及全量验证。

### Batch 1 — 并行模块实施（3 个独立 Worker，文件边界严格不重叠）

- **Worker A（Track A · Issue #7）**：
  - 拥有文件：`src/blocks/quota/view.ts`、`tests/blocks/quota.test.ts`
  - 产出：长分组名缩写函数、完整名称保留 tooltip，及对应单测覆盖。
- **Worker B（Track B · Issues #8, #9）**：
  - 拥有文件：`src/core/github-cache.ts`、`tests/core/github-cache.test.ts`、`src/blocks/issues-and-prs/types.ts`、`src/blocks/issues-and-prs/collector.ts`、`src/blocks/issues-and-prs/view.ts`、`tests/blocks/issues-and-prs.test.ts`
  - 产出：GraphQL `createdAt` 采集、`createdAt` 倒序 + 未关闭展开 / 已关闭折叠、单行三段式 DOM（含内联 SVG 图标与优雅降级、固定尾部 `#N`）、去 `v`/`^` 按钮、无 Node 导入单测验证。
- **Worker C（Track C · Issue #10）**：
  - 拥有文件：`src/blocks/tasks-and-threads/orchestration-db.ts`（新建）、`src/blocks/tasks-and-threads/thread-tree-collector.ts`、`src/blocks/tasks-and-threads/collector.ts`、`src/blocks/tasks-and-threads/view.ts`、`tests/blocks/thread-tree.test.ts`、`tests/blocks/tasks-and-threads-view.test.ts`
  - 产出：只读 `OrchestrationDbReader`（含双指纹、索引校验与 `INDEXED BY`）、同工作区过滤、父子合并与多轮 follow-up 去重、`Side chats` 血缘排除、完成态子线程默认折叠，以及 `EXPLAIN QUERY PLAN` 与全量单测。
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
- 在本机 Orca 桌面端 `orca plugin dev reload` 实机重载并 `orca plugin shot` 复拍验证 6 大区块（单行 Quota、`Issues & PRs` 展开 open + 折叠 closed + 图标配色、`Thread Tree` 展示同工作区派发子线程且折叠已完成项），最后推送分支并正式提审 PR（`Closes #7`、`Closes #8`、`Closes #9`、`Closes #10`）。
