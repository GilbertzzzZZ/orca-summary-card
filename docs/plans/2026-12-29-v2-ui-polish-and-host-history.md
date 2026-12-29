---
status: active
---

# Plan: Summary Card V2 Native UI Polish, AI Provider Logo & Interactive Host History

Design: [Summary Card Total Design](../designs/summary-card.md), [UI 呈现与整体交互设计](../designs/ui-and-interaction.md), [Context](../designs/blocks/context.md), [Workspace Repos](../designs/blocks/workspace-repos.md), [Issues & PRs](../designs/blocks/issues-and-prs.md), [AI Provider](../designs/blocks/quota.md), [Host](../designs/blocks/machine.md)

## Goal

在当前 `feat/v2-core-and-ui-upgrade` 分支（[PR #12](https://github.com/GilbertzzzZZ/orca-summary-card/pull/12)）上一次性收口实机验收暴露的 7 项视觉、数据与交互问题，并完成全卡同类交互控件统一样式兜底与本机 Orca 桌面端实机视觉验收：

1. **Orca 原生平铺侧栏与字号对齐**：页面底色改为 `--orca-card` 与顶栏融为一体，去掉 6 个区块外层圆角边框盒子改为通栏平铺加 `1px` 水平分隔线；正文字号拉齐原生侧栏（`14px` 正文 / `12px` 副文字 / `13px` 正常大小写区块标题）。
2. **同类交互控件样式统一兜底**：统一全卡折叠文字按钮（`.sc-inline-toggle`）、图标按钮（`.sc-icon-btn`）、边框胶囊/下拉选择器以及行内复制控件的尺寸、圆角、边框、间距与悬停态，消除割裂感。
3. **Host 68px 交互式趋势图、10 档时间范围、3 级持久化存储与双频采数**：
   - 侧栏打开每 8 秒采样，关闭侧栏但 Orca 运行中立即降频为每 60 秒轻采只记历史不推面板；侧栏打开时若距上次采样超过 8 秒（或尚无记录）立即补采一次，8 秒内直接复用。
   - 3 级时间桶存储（原始层纯内存 15 分钟、1 分钟桶近 12 小时、15 分钟桶近 28 天分片定期落盘至插件私有 `storage`），折叠态零历史下发；展开任意一条曲线时顶部右侧显示 10 档原生下拉选择器（`10m` 至 `28d`，默认 `1 Hour`），收起后隐藏。
   - 曲线区高 `68px`，带 `25% / 50% / 75%` 参考线、横轴时间刻度、峰值标注、不足窗口时显示真实已采集时长（去掉 `~32m`）、鼠标悬停垂直准星与精确读数（含均值/峰值与容量），休眠/退出空桶自然断线。
   - 右侧一键展开全部曲线按钮图标由 `trending-up` 换为带坐标轴的图表 SVG 图标（`bar-chart`）。
4. **Quota 改名 AI Provider + 彩色原生风格 Provider SVG Logo**：区块标题改为 `AI Provider`（内部 `blockId` 保持 `quota`），14 家 Provider 图标升级为品牌配色彩色 SVG（含 Antigravity 四色拱形、Claude 陶土橙星芒、Gemini 蓝紫星、Codex/OpenAI 主题自适应旋结等）。
5. **Context 隐藏恒为 0 的空字段并补算耗时**：`Output` / `Cache read` / `Cache write` 仅在真实数值 `> 0` 时显示；无拆分数据时摘要改为 `Used` / `Free` 与耗时，并支持 `completedAt - startedAt` 补算 `durationMs`。
6. **Issues & PRs 无未关闭项时各自至少默认展示最新 1 条**：当 Issues 或 PRs 组没有未关闭项时，默认展示最新创建的 1 条已关闭/已合并项，其余收进底部折叠按钮。
7. **Workspace Repos（Git）细节修正**：`Additional Repos (N)` 去掉折叠箭头并统一复用 `.sc-inline-toggle` 纯文字按钮样式；`↑N > 0` 显示绿色，`↓M > 0` 显示红色，为 0 保持静音灰。

## Global Constraints

- **进程数**：单 Orca `trusted-worker` 进程 + 独立 HTML Panel 沙箱，不新增常驻后台进程或独立文件数据库。
- **用户数**：单机本地桌面用户，历史桶按插件私有 `storage`（`storage:own`）保存在本机，不跨机同步。
- **调用频率**：`Host` 面板打开 8 s、关闭 60 s（打开距上次 ≥ 8 s 立即补采）；历史桶落盘每 10 分钟节流一次加 `dispose()` 尽力落盘；面板仅在至少展开 1 条曲线时按需调用 `host.getHistory`（单次返回 ≤ 112 点、约 4–8 KiB），未展开零传输零渲染。
- **失败代价**：单区块与历史存储读写均做好隔离与非致命降级（`storage` 读写失败不阻断实时 Host 监控）；单次 `storage.set` 分片严格控制在 `< 80 KiB` 且仅约 10 个对象，远离 Orca 256 KiB / 10,000 对象宿主限制；面板侧严格零 `node:*` 导入与零 `innerHTML`；公开仓库零私有/个人/公司信息。

## Technical Contracts

### Contract A — Dual-Frequency Scheduler & `host.getHistory` IPC

- `src/core/block-contract.ts`：
  - `BlockCollector` 新增可选 `readonly closedPollIntervalMs?: number`。
  - `BlockViewHelpers` 新增可选 `readonly getHostHistory?: (range: HostTrendRange) => Promise<HostHistoryQueryResult | null>`（直接从 `src/blocks/machine/types.ts` 做 `import type` 引入类型，保持浏览器安全无运行时依赖）。
- `src/core/scheduler.ts`：
  - `resolvePollInterval(collector)`：当 `!this.isPanelActive()` 且 `collector.keepAliveWhenPanelClosed === true` 时：
    - 若配置了 `idlePollIntervalMs` 且超过 `idleThresholdMs`，返回 `idlePollIntervalMs`；
    - 否则若配置了 `closedPollIntervalMs` 且 `> 0`，立即返回 `closedPollIntervalMs`（例如 `machine` 的 `60_000`）；
    - 否则回退 `activeInterval`。
  - `onPanelWake()` 保持严格语义：对 `keepAliveWhenPanelClosed === true` 的 collector，计算 `elapsed = now - existing.updatedAt`（缺失快照为 `Infinity`）；当 `elapsed >= collector.pollIntervalMs`（8,000 ms）或上次快照异常时 **立即触发 `collect(collector.id)`** 并重启 8 s 定时器；当 `elapsed < collector.pollIntervalMs` 且状态健康时直接复用并按 `pollIntervalMs - elapsed` 接续下一拍。
  - `onPanelSleep()`：当 `closedPollIntervalMs` 生效时，按 `Math.max(1, closedPollIntervalMs - elapsed)` 设定下一次后台采集，避免每次开关侧栏重置 60 s 计时。
- `src/core/ipc.ts`：
  - 新增 `IPC_METHODS.HOST_GET_HISTORY = 'host.getHistory'`。
  - 新增 `HostHistoryRequest { readonly range: HostTrendRange }` 与严格校验器 `parseHostHistoryRequest(raw)`（仅接受 10 个合法档位值）。

### Contract B — Host 3-Tier History Store & 10-Range Aggregation (`src/blocks/machine/`)

- `src/blocks/machine/types.ts`：
  - 导出常量 `HOST_TREND_RANGES = ['10m', '1h', '3h', '6h', '12h', '1d', '3d', '7d', '14d', '28d'] as const` 与类型 `HostTrendRange`。
  - 导出 `HostTrendRangeSpec` 与元数据表 `HOST_TREND_RANGE_SPECS`（含 `id`、`label`、`windowSec`、`stepSec`、`tickIntervalSec`、`hoverFormat`）：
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
  - 导出 `HostHistoryMetricSeries`：`{ readonly avg: readonly (number | null)[]; readonly max: readonly (number | null)[] }`。
  - 导出 `HostHistoryQueryResult`：
    ```ts
    export interface HostHistoryQueryResult {
      readonly range: HostTrendRange
      readonly stepSec: number
      readonly windowSec: number
      readonly startMs: number
      readonly endMs: number
      readonly recordedSec: number
      readonly memTotalBytes: number | null
      readonly diskTotalBytes: number | null
      readonly timestamps: readonly number[]
      readonly cpu: HostHistoryMetricSeries
      readonly gpu: HostHistoryMetricSeries
      readonly memory: HostHistoryMetricSeries
      readonly disk: HostHistoryMetricSeries
    }
    ```
- `src/blocks/machine/history-store.ts`（新建）：
  - **存储键**：`HOST_HISTORY_M1_KEY = 'host.history.v1.m1'`（12h，≤ 720 桶）、`HOST_HISTORY_M15_A_KEY = 'host.history.v1.m15.0'`（近 14d，≤ 1,344 桶）、`HOST_HISTORY_M15_B_KEY = 'host.history.v1.m15.1'`（前 14d，≤ 1,344 桶）；每键采用列式数组结构 `{ v: 1, stepSec, diskVolumeKey, memTotalBytes, diskTotalBytes, ts, cpuAvg, cpuMax, gpuAvg, gpuMax, memAvg, memMax, diskAvg, diskMax }`（仅 ~11 个 JS 对象，单键序列化 < 80 KiB）。
  - **写入规则**：每次 `record(sample, volumeKey)` 更新：
    1. 跨卷检测：若 `volumeKey` 变化，清空三层中旧卷的 `disk` 序列避免跨卷混画，保留 CPU/GPU/Memory。
    2. Tier 1（纯内存，保留最近 15 分钟原始点，裁剪超过 900s 的旧点）。
    3. Tier 2（`bucketSec = 60`，保留 12 小时 = 720 桶）：增量更新当前分钟桶的 `sum/count`（输出 `avg` 保留 1 位小数）与 `max`。
    4. Tier 3（`bucketSec = 900`，保留 28 天 = 2,688 桶）：同步增量更新当前 15 分钟桶的 `sum/count` 与 `max`。
  - **查询规则 `query(range, nowMs)`**：
    - `10m`：窗口 `[nowMs - 600_000, nowMs]`，优先输出原始点；若原始层早段缺失（如重启后前几分钟），用 Tier 2 分钟桶补齐前段；对于原始点间超过 150 秒的休眠空档插入 `null` 断点（保证 60s 后台点不断线，休眠才断线）。
    - `1h`、`3h`、`6h`、`12h`：按 `stepSec` 对齐到整槽网格（固定 60 / 90 / 72 / 72 槽），合并 Tier 2 分钟桶计算槽内加权/算术 `avg` 与 `max`；无样本的槽输出 `null`（休眠/退出自然断线）。
    - `1d`、`3d`、`7d`、`14d`、`28d`：按 `stepSec` 对齐到整槽网格（固定 96 / 72 / 84 / 84 / 112 槽），合并 Tier 3 刻钟桶计算槽内 `avg` 与 `max`；无样本槽输出 `null`。
    - `recordedSec`：窗口内最早有效样本时间戳到 `nowMs` 的秒数（上限 `windowSec`），用于视图决定是否显示 `<X> recorded`。
  - **持久化节流**：提供 `hydrate(storage)` 与 `maybeFlush(storage, force?)`，默认每 10 分钟（`600_000 ms`）有脏数据时异步落盘，Worker `dispose()` 时调用 `flush(true)` 尽力落盘。
- `src/blocks/machine/collector.ts`：
  - 设置 `keepAliveWhenPanelClosed: true`、`pollIntervalMs: 8_000`、`closedPollIntervalMs: 60_000`、`CPU_BASELINE_MAX_AGE_MS = 90_000`。
  - 采集成功后写入 `historyStore.record(...)` 并触发节流落盘；返回的 `MachineBlockData.history` 固定为 `null`（彻底消除折叠态历史数组 IPC 开销）。
  - 额外导出 `MachineCollectorWithHistory`（或通过 options 传入共享 `HostHistoryStore` 实例），供 `src/worker/index.ts` 注册 `host.getHistory` 与初始化/退出落盘。

### Contract C — Colored Provider SVGs, Chart Icon & 68px Interactive Trend Chart (`src/panel/components/`)

- `src/panel/components/icons.ts`：
  - `UiIconName` 新增 `'bar-chart'`（带 L 形坐标轴与 3 根柱子的 16×16 Lucide 风格线性图标，用于 Host 一键展开按钮替代 `'trending-up'`）。
  - 升级 `createProviderIcon`：支持多路径独立 `fill` / `stroke` 与内联 `<defs><linearGradient>`（每次调用带递增后缀 ID 防止页面内 SVG gradient ID 冲突），覆盖全部 14 家 Provider 的彩色原生风格 SVG：
    - `antigravity`：红 `#EA4335` / 黄 `#FBBC04` / 绿 `#34A853` / 蓝 `#4285F4` 四色平滑渐变拱形（对齐 Orca 原生 Antigravity 图标特征）
    - `claude`：陶土橙 `#D97757` 星芒放射图形
    - `gemini`：蓝紫渐变 `#4285F4` → `#9B72CB` 四角星
    - `codex`：主题自适应高对比 OpenAI 六角编织结（`currentColor`）
    - `copilot`、 `cursor`、 `opencodeGo`、 `kimi`、 `minimax`、 `grok`、 `zcode`、 `muse`、 `deepseek`（`#4D6BFE`）、 `mistralVibe`（`#F54E42` / `#FF8205` / `#FFD800`）均配准确品牌色或双主题可读色。
- `src/panel/components/trend-chart.ts`（新建，严格浏览器安全，零 `innerHTML`）：
  - 导出 `renderTrendChart(doc, options)` 与 `updateTrendChart(el, options)`。
  - 参数：`metricKind: 'cpu' | 'gpu' | 'memory' | 'disk'`、`range: HostTrendRange`、`history: HostHistoryQueryResult | null`、`tone: MeterTone`、`loading?: boolean`。
  - DOM 结构与固定类名（供 Batch 2B 样式精确匹配）：
    - `.sc-trend-chart`（`data-trend-chart="true"`, `data-metric="..."`, `data-tone="..."`）
    - `.sc-trend-head`：左侧 `.sc-trend-recorded`（仅当 `recordedSec < windowSec * 0.9` 时显示如 `12m recorded`，绝不显示 `~32m`），右侧 `.sc-trend-peak`（如 `Peak 64%`）
    - `.sc-trend-stage`（相对定位容器，曲线 SVG 高度 `68px`）：
      - `<svg class="sc-trend-svg" viewBox="0 0 240 68" preserveAspectRatio="none">`：
        - 3 条水平参考线 `.sc-trend-grid`（25% / 50% / 75%）
        - 分段面积 `.sc-trend-area` 与分段折线 `<path class="sc-trend-line">`（遇 `null` 槽自动断开 `M ... L ...`，绝不连假直线）
        - 交互准星 `.sc-trend-crosshair`（默认 `hidden`）与高亮圆点 `.sc-trend-dot`（用 HTML 覆盖层定位避免 `preserveAspectRatio="none"` 拉伸椭圆！）
      - `.sc-trend-tooltip`（绝对定位浮标，默认隐藏；悬停时自动左/右避让边界，显示时间戳 + 精确数值，聚合桶有不同峰值时显示 `Avg 32% · Peak 68%`，Memory/Disk 同时换算展示如 `18.4 / 24 GB (77%)`）
    - `.sc-trend-axis`：横轴刻度行（左/中/右共 3 至 5 个对齐所选时间范围的时间标签，如 `10:30`、`11:00`、`11:30` 或 `12-22`、`12-25`、`12-29`）。
  - 指针交互：`mousemove` / `pointermove` 计算最近有效点索引并更新准星、圆点与浮标；`mouseleave` / `pointerleave` 隐藏；`updateTrendChart` 原地更新路径与统计并在仍悬停时同步刷新浮标，零闪烁。

### Contract D — Block Views & Unified Control Class Map

- **Context** (`src/blocks/context/context-usage-reader.ts`, `src/blocks/context/view.ts`)：
  - `context-usage-reader.ts`：`durationMs` 优先读 `body.durationMs`，缺失时若 `body.completedAt` 与 `body.startedAt`（或 `body.requestedAt`）有效且差值 `> 0` 则补算差值。
  - `view.ts`：
    - `Output`、`Cache read`、`Cache write` 仅在真实数值 `> 0` 时渲染。
    - `sourceKind === 'estimate'` 且无非零拆分（`!(outputTokens > 0 || cacheReadTokens > 0 || cacheCreationTokens > 0)`）时：摘要行渲染 `Used <X> · Free <Y>%`（加可选 `Duration <D>`）；展开明细渲染 `Used`、`Free space` 与 `Last turn`。存在非零拆分时仍展示非零的 `Input` / `Output` / `Cache read` / `Cache write`。
- **Issues & PRs** (`src/blocks/issues-and-prs/view.ts`)：
  - Issues 组：若 `openIssues.length > 0`，显示全部 `openIssues` 并折叠全部 `closedIssues`（按钮 `Show N closed issue(s)` / `Hide closed issues`）；若 `openIssues.length === 0 && closedIssues.length > 0`，默认展示 `closedIssues[0]`（最新创建 1 条），剩余 `hiddenClosed = closedIssues.slice(1)` 仅在 `hiddenClosed.length > 0` 时显示折叠按钮 `Show N more closed issue(s)` / `Hide closed issues`。
  - PRs 组采用完全对称逻辑（`Show N more closed PR(s)` / `Hide closed PRs`）。
  - 折叠按钮统一挂 `.sc-inline-toggle sc-ip-toggle`。
- **Workspace Repos** (`src/blocks/workspace-repos/view.ts`)：
  - `Additional Repos (N)` 按钮移除 `chevron-down` / `chevron-right` SVG 图标，改为纯文字并统一挂 `.sc-inline-toggle sc-wr-toggle`。
  - 领先/落后提交数拆分为 3 个子节点：`<span class="sc-wr-ahead">↑N</span>`（仅 `ahead > 0` 挂 `sc-wr-ahead`，为 0 挂 `sc-wr-sync-zero`）、空格、`<span class="sc-wr-behind">↓M</span>`（仅 `behind > 0` 挂 `sc-wr-behind`，为 0 挂 `sc-wr-sync-zero`）。
- **AI Provider（原 Quota）** (`src/blocks/quota/view.ts`, `src/panel/index.ts`)：
  - `BLOCK_TITLES.quota = 'AI Provider'`，`createQuotaView().title = 'AI Provider'`。
  - 刷新按钮统一挂 `.sc-icon-btn sc-quota-refresh-btn`，模式切换按钮挂 `.sc-ctrl-btn sc-quota-mode-btn`。
- **Host** (`src/blocks/machine/view.ts`)：
  - `trendsAllBtn` 图标由 `'trending-up'` 换为 `'bar-chart'`，统一挂 `.sc-icon-btn sc-host-trends-all-btn`。
  - 右侧控件组 `.sc-host-controls`：包含原生风格 `<select class="sc-ctrl-select sc-host-range-select" data-action="select-trend-range">`（仅当 `expandedMetrics.size > 0` 时显示；10 档选项；默认 `'1h'`，切换时持久化至 `host.trendRange` 并立即拉取新历史）与 `trendsAllBtn`。
  - 展开任一指标或切换时间范围时调用 `helpers.getHostHistory(selectedRange)`（带单调序号防旧请求覆盖）；8 秒 `patch()` 到达且 `expandedMetrics.size > 0` 时静默刷新历史并调用 `updateTrendChart()`；全部收起时清空活跃历史拉取并隐藏时间范围选择器。
- **Tasks & Threads** (`src/blocks/tasks-and-threads/view.ts`)：
  - 各类折叠文字按钮（`.sc-side-chats-toggle`、`.sc-tree-ancestors-toggle`、`.sc-tree-completed-toggle`）同步挂上 `.sc-inline-toggle` 统一类。
- **统一视觉与控件兜底** (`src/panel/styles.css`)：
  - 画布 `html, body` 背景改为 `var(--sc-card-bg)`（即 `var(--orca-card)`）；`.sc-root` 取消外留白与卡片间隙（`padding: 0; gap: 0;`）；`.sc-block` 取消 `border` / `border-radius` / 卡片盒阴影，改为通栏内边距 `padding: 0.625rem 0.75rem`，可见相邻区块由 `.sc-block:not([hidden]) ~ .sc-block:not([hidden])` 或统一底边 `border-bottom: 1px solid var(--sc-border)`（最后一个可见区块去掉底边，或每块顶部细线）实现原生平铺分区。
  - 全局字号体系：`html, body` `font-size: 0.875rem`（14px）、次要元信息 `0.75rem`（12px）、徽章 `0.6875rem`（11px）、区块标题 `.sc-block-title` 正常大小写 `font-size: 0.8125rem`（13px）`font-weight: 600` `text-transform: none` `letter-spacing: 0`。
  - 统一四族控件样式：`.sc-inline-toggle`（无边框无箭头弱化文字按钮）、`.sc-icon-btn`（22×22 图标按钮）、`.sc-ctrl-btn` / `.sc-ctrl-select` / `.sc-retry-btn`（统一高度、边框、圆角、悬停态）、行内复制态（`[data-copied="true"]` 绿字）。
  - 移除 `.sc-provider-icon` 强制单色与 `opacity: 0.9`，确保彩色 SVG 原色呈现。

## 执行批次

- **Batch 1（3 路并行，严格零文件重叠，由 `antigravity` 执行模型 `gemini-helium` / `high` 并行执行）**：
  - **Worker 1A（Host 3 级历史存储、双频调度与 IPC）**：
    - 拥有文件：`src/core/block-contract.ts`、`src/core/scheduler.ts`、`src/core/ipc.ts`、`src/blocks/machine/types.ts`、`src/blocks/machine/history-store.ts`（新建）、`src/blocks/machine/collector.ts`、`tests/core/scheduler.test.ts`、`tests/blocks/machine-history.test.ts`（新建）。
    - 不触碰任何面板视图、样式或其他区块文件。
  - **Worker 1B（彩色原生 Provider Logo、图表图标与 68px 交互式趋势图组件）**：
    - 拥有文件：`src/panel/components/icons.ts`、`src/panel/components/trend-chart.ts`（新建）、`tests/panel/trend-chart.test.ts`（新建）。
    - 仅从 `src/blocks/machine/types.ts` 做 `import type`（或内联镜像类型后再于 Batch 2 统一收敛，避免依赖 1A 落盘顺序：约定 1B 在 `trend-chart.ts` 声明兼容的结构化类型接口 `TrendChartHistoryInput`，零耦合 1A 文件！）。
  - **Worker 1C（Context 隐藏 0 值、Issues/PRs 至少展示最新 1 条、Workspace Repos 去箭头与绿/红计数）**：
    - 拥有文件：`src/blocks/context/context-usage-reader.ts`、`src/blocks/context/view.ts`、`src/blocks/issues-and-prs/view.ts`、`src/blocks/workspace-repos/view.ts`、`tests/blocks/context.test.ts`、`tests/blocks/issues-and-prs.test.ts`、`tests/blocks/workspace-repos.test.ts`。
  - **批后主代理统一验证**：运行 `npx tsc --noEmit` 与 Batch 1 对应单测，确认类型与测试全部通过后再启动 Batch 2。

- **Batch 2（2 路并行，严格零文件重叠，由 `antigravity` 执行模型 `gemini-helium` / `high` 并行执行）**：
  - **Worker 2A（Worker/Panel 接入 + Host / AI Provider / Tasks 视图升级与集成测试）**：
    - 拥有文件：`src/worker/index.ts`、`src/panel/index.ts`、`src/blocks/machine/view.ts`、`src/blocks/quota/view.ts`、`src/blocks/tasks-and-threads/view.ts`、`tests/blocks/machine.test.ts`、`tests/blocks/quota.test.ts`、`tests/panel/icons-and-shell.test.ts`、`tests/core/ipc-integration.test.ts`。
  - **Worker 2B（Orca 原生平铺 CSS、14px 字号体系、68px 趋势图样式与全卡同类控件样式统一兜底）**：
    - 拥有文件：`src/panel/styles.css`。
    - 严格按本文 Contract C & D 类名约定编写，覆盖深浅双主题与全部 6 个区块及四族交互控件。
  - **批后主代理统一验证**：运行全量 `npm test`、`npm run typecheck`、`npm run check`、`orca plugin validate`、`git diff --check`，并自查公开边界与同类控件一致性，按逻辑单元提交冻结代码。

- **Batch 3（串行 — 2 级代码只读外审 + 归档 + 实机视觉验收 + 推送 PR #12）**：
  - 并行派发 Codex（`gpt-6.3-astra` / `high`）与 Antigravity（`gemini-4-neon` / `high`）进行代码第 2 级只读外审（上限 2 轮），按证据裁决修复并复测。
  - 核对 Design 文档准确性，归档本计划至 `docs/plans/_archive/2026-12-29-v2-ui-polish-and-host-history.md`。
  - 重载本机 Orca 桌面端插件并拍摄多态实机截图（收起态 + Host 展开趋势图与时间选择器 + AI Provider 彩色 Logo + Git + Issues/PRs + Context + 控件统一性逐项视觉复核），发现视觉瑕疵立即微调复拍直至完全通过。
  - 推送至当前分支 `feat/v2-core-and-ui-upgrade`（[PR #12](https://github.com/GilbertzzzZZ/orca-summary-card/pull/12)），更新 PR 正文与外审记录，交付逐项验收汇报。

## Verification Plan

1. **自动化门禁**：
   - `npm run typecheck`（`tsc --noEmit` 零报错）
   - `npm test`（全部单元测试与新增历史桶/趋势图/视图回归用例 100% 通过）
   - `npm run check` & `orca plugin validate`（manifest、零 `node:*` 面板导入、零 `innerHTML`、零私有泄露校验通过）
   - `git diff --check` 零空白符问题
2. **文档链接检查**：
   - 运行 `docs-manager/scripts/check_docs.py --structure` 校验全部 `docs/` 链接与结构。
3. **双阶段 2 级只读外审**：
   - 规划（Design + Plan）2 级外审（Codex + Antigravity）
   - 代码 2 级外审（Codex + Antigravity，最多 2 轮）
4. **本机 Orca 桌面端实机视觉验收**：
   - 重载本机插件后实际截屏目检：原生平铺无框风、14px 字号对比原生侧栏、Host 展开 68px 趋势图 + 10 档下拉菜单 + 图表图标 + 无 `~32m`、AI Provider 标题与彩色 SVG Logo、Issues/PRs 至少显示 1 条、Git 去箭头与绿/红计数、Context 无 `Output 0`、全卡同类控件视觉统一。
