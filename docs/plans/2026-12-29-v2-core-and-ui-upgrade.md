---
status: active
---

# Plan: Summary Card V2 Core Upgrade, Bug Fixes & UI/Interaction Polish

Design: [Summary Card Total Design](../designs/summary-card.md), [UI 呈现与整体交互设计](../designs/ui-and-interaction.md), [Context](../designs/blocks/context.md), [Workspace Repos](../designs/blocks/workspace-repos.md), [Issues & PRs](../designs/blocks/issues-and-prs.md), [Tasks & Threads](../designs/blocks/tasks-and-threads.md), [Quota](../designs/blocks/quota.md), [Host](../designs/blocks/machine.md)

## Goal

分两个清晰阶段一次性完成 Summary Card 全部已确认升级、实机缺陷修复以及独立 UI 呈现与整体交互优化：

1. **阶段 1（核心功能补齐与实机缺陷修复）**：
   - 重定义 `Context` 区块数据源（纯复用本机 `agent-session-domain.db` 的 `journal_items` `context_window = 1` 与 `agent_session_records`，覆盖 Claude 原生明细分类、自动压缩阈值及 Codex / Antigravity 用量窗口）。
   - 修复 `Host`（原 `Machine`）CPU 微窗口 80% 至 100% 虚高与休眠唤醒闪横幅缺陷，补齐启动缓存芯片副标题、macOS Apple Silicon `ioreg` 免 root GPU 占比与 Worker 纯内存环形缓冲区趋势历史（约 30 至 60 分钟，零写盘）。
   - 修复 `Tasks & Threads` 两处实机缺陷：将 `forkedFrom` 分叉对话移回平级 `Side chats` 并标注 `Fork` 标签；修复查看远程配对工作区时 `agents.list({ workspaceId })` 触发 `selector_not_found` 报红错、`Host: unknown` 与重复警告横幅问题。
   - 补齐 `Quota` 完整账号显示、`5H` / `7D` 大写与排序、`D` / `H` 大写 `m` 小写倒计时；补齐 `Issues & PRs` PR 评论数 GraphQL 采集；补齐 `Workspace Repos` 的 `Workspace` 与 `Chat` 身份透传；新增 `agent:launch` 与 `workspace:write` 清单权限与 Worker 交互 IPC 处理器（聚焦、同工作区恢复、新建 worktree 恢复、执行内置视图命令）。
2. **阶段 2（独立 UI 呈现与整体交互优化）**：
   - 统一样式跟随 Orca 的 Interface font（`--orca-font-sans`）、等宽字体（`--orca-font-mono`）、相对 `rem` 字号与 UI 缩放。
   - 建立现成轻量矢量图标库（Lucide 16×16 线性 SVG + 14 家精简 Provider SVG），全卡禁用 emoji。
   - 升级面板壳零抖动刷新机制（作用域切换 Stale-While-Revalidate 不清空塌缩、同业务数据跳过重绘、高频进度条与趋势图原地增量更新 DOM）并调整右侧栏区块顺序为 `Workspace Repos` → `Issues & PRs` → `Tasks & Threads` → `Context` → `Quota` → `Host`。
   - 落地全卡 6 大区块的新排版与完整交互矩阵（含 `Workspace Repos` 绿/红默认增删色与平级附加仓、`Issues & PRs` 编号前置定宽与评论图标、`Tasks & Threads` `Current Task` 默认展开 + SVG 状态图标 + 增强树线 + 悬停按钮、`Context` 折叠明细与高占用复制 `/compact`、`Quota` 双定宽右列、`Host` 定宽 ` / ` 与单行/一键趋势图展开）。

## Global Constraints

- **进程数**：单 Orca Worker 进程 + 独立 HTML Panel 沙箱，不新增常驻后台守护进程。
- **用户数**：单机本地桌面用户，仅读取本机 Orca 现成状态与已配对环境元数据，不跨机同步数据库。
- **调用频率**：`Context` 身份跟随 1.8 s；`Tasks & Threads` 2.5 s（WAL 指纹未变 0 ms 命中）；`Host` 固定 8 s（面板关闭停表，最小 CPU 采样间隔 ≥ 1 s）；`Issues & PRs` 120 s；`Quota` 105 s；远端环境名映射按需懒缓存 5 分钟。
- **失败代价**：单区块异常仅限区块内隔离，绝不影响其他区块；SQLite 一律只读 + `.db` / `-wal` 双指纹 + 索引与行/字节预算；面板侧严格零 `node:*` 导入与零 `innerHTML`；单区块快照体积 ≤ 32 KiB；公开仓库严格零私有/个人/公司信息。

## Technical Contracts

### Stage 1 — Core Data, Bug Fixes & Host Capabilities

#### Track 1A-1 — Context Block DB Reader & Collector

- `src/blocks/context/types.ts`：
  - 新增 `ContextCategoryItem`（`id`、`name`、`tokens`、`percent`、`deferred`）、`ContextWindowUsage`（`usedTokens`、`windowTokens`、`percent`、`autoCompactAtTokens`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens`、`durationMs`、`model`、`effort`、`categories`、`deferredCategories`、`sourceKind: 'report' | 'estimate'`、`capturedAt`）与重构后的 `ContextBlockData`（保留 `mode` / `sessionId` / `agent` 并携带 `usage: ContextWindowUsage | null`）。
- `src/blocks/context/context-usage-reader.ts`（新建，仅 Worker 侧）：
  - 复用 `src/core/sqlite-readonly.ts` 的 `withReadOnlyDatabase` 与 `.db` + `-wal` 双指纹缓存（`ContextUsageReader`）。
  - 严格索引读取：（1）主键查 `journal_chat_state` 取 `epoch` 与 `context_boundary`；（2）主键查 `agent_session_records` 取 `options.model`、`options.effort` 与 `provider`；（3）通过 `PRAGMA index_list(journal_items)` 验证 `journal_items_kind` 索引存在后，按 `(session_id = ? AND epoch = ? AND hidden = 0 AND kind = 'turn') ORDER BY ordinal DESC LIMIT 20`（附加 `sequence > context_boundary` 与总字节 ≤ 256 KiB 预算）过滤 `context_window = 1` 取最新有效 `body.contextUsage`，严禁全表扫描。
  - 解析 `used.kind === 'report'`（Claude / Codex）：提取 `usedTokens`、`windowTokens`、`percentage`、`autoCompactAtTokens`、`model`、`durationMs` 与 `categories`（拆分普通项与 `deferred === true` 项，并按 `windowTokens` 计算每项占比与 `Free space`）。
  - 解析 `used.kind === 'estimate'`（Antigravity）：提取 `used.usage`（`inputTokens`、`outputTokens`、`cacheReadInputTokens`、`cacheCreationInputTokens`）与 `window.tokens`，计算 `usedTokens = inputTokens + cacheReadInputTokens + cacheCreationInputTokens + outputTokens` 与占比。
  - 缺库、缺索引、无 `context_window = 1` 记录或 `node:sqlite` 不可用时安全返回 `null`，不报错不抛异常。
- `src/blocks/context/collector.ts`：
  - 继续保留 `ProfileStateReader` 并在每次采集最先完成 `bus.updateThreadIdentity(...)`（保证 `Workspace Repos`、`Tasks & Threads`、`Quota` 的活跃 thread 跟随不断链）。
  - 在 `resolution.status === 'thread'` 时调用 `contextUsageReader.read(resolution.sessionId)`；读到有效 `usage` 时返回 `status: 'ready'` 与 `ContextBlockData`；无活跃对话、远程工作区或尚无上下文记录时返回 `status: 'hidden'`（不渲染误导性错误框）。

#### Track 1A-2 — Host Accuracy Fix, Chip Info, GPU & In-Memory Trend Ring Buffer

- `src/blocks/machine/types.ts`：
  - `MachineMetricBar` 新增可选结构化展示字段 `usedText?: string | null`、`totalText?: string | null`、`unit?: string | null`（供 `Memory` / `Disk` 定宽 ` / ` 对齐）。
  - 新增 `HostChipInfo`（`brand`、`summary`、`detail`、`cpuCores`、`perfCores`、`effCores`、`gpuCores`、`arch`）与 `HostTrendHistory`（`timestamps: readonly number[]`、`cpu: readonly (number | null)[]`、`gpu: readonly (number | null)[]`、`memory: readonly (number | null)[]`、`disk: readonly (number | null)[]`、`windowMinutes: number`）。
  - `MachineBlockData` 新增 `gpu: MachineMetricBar`、`chip: HostChipInfo | null`、`history: HostTrendHistory | null`。
- `src/blocks/machine/local-vitals.ts`：
  - **CPU 准确度修复**：`CpuTimesSample` 新增 `sampledAt: number`；`computeCpuPercent(prev, curr, minElapsedMs = 1_000)` 校验 `curr.sampledAt - prev.sampledAt >= minElapsedMs`（且 `deltaTotal >= 100` ms 等价滴答下限防微窗口噪声）；间隔不足时返回 `{ status: 'too-short' }` 而非虚高百分比，也不覆写上一基线。
  - **静态芯片信息（启动读一次终身缓存）**：`readStaticHostChipInfo()` 在 macOS 一次性读 `sysctl`（`machdep.cpu.brand_string`、`hw.ncpu`、`hw.perflevel0.physicalcpu`、`hw.perflevel1.physicalcpu`）与 `ioreg -r -d 1 -w 0 -c IOAccelerator` 的 `gpu-core-count`，拼出紧凑副标题如 `Apple M4 · 10C (4P+6E) / 10G` 与完整 `detail`；Linux / Windows 回退 `os.cpus()[0].model` + 逻辑核数 + `process.arch`。
  - **GPU 占比采集**：`sampleGpuMetric()` 在 macOS 通过共享子进程池跑 `ioreg -r -d 1 -w 0 -c IOAccelerator`（超时 1.5 s），解析 `PerformanceStatistics` 内的 `"Device Utilization %"`（0 至 100 整数）；非 macOS 或解析缺失时返回 `UNAVAILABLE_METRIC` 且不计入全量失败。
  - **结构化斜杠数值**：`toUsageMetric` 产出 `usedText`、`totalText`、`unit: 'GB'` 以及带空格的回退 `valueText`（`${usedText} / ${totalText} GB`）。
- `src/blocks/machine/collector.ts`：
  - 将 `refreshOnScopeChange` 改为 `true` 但仅在 **宿主机身份变化**（`isRemote` / `hostConfirmedLocal` / `hostLabel`）或 **本机挂载卷路径变化** 时执行完整采集；同主机切换 thread 直接返回最近有效快照（0 ms、绝不触发 CPU 微窗口重采）。
  - 维护最近有效 `lastValidCpuMetric` 与固定容量环形缓冲区（`MAX_HISTORY_POINTS = 240`，每 8 s 追加 1 点 ≈ 32 分钟，约 10 KB 序列化体积，单区块稳守 ≤ 32 KiB 上限）；休眠唤醒基线过期时静默刷新基线并沿用平滑占位（不返回触发黄色警告框的 `CPU unavailable` 降级状态）。
  - 远程工作区返回 `status: 'ready'` + `{ state: 'remote-unavailable', hostLabel: ctx.scope.hostLabel, ... }`，彻底告别黄色警告框与无效 `Retry` 按钮。

#### Track 1A-3 — Tasks & Threads Fork Fix, Remote Error Fix & Action Metadata

- `src/blocks/tasks-and-threads/types.ts`：
  - `SideChatItem` 新增 `readonly isFork?: boolean`、`readonly forkedFromTitle?: string | null`、`readonly canResume?: boolean`。
  - `ThreadTreeNode` 新增 `readonly terminalId?: string | null`、`readonly agent?: string | null`、`readonly canResume?: boolean`。
  - `ThreadTreeData.ancestors` 项新增可选 `terminalId`、`agent`、`canResume`。
- `src/blocks/tasks-and-threads/thread-tree-collector.ts` & `collector.ts`：
  - **Fork 归属修复**：`Thread Tree` 的父子边仅保留同工作区 `orchestration.db` 的 `worker-start` 派发关系与当前会话内子代理；停止把 `agent_session_records.forkedFrom` 当作纵向父子边画入 `Thread Tree`，也不将纯分叉对话纳入 `lineageExcludedIds` 排除出 `Side chats`。
  - 新增纯辅助函数 `resolveForkMetadataForSideChats(...)`：利用本机 `agent_session_records` 主键查（仅查 `agents.list` 返回的 ≤ 50 个会话 ID，零全表扫描），识别每个同工作区 `SideChatItem` 是否由 `forkedFrom` 产生并解析来源会话标题，写入 `isFork: true` 与 `forkedFromTitle`。
  - 为 `ThreadTreeNode`、`ancestors` 与 `SideChatItem` 绑定实时 `agents.list` 对应的 `terminalId` 与来自 `agents.list` / `agent_session_records.provider` 的规范化 `agent`，并计算 `canResume`（属于 Orca `agent.resume` 支持的 26 种 agent 列表且 `kind === 'session'`）。
  - **远程 `selector_not_found` 修复**：当 `ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal` 时跳过本地 DB 读取，且调用 `sideChatsHost.listAgents(workspaceId)` 若抛出 `selector_not_found` / `action_failed` 则回退尝试无参 `listAgents()`；若仍失败或为空则安静返回 `status: 'hidden'`（绝不报红框 `Side chats unavailable`）。

#### Track 1A-4 — Quota Formatting, PR Comment Count & Workspace Repos Identity

- `src/blocks/quota/rate-limits-parser.ts` & `collector.ts`：
  - `formatAccountLabel` 不再按 `@` 截断邮箱，保留完整账号/邮箱标识（仅 trim 并施加防滥用上限 120 字符，显示省略交给 CSS）。
  - 窗口排序与大写规范：标准窗口 `session` → `5H`、`weekly` → `7D`；多模型分组桶缩写将 `Five Hour` / `5h` → `5H`、`Weekly` / `7d` → `7D`；同组内排序固定 `5H` 在 `7D` 之前。
  - `formatCountdown` 单位统一为 `D`、`H` 大写、`m` 小写（例如 `1D 17H`、`3H 54m`、`28m`、`<1m`）。
  - 远程工作区返回 `status: 'ready'` + `{ state: 'remote-unavailable', ... }`（不再同时触发 PanelShell 黄色降级框与正文重复提示）。
- `src/core/github-cache.ts`、`src/blocks/issues-and-prs/types.ts`、`collector.ts`：
  - `buildBatchGraphQlQuery` 在 `pullRequest(...)` 字段块新增 `comments { totalCount }`（0 额外请求）。
  - `GitHubPrMetadata` 与 `PrItemViewModel` 新增 `readonly commentCount: number | null` 并在解析与视图模型构建中透传。
  - 远程工作区不再返回带无效 `Retry` 按钮的黄色警告框，改为 `status: 'hidden'`（待未来按需开启远程采集时再显式展示）。
- `src/blocks/workspace-repos/types.ts` & `collector.ts`：
  - `WorkspaceReposBlockData` 新增 `readonly workspaceName: string | null`、`readonly chatTitle: string | null`、`readonly sessionId: string | null`、`readonly agent: string | null`、`readonly isRemote?: boolean`、`readonly remoteNote?: string | null`、`readonly primary: RepoEntryStatus | null`（支持无 Git 仓库的纯文件夹或远程工作区仍展示工作区/对话身份行）。
  - 远程工作区返回 `status: 'ready'` + `{ isRemote: true, primary: null, additional: [], workspaceName: ctx.scope.workspaceName, remoteNote: 'Local repository inspection unavailable for remote workspace', ... }`，消除黄色警告框与无效 `Retry` 按钮。

#### Batch 1B — Core Bus, Manifest Permissions & Worker IPC Integration

- `orca-plugin.json`：新增 `{ "kind": "agent:launch" }` 与 `{ "kind": "workspace:write" }` 能力声明。
- `src/core/block-contract.ts`：
  - 更新 `PANEL_BLOCK_IDS` 为最终顺序：`['workspace-repos', 'issues-and-prs', 'tasks-and-threads', 'context', 'quota', 'machine']`。
  - 扩展 `BlockViewHelpers` 新增 4 个交互方法：`focusTerminal(terminalId)`、`resumeSession({ workspaceId, agent, sessionId })`、`resumeInNewWorktree({ workspaceId, agent, sessionId, title })`、`runHostCommand(action)`，以及 `copyText(text)` 辅助能力。
- `src/core/ipc.ts`：
  - 新增 4 个 IPC 方法常量与严格入参校验器：`ACTION_FOCUS_TERMINAL`、`ACTION_RESUME_SESSION`、`ACTION_RESUME_IN_WORKTREE`、`ACTION_RUN_COMMAND`（白名单仅允许 `'view.tasks' | 'sidebar.sourceControl.toggle' | 'sidebar.checks.toggle'`）。
- `src/core/context-bus.ts`：
  - 支持注入可选 `localHostname`（解析 `os.hostname().replace(/\.local$/i, '')`）与 `remoteEnvironmentResolver`（按需查询缓存的 `orca environment list --json`，将 `runtime:<id>` 或未命中本地索引的配对工作区解析为真实远端环境名而非 `unknown`）。
- `src/worker/index.ts`：
  - 注册 `focusTerminal` IPC 处理器：调用 `orca.host.call('terminal.focus', { terminalId })`。
  - 注册 `resumeSession` IPC 处理器：调用 `orca.host.call('agent.resume', { workspaceId, agent, sessionId })`，返回 `{ terminalId, started }` 后若可用再尝试 `terminal.focus`。
  - 注册 `resumeInNewWorktree` IPC 处理器：查 `workspace.list()` 找到当前工作区的 `projectId` / `hostId`，调用 `orca.host.call('workspace.create', { projectId, hostId, name, open: true })` 创建新 worktree，再在其内调用 `agent.resume` 并尝试聚焦。
  - 注册 `runHostCommand` IPC 处理器：白名单校验后调用 `orca.host.call('commands.run', { action })`。
  - 注入 `ContextUsageReader` 到 `createContextCollector`，并在 `dispose()` 时清理。

### Stage 2 — Dedicated UI Presentation & Holistic Interaction Polish

#### Batch 2A — Vector Icon Library, Enhanced MeterBar & Zero-Jitter PanelShell

- `src/panel/components/icons.ts`（新建，纯浏览器安全，零 Node 导入，严禁 emoji）：
  - 基于 Lucide 16×16 线性路径（`stroke="currentColor"`、`stroke-width="1.6"`）提供统一 SVG 工厂 `createUiIcon(doc, name, size?)`：涵盖 `issue-open`、`issue-closed`、`pr-open`、`pr-merged`、`pr-closed`、`comment`、`refresh`、`chevron-down`、`chevron-right`、`check`、`play`、`circle`、`minus`、`alert`、`copy`、`external-link`、`git-branch`、`git-fork`、`folder`、`list-todo`、`activity`、`terminal`、`plus-square` 等；Fake DOM 缺 `createElementNS` 时优雅回退简洁纯文本符号（绝不使用 emoji）。
  - 提供 `createProviderIcon(doc, providerKey, size?)`：为 Orca 14 家主流 Provider 提供统一 14×14 精简矢量图标，未命中回退 `terminal` / `bot` 线性图标。
- `src/panel/components/meter-bar.ts`：
  - 新增双定宽右列模式（`Quota`：`percentText` 定宽列 + `countdownText` 定宽列，垂直严格对齐）与定宽斜杠模式（`Host`：`usedText` 定宽右对齐 + ` / ` + `totalText` 定宽右对齐 + `unit`，斜杠与单位垂直对齐）。
  - 新增 `updateMeterBar(rowEl, options)` 原地增量更新函数（仅改宽度、文本与色调类，保留 DOM 节点让 CSS 过渡平滑且零闪烁）。
  - 新增轻量 SVG sparkline 渲染与原地更新函数 `renderSparkline(doc, values, tone)`（纯 `<svg><polyline>` + 填充区，零外部库依赖）。
- `src/panel/index.ts`：
  - 标题映射更新 `machine: 'Host'`。
  - 作用域切换零抖动：`applyScopeChange` 不再立即 `clearBlock` 隐藏清空旧区块，改为给待刷新非全局区块打 `data-stale="true"` 保留上一帧高度，直到新 `generation` 快照到达后原地替换或按新快照 `status: 'hidden'` 才隐藏。
  - 数据指纹去重与原地补丁：为每个区块维护稳定业务数据签名（过滤纯 `updatedAt` / `sampledAt` / `fetchedAt` 变化）在数据未变时跳过重绘；`BlockView` 接口新增可选 `patch?(container, snapshot, helpers): boolean`，返回 `true` 时跳过 `clearChildren(elements.body)` 实现零闪烁原地更新。
  - 接线 4 个新交互 helper 至 `orcaApi.plugin.request` 与剪贴板复制反馈。

#### Batch 2B — Parallel Block View Upgrades (3 Disjoint Workers)

- **Worker 2B-1 — `Workspace Repos`（`src/blocks/workspace-repos/view.ts`）**：
  - 顶部展示 `Workspace` 与 `Chat`（点击复制并显示简短已复制反馈）；主仓库与展开后的 `Additional Repos` 完全平级，无左侧缩进与竖线；增删行数拆为 `.sc-wr-add`（默认绿）与 `.sc-wr-del`（默认红）；点击仓库行调 `helpers.runHostCommand('sidebar.sourceControl.toggle')`，点击分支名调 `helpers.copyText(repo.branchFull)`；远程态渲染单行安静提示。
- **Worker 2B-1 — `Issues & PRs`（`src/blocks/issues-and-prs/view.ts`）**：
  - 复用 `createUiIcon`；单行顺序改为状态图标标签 → 标题前固定宽度 `#N`（`.sc-ip-num`）→ 弹性截断标题 → 右侧评论矢量图标 + 数量（含未读 `+K*`），PR 行同时保留精简 CI 状态；刷新按钮改用 Lucide `refresh` SVG 图标。
- **Worker 2B-2 — `Tasks & Threads`（`src/blocks/tasks-and-threads/view.ts`）**：
  - `Current Task` 默认 `currentTaskExpanded = true`，步骤状态改用 `createUiIcon`（`check` / `play` / `circle` / `minus` / `alert`），头行右侧增加打开原生 `Tasks` 视图的 `list-todo` 图标按钮（`helpers.runHostCommand('view.tasks')`）。
  - `Side chats` 支持 `Fork` 标签（配 `git-fork` 小图标与悬停来源提示），活跃行点击调 `helpers.focusTerminal`，行尾悬停提供 `Resume` 按钮。
  - `Thread Tree` 增加清晰的树形连线结构钩子（支持高对比竖线 + 横向 `├─` / `└─` 连接线），活跃节点点击 `helpers.focusTerminal`，行尾悬停露出 `Resume` 与 `Resume in new worktree` 图标按钮（调用对应 helper 并带防连点状态）。
- **Worker 2B-2 — `Context`（`src/blocks/context/view.ts`）**：
  - 重构为上下文窗口视图：顶部 `CONTEXT` 摘要行（`145.6k / 700k (21%)`）+ 带 `autoCompactAtTokens` 竖线的进度条 + 模型/推理档位与 `Input`/`Output`/`Cache`（或 `Free space`）摘要行；点击进度条/摘要行展开或收起明细（Claude 完整 `categories` + `deferred` 分隔组；Codex/Antigravity Token 与耗时）；当占用 ≥ 80% 或达到自动压缩阈值 92% 时浮现轻量复制 `/compact` 图标按钮；实现 `patch()` 支持原地更新。
- **Worker 2B-3 — `Quota`（`src/blocks/quota/view.ts`）**：
  - 头部展示 `createProviderIcon` 矢量图标 + `Provider · 套餐` + 完整账号（CSS 单行省略 + hover 完整）；刷新按钮改用 Lucide `refresh` 图标；进度条使用 `meter-bar.ts` 双定宽右列（百分比定宽 + 倒计时定宽）；远程态单行安静提示（不再与横幅重复）；实现 `patch()` 支持原地更新。
- **Worker 2B-3 — `Host`（`src/blocks/machine/view.ts`）**：
  - 标题设为 `Host`；顶部展示 `Host` 名称 + 紧凑芯片副标题（点击复制主机名与完整规格）+ 右侧一键展开/收起全部趋势图图标按钮；顺序渲染 `CPU` → `GPU` → `Memory` → `Disk` 4 条进度条（`Memory`/`Disk` 使用定宽 ` / ` 插槽）；点击任意单条进度条独立展开/收起该条下方 SVG sparkline 趋势图；远程态展示 `hostLabel · Remote host vitals unavailable` 安静单行；实现 `patch()` 支持进度条与 sparkline 原地增量更新。

#### Batch 2C — Orca Native Typography/Scale Stylesheet, Full Verification, Tier 2 Code Review & Live Visual Acceptance

- `src/panel/styles.css`：
  - 字体、字号与 UI 缩放全面跟随 Orca：`font-family: var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif)`、`--sc-font-mono: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)`、取消固定 `10px/11px/12px` 写死体系改为基于宿主根字号的 `rem` 比例（如正文 `0.8125rem` / 次要 `0.75rem` / 标题 `0.6875rem` 并兼容宿主缩放）。
  - 统一深浅双主题高对比度配色、`Thread Tree` 清晰竖线与横向连接线（`::before` / `::after`）、`Workspace Repos` 无缩进平级附加仓与默认绿/红增删色、`Issues & PRs` 标题前定宽 `#N`、`Quota` 双定宽右列、`Host` 定宽 ` / ` 与 sparkline 趋势图、`Context` 进度条与折叠明细、以及陈旧态轻度过渡与所有交互按钮的悬停/焦点反馈。
- `AGENTS.md`：同步最新源码目录与文档结构（新增 `ui-and-interaction.md`、`context-usage-reader.ts`、`icons.ts`）。

## 执行批次

整体分为阶段 1 与阶段 2 共 5 个批次；所有可并行模块均按严格不重叠的文件边界派发至独立 Orca Worker（`antigravity` / `gemini-helium` / `high`）并行执行，共享核心、样式、测试验证与提交由主代理统一收口。

### Batch 1A — 阶段 1 并行核心模块实施（4 路独立 Worker，零文件重叠）

- **Worker 1A-1（Context DB Reader & Collector）**：
  - 拥有文件：`src/blocks/context/types.ts`、`src/blocks/context/context-usage-reader.ts`、`src/blocks/context/collector.ts`、`tests/blocks/context.test.ts`
- **Worker 1A-2（Host CPU 准确度修复 + 芯片 + GPU + 内存趋势缓冲）**：
  - 拥有文件：`src/blocks/machine/types.ts`、`src/blocks/machine/local-vitals.ts`、`src/blocks/machine/collector.ts`、`tests/blocks/machine.test.ts`
- **Worker 1A-3（Tasks & Threads Fork 修复 + 远程容错 + 交互元数据）**：
  - 拥有文件：`src/blocks/tasks-and-threads/types.ts`、`src/blocks/tasks-and-threads/side-chats-collector.ts`、`src/blocks/tasks-and-threads/thread-tree-collector.ts`、`src/blocks/tasks-and-threads/collector.ts`、`tests/blocks/side-chats.test.ts`、`tests/blocks/thread-tree.test.ts`
- **Worker 1A-4（Quota 完整账号与 5H/7D + PR 评论数 + Workspace Repos 身份）**：
  - 拥有文件：`src/blocks/quota/rate-limits-parser.ts`、`src/blocks/quota/collector.ts`、`src/core/github-cache.ts`、`src/blocks/issues-and-prs/types.ts`、`src/blocks/issues-and-prs/collector.ts`、`src/blocks/workspace-repos/types.ts`、`src/blocks/workspace-repos/collector.ts`、`tests/blocks/quota.test.ts`、`tests/core/github-cache.test.ts`、`tests/blocks/issues-and-prs.test.ts`、`tests/blocks/workspace-repos.test.ts`
- **批后验证（主代理）**：检查文件边界无越界，衔接 Batch 1B。

### Batch 1B — 阶段 1 核心总线/权限/IPC 集成与阶段门禁（主代理串行）

- 修改共享文件：`orca-plugin.json`、`src/core/block-contract.ts`、`src/core/ipc.ts`、`src/core/context-bus.ts`、`src/worker/index.ts` 及 `tests/core/*.test.ts`。
- 验证门禁：`npx tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json` 全部通过后按逻辑单元提交阶段 1 本地 commit。

### Batch 2A — 阶段 2 UI 公共底座与零抖动面板壳（主代理串行）

- 修改共享面板底座：`src/panel/components/icons.ts`（新建）、`src/panel/components/meter-bar.ts`、`src/panel/index.ts`、`tests/panel/error-boundary.test.ts`、`tests/panel/icons-and-shell.test.ts`（新建）。
- 验证门禁：`npx tsc --noEmit` 与面板单测全绿后进入 Batch 2B 并行视图改造。

### Batch 2B — 阶段 2 并行区块视图与交互实施（3 路独立 Worker，零文件重叠）

- **Worker 2B-1（`Workspace Repos` + `Issues & PRs` 视图）**：
  - 拥有文件：`src/blocks/workspace-repos/view.ts`、`src/blocks/issues-and-prs/view.ts`、`tests/blocks/workspace-repos.test.ts`、`tests/blocks/issues-and-prs.test.ts`
- **Worker 2B-2（`Tasks & Threads` + `Context` 视图）**：
  - 拥有文件：`src/blocks/tasks-and-threads/view.ts`、`src/blocks/context/view.ts`、`tests/blocks/tasks-and-threads-view.test.ts`、`tests/blocks/context.test.ts`
- **Worker 2B-3（`Quota` + `Host` 视图）**：
  - 拥有文件：`src/blocks/quota/view.ts`、`src/blocks/machine/view.ts`、`tests/blocks/quota.test.ts`、`tests/blocks/machine.test.ts`
- **批后验证（主代理）**：检查文件边界无越界，衔接 Batch 2C。

### Batch 2C — 统一 Orca 字体/缩放样式、代码 2 级外审、实机双主题验收与提审（主代理串行）

- 统一改造 `src/panel/styles.css` 与同步 `AGENTS.md`。
- 全量自动化验收：
  - `npx tsc --noEmit`
  - `orca plugin validate . --json` 与 `orca plugin check . --json`
  - `orca plugin test . --json`（含面板零 `node:*` 导入与零 `innerHTML` 校验）
  - `python3 "<docs-manager>/scripts/check_docs.py" "docs" --structure`
  - 公开边界扫描与 `git diff --check`
- 提交阶段 2 本地 commit，触发 **2 级只读代码外审**（Codex `gpt-6.3-astra` / high + Antigravity `gemini-4-neon` / high，每轮上限 2 轮），按证据裁决修复全部确认阻塞项并复测提交。
- 归档本计划至 `docs/plans/_archive/2026-12-29-v2-core-and-ui-upgrade.md`（标为 `completed`）。
- 实机桌面验收：执行 `orca plugin dev reload` 重载并拍摄深色与浅色双主题截图，核验 CPU 读数准确度、切换 thread 零抖动、字体随 Orca Interface font、矢量图标无 emoji、以及远程工作区安静降级。
- 推送分支 `feat/v2-core-and-ui-upgrade` 并正式提审 PR（不自动合并）。
