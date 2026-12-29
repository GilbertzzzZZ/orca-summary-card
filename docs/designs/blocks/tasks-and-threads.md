---
status: active
---

# 区块 4 设计：Tasks & Threads（当前任务、同工作区对话与家族树）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

把当前 thread 正在推进的步骤、同工作区其他可识别对话以及纵向父子血缘集中呈现，并用水平分隔符清晰拆成两组，避免同工作区活动与纵向家族树混在一起。

## 呈现内容与交互设计

本区块由水平分隔符拆为上下两组；两组均无数据时整个区块自动隐藏，仅一组有数据时不显示分隔符。

### 上组：当前任务与同工作区对话（`TASKS & SIDE CHATS`）

- **`Current Task`（2026-12-29 调整）**：
  - 只显示当前有效对话段（当前 `epoch` 且晚于 `/clear` 边界 `context_boundary`）正在进行的那一组任务步骤，不显示历史或已删除计划；无任务时自动隐藏。
  - **默认展开与收起同行摘要**：头行左侧显示 `Current Task` + 完成数 `已完成/总数` + 展开/收起箭头，展开时下方直接展示完整步骤清单；收起时将摘要（如 `All done` 或当前进行中步骤）显示在同一头行右侧，不再额外占第二行，也不放跳转 Orca 原生 `view.tasks` 的按钮（两者语义不同）。
  - **步骤状态图标**：各步骤状态标记统一使用内置 SVG 图标（完成勾选、进行中指示、待办空心圈、跳过短横、失败感叹图标），不再使用 `[x]`、`[ ]`、`[>]` 等纯文本方括号。
- **`Side chats`（2026-12-29 调整）**：
  - 展示同工作区其他可识别对话（排除当前对话与纳入 `Thread Tree` 的派发及子代理成员，默认最多显示前 5 条，其余折叠）。
  - **Fork 对话归属与标签（已确定）**：同工作区 `agent_session_records.forkedFrom` 产生的分叉对话不再归入 `Thread Tree` 父子层级，而是保留在平级 `Side chats` 中展示，并附加清晰的 `Fork` 标签（悬停提示来源对话标题）。
  - 每行显示状态圆点、截断标题、可选 `Fork` 标签与状态词（`Working` / `Waiting` / `Done`），无其他对话时自动隐藏。

### 下组：线程家族树（`THREAD TREE`）

- 与上组之间使用水平分隔符隔开，将 `Parent`（祖先链）与多级 `Subthreads` 合为一棵连续树。
- **严格限定当前工作区内（不混入工作区层级）**：
  - 仅展示当前工作区内线程之间的纵向派发与子代理关系（`orchestration.db` 的 `worker-start` 父子派发 + 当前会话内子代理），不再将 `forkedFrom` 混作父子边；跨工作区的父子派发或工作区树层级一律不混入 `Thread Tree`，遇到跨工作区边界即停止向上或向下延伸。
- **已确认规则（方案 A + 活跃优先折叠 + 树线增强 + 点击聚焦与恢复按钮）**：
  - 当前 thread 以实心圆点 `●` 与 `(Now)` 高亮定位。
  - 向下从当前 thread 出发递归展示同工作区派发子线程（多轮 follow-up 按 `assignee_orca_session_id` 去重）与会话内子代理，附状态圆点与状态词。
  - **连接线视觉增强（2026-12-29 确认）**：显著增强树形竖线对比度，并为每个子节点与折叠按钮补齐清晰的 **横向连接线**（`├─` / `└─` 形态的 CSS 伪元素或 SVG 连线），避免只剩极淡竖线导致层级难以辨认。
  - **点击跳转与行尾功能按钮（2026-12-29 确认）**：节点存在活跃 `terminalId` 时点击直接调用 `terminal.focus({ terminalId })` 聚焦跳转，行尾悬停露出轻量 SVG 图标按钮 `Resume`（使用 Provider 原生 `resumeSessionId` 调用 `agent.resume` 在当前工作区恢复打开）与 `Resume in new worktree`（仅 Git 项目可用，前置检查运行状态后调用 `workspace.create` + `agent.resume` 在新 worktree 中恢复），插件清单相应新增 `agent:launch`、`workspace:write` 与 `workspace:create` 权限。
  - **子项折叠与排序规则（2026-12-29 对齐 Orca 左侧导航栏）**：以页面是否仍打开（`agent_session_tabs` 索引或存在活动终端 `terminalId`）决定默认显隐，而非按任务完成状态折叠；仍打开的线程（及存在打开后代的中间父节点）默认直接展开，已关闭且无打开后代的节点归入底部 `Show N closed` / `Hide closed` 折叠区；同级节点默认按 `journal_chat_state.last_activity_at`（`last active`）倒序排列。
  - **常驻子线程状态保护**：编排派发仍处于打开态（`dispatch_contexts.status IN ('pending','dispatched')` 或 `worker_dispatches.state IN ('starting','ready')`，或存在 `question_threads` 待回复提问）时，即使 `agents.list` 因回合结束返回 `done`，仍保留为 `waiting` 而非降级为 `done`。
  - 向上祖先展示：当前处于第 1 层时直接作为树根；处于第 2–3 层时完整展示 `Root → Parent → Current`；处于第 4 层及以上时保留根祖先与直接父级，中间层折叠为 `... (N ancestors, click to expand)`，点击可展开完整祖先链。
- 既无同工作区父级也无子线程/子代理时，下组整组自动隐藏。
- **远程工作区报错修复（已确定）**：`agents.list({ workspaceId })` 在未命中本机索引的远程配对工作区上会返回 `selector_not_found`；遇到该错误或已确认处于远程工作区时直接回退无参 `agents.list()` 或安静隐藏，绝不渲染红色错误框 `Side chats unavailable` 与无效 `Retry` 按钮。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 同工作区 `Side chats` 列表、状态与 `Fork` 标记 | 仅呈现 + 补充开发 | Host API `agents.list` + 事件 `agent.status.changed` + `agent_session_records`（`adopted_native_id` 索引） | 官方推送，最多返回 50 条；配合 `agent_session_records_adopted_native` 索引映射原生会话 ID，严格排除当前与同工作区派发树成员，并为 `forkedFrom` 分叉对话标注 `Fork` 标签与来源标题 |
| `Current Task` 步骤摘要（对标 Orca 原生 `Tasks` 栏） | 功能 + 呈现 · 补充开发 | 共享 `sqlite-readonly.ts` 只读 `agent-session-domain.db`（`journal_chat_state` + `journal_items`） | **已核实未暴露**：官方 Host API 无此字段，`orca agent read --json` 裁掉了工具参数；须统一约束 `epoch`、`hidden=0`、`root=1`、`sequence > context_boundary` 读取 `tool-call`（`todowrite`/`update_plan`/`update_steps`）与 `status` 计划帧（Codex `notification:turn/plan/updated`、Antigravity `plan`/`plan_update`/`plan_removed`），按 `(sequence, sequence_index, ordinal)` 顺序回放并处理失败调用、清除与截断帧 |
| `Thread Tree` 祖先链与子孙关系（已确认范围） | 功能 + 呈现 · 补充开发 | 共享 `sqlite-readonly.ts` 只读 `orchestration.db`（`dispatch_contexts` + `worker_dispatches` + `tasks` + `question_threads`）与 `agent-session-domain.db`（`agent_session_records`、`agent_session_tabs`、`journal_chat_state.last_activity_at`、`journal_item_subagent_names`、`journal_items`） | 仅限当前工作区内（按 `worktree_id` / `location.workspaceId` 严格过滤），按 `agent_session_tabs` 判定打开/关闭页签并按 `last_activity_at` 倒序排列；融合同工作区 `worker-start` 派发父子线程与会话内子代理（不再混入 `forkedFrom`）；解析 `resumeSessionId` 供恢复按钮使用 |

## 性能与维护损耗评估（原则 2）

- **严禁全表扫描与精确索引约定**：
  - `Current Task` 两步索引查：（1）主键查 `journal_chat_state` 取 `epoch` 与 `context_boundary`；（2）两类查询统一约束 `(session_id, epoch, hidden=0, root=1, sequence > context_boundary)` 分别读取 `tool-call` 与 `status` 计划帧，按 `(sequence, sequence_index, ordinal)` 排序回放并施加单次读取行数（≤ 200 行）与字节（≤ 512 KiB）预算，超限标示摘要不完整；以 `EXPLAIN QUERY PLAN` 实测确认走索引（验收上限 < 10 ms）。
  - `Thread Tree` 编排派发查询只读本机 `orchestration.db`（独立 `.db` + `-wal` 双指纹缓存与 `readOnly: true`），通过 `PRAGMA index_list` 验证原生索引 `idx_dispatch_assignee_orca_session_id` 与 `idx_dispatch_creator_orca_session_id` 存在后以 `INDEXED BY` 定向查询，单次受有界行数/字节预算限制，缺库或结构变化时零报错静默跳过。
  - `Side chats` 的 `Fork` 标签与 `Thread Tree` 节点的原生 `resumeSessionId` 均仅按 `adopted_native_id` 索引或 `session_id` 主键定向查询（零全表扫描），超上限时安全省略标记。
  - 会话内子代理按 `(session_id, epoch, ...)` 走 `journal_item_subagent_names` 与 `journal_items_producer_parent` 索引，按子代理标识独立解析各子代理块状态，无法区分时显示 `unknown`；同样受单次行/字节同步读取预算约束。
  - WAL 指纹统一由 `sqlite-readonly.ts` 同时校验 `.db` + `.db-wal`，并随 `ui.presence` 面板关闭自动休眠。
- **诚实口径与降级预案**：
  - `Current Task` 第一版定位为「基于本机 Orca 会话库的尽力同步任务摘要」，不虚称在任意未来版本 100% 永不偏差；若 Orca 升级改动表结构或运行时无 `node:sqlite`，仅降级/隐藏对应子模块，绝不影响 `Side chats` 与其他 6 个区块。

## 独立故障隔离边界（原则 3）

- 区块 4 内部拆为三个互不阻塞的子采集器：`side-chats`（官方 API）、`current-task`（DB 索引查询）、`thread-tree`（DB 主键与有界缓存查询）。
- 任一子采集器报错、超体积或表结构不兼容，仅隐藏或降级该子部分，并设循环引用深度保护（上限 16 层）防损坏数据死循环。
- 远程工作区无法读取远端 `agent-session-domain.db` 或 `agents.list({ workspaceId })` 返回 `selector_not_found` 时，先尝试无参 `agents.list()`，仍为空时安静隐藏，绝不报红错。

## 状态示意

```text
# 第 3 层常规态（Current Task 默认展开 + SVG 图标 + Side chats Fork 标签 + 清晰树线）
+--------------------------------------------------+
| TASKS & SIDE CHATS                               |
| Current Task                         2/4 ▾ <list>|
|   <check> Align quota bar layout                 |
|   <play>  Refine thread tree lines               |
|   <dot>   Add GPU meter bar                      |
| Side chats                                       |
|   (o) docs-sync [Fork]                     Done  |
|   (*) research-orca-api                 Working  |
| - - - - - - - - - - - - - - - - - - - - - - - -  |
| THREAD TREE (L3)                                 |
| ┌ Team Leader - Plugins                          |
| │ └─ Worker - Summary Card                       |
| │    └─ ● feat: summary card layout plan  (Now)  |
| │       ├─ (*) check-quota-schema       Working  |
| │       │  └─ (o) verify-bucket-fields     Done  |
| │       └─ (!) check-git-diff           Waiting  |
+--------------------------------------------------+

# 第 5 层祖先折叠态
+--------------------------------------------------+
| THREAD TREE (L5)                                 |
| ┌ Team Leader - Plugins                          |
| │ └─ ... (2 ancestors, click to expand)          |
| │    └─ Worker - Quota Research                  |
| │       └─ ● verify-bucket-fields         (Now)  |
| │          └─ (*) parse-cli-json        Working  |
+--------------------------------------------------+
```

## 待确认项

- 无（`Current Task` 行尾打开原生 `view.tasks` 图标及 `Side chats` 统一点击聚焦与 `Resume` 交互已确认，见 [UI 呈现与整体交互设计](../ui-and-interaction.md)）。
