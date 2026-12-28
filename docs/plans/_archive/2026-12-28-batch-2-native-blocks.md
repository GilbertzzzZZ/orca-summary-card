---
status: completed
---

# 批次 2 实施 Plan：原生快速落地区块（PR 2）

Design: ../../designs/blocks/context.md, ../../designs/blocks/quota.md, ../../designs/blocks/status-bar.md, ../../designs/blocks/tasks-and-threads.md

## 已确认默认口径（2026-12-28）

1. 远程工作区按整工作区视图降级。
2. 额度默认处于「剩余」模式并默认透传 Orca 原生 14 家 Provider。
3. 底部状态栏采用「最紧张额度 + Waiting」。

## 目标与范围

在批次 1 底座（已含 `context-bus.ts`、`sqlite-readonly.ts`、`meter-bar.ts` 与跨区块只读总线）之上，最快交付第一版日常可用的插件卡片：

- **区块 1（Context）**：作为底座 `context-bus.ts` 的展示消费者，呈现宿主机标识、工作区名，并通过 `sqlite-readonly.ts` 读取 `profile-state.db` 跟随本机当前选中 thread（远程或读库失配时诚实降级整工作区视图）。
- **区块 4 上组（`Side chats` 阶段一）**：通过官方 `agents.list` 与 `agent.status.changed` 实时展示「同工作区其他可识别对话」（排除当前会话），同时预留 `currentTask` 与 `threadTree` 独立插槽供批次 5 挂载。
- **区块 5（Quota）**：后台 90–120 秒单飞行缓存 `orca account list --json` 的 14 家原生 Provider 额度（诚实标明为本机当前活跃账户额度），含闲置退避、横条与倒计时竖线、`Remaining / Used` 即时切换、手动重置券只读提示与无单 thread 回退展示。
- **区块 7（Status Bar）**：按 `workspaceId` 维护等待计数表——启动时用 `workspace.list({ includeStatus: true })` 筛选 `permission` 工作区并调 `agents.list({ workspaceId })` 统计 `waiting`/`blocked` 数量；收到 `agent.status.changed` 时对受影响工作区防抖重读 `agents.list({ workspaceId })` 替换计数（避免依赖 `agents.list` 不返回的 `paneKey`）；收到 `workspace.removed` 时清除对应项，同时订阅底座只读总线的区块 5 摘要更新底栏。

## Global Constraints

- **常驻进程与短时子进程**：复用批次 1 单常驻 worker 与按需 panel；区块 5 低频按需起短时 `orca account list --json` 子进程（归入底座并发池，单飞行防重入）。
- **用户数**：个人桌面端单用户。
- **调用频率与退避**：`workspace.changed` 与 `agent.status.changed` 零轮询事件驱动（状态栏对同一工作区事件做防抖重读）；`profile-state.db` 随 `ui.presence` 面板可见态每 1.5–2 秒校验 `.db`+`-wal` 双指纹并设有限兜底复查；`orca account list --json` 活跃态每 90–120 秒刷新，面板关闭伴随无事件闲置 5–10 分钟后退避至 5–10 分钟。
- **失败代价**：`profile-state.db` 或 `node:sqlite` 不可用时仅区块 1 软降级整工作区视图，不影响底座广播官方工作区上下文；`orca account list` 超时保留旧缓存并标示滞后，底栏仍可单独展示 `Waiting N`；`workspace.list` 返回 `truncated` / `statusTruncated`、单工作区命中 50 条上限或事件缺少 `workspaceId` 时诚实降级标注 `+` 或等待工作区数，绝不冒充精确 thread 总数。

## 交付文件与模块边界

- **区块 1（`src/blocks/context/`）**：
  - `types.ts`、`profile-state-reader.ts`（复用 `src/core/sqlite-readonly.ts`，解析 `workspaceSession` 选中标签并将已识别的 `sessionId` / `agent` 回报给底座上下文，失败即软降级）、`collector.ts`、`view.ts`。
- **区块 4 同工作区对话子模块（`src/blocks/tasks-and-threads/`）**：
  - `types.ts`、`side-chats-collector.ts`（官方 `agents.list` + 事件更新，按可靠身份排除当前会话）、`collector.ts`（预留 `currentTask` 与 `threadTree` 独立容错插槽）、`view.ts`。
- **区块 5（`src/blocks/quota/`）**：
  - `types.ts`、`rate-limits-parser.ts`（统一解析 14 家 `RateLimitWindow` / `RateLimitBucket` / `prepaidBalance` / `apiSpend` / `rateLimitResetCredits`）、`collector.ts`（90–120 s 后台异步缓存、10 s 超时保护、闲置退避、发布只读 `quotaSummary` 至底座总线、远程降级与无单 thread 回退）、`view.ts`（复用 `src/panel/components/meter-bar.ts`、计算倒计时竖线、`Remaining / Used` 即时切换与 `storage` 持久化）。
- **区块 7（`src/blocks/status-bar/`）**：
  - `types.ts`、`collector.ts`（按 `workspaceId` 维护计数表：启动筛 `permission` 工作区调 `agents.list({ workspaceId })` 初始化，收到 `agent.status.changed` 按 `workspaceId` 防抖重读替换计数、缺 `workspaceId` 时降级刷新当前聚焦工作区并标不确定，收到 `workspace.removed` 清理，处理 `truncated`、`statusTruncated` 与 50 条上限降级，订阅底座 `quotaSummary` 去重后调 `statusBar.update` 并严格截断 64 / 256 字符）。
- **测试（`tests/blocks/`）**：
  - `tests/blocks/context.test.ts`：覆盖正常本机跟随、WAL 仅写 `-wal` 命中、无 `node:sqlite` 软降级、无宿主机名降级与远程工作区降级。
  - `tests/blocks/side-chats.test.ts`：覆盖当前会话排除、50 上限截断处理与空态隐藏。
  - `tests/blocks/quota.test.ts`：覆盖 14 家通用解析（Claude / Codex / Antigravity / Copilot / DeepSeek / API Key / 未支持 Agent）、同 Provider 多账户诚实口径、无单 thread 回退、闲置退避与远程降级。
  - `tests/blocks/status-bar.test.ts`：覆盖 `permission` 过滤加多等待 thread 计数、事件防抖重读替换（解除等待不残留）、`workspace.removed` 清理、`truncated` / `statusTruncated` / 50 条上限 / 缺 `workspaceId` 降级、64/256 字符截断与无额度单边降级。

## 执行批次

因共用横条 `meter-bar.ts`、`sqlite-readonly.ts` 与跨区块只读总线契约均已在批次 1 冻结，本批次直接 4 路并行开发，随后统一接入组装：

1. **批 2.1（4 路并行，四个独立区块）**：
   - 子任务 A（区块 1 Context）：`src/blocks/context/*`、`tests/blocks/context.test.ts`。
   - 子任务 B（区块 4 `Side chats` 骨架）：`src/blocks/tasks-and-threads/*`、`tests/blocks/side-chats.test.ts`。
   - 子任务 C（区块 5 Quota）：`src/blocks/quota/*`、`tests/blocks/quota.test.ts`。
   - 子任务 D（区块 7 Status Bar）：`src/blocks/status-bar/*`、`tests/blocks/status-bar.test.ts`。
   - 批后主代理验证：全量单元测试通过，确认四路文件零重叠且无直接跨区块导入。
2. **批 2.2（串行，注册组装与实机验证）**：
   - 文件边界：`src/worker/index.ts`、`src/panel/index.ts`。
   - 批后主代理验证：运行 `tsc --noEmit`、`orca plugin validate . --json` 与全量单测；在 Orca 实机切换不同本机 thread 与 Provider（Antigravity / Claude / Codex），验证切换瞬时无卡顿、WAL 更新即时跟随、横条竖线与重置倒计时准确、面板关闭后后台轮询停止且底栏精确同步等待数。
