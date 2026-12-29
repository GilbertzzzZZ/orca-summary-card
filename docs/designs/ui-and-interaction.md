---
status: active
---

# UI 呈现与整体交互设计

所属整体设计：[Summary Card 整体设计](summary-card.md)

## 定位与分阶段规划

本设计文档统筹全卡跨区块的视觉规范、防抖动刷新机制与整体交互矩阵。整体演进拆分为两个清晰阶段推进：

1. **功能补齐与缺陷修复阶段**：先完成 7 项已拍板功能与缺陷修复（含 Context 区块重定义、Host CPU 准确度与 GPU/趋势图、Fork 归属与远程报错修复、Thread Tree 跳转与按钮、各区块字段与排版规则）。
2. **独立 UI 呈现与交互优化阶段**：在功能数据稳定后单开阶段，集中打磨全卡视觉一致性、Orca 原生字体与缩放适配、无抖动增量刷新、轻量矢量图标体系以及全卡交互收口。

## 已确定的 UI 基础规范

### 1. Orca 原生平铺侧栏、字号与界面融为一体

- **已实测平台事实**：Orca 在加载插件 HTML 面板时会自动把 22 个宿主设计令牌注入 `:root`（前缀 `--orca-*`），但不注入右侧栏专用的 `--worktree-sidebar` / `--shell-frame`，且插件 `iframe`/`webview` 宿主容器自带不透明 `bg-background`，因此无法靠 `transparent` 透出原生侧栏底色；浅色模式下 `--orca-secondary`（`#f5f5f5`）与原生右侧栏完全一致，深色模式下以 `color-mix(in srgb, var(--orca-secondary) 95.5%, var(--orca-foreground))` 精确对齐原生右侧栏底色并随深浅与自定义主题自动联动。
- **已确定规则**：
  - **画布与分区**：浅色主题底色使用 `var(--orca-secondary)`、深色主题使用 `color-mix(in srgb, var(--orca-secondary) 95.5%, var(--orca-foreground))`，与 Orca 原生右侧栏顶栏零色差融合；取消 6 个区块外层圆角边框盒子与四周外留白，改为通栏平铺布局，相邻可见区块之间使用 `1px solid var(--orca-border)` 水平分隔线。
  - **字体与 4 档原生字号阶梯**：正文字体一律使用 `var(--orca-font-sans, system-ui, sans-serif)`，数字与等宽字段一律使用 `var(--orca-font-mono, ui-monospace, monospace)`；`html` 保持默认 16px 根基准防止 `rem` 双重缩放，建立 4 档清晰层级：L1 区块标题 `14px`（`0.875rem` 半粗体正常大小写）、L2 主内容行 `13px`（`0.8125rem`）、L3 辅助信息与交互控件 `12px`（`0.75rem`）、L4 徽章与趋势图刻度/浮标 `11px`（`0.6875rem`）。
  - **同类交互控件统一样式兜底**：
    - **纯文字折叠/展开按钮族**（`Additional Repos (N)`、`Show N closed ...`、`Hide closed ...`、`Show N more`、`Show N completed`、`... (N ancestors, click to expand)`）：共用同一套弱化纯文字按钮样式，无多余折叠箭头字符，统一字号、内边距、圆角与悬停底色。
    - **图标按钮族**（刷新、Host 图表一键展开、打开原生 Tasks 面板、行尾 Resume / Resume in new worktree）：统一尺寸（`1.375rem` 方形热区）、圆角、默认透明边框与悬停态。
    - **边框控件族**（`Remaining`/`Used`、Host 时间范围下拉菜单、`[PR #N]`、`/compact` 复制、`Retry`）：统一紧凑高度（`1.375rem`）、`1px solid var(--sc-border)` 边框、`0.25rem` 圆角与悬停反馈。
    - **行内点击复制控件族**（Chat 标题、分支名、Host 名称行）：统一悬停高亮与 `data-copied="true"` 绿色反馈态。
  - 圆角、边框、前景色、次要前景色与悬停态统一复用 `--orca-*` 令牌，深浅双主题零割裂。

### 2. 轻量矢量图标体系与彩色 Provider Logo（禁用 Emoji）

- **已确定规则**：卡片内所有状态标记、评论计数、折叠指示、按钮图标与 Provider 标识一律使用矢量图标，**严禁使用 emoji**。
- **图标方案**：
  - **常规 UI 图标**：采用现成轻量的 **Lucide** 16×16 线性矢量路径（`stroke="currentColor"`、`stroke-width="1.6"`，按需内联成极简静态 SVG 工厂函数，零外部字体/CDN/打包依赖）；Host 一键展开全部趋势图按钮采用带坐标轴的图表 SVG 图标（替代趋势向上箭头）。
  - **Provider 品牌图标**：为 Orca 原生 14 家主流 Provider 准备统一尺寸（14×14）的 **品牌配色彩色原生风格矢量 SVG**（如 Antigravity 红黄绿蓝四色渐变拱形、Claude 陶土橙星芒、Gemini 蓝紫四角星、Codex/OpenAI 深浅主题自适应旋结、DeepSeek 蓝色鲸鱼、Mistral 四色像素等，零外部资源、零 `innerHTML`、兼容深浅双主题），未命中时回退通用机器人线性图标。

### 3. 零抖动页面刷新机制

- **已定位的 3 处页面抖动根因**：
  1. **切换 thread 立即清空塌缩**：`PanelShell.applyScopeChange` 在 `scopeKey` 变化时立即调用 `clearBlock` 隐藏并清空所有非全局区块，随后 6 个区块按各自耗时先后弹出，导致整张卡片像手风琴一样剧烈跳动。
  2. **每次推送全量拆除重建 DOM**：`PanelShell.renderBlock` 每次收到快照都执行 `clearChildren(elements.body)`，哪怕只有时间戳变化也整块销毁再重建，导致进度条无法平滑过渡、滚动位置与 hover 态频繁丢失。
  3. **瞬时降级横幅撑开高度**：例如 `Host` 区块休眠唤醒后首帧因旧 CPU 基线过期返回 `CPU unavailable` 黄色横幅，8 秒后恢复正常又撤掉横幅，引发整页高度跳变。
- **已确定优化方案**：
  - **Stale-While-Revalidate 作用域切换**：切换 thread 时保留上一帧渲染结构与高度，同时给陈旧区块设置 `data-stale="true"` 与原生 `inert = true`（彻底阻断指针与键盘触发）并配 4 秒兜底清理定时器；每次渲染将交互回调绑定到当次快照的 `(generation, scopeKey, workspaceId)`，由 Worker 复核代次与目标归属，严禁跨 `scopeKey` 复用旧交互闭包。
  - **数据指纹去重**：同作用域下跳过仅 `sampledAt` / `fetchedAt` 变化而展示数据完全一致的快照重绘；命中去重时仍清除 `data-stale` 并更新渲染印记，跨 `scopeKey` 切换绝不跳过。
  - **原地 DOM 增量更新**：仅在前后状态均为 `ready` 时允许走 `view.patch()`（与 `render()` 共享同一 Error Boundary），高频刷新区块复用既有 DOM 节点只增量更新文本、宽度与属性，状态在 `degraded` 与 `ready` 间切换时走完整渲染确保横幅不残留。
  - **消除可避免的瞬时横幅**：唤醒首帧沿用稳定基线或静默等待有效窗口，不在正常周期内闪现临时警告框。

## 整体交互设计矩阵（已确定）

以下按区块列出卡片中所有可交互点、已确认点击效果与所需权限。

### 1. Workspace Repos

- **`[PR #N]` 按钮**：同步调用 `shell.openExternal` 在默认浏览器打开对应 PR。
- **`Additional Repos (N)` 分组头**：点击原地展开或收起附加仓库列表并持久化折叠状态。
- **`Chat` 标题行**：点击复制当前 thread 标题或会话标识，悬停显示完整标题与 Agent 类型。
- **仓库名 / 分支名行**：点击仓库行调用 `commands.run('sidebar.sourceControl.toggle')` 切到 Orca 原生 Source Control 面板（复用已声明的 `workspace:write` 权限），点击分支名复制分支名称。

### 2. Issues & PRs

- **Issue / PR 整行**：同步调用 `shell.openExternal` 打开外部链接；Issue 打开确认后更新未读评论基线。
- **`Show N closed` / `Hide closed`**：原地展开或收起已关闭/已合并项。
- **标题栏刷新图标按钮**：带防抖触发单区块刷新。

### 3. Tasks & Threads

- **`Current Task` 标题行**：默认展开，点击标题行收起或重新展开步骤清单；收起时在同头行右侧展示 `All done` 或当前步骤摘要（不绑定 Orca 原生 `view.tasks` 看板按钮）。
- **`Side chats` 列表行**：与 `Thread Tree` 体验统一，存在活跃 `terminalId` 时点击直接 `terminal.focus` 跳转过去，已关闭对话行尾悬停提供 `Resume`。
- **`Thread Tree` 节点与操作按钮**：活跃节点点击 `terminal.focus` 聚焦跳转；行尾悬停提供 `Resume`（同工作区恢复，依赖 `agent:launch`）与 `Resume in new worktree`（仅 Git 项目可用，依赖 `workspace:create` 与 `agent:launch`）；已完成子线程与中间祖先支持点击展开/收起。

### 4. Context

- **进度条 / 区块头**：点击展开或收起上下文构成明细。
- **高占用快捷复制 `/compact`**：当上下文占用达到提醒阈值（如 ≥ 80% 或逼近 `autoCompactAtTokens`）时，在摘要行右侧浮现轻量复制 `/compact` 图标按钮（零写权限）。

### 5. AI Provider（原 Quota）

- **`[Remaining]` / `[Used]` 切换按钮**：前端即时切换显示口径并持久化。
- **刷新图标按钮**：带防抖触发单区块刷新。
- **Provider 头部**：展示彩色原生风格 Provider SVG Logo、名称/套餐与完整账号，保持专注当前活跃 Provider，不增加手动切 Provider 交互。

### 6. Host

- **趋势图展开交互**：支持点击任意单条进度条（如 `CPU`）独立展开或收起该条下方的 68px 交互式趋势图，同时区块头右侧提供带坐标轴图表 SVG 图标按钮一键展开或收起全部 4 条趋势图。
- **时间范围选择器**：仅在至少 1 条趋势图展开时，于 Host 顶部右侧图表按钮旁显示原生风格下拉菜单，默认 `1 Hour`，支持 10 档（`10 Minutes` 至 `28 Days`）切换并持久化；全部收起后隐藏。
- **曲线悬停交互**：在展开的趋势图上移动指针显示垂直准星、节点圆点与该时刻精确读数浮标（含时间戳、均值与峰值，内存与磁盘同步显示容量与百分比）。
- **`Host` 名称行**：点击复制宿主机名与硬件规格摘要（轻量可选，零权限）。

### 7. Status Bar

- **底栏条目**：点击执行声明式 `sidebar.right.toggle` 切换右侧栏展开或收起。

## 待确认项

- 无（全卡交互矩阵与独立 UI 呈现优化阶段规范已于 2026-12-29 全部确认）。
