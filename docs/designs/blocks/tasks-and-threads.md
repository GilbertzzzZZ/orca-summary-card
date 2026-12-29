---
status: active
---

# 区块 4 设计：Tasks & Threads（工作区线程树与当前任务）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

位于 `Workspace Repos` 区块正下方，用水平分隔符将 **全工作区统一线程树（`Thread Tree`）** 与 **当前任务步骤（`Current Task`）** 拆成上下两组；取消插件自造的 `Side chats` 概念，完全对齐 Orca 左侧导航栏的线程与 Fork 语义。

## 呈现内容与交互设计

本区块由水平分隔符拆为上下两组；两组均无数据时整个区块自动隐藏，仅一组有数据时不显示分隔符。

### 上组：全工作区线程树（`Thread Tree`）

- **始终从 L1 根节点完整渲染**：无论当前停在 L1、L2、L3 还是 L4 的哪一个页面，树结构均向上追溯至 L1 根节点再向下完整展开（含全部同树兄弟与堂兄弟分支），切页时仅移动当前页的整行高亮与左侧 `2px` 主色竖条，不再丢失树结构。
- **统一收纳 Fork 与独立根对话（无 `Side chats`）**：
  - Orca 原生 `/btw` 与 `/side` 底层统一走 Fork 建会话流程（带 `forkedFrom` 来源）；所有同工作区 Fork 对话统一带 `Fork` 标签直接挂在来源父线程之下。
  - 同工作区内彼此独立的根对话直接并列展示为 L1 根节点，按打开状态与 `journal_chat_state.last_activity_at`（`last active`）倒序排列。
- **严格限定当前工作区内（不混入工作区层级）**：仅展示当前工作区内线程之间的派发（`orchestration.db`）、分叉（`forkedFrom`）与会话内子代理关系；跨工作区边界即停止向上或向下延伸。
- **单一职责的视觉语言（融合角标）与原生状态直通**：
  - **15 px 当前服务商图标 + 右下角 8 px 状态圆点角标**：每个可识别服务商的节点在 16×16 标记槽内复用 Orca 原生服务商图标，并把带背景描边的 8 px 彩色状态圆点压在图标右下角（工作蓝点 `Working`、等待琥珀点 `Waiting`、完成绿点 `Done`、未知灰点）；缺少服务商信息时自动退回纯状态圆点；会话内子代理沿用所属会话的服务商图标。
  - **悬停补全模型与最近切换来源**：悬停节点标题或图标槽时，在提示中展示当前服务商与模型名（`Provider · Model`），存在 `providerSwitchDivider` 切换记录时追加最近一次切换来源（`Switched from ...`）。
  - **整行高亮 + 左侧 `2px` 竖条表示当前页**：当前聚焦页用整行柔和圆角底色、`2px` 左侧主色竖条与加粗标题明确标识，右侧仅保留悬停显现的恢复操作图标，大幅释放标题可读宽度。
  - **全宽内部分割线与垂直居中**：`Thread Tree` 与 `Current Task` 之间采用全宽淡化内部分割线（两端无缝贯通，无 12 px 断裂），`Current Task` 收起态在上下两条横线之间严格垂直居中（上下留白均为 10 px）。
  - 状态词严格直通 Orca 原生 `agents.list`，不做人造 `Waiting` 覆写。
  - **像素居中树线**：竖向主干按半线宽精准居中于父节点 16 px 标记槽正下方并向上收紧间距，横向分支臂无拐角叠色、垂直居中衔接 28 px 固定单行高度（可点击长标题强制单行省略防撑高换行）。
  - **点击跳转与行尾功能按钮**：节点存在活跃 `terminalId` 时点击直接调用 `terminal.focus({ terminalId })` 聚焦跳转；行尾图标按钮与 Orca 原生命名一致，分别为 `Resume in New Terminal`（调用 `agent.resume` 在当前工作区新终端恢复）与 `Resume in New Worktree`（前置检查运行状态后调用 `workspace.create` + `agent.resume` 在新 worktree 终端中恢复）。
  - **子项折叠与排序规则**：以页面是否仍打开（`agent_session_tabs` 索引、活动终端 `terminalId` 或 `isCurrent` 当前页）决定默认显隐；仍打开的线程及其祖先路径默认展开，已关闭且无打开后代的节点归入底部 `Show N closed` / `Hide closed` 折叠区；同级按 `last_activity_at` 倒序排列。
- 既无多根对话、无父子关系也无会话内子代理时，上组自动隐藏。
- **远程配对工作区按能力统一展示**：远程配对工作区不读本机 SQLite，直接通过 `orca agent list --worktree <selector> --environment <envId> --json` 拉取远端同工作区活跃对话并复用同一套 `Thread Tree` 融合角标视图展示（不再触发本地 `agents.list` 的 `selector_not_found`）；未配对或远端离线时安静隐藏，绝不渲染红色错误框与无效 `Retry` 按钮。

### 下组：当前任务（`Current Task`）

- 只显示当前有效对话段（当前 `epoch` 且晚于 `/clear` 边界 `context_boundary`）正在进行的那一组任务步骤，不显示历史或已删除计划；无任务时自动隐藏。
- **默认收起与状态语义色**：默认收起步骤清单；存在进行中步骤时下方仅预览当前进行中的那一条（黄色图标），全部完成时在头行右侧内联显示绿色 `All done`；展开后完整展示清单并按状态区分配色（进行中黄色、待办/等待橙色、完成绿色、失败红色、跳过灰色）；不放跳转 Orca 原生 `view.tasks` 的按钮。
- **步骤状态与折叠箭头对齐**：各步骤状态标记统一使用内置 SVG 图标，标题右侧折叠箭头使用 `inline-flex` 居中容器避免基线偏低。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 同工作区活跃对话与原生状态 | 仅呈现 · 直接调用 | Host API `agents.list` + 事件 `agent.status.changed` | 官方推送，最多返回 50 条；状态词严格直通原生，不做人造覆写，并经 `adopted_native_id` 映射回 Orca 会话 ID 叠加入 `Thread Tree` |
| `Current Task` 步骤摘要 | 功能 + 呈现 · 补充开发 | 共享 `sqlite-readonly.ts` 只读 `agent-session-domain.db`（`journal_chat_state` + `journal_items`） | 官方 Host API 未暴露；统一约束 `epoch`、`hidden=0`、`root=1`、`sequence > context_boundary` 读取 `tool-call`（`todowrite`/`update_plan`/`update_steps`）与 `status` 计划帧（Codex `notification:turn/plan/updated`、Antigravity `plan`/`plan_update`/`plan_removed`），按 `(sequence, sequence_index, ordinal)` 顺序回放并处理失败调用、清除与截断帧 |
| `Thread Tree` 全工作区线程树 | 功能 + 呈现 · 补充开发 | 共享 `sqlite-readonly.ts` 只读 `orchestration.db`（`dispatch_contexts` + `worker_dispatches` + `tasks` + `question_threads`）与 `agent-session-domain.db`（`agent_session_records`、`agent_session_tabs`、`journal_chat_state.last_activity_at`、`journal_item_subagent_names`、`journal_items`） | 仅限当前工作区内（按 `worktree_id` / `location.workspaceId` 严格过滤），始终锚定 L1 根节点，统一融合 `worker-start` 派发父子线程、带 `Fork` 标签的 `forkedFrom` 分叉对话、会话内子代理与同工作区独立根对话；同步从已读 `agent_session_records` 提取当前服务商、模型名与最近一次 `providerSwitchDivider` 切换来源；按 `agent_session_tabs` 判定打开/关闭页签并按 `last_activity_at` 倒序排列；解析原生 `resumeSessionId` 供恢复按钮使用 |

## 性能与维护损耗评估（原则 2）

- **严禁全表扫描与精确索引约定**：
  - `Current Task` 两步索引查：（1）主键查 `journal_chat_state` 取 `epoch` 与 `context_boundary`；（2）两类查询统一约束 `(session_id, epoch, hidden=0, root=1, sequence > context_boundary)` 分别读取 `tool-call` 与 `status` 计划帧，按 `(sequence, sequence_index, ordinal)` 排序回放并施加单次读取行数（≤ 200 行）与字节（≤ 512 KiB）预算，超限标示摘要不完整；以 `EXPLAIN QUERY PLAN` 实测确认走索引（验收上限 < 10 ms）。
  - `Thread Tree` 编排派发查询只读本机 `orchestration.db`（独立 `.db` + `-wal` 双指纹缓存与 `readOnly: true`），通过 `PRAGMA index_list` 验证原生索引 `idx_dispatch_assignee_orca_session_id` 与 `idx_dispatch_creator_orca_session_id` 存在后以 `INDEXED BY` 定向查询，单次受有界行数/字节预算限制，缺库或结构变化时零报错静默跳过。
  - `Thread Tree` 节点的 `Fork` 标记与原生 `resumeSessionId` 均仅按 `adopted_native_id` 索引或 `session_id` 主键定向查询（零全表扫描），超上限时安全省略标记。
  - 会话内子代理按 `(session_id, epoch, ...)` 走 `journal_item_subagent_names` 与 `journal_items_producer_parent` 索引，按子代理标识独立解析各子代理块状态，无法区分时显示 `unknown`；同样受单次行/字节同步读取预算约束。
  - WAL 指纹统一由 `sqlite-readonly.ts` 同时校验 `.db` + `.db-wal`，并随 `ui.presence` 面板关闭自动休眠。
- **诚实口径与降级预案**：
  - `Current Task` 定位为「基于本机 Orca 会话库的尽力同步任务摘要」，不虚称在任意未来版本 100% 永不偏差；若 Orca 升级改动表结构或运行时无 `node:sqlite`，仅降级/隐藏对应子模块，绝不影响 `Thread Tree` 与其他 6 个区块。

## 独立故障隔离边界（原则 3）

- 区块 4 内部拆为互不阻塞的子采集器：`agents.list` 实时状态、`current-task`（DB 索引查询）、`thread-tree`（DB 主键与有界缓存查询）。
- 任一子采集器报错、超体积或表结构不兼容，仅隐藏或降级该子部分，并设循环引用深度保护（上限 16 层）防损坏数据死循环。
- 远程工作区无法读取远端 `agent-session-domain.db` 时跳过本地库读取，已配对主机走 `orca agent list --environment` 展示远端活跃线程，未配对或离线时安静隐藏，绝不报红错。

## 状态示意

```text
# 常规态（上组 L1 根统一线程树方案 A + 全宽淡化内部分割线 + 下组默认收起 Current Task）
+--------------------------------------------------+
| Tasks & Threads                                  |
| Thread Tree (L1)                                 |
| |● Team Leader - Plugins                         |
| ├── ● Worker - Summary Card               ▷  ⊞   |
| │   ├── ● check-quota-schema              ▷  ⊞   |
| │   └── ● docs-sync [Fork]                ▷  ⊞   |
| └── Show 12 closed                               |
| ------------------------------------------------ |
| Current Task 4/4 >                      All done |
+--------------------------------------------------+

# 有进行中步骤时的 Current Task 折叠预览态
+--------------------------------------------------+
| Current Task 2/4 >                               |
|   <play>  Refine thread tree lines               |
+--------------------------------------------------+
```

## 待确认项

- 无（已取消自造 `Side chats` 与 `Current Task` 的原生 `view.tasks` 按钮，采用方案 A 单一职责视觉语言与全宽无缝内部分割线，见 [UI 呈现与整体交互设计](../ui-and-interaction.md)）。
