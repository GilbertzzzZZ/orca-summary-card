---
status: completed
---

# Plan: Summary Card V2 Native UI Polish, AI Provider Logo & Interactive Host History

Design: [Summary Card Total Design](../../designs/summary-card.md), [UI 呈现与整体交互设计](../../designs/ui-and-interaction.md), [Context](../../designs/blocks/context.md), [Workspace Repos](../../designs/blocks/workspace-repos.md), [Issues & PRs](../../designs/blocks/issues-and-prs.md), [AI Provider](../../designs/blocks/quota.md), [Host](../../designs/blocks/machine.md)

## Goal

在当前 `feat/v2-core-and-ui-upgrade` 分支（[PR #12](https://github.com/GilbertzzzZZ/orca-summary-card/pull/12)）上一次性收口实机验收暴露的 7 项视觉、数据与交互问题，并完成全卡同类交互控件统一样式兜底与本机 Orca 桌面端实机视觉验收：

1. **Orca 原生平铺侧栏与字号对齐**：页面底色改为 `--orca-card` 与顶栏融为一体，去掉 6 个区块外层圆角边框盒子改为通栏平铺加 `1px` 水平分隔线；修复 `html` 根字号被双重缩放的缺陷（保持 `html` 默认 `16px` 根基准、仅在 `body` 设 `0.875rem` = 真实 `14px`），拉齐原生侧栏字号（`14px` 正文 / `12px` 副文字 / `13px` 正常大小写区块标题）。
2. **同类交互控件样式统一兜底**：统一全卡纯文字折叠按钮（`.sc-inline-toggle`）、图标按钮（`.sc-icon-btn`）、边框控件/下拉选择器（`.sc-ctrl-btn` / `.sc-ctrl-select`）以及行内复制控件（`[data-copied="true"]` 含 Host 名称行）的尺寸、圆角、边框、间距与悬停态，消除割裂感。
3. **Host 68px 交互式趋势图、10 档时间范围、3 级持久化存储与双频采数**：
   - 侧栏打开每 8 秒采样，关闭侧栏但 Orca 运行中立即降频为每 60 秒轻采只记历史不推面板；侧栏打开时若距上次真实采样（`sampledAt`）已超过 8 秒（或尚无记录）立即补采一次，8 秒内直接复用；查看远程工作区期间保持安静降级并暂停本机采集。
   - 3 级时间桶存储（原始层纯内存 15 分钟、1 分钟桶近 12 小时、15 分钟桶近 28 天按 4 个固定 7 天分片保存），每桶带各指标样本数支持精确加权平均与重启续写；每 10 分钟仅落盘脏分片，且 `deactivate()` / `dispose()` 改为异步等待落盘（1.5 s 超时保护）。
   - 折叠态零历史下发且隐藏时间范围下拉菜单；展开任意一条曲线时顶部右侧显示 10 档原生下拉选择器（`10m` 至 `28d`，默认 `1 Hour`），收起后隐藏；通过 `BlockView.onTick` 保证展开态即使实时数值平稳或降级也能每 8 秒刷新曲线，折叠态保持零历史请求。
   - 曲线区高 `68px`，全部点位与准星严格按真实时间戳投影 X 轴，带 `25% / 50% / 75%` 参考线、横轴时间刻度、峰值标注、不足窗口时显示真实已采集时长（去掉 `~32m`）、鼠标悬停垂直准星与精确读数（跳过休眠空档不误吸附、单点画圆点、Memory/Disk 按二进制 GiB 换算容量），休眠/退出空桶自然断线。
   - 右侧一键展开全部曲线按钮图标由 `trending-up` 换为带坐标轴的图表 SVG 图标（`bar-chart`）。
4. **Quota 改名 AI Provider + 彩色原生风格 Provider SVG Logo**：区块标题改为 `AI Provider`（内部 `blockId` 保持 `quota`），14 家 Provider 图标升级为品牌配色彩色 SVG（实心彩色图标根设 `stroke="none"`，渐变使用驼峰 `linearGradient` 与唯一自增 ID）。
5. **Context 隐藏恒为 0 的空字段并补算耗时**：对全部 `sourceKind`（含 Codex `report` 与 Antigravity `estimate`）统一隐藏 `<= 0` 的 `Output` / `Cache read` / `Cache write`；无分类且无非零拆分时统一展示 `Used` / `Free` 与耗时，并支持 `completedAt - startedAt`（或 `requestedAt`）补算 `durationMs`。
6. **Issues & PRs 无未关闭项时各自至少默认展示最新 1 条**：当 Issues 或 PRs 组没有未关闭项时，默认展示最新创建的 1 条已关闭/已合并项，其余收进底部折叠按钮。
7. **Workspace Repos（Git）细节修正**：`Additional Repos (N)` 去掉折叠箭头并统一复用 `.sc-inline-toggle` 纯文字按钮样式；`↑N > 0` 显示绿色，`↓M > 0` 显示红色，为 0 保持静音灰。

## Global Constraints

- **进程数**：单 Orca `trusted-worker` 进程 + 独立 HTML Panel 沙箱，不新增常驻后台进程或独立文件数据库。
- **用户数**：单机本地桌面用户，历史桶按插件私有 `storage`（`storage:own`）保存在本机，不跨机同步。
- **调用频率**：`Host` 面板打开 8 s、关闭 60 s（打开距上次真实 `sampledAt` ≥ 8 s 立即补采）；历史桶落盘每 10 分钟节流仅写脏分片 + `async deactivate()` 1.5 s 超时保护落盘；面板仅在至少展开 1 条曲线时按需调用 `host.getHistory`（单次返回 ≤ 112 点、约 4–8 KiB），未展开零传输零渲染。
- **存储与 IPC 双口径预算**：`m1`（≤ 720 桶）与每片 `m15`（≤ 672 桶，共 4 片固定 7 天槽）均以列式数组存储，每键 **JSON 字节 ≤ 64 KiB**、**Orca 宿主结构字节（`measureHostPayloadCost`）≤ 128 KiB**（远低于 256 KiB 上限）、**对象数 ≤ 30**（远低于 10,000 上限），在单元测试中双口径硬断言。
- **失败代价**：单区块与历史存储读写均做好隔离与非致命降级；面板侧严格零 `node:*` 导入与零 `innerHTML`；公开仓库零私有/个人/公司信息。

## Technical Contracts

### Contract A — Dual-Frequency Scheduler, Async Deactivate & Scoped `host.getHistory` IPC

- `src/core/block-contract.ts`：
  - `BlockCollector` 新增可选 `readonly closedPollIntervalMs?: number`。
  - `BlockView` 新增可选 `onTick?(snapshot: BlockSnapshot<T>, helpers: BlockViewHelpers): void`（供 `PanelShell.renderBlock` 在 `canSkipIdentical` 命中时通知视图，不破坏既有去重与零 DOM 重建语义）。
  - `BlockViewHelpers` 新增可选 `readonly getHostHistory?: (range: HostTrendRange) => Promise<HostHistoryIpcResponse | null>`（采用 `import type` 引入类型，保持浏览器安全）。
- `src/core/scheduler.ts`：
  - `resolvePollInterval(collector)`：当 `!this.isPanelActive()` 且 `collector.keepAliveWhenPanelClosed === true` 时：
    - 若配置了 `idlePollIntervalMs` 且达到 `idleThresholdMs`，返回 `idlePollIntervalMs`；
    - 否则若配置了 `closedPollIntervalMs` 且 `> 0`，立即返回 `closedPollIntervalMs`（例如 `machine` 的 `60_000`）；
    - 否则回退 `activeInterval`。
  - **修复 `syncIdleCheckTimer` 误重排缺陷**：`idleCheckTimer` 回调遍历 `keepAliveWhenPanelClosed` 时，**仅当 `this.blockIntervals.get(collector.id) !== this.resolvePollInterval(collector)` 时才调用 `this.syncBlockTimer(collector)`**，避免 Quota 进入空闲态时把 Host 的 60 秒计时器清零导致漏采第 300 秒。
  - **按真实 `sampledAt` 判定 `onPanelWake()` 补采**：在 `onPanelWake()` 与 `onPanelSleep()` 中，提取上次采样时间优先读取健康快照 `data.sampledAt`（若为有限数字），缺失时回退 `existing.updatedAt`。`onPanelWake()` 时若 `elapsed = now - lastSampledAt >= collector.pollIntervalMs`（8,000 ms）或上次快照缺失/异常，**立即调用 `this.isolator.collect(collector.id)`** 并重启 8 s 定时器；若 `elapsed < collector.pollIntervalMs` 且健康则直接复用并按 `Math.max(1, interval - Math.max(0, elapsed))` 接续下一拍。
  - `onPanelSleep()`：按当前 `resolvePollInterval(collector)` 与 `lastSampledAt` 计算 `Math.max(1, intervalMs - elapsed)` 接续后台采频，避免反复开关面板打乱 60 秒节拍。
- `src/core/ipc.ts`：
  - 新增 `IPC_METHODS.HOST_GET_HISTORY = 'host.getHistory'`。
  - 新增 `HostHistoryRequest { readonly range: HostTrendRange }` 与 `parseHostHistoryRequest(raw)`（仅接受 10 个合法档位值）。
  - 新增 `HostHistoryIpcResponse`：
    ```ts
    export interface HostHistoryIpcResponse {
      readonly ok: boolean
      readonly runtimeId: string
      readonly scopeKey: string
      readonly generation: number
      readonly hostLabel: string
      readonly diskVolumeKey: string | null
      readonly history: HostHistoryQueryResult | null
    }
    ```
- `src/worker/index.ts`：
  - `WorkerRuntime.dispose()` 改为返回 `Promise<void>`，`export async function deactivate(): Promise<void>` 等待 `activeRuntime.dispose()`；`activate()` 复用启动前也 `await activeRuntime.dispose()` 避免新旧实例并发落盘。
  - `dispose()` 顺序：先置 `disposed = true` 并停止 `scheduler` 与定时器，再调用 `isolator.dispose()` 中止全部在途采集防止写入竞态，再以 1,500 ms 超时保护 `await historyStore.maybeFlush(workerStorage, true)`（吞错保底，兼容 Orca 2 s `deactivate` 上限），最后释放 `bus` 与订阅句柄。
  - `host.getHistory` 处理器校验当前 `scope = bus.getScope()`：若 `scope.isRemote || !scope.hostConfirmedLocal`，返回 `{ ok: true, runtimeId, scopeKey, generation, hostLabel, diskVolumeKey: null, history: null }`（严禁将本机历史返回给远程作用域）；否则返回当前本机查询结果及对应 `runtimeId` / `scopeKey` / `generation` / `diskVolumeKey`。
  - `PanelShell.getHostHistory(range)` 校验 `!this.disposed` 与 `response.runtimeId === this.workerRuntimeId`（跨 Worker 重启的旧响应直接丢弃返回 `null`），同主机切 thread 不受 `generation` 误拒。

### Contract B — Host 3-Tier History Store & 10-Range Aggregation (`src/blocks/machine/`)

- `src/blocks/machine/types.ts`：
  - 导出常量 `HOST_TREND_RANGES = ['10m', '1h', '3h', '6h', '12h', '1d', '3d', '7d', '14d', '28d'] as const`、`HostTrendRange` 与 `HOST_TREND_RANGE_SPECS`：
    - `10m` (`10 Minutes`)：window 600s，step 8s（后台 60s），tick 300s，hover `HH:MM:SS`
    - `1h` (`1 Hour`)：window 3600s，step 60s，tick 900s，hover `HH:MM`
    - `3h` (`3 Hours`)：window 10800s，step 120s，tick 3600s，hover `HH:MM`
    - `6h` (`6 Hours`)：window 21600s，step 300s，tick 7200s，hover `HH:MM`
    - `12h` (`12 Hours`)：window 43200s，step 600s，tick 10800s，hover `HH:MM`
    - `1d` (`1 Day`)：window 86400s，step 900s，tick 21600s，hover `MM-DD HH:MM`
    - `3d` (`3 Days`)：window 259200s，step 3600s，tick 86400s，hover `MM-DD HH:00`
    - `7d` (`7 Days`)：window 604800s，step 7200s，tick 172800s，hover `MM-DD HH:00`
    - `14d` (`14 Days`)：window 1209600s，step 14400s，tick 345600s，hover `MM-DD HH:00`
    - `28d` (`28 Days`)：window 2419200s，step 21600s，tick 604800s，hover `MM-DD HH:00`
  - 导出 `HostHistoryMetricSeries`（`avg: readonly (number | null)[]`、`max: readonly (number | null)[]`）与 `HostHistoryQueryResult`（含 `range`、`stepSec`、`windowSec`、`startMs`、`endMs`、`recordedSec`、`diskVolumeKey`、`memTotalBytes`、`diskTotalBytes`、`timestamps`、`cpu`、`gpu`、`memory`、`disk`）；`MachineBlockData` 新增 `readonly diskVolumeKey?: string | null` 供面板校验卷一致性。
  - **Batch 1 过渡兼容**：Batch 1A 暂保留 `HostTrendHistory` 类型导出（Batch 2A 清理旧 `machine/view.ts` 后一并移除），确保 Batch 1 门禁 `npm run typecheck` 零报错。
- `src/blocks/machine/history-store.ts`（新建）：
  - **4 片固定周槽分片 + 每指标样本计数**：
    - `HOST_HISTORY_M1_KEY = 'host.history.v1.m1'`（12h，≤ 720 桶）。
    - `HOST_HISTORY_M15_KEYS = ['host.history.v1.m15.0', 'host.history.v1.m15.1', 'host.history.v1.m15.2', 'host.history.v1.m15.3']`（4 个固定 7 天槽，槽号 = `Math.floor(bucketStartSec / 604_800) % 4`，每片 ≤ 672 桶）。
    - 列式落盘结构：`{ v: 1, stepSec, diskVolumeKey, memTotalBytes, diskTotalBytes, ts, cpuSum10, cpuMax, cpuCnt, gpuSum10, gpuMax, gpuCnt, memSum10, memMax, memCnt, diskSum10, diskMax, diskCnt }`（`ts` 为整秒 Unix 时间戳，`sum10` 为各样本十分位整数累计和 `Math.round(percent * 10)`，`max` 保留 1 位小数，`cnt` 为非负整数；水合与跨桶合并直接相加 `sum10` 与 `cnt` 再输出 `Math.round(sum10 / cnt) / 10`，重启续写零精度漂移）。
    - **按分片脏标记落盘**：`dirtyM1: boolean` 与 `dirtyM15Slots: Set<number>`；每 10 分钟节流落盘仅写入脏分片（常规仅 1 个 `m1` + 1 个当前周 `m15` 分片），无全量双片重写放大；使用串行写入锁避免并发交错写盘。
  - **写入与跨卷规则**：
    - 跨卷检测：当 `diskVolumeKey` 变化时，清空三层中旧卷的 `disk` 序列（保留 CPU/GPU/Memory），并标记受影响分片为脏。
    - Tier 1（纯内存，保留最近 15 分钟 = 900 s 原始点）、Tier 2（60 s 桶，裁剪超 12 h 旧桶）、Tier 3（900 s 桶，裁剪超 28 d 旧桶）同步更新。
  - **10 档查询与合并规则 `query(range, nowMs)`**：
    - `10m`：窗口 `[nowMs - 600_000, nowMs]`；在 `[startMs, firstRawBucketStartMs)` 区间用 Tier 2 分钟桶补齐（确保同一分钟不被 Tier 1 与 Tier 2 双重输出），在 `[firstRawBucketStartMs, nowMs]` 区间输出 Tier 1 原始点；任意两相邻有效点间隔 `> 150_000 ms` 时插入中点时间戳 `(ts[i] + ts[i+1]) / 2` 的 `null` 断点（保证 60 s 后台点不断线，休眠才断线）。
    - `1h` / `3h` / `6h` / `12h`：按 `stepSec` 对齐整槽网格（对齐到 `Math.floor(nowSec / stepSec) * stepSec` 作为当前最新槽起点，向前共 60 / 90 / 72 / 72 槽），按各指标 `cnt` 加权合并 Tier 2 桶的 `avg` 与取最大 `max`；空槽输出 `null`；当前进行中的最新槽随 8 s 采样实时变化。
    - `1d` / `3d` / `7d` / `14d` / `28d`：同上对齐整槽网格（96 / 72 / 84 / 84 / 112 槽），按各指标 `cnt` 加权合并 Tier 3 桶；空槽输出 `null`。
    - `recordedSec`：窗口内最早有效点（含任一指标非 null）到 `nowMs` 的秒数（钳位至 `[0, windowSec]`）。
- `src/blocks/machine/collector.ts`：
  - 配置：`keepAliveWhenPanelClosed: true`、`pollIntervalMs: 8_000`、`closedPollIntervalMs: 60_000`、`CPU_BASELINE_MAX_AGE_MS = 90_000`。
  - **防休眠旧 CPU 污染历史**：写入 `historyStore.record(...)` 时，`cpu` 严格传入 `sample.cpu.available && !sample.cpuTooShort ? sample.cpu.percent : null`（绝不把休眠前的 `lastValidCpuMetric` 写进唤醒后的历史桶；实时进度条仍可沿用 `lastValidCpuMetric` 避免闪现 `N/A`）。
  - 缓存命中时原样返回 `cachedResult`（不改写 `sampledAt`）；`MachineBlockData.history` 固定为 `null`。
  - **远程工作区策略**：当 `ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal` 时早退返回 `remote-unavailable`（不执行本机命令，与三大原则一致；Design 与 Plan 已明确该边界）。
  - Batch 1A 暂保留 `MAX_HISTORY_POINTS` 常量导出与 `historyStore` 注入选项，供 Batch 1 测试和 Batch 2A 过渡。

### Contract C — Colored Provider SVGs, Chart Icon & 68px Interactive Trend Chart (`src/panel/components/`)

- `src/panel/components/icons.ts`：
  - `UiIconName` 新增 `'bar-chart'`（带 L 形坐标轴与 3 根柱子的 16×16 Lucide 风格线性图标；Batch 1B 保留 `'trending-up'` 以保 Batch 1 编通）。
  - 升级 `createProviderIcon`：
    - 彩色实心品牌图标的 `<svg>` 根节点显式设 `stroke="none"`（单色线框品牌仅在对应路径设 `stroke="currentColor"`），避免根描边污染。
    - 渐变节点通过 `doc.createElementNS(SVG_NS, 'linearGradient')`（严格驼峰标签名）创建，并使用模块级自增后缀（如 `sc-ag-grad-1`）避免页面多处渲染时 ID 冲突。
    - 覆盖全部 14 家 Provider 的品牌配色彩色原生风格 SVG：Antigravity（`#EA4335` / `#FBBC04` / `#34A853` / `#4285F4` 四色渐变拱形）、Claude（`#D97757` 陶土橙星芒）、Gemini（`#4285F4` → `#9B72CB` 渐变四角星）、Codex（主题自适应 `currentColor` 六角旋结）、Copilot、Cursor、OpenCode Go、Kimi、MiniMax、Grok、ZCode、Muse、DeepSeek（`#4D6BFE`）、Mistral（`#F54E42` / `#FF8205` / `#FFD800`）。
- `src/panel/components/trend-chart.ts`（新建，浏览器安全，零 `innerHTML`，声明独立兼容输入类型 `TrendChartHistoryInput` 解耦 Batch 1A）：
  - 导出 `renderTrendChart(doc, options)` 与 `updateTrendChart(el, options)`。
  - **严格按真实时间戳投影 X 轴**：`x = ((ts - startMs) / Math.max(1, endMs - startMs)) * 240`，彻底消除 `10m` 混合采样间隔与不足窗时横轴错位。
  - **断线与单点规则**：遇 `null` 断开 `<path>` 为独立子段（绝不连假直线）；当某段仅含 1 个有效点时，同步渲染静态圆点 `<circle class="sc-trend-single-dot">` 保证单点可见。
  - **悬停交互与空桶/休眠保护**：当整条序列全为 `null` 或无有效点时，悬停直接短路隐藏准星与浮标不抛错；否则 `mousemove` / `pointermove` 按指针相对 X 换算目标时间 `hoverMs`，仅在有效非 `null` 点中搜索最近点，且限制最大吸附阈值 `Math.max(stepSec * 1.5, windowSec * 0.04) * 1000` ms（超过阈值即鼠标停在休眠空白区时隐藏准星与浮标，不误吸附远处旧点）；高亮圆点与准星使用 HTML 覆盖层定位避免 `preserveAspectRatio="none"` 拉伸变形。
  - **读数格式**：顶部 `.sc-trend-head` 左侧仅当 `recordedSec < windowSec * 0.9` 时显示 `<X> recorded`（绝不出现 `~32m`），右侧显示 `Peak <X>%`；悬停浮标显示对应时间格式（按档位 `HH:MM:SS` / `HH:MM` / `MM-DD HH:MM` / `MM-DD HH:00`）、均值与峰值（当 `max !== avg` 时显示 `Avg X% · Peak Y%`），Memory 与 Disk 同步按 **二进制 GiB（`1024 ** 3`）** 换算容量（如 `18.4 / 24 GB (77%)`）。
  - **底部横轴刻度 `.sc-trend-axis`**：按档位刻度规则生成 3 至 5 个清晰时间刻度标签。

### Contract D — Block Views, Unified Control Audit & Orca-Native Flat CSS

- **Context** (`src/blocks/context/context-usage-reader.ts`, `src/blocks/context/view.ts`)：
  - `context-usage-reader.ts`：`durationMs` 优先取 `finitePositive(body.durationMs)`，缺失时按 `completedAt - startedAt`（或 `completedAt - requestedAt`）计算正差值补齐。
  - `view.ts`：对 **全部 `sourceKind`** 统一要求 `Output`、`Cache read`、`Cache write` 仅在真实值 `> 0` 时渲染；当 `usage.categories.length === 0 && !((usage.outputTokens ?? 0) > 0 || (usage.cacheReadTokens ?? 0) > 0 || (usage.cacheCreationTokens ?? 0) > 0)`（覆盖 Antigravity `estimate` 与 Codex 无分类 `report`）时，摘要行渲染 `Used <X> · Free <Y>%`（加可选 `Duration`），展开明细渲染 `Used`、`Free space` 与 `Last turn`。
  - `.sc-ctx-compact-btn` 统一挂 `.sc-ctrl-btn sc-ctx-compact-btn`。
- **Issues & PRs** (`src/blocks/issues-and-prs/view.ts`)：
  - Issues 组：`openIssues.length > 0` 时展示全部 `openIssues` 并折叠全部 `closedIssues`；`openIssues.length === 0 && closedIssues.length > 0` 时默认展示 `closedIssues[0]`（最新 1 条），剩余 `closedIssues.slice(1)` 大于 0 时展示折叠按钮 `Show N more closed issue(s)` / `Hide closed issues`。PRs 组完全对称。
  - 刷新按钮统一挂 `.sc-icon-btn sc-ip-refresh`；折叠按钮统一挂 `.sc-inline-toggle sc-ip-toggle`。
- **Workspace Repos** (`src/blocks/workspace-repos/view.ts`)：
  - `Additional Repos (N)` 移除 `chevron-down` / `chevron-right` SVG，统一挂 `.sc-inline-toggle sc-wr-toggle`。
  - 领先/落后拆分为独立子节点：`<span class="sc-wr-ahead">↑N</span>`（`ahead > 0` 绿，为 0 挂 `sc-wr-sync-zero`）、空格、`<span class="sc-wr-behind">↓M</span>`（`behind > 0` 红，为 0 挂 `sc-wr-sync-zero`）。
  - `[PR #N]` 统一挂 `.sc-ctrl-btn sc-wr-pr-btn`。
- **AI Provider（原 Quota）** (`src/blocks/quota/view.ts`, `src/panel/index.ts`)：
  - `BLOCK_TITLES.quota = 'AI Provider'`，`createQuotaView().title = 'AI Provider'`。
  - 刷新按钮统一挂 `.sc-icon-btn sc-quota-refresh-btn`，模式按钮统一挂 `.sc-ctrl-btn sc-quota-mode-btn`。
- **Host** (`src/blocks/machine/view.ts`, `src/panel/index.ts`)：
  - `.sc-host-identity-btn` 补齐 `data-copied="true"` 绿色复制反馈与 1.5 s 恢复定时器（对齐 Chat / Branch 复制交互）。
  - `trendsAllBtn` 图标由 `'trending-up'` 换为 `'bar-chart'`，挂 `.sc-icon-btn sc-host-trends-all-btn`。
  - `.sc-host-controls` 内放原生风格 `<select class="sc-ctrl-select sc-host-range-select">`（仅当 `expandedMetrics.size > 0` 显示；首帧 `render` 启动单次 `host.trendRange` 水合，首次展开 `await` 水合完成再请求历史避免 `'1h' -> '7d'` 闪烁）。
  - 作用域与陈旧响应隔离：`historyReqSeq` 单调递增；切到 `remote-unavailable`、全部收起、切换 `range` 或收到 `history === null` / `response.diskVolumeKey !== activeData.diskVolumeKey` 时丢弃旧响应；在 `render()`（含变化的降级态完整渲染）、`patch()` 与 `onTick()` 中均于 `expandedMetrics.size > 0` 且 `sampledAt` 变化时触发刷新，折叠态零请求。
  - `PanelShell.getHostHistory` 校验 `!this.disposed` 与 `response.runtimeId === this.workerRuntimeId`（不按 `generation` 拒单），由 `machine/view.ts` 复核本地状态与 `diskVolumeKey`。
- **Tasks & Threads** (`src/blocks/tasks-and-threads/view.ts`)：
  - 折叠按钮统一挂 `.sc-inline-toggle`；行尾操作按钮 `.sc-row-action-btn` 统一挂 `.sc-icon-btn sc-row-action-btn`。
- **Orca 原生平铺 CSS 与四族控件统一样式兜底** (`src/panel/styles.css`)：
  - **修复根字号双重缩放**：`html` 不缩小 `font-size`（保持浏览器默认 `16px` 根基准随 Electron 缩放）；仅在 `body` 设 `font-size: 0.875rem`（真实 `14px`）、次要文本 `0.75rem`（真实 `12px`）、徽章 `0.6875rem`（真实 `11px`）、区块标题 `.sc-block-title` 正常大小写 `0.8125rem`（真实 `13px`）`font-weight: 600` `text-transform: none` `letter-spacing: 0`。
  - **平铺画布与唯一分隔线规则**：`html, body` 背景为 `var(--sc-card-bg)`（即 `var(--orca-card)`）；`.sc-root` `padding: 0; gap: 0`；`.sc-block` 无圆角无外边框，通栏 `padding: 0.625rem 0.75rem`；锁定分隔线规则 `.sc-block:not([hidden]) ~ .sc-block:not([hidden]) { border-top: 1px solid var(--sc-border); }`，末尾无多余底线。
  - **校准 `.sc-ip-toolbar`**：对齐新的 `0.625rem 0.75rem` 内边距与 `13px` 区块标题，保证 `Issues & PRs` 刷新图标与标题精确水平齐平。
  - **四族控件统一兜底**：`.sc-inline-toggle`、`.sc-icon-btn`、`.sc-ctrl-btn` / `.sc-ctrl-select` / `.sc-retry-btn`、行内复制 `[data-copied="true"]` 共享统一样式与深浅双主题悬停/聚焦态；移除 `.sc-provider-icon` 单色与透明度压制。

## 执行批次

- **Batch 1（3 路并行，严格零文件重叠，由 `antigravity` 执行模型 `gemini-helium` / `high` 并行执行）**：
  - **Worker 1A（Host 3 级历史存储、双频调度、IPC 契约与采集器测试）**：
    - 拥有文件：`src/core/block-contract.ts`、`src/core/scheduler.ts`、`src/core/ipc.ts`、`src/blocks/machine/types.ts`、`src/blocks/machine/history-store.ts`（新建）、`src/blocks/machine/collector.ts`、`tests/core/scheduler.test.ts`、`tests/blocks/machine-history.test.ts`（新建）、`tests/blocks/machine.test.ts`（仅更新采集器相关断言，保留视图测试至 Batch 2A）。
    - 过渡约束：暂保留 `HostTrendHistory` 与 `MAX_HISTORY_POINTS` 导出，保证现有 `machine/view.ts` 在 Batch 1 期间 `npm run typecheck` 零报错。
  - **Worker 1B（彩色原生 Provider SVG Logo、图表图标与 68px 交互式趋势图组件）**：
    - 拥有文件：`src/panel/components/icons.ts`、`src/panel/components/trend-chart.ts`（新建）、`tests/panel/trend-chart.test.ts`（新建）。
    - 过渡约束：保留 `'trending-up'` 枚举值不删；`trend-chart.ts` 使用自有兼容类型接口，零依赖 Batch 1A 落盘顺序。
  - **Worker 1C（Context 隐藏 0 值、Issues/PRs 至少展示最新 1 条、Workspace Repos 去箭头与绿/红计数及统一控件类）**：
    - 拥有文件：`src/blocks/context/context-usage-reader.ts`、`src/blocks/context/view.ts`、`src/blocks/issues-and-prs/view.ts`、`src/blocks/workspace-repos/view.ts`、`tests/blocks/context.test.ts`、`tests/blocks/issues-and-prs.test.ts`、`tests/blocks/workspace-repos.test.ts`。
  - **批后主代理统一验证**：运行 `npm run typecheck` 与 Batch 1 覆盖单测（`scheduler`、`machine-history`、`machine`、`trend-chart`、`context`、`issues-and-prs`、`workspace-repos`），确认全绿再进 Batch 2。

- **Batch 2（2 路并行，严格零文件重叠，由 `antigravity` 执行模型 `gemini-helium` / `high` 并行执行）**：
  - **Worker 2A（Worker/Panel 接入 + Host / AI Provider / Tasks 视图升级与全量测试更新）**：
    - 拥有文件：`src/worker/index.ts`、`src/panel/index.ts`、`src/blocks/machine/view.ts`、`src/blocks/quota/view.ts`、`src/blocks/tasks-and-threads/view.ts`、`tests/blocks/machine.test.ts`（更新视图断言）、`tests/blocks/quota.test.ts`、`tests/blocks/tasks-and-threads-view.test.ts`、`tests/panel/icons-and-shell.test.ts`、`tests/core/ipc-integration.test.ts`（以及 Batch 1 遗留的 `HostTrendHistory` / `MAX_HISTORY_POINTS` 过渡导出清理）。
  - **Worker 2B（Orca 原生平铺 CSS、修复根字号、68px 趋势图样式与全卡四族控件统一样式兜底）**：
    - 拥有文件：`src/panel/styles.css`。
    - 严格按 Contract C & D 类名约定与 `.sc-block:not([hidden]) ~ .sc-block:not([hidden])` 规则实现，兼容深浅双主题。
  - **批后主代理统一验证**：运行 `npm run typecheck && npm test && npm run validate && git diff --check`，以及零 `node:*` 面板导入、零 `innerHTML`、公开边界检查，按逻辑单元提交冻结代码。

- **Batch 3（串行 — 2 级代码只读外审 + 归档 + 实机视觉验收 + 推送 PR #12）**：
  - 并行派发 Codex（`gpt-6.3-astra` / `high`）与 Antigravity（`gemini-4-neon` / `high`）进行代码第 2 级只读外审（上限 2 轮），按证据裁决修复并复测。
  - 核对全部 Design 文档，归档本计划至 `docs/plans/_archive/2026-12-29-v2-ui-polish-and-host-history.md`。
  - 重载本机 Orca 桌面端插件并拍摄多态实机截图（收起态 + Host 展开趋势图与 10 档下拉选择器 + AI Provider 彩色 Logo + Git + Issues/PRs + Context + 四族控件统一性目检）；若视觉验收触发任何样式或细节微调，微调后必须重新跑完 `npm run typecheck && npm test && npm run validate` 并复拍确认再提交。
  - 推送至当前分支 `feat/v2-core-and-ui-upgrade`（[PR #12](https://github.com/GilbertzzzZZ/orca-summary-card/pull/12)），更新 PR 正文与外审记录，交付逐项验收汇报。

## Verification Plan

1. **自动化门禁**：
   - `npm run typecheck`（`tsc --noEmit` 零报错）
   - `npm test`（`orca plugin test .`，含历史桶双口径字节/对象上限、10 档粒度与加权合并、双频调度与 300s 不漏拍、`onTick` 展开刷新、`async deactivate` 落盘、68px 时间投影与断线悬停、四族控件与各区块视图回归测试）
   - `npm run validate`（`orca plugin validate . --json` 通过）
   - 专项静态检查：面板侧零 `node:*` 导入、零 `innerHTML`、`git diff --check`、公开边界关键词扫描
2. **文档链接检查**：
   - 运行 `docs-manager/scripts/check_docs.py --structure` 校验 `docs/` 链接与结构。
3. **双阶段 2 级只读外审**：
   - 规划（Design + Plan）2 级外审（Codex + Antigravity，上限 2 轮）
   - 代码 2 级外审（Codex + Antigravity，上限 2 轮）
4. **本机 Orca 桌面端实机视觉验收**：
   - 重载本机插件后实际截屏目检全部 7 项与四族控件视觉统一；任何验收后微调均须复跑全量自动化门禁与复拍确认。
