---
status: completed
---

# 批次 5 实施 Plan：当前任务、线程家族树与整体验收（PR 5）

Design: ../../designs/blocks/tasks-and-threads.md, ../../designs/summary-card.md

## 已确认默认口径（2026-12-28）

- 区块 4 点击 `Side chats` 或 `Thread Tree` 节点保持纯只读，不申请额外 `workspace:write` 权限。
- 正式发布同时创建 `YYYY-MM-DD` 日期标签与同提交 `vYYYY.<M><DD>.<当日序号>` 兼容标签供 Orca Git 安装器自动更新。

## 目标与范围

完成依赖 Orca 本机私有数据库的最后两块高复杂度积木，接入区块 4 预留插槽并补全 `Side chats` 的严格平级过滤；在 Stage 2、3、4 全部合入后完成全 7 区块实机验收、单区块故障注入演练与首个正式日期版本发布：

- **区块 4 上组补全（`Current Task`）**：定位为「基于本机 Orca 会话库的尽力同步任务摘要」；先按主键查 `journal_chat_state` 取当前 `epoch` 与 `context_boundary`，再通过复合部分索引读取当前有效段的 `tool-call`（`todowrite`、`update_plan`、`update_steps`）与 `status` 计划帧（Codex `notification:turn/plan/updated`、Antigravity `plan`/`plan_update`/`plan_removed`），过滤失败调用、已清除计划与子代理任务。
- **区块 4 下组（`Thread Tree`）**：加水平分隔符，将 `Parent` 与多级 `Subthreads` 合为一棵连续家族树，落实已确认的 **方案 A**（3 层以内完整展示 `Root → Parent → Current`，4 层及以上折叠中间祖先为 `... (N ancestors, click to expand)`）与已确认范围（`forkedFrom` 加会话内子代理），严禁切换 thread 时全表扫描 `agent_session_records`。
- **区块 4 上组 `Side chats` 升级**：复用 `Thread Tree` 血缘关系，在同工作区对话中剔除父子血缘节点，升级为严格平级对话列表。
- **整体验收与发布准备（依赖 Stage 2、3、4 全部合入）**：7 区块全量联调、单区块故障注入、发布提交树入口核验、文档状态提炼与 6 份 Plan 归档。

## Global Constraints

- **常驻进程与只读数据库**：复用单常驻 worker 与批次 1 的 `src/core/sqlite-readonly.ts`（动态 `node:sqlite` + `.db`+`-wal` 双指纹 + `readOnly: true` + `timeout: 250`），绝不静态导入驱动、不创建写锁或修改 WAL。
- **用户数**：个人桌面端单用户。
- **调用频率与同步查询预算**：两路采集器共享同一次 `session-db.ts` 指纹检查（仅面板 `ui.presence` 存活态每 2–3 秒检测，不各自建独立轮询）；**严禁对 `journal_items` 或 `agent_session_records` 在 thread 切换路径上执行全表扫描**；除锁等待 `timeout: 250` 外，单次同步查询强制施加行数（≤ 200 行）、载荷字节（≤ 512 KiB）与回放条数预算，超限时标示摘要不完整（若实测仍超预算则隔离 DB 读取或裁剪该能力）；常规索引查询验收上限 < 10 ms，并用 `EXPLAIN QUERY PLAN` 实测确认命中预期索引。
- **失败代价**：Orca 升级改动私有表结构、字段或运行时无 `node:sqlite` 时，仅降级/隐藏对应子模块（`Current Task` 或 `Thread Tree`），绝不影响 `Side chats` 与其他 6 个区块；家族树强制循环引用深度上限（16 层）与单区块 32 KiB 体积保护。

## 交付文件与模块边界

- **本机会话库只读适配层（`src/blocks/tasks-and-threads/`）**：
  - `types.ts`：补充 `CurrentTaskSnapshot` 与 `ThreadTreeSnapshot`（含截断与深度标记）。
  - `session-db.ts`：基于 `src/core/sqlite-readonly.ts` 封装 `agent-session-domain.db` 的共享指纹检测、表/列结构探针与主键读取 `journal_chat_state(epoch, context_boundary)`；两路采集器共用同一打开/缓存周期。
  - `current-task-collector.ts`：两类查询统一约束 `session_id = ? AND epoch = ? AND hidden = 0 AND root = 1 AND sequence > context_boundary`，按 `(sequence, sequence_index, ordinal)` 顺序分别读取 `tool-call`（`todowrite`/`update_plan`/`update_steps`，过滤 `state === 'failed'`）与 `status` 计划帧（Codex `notification:turn/plan/updated`、Antigravity `plan`/`plan_update`/`plan_removed`），处理截断帧与单次行/字节回放预算，超限时标示摘要不完整。
  - `thread-tree-collector.ts`：祖先链按 `session_id` 主键逐级查 `agent_session_records` 读取 `record.forkedFrom?.sessionId`（O(深度)，循环引用上限 16 层）；分叉子孙采用有上限（如最多缓存最近 200 条记录、后台低频增量更新）的反向索引表，超上限时诚实标记截断；会话内子代理结合当前 `epoch` 查询 `journal_item_subagent_names` 与 `journal_items_producer_parent` 索引，按 `subagent_id` 读取各子代理在对应消息块中的独立状态（不以整行 `live_work` 混推同组多个子代理，无法区分时显示 `unknown`）；落实方案 A 的 4 层及以上中间祖先折叠。
  - `collector.ts` & `view.ts`（接入批次 2 预留插槽）：将 `current-task`、`side-chats`（叠加严格平级过滤）、`thread-tree` 三个独立容错子采集器汇总输出；视图层补齐水平分隔符、任务步骤展开/收起交互、第 3 层与第 5 层祖先折叠/展开交互。
- **自动化测试与验收（`tests/blocks/`）**：
  - `tests/blocks/session-db.test.ts`：覆盖只读打开、WAL 双指纹变更命中、表结构探针失配软降级与 `journal_chat_state` 读取。
  - `tests/blocks/current-task.test.ts`：覆盖 3 工具归一化（含字符串编码 JSON `steps`）、Codex/Antigravity `status` 计划帧与 `plan_removed` 清除、`/clear` 后 `context_boundary` 隔离、主子代理混合计划（验证 `root=1` 不串入子代理任务）、同序号排序、截断帧与行/字节预算超限降级、失败调用排除、`EXPLAIN QUERY PLAN` 命中索引验证与无任务隐藏。
  - `tests/blocks/thread-tree.test.ts`：覆盖 `record.forkedFrom.sessionId` 对象读取、第 1/2/3 层全展、第 5 层中间祖先折叠与点击展开、循环引用保护、有界分叉缓存截断提示，以及同组多个子代理状态不同时的逐个独立状态解析与 `unknown` 降级。
  - `tests/blocks/tasks-and-threads-view.test.ts`：覆盖三路子模块独立报错隔离、水平分隔符显隐逻辑、严格平级 `Side chats` 过滤与折叠交互。

## 执行批次

本批次拆分为 1 个串行 DB 适配批 + 1 个 2 路并行采集器批 + 1 个串行视图集成与全量验收批（批 5.1–5.2 可在 Stage 2 合入后启动；批 5.3 须待 Stage 2、3、4 全部合入后执行）：

1. **批 5.1（串行，私有库只读基础设施）**：
   - 文件边界：`src/blocks/tasks-and-threads/session-db.ts`、`src/blocks/tasks-and-threads/types.ts`、`tests/blocks/session-db.test.ts`。
   - 批后主代理验证：只读打开、WAL 双指纹与表结构探针测试通过，确认绝不创建写锁或修改 WAL。
2. **批 5.2（2 路并行，任务与家族树采集器）**：
   - 子任务 A（`Current Task` 采集）：`src/blocks/tasks-and-threads/current-task-collector.ts`、`tests/blocks/current-task.test.ts`。
   - 子任务 B（`Thread Tree` 家族树与方案 A 折叠）：`src/blocks/tasks-and-threads/thread-tree-collector.ts`、`tests/blocks/thread-tree.test.ts`。
   - 批后主代理验证：两路共享 `session-db.ts` 周期无重复全库轮询，`EXPLAIN QUERY PLAN` 命中索引且单次查询 < 10 ms，全部单元测试通过。
3. **批 5.3（串行，视图集成、全量 7 区块验收与发布准备，依赖 Stage 2、3、4 全部合入）**：
   - 文件边界：`src/blocks/tasks-and-threads/collector.ts`、`src/blocks/tasks-and-threads/view.ts`、`src/blocks/tasks-and-threads/side-chats-collector.ts`、`tests/blocks/tasks-and-threads-view.test.ts`、`orca-plugin.json`（更新正式日期映射版本号）、`docs/designs/*`（提炼长期变动）与 `docs/plans/_archive/*`（归档全部 6 份已完成 Plan）。
   - 批后主代理验证：运行 `tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json` 与全量单测；核验发布提交树包含清单引用的全部 `.ts` 入口文件；在本机 Orca 实机验证 7 区块常规态、空态、远程降级态与单区块故障注入隔离（人为令任一区块抛错/超时/超体积，确认其余 6 区块正常刷新且插件不崩溃）。
