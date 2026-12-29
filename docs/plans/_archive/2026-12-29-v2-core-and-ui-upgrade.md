---
status: completed
---

# Plan: Summary Card V2 Core Upgrade, Bug Fixes & UI/Interaction Polish

Design: [Summary Card Total Design](../../designs/summary-card.md), [UI 呈现与整体交互设计](../../designs/ui-and-interaction.md), [Context](../../designs/blocks/context.md), [Workspace Repos](../../designs/blocks/workspace-repos.md), [Issues & PRs](../../designs/blocks/issues-and-prs.md), [Tasks & Threads](../../designs/blocks/tasks-and-threads.md), [Quota](../../designs/blocks/quota.md), [Host](../../designs/blocks/machine.md)

## Goal

分两个清晰阶段一次性完成 Summary Card 全部已确认升级、实机缺陷修复以及独立 UI 呈现与整体交互优化：

1. **阶段 1（核心功能补齐与实机缺陷修复）**：
   - 重定义 `Context` 区块数据源（纯复用本机 `agent-session-domain.db` 的 `journal_items` 走 `INDEXED BY journal_items_kind` 倒序读取最新 `kind = 'turn'` 与 `agent_session_records`，完整覆盖 Claude 原生明细分类、自动压缩阈值、Codex 报告与 Antigravity 估算窗口）。
   - 修复 `Host`（原 `Machine`）CPU 微窗口 80% 至 100% 虚高与休眠唤醒闪横幅缺陷，补齐启动缓存芯片副标题、macOS Apple Silicon `ioreg` 免 root GPU 占比与 Worker 纯内存环形缓冲区趋势历史（约 30 至 60 分钟，零写盘）。
   - 修复 `Tasks & Threads` 两处实机缺陷：将 `forkedFrom` 分叉对话移回平级 `Side chats` 并标注 `Fork` 标签；修复查看远程配对工作区时 `agents.list({ workspaceId })` 触发 `selector_not_found` 报红错、`Host: unknown` 与重复警告横幅问题。
   - 补齐 `Quota` 完整账号显示、`5H` / `7D` 大写与排序、`D` / `H` 大写 `m` 小写倒计时；补齐 `Issues & PRs` PR 评论数 GraphQL 采集；补齐 `Workspace Repos` 的 `Workspace` 与 `Chat` 身份透传；新增 `agent:launch`、`workspace:write` 与 `workspace:create` 清单权限及 Worker 交互 IPC 处理器（聚焦、同工作区恢复、新建 worktree 恢复、执行内置视图命令）。
2. **阶段 2（独立 UI 呈现与整体交互优化）**：
   - 统一样式跟随 Orca 的 Interface font（`--orca-font-sans`）、等宽字体（`--orca-font-mono`）、相对 `rem` 字号与 UI 缩放。
   - 建立现成轻量矢量图标库（Lucide 16×16 线性 SVG + 14 家精简 Provider SVG），全卡禁用 emoji。
   - 升级面板壳零抖动刷新机制（作用域切换 Stale-While-Revalidate 禁交互加兜底清理、同作用域数据指纹去重、前后均为 `ready` 时走原地增量补丁 `patch()`）并调整右侧栏区块顺序为 `Workspace Repos` → `Issues & PRs` → `Tasks & Threads` → `Context` → `Quota` → `Host`。
   - 落地全卡 6 大区块的新排版与完整交互矩阵（含 `Workspace Repos` 绿/红默认增删色与平级附加仓、`Issues & PRs` 编号前置定宽与评论图标、`Tasks & Threads` `Current Task` 默认展开 + SVG 状态图标 + 增强树线 + 悬停按钮、`Context` 折叠明细与高占用复制 `/compact`、`Quota` 双定宽右列、`Host` 定宽 ` / ` 与单行/一键趋势图展开）。

## Global Constraints

- **进程数**：单 Orca Worker 进程 + 独立 HTML Panel 沙箱，不新增常驻后台守护进程。
- **用户数**：单机本地桌面用户，仅读取本机 Orca 现成状态与已配对环境元数据，不跨机同步数据库。
- **调用频率**：`Context` 身份跟随 1.8 s；`Tasks & Threads` 2.5 s（WAL 指纹未变 0 ms 命中）；`Host` 固定 8 s（面板关闭停表，最小 CPU 采样间隔 ≥ 1 s）；`Issues & PRs` 120 s；`Quota` 105 s；远端环境名映射按需懒缓存 5 分钟。
- **失败代价**：单区块异常仅限区块内隔离，绝不影响其他区块；SQLite 一律只读 + `.db` / `-wal` 双指纹 + 显式索引与行/字节预算；面板侧严格零 `node:*` 导入与零 `innerHTML`；单区块快照体积 ≤ 32 KiB、对象数 ≤ 1,000；公开仓库严格零私有/个人/公司信息。

## Technical Contracts

### Stage 1 — Core Data, Bug Fixes & Host Capabilities

#### Track 1A-1 — Context Block DB Reader & Collector

- `src/blocks/context/types.ts` & `view.ts`（阶段 1 最小空安全兼容）：
  - 新增 `ContextCategoryItem`（`id`、`name`、`tokens`、`percent`、`deferred`）、`ContextWindowUsage`（`usedTokens`、`windowTokens`、`percent`、`autoCompactAtTokens`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens`、`durationMs`、`model`、`effort`、`categories`、`deferredCategories`、`freeSpaceTokens`、`freeSpacePercent`、`sourceKind: 'report' | 'estimate'`、`capturedAt`）。
  - 重构 `ContextBlockData` 新增 `readonly usage: ContextWindowUsage | null`；阶段 1 暂时保留旧版展示字段（`hostLabel?`、`workspaceName?`、`branch?`、`chatTitle?`、`tabKind?`）为可选属性，且 `collector.ts` 不再发射这些已弃用字段；同步由 Worker 1A-1 给 `src/blocks/context/view.ts` 补 `data.hostLabel ?? ''`、`data.workspaceName ?? null` 等空安全回退，保证 Batch 1B 编译与单测零 TS2345 报错，待 Batch 2B-2 替换新视图时直接删除旧可选字段。
- `src/blocks/context/context-usage-reader.ts`（新建，仅 Worker 侧）：
  - 复用 `src/core/sqlite-readonly.ts` 的 `withReadOnlyDatabase` 与 `.db` + `-wal` 双指纹缓存（`ContextUsageReader`）。
  - 严格索引读取：（1）主键查 `journal_chat_state` 取 `epoch` 与 `context_boundary`；（2）主键查 `agent_session_records` 取 `options.model`、`options.effort` 与 `provider`；（3）通过 `PRAGMA index_list(journal_items)` 验证 `journal_items_kind` 索引存在后，显式执行 `SELECT payload_json FROM journal_items INDEXED BY journal_items_kind WHERE session_id = ? AND epoch = ? AND hidden = 0 AND kind = 'turn' AND sequence > ? ORDER BY ordinal DESC LIMIT 20`（不加 `context_window = 1` 过滤，以完整覆盖 `context_window = 0` 的全部 Codex 会话并消除临时 B-Tree 排序，附加总字节 ≤ 256 KiB 预算），单次读取走 `SEARCH` 索引且严禁全表扫描。
  - 解析三家口径：跳过 `used.kind === 'unknown'` 的 turn 行继续向前匹配最近有效记录；`durationMs` 从 `payload.body.durationMs` 提取；`used.model` 缺失或为字面量 `'unknown'` 时回退 `agent_session_records.options.model`。
  - 解析 `used.kind === 'report'`（Claude / Codex）：提取 `usedTokens`、`windowTokens`、`percentage`、`autoCompactAtTokens` 与 `categories`（拆分普通项与 `deferred === true` 项；当 `categories` 已内置 `free_space` 时直接使用其数值，不与 `windowTokens - usedTokens` 冲突）。
  - 解析 `used.kind === 'estimate'`（Antigravity）：提取 `used.usage`（`inputTokens`、`outputTokens`、`cacheReadInputTokens`、`cacheCreationInputTokens`）与 `window.tokens`，计算 `usedTokens = inputTokens + cacheReadInputTokens + cacheCreationInputTokens + outputTokens` 与占比。
  - 缺库、缺索引、无有效 `contextUsage` 或 `node:sqlite` 不可用时安全返回 `null`，不报错不抛异常。
- `src/blocks/context/collector.ts`：
  - 继续保留 `ProfileStateReader` 并在每次采集最先完成 `bus.updateThreadIdentity(...)`（保证 `Workspace Repos`、`Tasks & Threads`、`Quota` 的活跃 thread 跟随不断链）。
  - **防重复并发读库**：调用 `const updated = bus.updateThreadIdentity(...)` 后，若 `updated === true` 或 `signal.aborted` 则直接返回（跳过本代次 `contextUsageReader.read(...)`），由已同步触发的新一代次执行唯一一次读库。
  - 在 `resolution.status === 'thread'` 且代次未变更时调用 `contextUsageReader.read(resolution.sessionId)`；读到有效 `usage` 返回 `status: 'ready'` 与 `ContextBlockData`；无活跃对话、远程工作区或尚无上下文记录时返回 `status: 'hidden'`。

#### Track 1A-2 — Host Accuracy Fix, Chip Info, GPU & In-Memory Trend Ring Buffer

- `src/blocks/machine/types.ts`：
  - `MachineMetricBar` 新增可选结构化展示字段 `usedText?: string | null`、`totalText?: string | null`、`unit?: string | null`（供 `Memory` / `Disk` 定宽 ` / ` 对齐）。
  - 新增 `HostChipInfo`（`brand`、`summary`、`detail`、`cpuCores`、`perfCores`、`effCores`、`gpuCores`、`arch`）与 `HostTrendHistory`（`timestamps: readonly number[]`、`cpu: readonly (number | null)[]`、`gpu: readonly (number | null)[]`、`memory: readonly (number | null)[]`、`disk: readonly (number | null)[]`、`windowMinutes: number`）。
  - `MachineBlockData` 新增 `gpu: MachineMetricBar`、`chip: HostChipInfo | null`、`history: HostTrendHistory | null`。
- `src/blocks/machine/local-vitals.ts`：
  - **CPU 准确度修复**：`CpuTimesSample` 新增 `sampledAt: number`；`SampleLocalVitalsOptions` 新增可选 `minCpuElapsedMs?: number`（默认 `1_000`）；`computeCpuPercent(prev, curr, minElapsedMs)` 校验 `curr.sampledAt - prev.sampledAt >= minElapsedMs` 且 `deltaTotal >= 100`；间隔不足时返回受检的 `'too-short'` 状态而非虚高百分比，且不覆写上一基线。
  - **静态芯片信息（启动读一次终身缓存）**：`readStaticHostChipInfo()` 在 macOS 一次性读 `sysctl`（`machdep.cpu.brand_string`、`hw.ncpu`、`hw.perflevel0.physicalcpu`、`hw.perflevel1.physicalcpu`）与 `ioreg -r -d 1 -w 0 -c IOAccelerator` 的 `gpu-core-count`，拼出紧凑副标题如 `Apple M4 · 10C (4P+6E) / 10G` 与完整 `detail`；Linux / Windows 回退 `os.cpus()[0].model` + 逻辑核数 + `process.arch`。
  - **GPU 占比采集**：`sampleGpuMetric()` 在 macOS 通过共享子进程池跑 `ioreg -r -d 1 -w 0 -c IOAccelerator`（超时 1.5 s），解析 `PerformanceStatistics` 内的 `"Device Utilization %"`（0 至 100 整数）；非 macOS 或解析缺失时返回 `UNAVAILABLE_METRIC` 且不计入全量失败。
  - **结构化斜杠数值**：`toUsageMetric` 产出 `usedText`、`totalText`、`unit: 'GB'` 以及带空格的回退 `valueText`（`${usedText} / ${totalText} GB`）。
- `src/blocks/machine/collector.ts`：
  - 保持 `refreshOnScopeChange: true`，并明确缓存命中与定时到期条件：仅当 `ctx.manual === true`、距上次有效采集已满 `pollIntervalMs`（默认 8,000 ms）、宿主机身份变化（`isRemote` / `hostConfirmedLocal` / `hostLabel`）、或本机挂载卷设备号变化（通过 `fs.statSync(targetPath).dev` 比较，失败回退路径比较）时才执行完整新采样；同主机同卷内切换 thread 直接返回最近有效缓存快照（0 ms、不向环形缓冲区追加重复点、绝不触发 CPU 微窗口重采）。
  - 维护最近有效 `lastValidCpuMetric` 与固定容量环形缓冲区（`MAX_HISTORY_POINTS = 240`，仅在真实新采样周期追加，每 8 s 一点 ≈ 32 分钟；满 240 点实测约 14.5 KiB 宿主字节、6 个对象，在 `tests/blocks/machine.test.ts` 中加入 `measureHostPayloadCost` 回归断言确保稳守 ≤ 32 KiB / ≤ 1,000 对象上限）。
  - 休眠唤醒基线过期时静默刷新基线并保留上次有效值或 `N/A` 占位，返回 `status: 'ready'` 而非 `degraded`，绝不闪现临时 `CPU unavailable` 黄色横幅。
  - 远程工作区返回 `status: 'ready'` + `{ state: 'remote-unavailable', hostLabel: ctx.scope.hostLabel, ... }`，彻底告别黄色警告框与无效 `Retry` 按钮。

#### Track 1A-3 — Tasks & Threads Fork Fix, Remote Error Fix & Action Metadata

- `src/blocks/tasks-and-threads/types.ts`：
  - `SideChatItem` 新增 `readonly isFork?: boolean`、`readonly forkedFromTitle?: string | null`、`readonly resumeSessionId?: string | null`、`readonly canResume?: boolean`。
  - `ThreadTreeNode` 与 `ThreadTreeData.ancestors` 项新增 `readonly terminalId?: string | null`、`readonly agent?: string | null`、`readonly resumeSessionId?: string | null`、`readonly canResume?: boolean`。
- `src/blocks/tasks-and-threads/thread-tree-collector.ts`、`side-chats-collector.ts`、`collector.ts`：
  - **Fork 归属修复**：`Thread Tree` 的父子边仅保留同工作区 `orchestration.db` 的 `worker-start` 派发关系与当前会话内子代理；停止把 `agent_session_records.forkedFrom` 当作纵向父子边画入 `Thread Tree`，也不将纯分叉对话纳入 `lineageExcludedIds` 排除出 `Side chats`。
  - **严格区分内部会话 ID 与 Provider 原生恢复 ID**：`ThreadTreeNode.sessionId` 继续保留 Orca 内部 `session_id` 作为树节点唯一键，同时新增 `resumeSessionId` 从 `agents.list` 匹配或 `agent_session_records.adopted_native_id`（及 `providerHandleChain[-1].handle`）解析 Provider 原生 ID；`canResume` 须同时满足 `Boolean(resumeSessionId)`、`kind === 'session'` 且 `agent` 属于 Orca `agent.resume` 支持的 26 种 agent 列表。
  - **通过 `adopted_native_id` 解析 `Side chats` 的 `Fork` 标签**：复用已有 `resolveAgentNativeSessions`（走 `agent_session_records_adopted_native` 索引，仅查 `agents.list` 返回的 ≤ 50 个会话 ID，零全表扫描），读取对应记录的 `forkedFrom.sessionId` 并主键查来源会话标题，写入 `SideChatItem.isFork = true` 与 `forkedFromTitle`；`SideChatItem.resumeSessionId` 取 `agents.list` 原生 `sessionId`（或反查 `adopted_native_id`）。
  - **远程 `selector_not_found` 修复**：当 `ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal` 时跳过本地 DB 读取；调用 `sideChatsHost.listAgents(workspaceId)` 若抛出 `selector_not_found` / `action_failed` 则回退尝试无参 `listAgents()`；若仍失败或为空则安静返回 `status: 'hidden'`，绝不报红框 `Side chats unavailable`。
  - 同步更新 `tests/blocks/tasks-and-threads-view.test.ts` 中断言旧版「Fork 入树」的 collector 集成用例，确保 Batch 1B 门禁全绿。

#### Track 1A-4 — Quota Formatting, PR Comment Count & Workspace Repos Identity

- `src/blocks/quota/rate-limits-parser.ts` & `collector.ts`：
  - `formatAccountLabel` 不再按 `@` 截断邮箱，保留完整账号/邮箱标识（仅 trim 并施加防滥用上限 120 字符，超长省略交给 CSS）。
  - 窗口排序与大写规范：标准窗口 `session` → `5H`、`weekly` → `7D`，同组内固定 `5H` 排在 `7D` 上方；完整原始 `bar.label` 保持原样供 tooltip 与 `aria-label` 使用，并从 parser 导出纯函数 `formatCompactQuotaWindowLabel(label)` 统一输出大写 `5H` / `7D`（供 Batch 2B-3 `quota/view.ts` 消费）。
  - `formatCountdown` 单位统一为 `D`、`H` 大写、`m` 小写（例如 `1D 17H`、`3H 54m`、`28m`、`<1m`）。
  - 远程工作区返回 `status: 'ready'` + `{ state: 'remote-unavailable', ... }`，不再触发 PanelShell 降级框重复提示。
- `src/core/github-cache.ts`、`src/blocks/issues-and-prs/types.ts`、`collector.ts`：
  - `buildBatchGraphQlQuery` 在 `pullRequest(...)` 字段块新增 `comments { totalCount }`（0 额外请求）。
  - `GitHubPrMetadata` 与 `PrItemViewModel` 新增 `readonly commentCount: number | null` 并在解析与视图模型构建中透传。
  - 远程工作区无本机引用时安静返回 `status: 'hidden'`，不弹带无效 `Retry` 的黄色警告框。
- `src/blocks/workspace-repos/types.ts`、`collector.ts` & `view.ts`（最小空安全守卫）：
  - `WorkspaceReposBlockData` 新增 `readonly workspaceName: string | null`、`readonly chatTitle: string | null`、`readonly sessionId: string | null`、`readonly agent: string | null`、`readonly isRemote?: boolean`、`readonly remoteNote?: string | null`，并将 `primary` 放宽为 `RepoEntryStatus | null`。
  - `collector.ts`：无 Git 仓库的纯文件夹工作区（`repos.length === 0`）若存在 `workspaceName` 则返回 `status: 'ready'` + `primary: null` 以展示工作区/对话身份行；远程工作区返回 `status: 'ready'` + `{ isRemote: true, primary: null, additional: [], workspaceName: ctx.scope.workspaceName, remoteNote: 'Local repository inspection unavailable for remote workspace', ... }`。
  - 在阶段 1 同步给 `src/blocks/workspace-repos/view.ts` 补上 `if (data.primary)` 空安全守卫，保证 Batch 1B 门禁编译与单测零断裂。

#### Batch 1B — Core Bus, Manifest Permissions & Worker IPC Integration

- `orca-plugin.json`：新增 `{ "kind": "agent:launch" }`、`{ "kind": "workspace:write" }` 与 `{ "kind": "workspace:create" }` 三项能力声明（`workspace.create` 独立依赖 `workspace:create`）。
- `src/core/block-contract.ts`：
  - 更新 `PANEL_BLOCK_IDS` 为最终顺序：`['workspace-repos', 'issues-and-prs', 'tasks-and-threads', 'context', 'quota', 'machine']`。
  - 扩展 `BlockViewHelpers` 新增 5 个可选交互方法（保证现有单测 mock 与阶段 1 门禁完全兼容）：`focusTerminal?`、`resumeSession?`、`resumeInNewWorktree?`、`runHostCommand?`、`copyText?`，所有写操作均携带 `expectedGeneration` 与 `targetWorkspaceId`。
  - `BlockView` 接口提前声明可选 `patch?(container, snapshot, helpers): boolean` 契约。
- `src/core/ipc.ts`：
  - 新增 4 个 IPC 方法常量与严格入参校验器：`ACTION_FOCUS_TERMINAL`、`ACTION_RESUME_SESSION`、`ACTION_RESUME_IN_WORKTREE`、`ACTION_RUN_COMMAND`（白名单仅允许 `'view.tasks' | 'sidebar.sourceControl.toggle' | 'sidebar.checks.toggle'`），校验 `expectedGeneration`、`targetWorkspaceId`、`resumeSessionId` 与支持的 `agent`。
- `src/core/context-bus.ts`：
  - 支持注入可选 `localHostname`（解析 `os.hostname().replace(/\.local$/i, '')`）与异步 `remoteEnvironmentResolver`（按 5 分钟缓存表查询 `orca environment list --json`）：仅当 `hostId` 为 `runtime:<id>`（或 `workspaceId` 携带可解析环境 ID）时映射 `environment.id` / `runtimeId` → `name`，未命中或失败时安全回退 `'remote'`（绝不猜主机名，也不再展示 `unknown`）；异步回调必须核对 `syncToken` 与 `!disposed` 后才 `commitScope`。
- `src/worker/index.ts`：
  - 所有交互 IPC 处理器先校验 `expectedGeneration === bus.getScope().generation` 与 `targetWorkspaceId === bus.getScope().workspaceId`（不匹配返回 `conflict` 拒绝跨工作区误操作）。
  - `focusTerminal` → 先核验 `terminalId` 归属 `targetWorkspaceId`（通过 `terminal.list({ workspaceId })` 或 `agents.list({ workspaceId })` 匹配），确认归属后再调 `orca.host.call('terminal.focus', { terminalId })`。
  - `resumeSession` → 使用原生 `resumeSessionId` 调 `orca.host.call('agent.resume', { workspaceId, agent, sessionId: resumeSessionId })`，返回 `{ terminalId, started }` 后若可用再尝试 `terminal.focus`。
  - `resumeInNewWorktree` → 前置校验：查 `workspace.list()` 确认目标工作区 `kind === 'worktree'` 且 `projectId` 非空（folder 工作区或缺失 `projectId` 直接返回明确错误）；检查 `agents.list({ workspaceId })` 若该会话已在运行则直接聚焦并返回 `already-running` 不建空 worktree；创建参数仅在 `hostId != null` 时携带 `hostId`；若 `workspace.create` 成功但随后 `agent.resume` 拒绝或 `started === false`，返回结构化部分成功结果（携带已创建的 `workspaceId` 与原因，绝不静默丢弃或重复创建）。
  - `runHostCommand` → 白名单校验后调 `orca.host.call('commands.run', { action })`。
  - 注入 `ContextUsageReader` 到 `createContextCollector`，并在 `dispose()` 时清理。

### Stage 2 — Dedicated UI Presentation & Holistic Interaction Polish

#### Batch 2A — Vector Icon Library, Enhanced MeterBar & Zero-Jitter PanelShell

- `src/panel/components/icons.ts`（新建，纯浏览器安全，零 Node 导入，严禁 emoji）：
  - 基于 Lucide 16×16 线性路径（`stroke="currentColor"`、`stroke-width="1.6"`）提供统一 SVG 工厂 `createUiIcon(doc, name, size?)` 与 `createProviderIcon(doc, providerKey, size?)`；Fake DOM 缺 `createElementNS` 时优雅回退简洁纯文本符号（绝不使用 emoji）。
- `src/panel/components/meter-bar.ts`：
  - 新增双定宽右列模式（`Quota`：`percentText` 定宽列 + `countdownText` 定宽列）与定宽斜杠模式（`Host`：`usedText` 定宽右对齐 + ` / ` + `totalText` 定宽右对齐 + `unit`）。
  - 新增 `updateMeterBar(rowEl, options)` 原地增量更新函数与轻量 SVG sparkline 渲染/更新函数 `renderSparkline(doc, values, tone)`。
- `src/panel/index.ts`：
  - 标题映射更新 `machine: 'Host'`。
  - **作用域切换零抖动与跨工作区防误操作**：`applyScopeChange` 不再立即 `clearBlock` 隐藏清空旧区块，改为给待刷新非全局区块同时设置 `data-stale="true"` 与原生 DOM 属性 `section.inert = true`（彻底阻断指针与键盘聚焦触发）并挂 4 秒兜底清理定时器（超时未收到新代次快照即清空隐藏，防止熔断区块残留旧工作区内容）。
  - **数据指纹去重与安全原地补丁**：对同 `scopeKey` 快照计算稳定业务数据签名（过滤纯 `updatedAt` / `sampledAt` / `fetchedAt`），跨 `scopeKey` 切换绝不跳过且禁止跨 `scopeKey` 复用旧交互闭包，命中去重时必须先清除 `data-stale`、恢复 `section.inert = false`、清理兜底定时器并更新 `lastRendered`；仅在 `prevStatus === 'ready' && snapshot.status === 'ready'` 且 `scopeKey` 未变时允许调用 `view.patch()`，并与 `render()` 共用同一 `try/catch` 错误边界。
  - 接线 5 个交互 helper 至 `orcaApi.plugin.request`：每次渲染/补丁构造绑定**当次快照渲染时的 `(snapshot.generation, snapshot.scopeKey, renderedWorkspaceId)`** 的独立 `helpers` 对象（绝不在点击时读取可变的 `this.currentScope`），点击瞬间先校验 `snapshot.generation === this.currentScope?.generation` 再向 Worker 发起请求，杜绝键盘或延迟点击误作用于新工作区。

#### Batch 2B — Parallel Block View Upgrades (3 Disjoint Workers)

- **Worker 2B-1 — `Workspace Repos`（`src/blocks/workspace-repos/view.ts`）**：
  - 顶部展示 `Workspace` 与 `Chat`（点击复制并显示简短已复制反馈）；主仓库与展开后的 `Additional Repos` 完全平级，无左侧缩进与竖线；增删行数拆为 `.sc-wr-add`（默认绿）与 `.sc-wr-del`（默认红）；点击仓库行调 `helpers.runHostCommand('sidebar.sourceControl.toggle')`，点击分支名调 `helpers.copyText(repo.branchFull)`；远程态渲染单行安静提示。
- **Worker 2B-1 — `Issues & PRs`（`src/blocks/issues-and-prs/view.ts`）**：
  - 复用 `createUiIcon`；单行顺序改为状态图标标签 → 标题前固定宽度 `#N`（`.sc-ip-num`）→ 弹性截断标题 → 右侧评论矢量图标 + 数量（含未读 `+K*`），PR 行同时保留精简 CI 状态；刷新按钮改用 Lucide `refresh` SVG 图标。
- **Worker 2B-2 — `Tasks & Threads`（`src/blocks/tasks-and-threads/view.ts`）**：
  - `Current Task` 默认 `currentTaskExpanded = true`，步骤状态改用 `createUiIcon`（`check` / `play` / `circle` / `minus` / `alert`），头行右侧增加打开原生 `Tasks` 视图的 `list-todo` 图标按钮（`helpers.runHostCommand('view.tasks')`）。
  - `Side chats` 支持 `Fork` 标签（配 `git-fork` 小图标与悬停来源提示），活跃行点击调 `helpers.focusTerminal`，可恢复项行尾悬停提供 `Resume` 按钮（传 `resumeSessionId`）。
  - `Thread Tree` 增加清晰的树形连线结构钩子（支持高对比竖线 + 横向 `├─` / `└─` 连接线），活跃节点点击 `helpers.focusTerminal`，可恢复项行尾悬停露出 `Resume` 与 `Resume in new worktree` 图标按钮（传 `resumeSessionId`，带防连点状态与部分成功反馈）。
- **Worker 2B-2 — `Context`（`src/blocks/context/view.ts`）**：
  - 重构为上下文窗口视图并移除阶段 1 临时保留的旧字段依赖：顶部 `CONTEXT` 摘要行（`145.6k / 700k (21%)`）+ 带 `autoCompactAtTokens` 竖线的进度条 + 模型/推理档位与 `Input`/`Output`/`Cache`（或 `Free space`）摘要行；点击进度条/摘要行展开或收起明细（Claude 完整 `categories` + `deferred` 分隔组；Codex/Antigravity Token 与耗时）；当占用 ≥ 80% 或达到自动压缩阈值 92% 时浮现轻量复制 `/compact` 图标按钮；实现 `patch()` 支持原地更新。
- **Worker 2B-3 — `Quota`（`src/blocks/quota/view.ts`）**：
  - 头部展示 `createProviderIcon` 矢量图标 + `Provider · 套餐` + 完整账号（CSS 单行省略 + hover 完整）；刷新按钮改用 Lucide `refresh` 图标；进度条使用 `formatCompactQuotaWindowLabel`（大写 `5H`/`7D`）与 `meter-bar.ts` 双定宽右列（百分比定宽 + 倒计时定宽）；远程态单行安静提示（不再与横幅重复）；实现 `patch()` 支持原地更新。
- **Worker 2B-3 — `Host`（`src/blocks/machine/view.ts`）**：
  - 标题设为 `Host`；顶部展示 `Host` 名称 + 紧凑芯片副标题（点击复制主机名与完整规格）+ 右侧一键展开/收起全部趋势图图标按钮；顺序渲染 `CPU` → `GPU` → `Memory` → `Disk` 4 条进度条（`Memory`/`Disk` 使用定宽 ` / ` 插槽）；点击任意单条进度条独立展开/收起该条下方 SVG sparkline 趋势图；远程态展示 `hostLabel · Remote host vitals unavailable` 安静单行；实现 `patch()` 支持进度条与 sparkline 原地增量更新。

#### Batch 2C — Orca Native Typography/Scale Stylesheet, Full Verification, Tier 2 Code Review & Live Visual Acceptance

- `src/panel/styles.css`：
  - 字体、字号与 UI 缩放全面跟随 Orca：`font-family: var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif)`、`--sc-font-mono: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)`、取消固定 `10px/11px/12px` 写死体系改为基于宿主根字号的 `rem` 比例并兼容宿主缩放。
  - 统一深浅双主题高对比度配色、`[data-stale="true"]` 轻度透明与禁用指针交互、`Thread Tree` 清晰竖线与横向连接线（`::before` / `::after`）、`Workspace Repos` 无缩进平级附加仓与默认绿/红增删色、`Issues & PRs` 标题前定宽 `#N`、`Quota` 双定宽右列、`Host` 定宽 ` / ` 与 sparkline 趋势图、`Context` 进度条与折叠明细，以及全卡交互按钮悬停/焦点反馈。
- `AGENTS.md`：同步最新源码目录与文档结构（新增 `ui-and-interaction.md`、`context-usage-reader.ts`、`icons.ts`）。

## 执行批次

整体分为阶段 1 与阶段 2 共 5 个批次；所有可并行模块均按严格不重叠的文件边界派发至独立执行子线程并行实施，共享核心、样式、测试验证与提交由主代理统一收口。

### Batch 1A — 阶段 1 并行核心模块实施（4 路独立 Worker，零文件重叠）

- **Worker 1A-1（Context DB Reader, Collector & 过渡视图空安全兼容）**：
  - 拥有文件：`src/blocks/context/types.ts`、`src/blocks/context/context-usage-reader.ts`、`src/blocks/context/collector.ts`、`src/blocks/context/view.ts`、`tests/blocks/context.test.ts`
- **Worker 1A-2（Host CPU 准确度修复 + 芯片 + GPU + 内存趋势缓冲）**：
  - 拥有文件：`src/blocks/machine/types.ts`、`src/blocks/machine/local-vitals.ts`、`src/blocks/machine/collector.ts`、`tests/blocks/machine.test.ts`
- **Worker 1A-3（Tasks & Threads Fork 修复 + 远程容错 + 原生恢复 ID 与集成单测）**：
  - 拥有文件：`src/blocks/tasks-and-threads/types.ts`、`src/blocks/tasks-and-threads/side-chats-collector.ts`、`src/blocks/tasks-and-threads/thread-tree-collector.ts`、`src/blocks/tasks-and-threads/collector.ts`、`tests/blocks/side-chats.test.ts`、`tests/blocks/thread-tree.test.ts`、`tests/blocks/tasks-and-threads-view.test.ts`
- **Worker 1A-4（Quota 完整账号与 5H/7D + PR 评论数 + Workspace Repos 身份与空安全守卫）**：
  - 拥有文件：`src/blocks/quota/rate-limits-parser.ts`、`src/blocks/quota/collector.ts`、`src/core/github-cache.ts`、`src/blocks/issues-and-prs/types.ts`、`src/blocks/issues-and-prs/collector.ts`、`src/blocks/workspace-repos/types.ts`、`src/blocks/workspace-repos/collector.ts`、`src/blocks/workspace-repos/view.ts`、`tests/blocks/quota.test.ts`、`tests/core/github-cache.test.ts`、`tests/blocks/issues-and-prs.test.ts`、`tests/blocks/workspace-repos.test.ts`
- **批后验证（主代理）**：检查文件边界无越界，衔接 Batch 1B。

### Batch 1B — 阶段 1 核心总线/权限/IPC 集成与阶段门禁（主代理串行）

- 修改共享文件：`orca-plugin.json`、`src/core/block-contract.ts`、`src/core/ipc.ts`、`src/core/context-bus.ts`、`src/worker/index.ts` 及 `tests/core/*.test.ts`。
- 验证门禁：`npx tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json` 全部通过（无跨批次编译或测试断裂）后按逻辑单元提交阶段 1 本地 commit。

### Batch 2A — 阶段 2 UI 公共底座与零抖动面板壳（主代理串行）

- 修改共享面板底座：`src/panel/components/icons.ts`（新建）、`src/panel/components/meter-bar.ts`、`src/panel/index.ts`、`tests/panel/error-boundary.test.ts`、`tests/panel/icons-and-shell.test.ts`（新建）。
- 验证门禁：`npx tsc --noEmit` 与面板单测全绿后进入 Batch 2B 并行视图改造。

### Batch 2B — 阶段 2 并行区块视图与交互实施（3 路独立 Worker，零文件重叠）

- **Worker 2B-1（`Workspace Repos` + `Issues & PRs` 视图）**：
  - 拥有文件：`src/blocks/workspace-repos/view.ts`、`src/blocks/issues-and-prs/view.ts`、`tests/blocks/workspace-repos.test.ts`、`tests/blocks/issues-and-prs.test.ts`
- **Worker 2B-2（`Tasks & Threads` + `Context` 视图，同步清理阶段 1 过渡可选字段）**：
  - 拥有文件：`src/blocks/tasks-and-threads/view.ts`、`src/blocks/context/types.ts`、`src/blocks/context/view.ts`、`tests/blocks/tasks-and-threads-view.test.ts`、`tests/blocks/context.test.ts`
- **Worker 2B-3（`Quota` + `Host` 视图）**：
  - 拥有文件：`src/blocks/quota/view.ts`、`src/blocks/machine/view.ts`、`tests/blocks/quota.test.ts`、`tests/blocks/machine.test.ts`
- **批后验证（主代理）**：检查文件边界无越界，衔接 Batch 2C。

### Batch 2C — 统一 Orca 字体/缩放样式、2 级代码外审、实机双主题验收与提审（主代理串行）

- 统一改造 `src/panel/styles.css` 与同步 `AGENTS.md`。
- 全量自动化验收：
  - `npx tsc --noEmit`
  - `orca plugin validate . --json` 与 `orca plugin check . --json`
  - `orca plugin test . --json`（含面板零 `node:*` 导入与零 `innerHTML` 校验）
  - `python3 "<docs-manager>/scripts/check_docs.py" "docs" --structure`
  - 公开边界扫描与 `git diff --check`
- 提交阶段 2 本地 commit，触发 **2 级只读代码外审**（两家独立外部评审，上限 2 轮），按证据裁决修复全部确认阻塞项并复测提交。
- 归档本计划至 `docs/plans/_archive/2026-12-29-v2-core-and-ui-upgrade.md`（标为 `completed`）。
- 实机桌面验收：执行 `orca plugin dev reload` 重载并拍摄深色与浅色双主题截图，核验 CPU 读数准确度、切换 thread 零抖动、字体随 Orca Interface font、矢量图标无 emoji、以及远程工作区安静降级。
- 推送分支 `feat/v2-core-and-ui-upgrade` 并正式提审 PR（不自动合并）。
