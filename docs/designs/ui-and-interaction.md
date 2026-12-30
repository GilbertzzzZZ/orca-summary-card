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
  - **画布、三级分隔线与对称垂直居中**：浅色主题底色使用 `var(--orca-secondary)`、深色主题使用 `color-mix(in srgb, var(--orca-secondary) 95.5%, var(--orca-foreground))`，与 Orca 原生右侧栏顶栏零色差融合；取消 6 个区块外层圆角边框盒子与四周外留白，改为通栏平铺布局；采用清晰的三级分隔线体系（主区块间 `1px solid var(--sc-section-divider)` 全宽分隔线、区块内子区间 `1px solid var(--sc-inner-divider)` 全宽淡化无缝分隔线、多仓库列表项间 `1px solid var(--sc-repo-divider)` 弱分隔线），所有区块统一 `7px`（`0.4375rem`）上下内边距与 `10px`（`0.625rem`）左右内边距、区块头与正文间距 `5px`（`0.3125rem`）、子区间距 `6px`（`0.375rem`）、条目间距 `4px`（`0.25rem`），并通过负外边距抵消悬停热区留白，使 `Current Task` 等单行子区在上下横线间严格垂直居中（上下留白均为 `7px`）、`AI Provider` 与 `Host` 进度条行间距完全一致。
  - **字体与对齐 Orca 原生左栏的 5 档字号阶梯**：全卡所有界面元素（含 diff 增删行数、分支名、徽章、进度条数值、趋势图刻度与占位文本）统一继承 Orca 应用字体 `var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif)`，数字与指标列对齐 Orca 原生做法仅开启 `font-variant-numeric: tabular-nums` 保持纵向对齐，不对界面元素覆盖 `--orca-font-mono`（避免覆盖用户在 Orca 外观设置中自定义的 App 字体）；`html` 保持默认 `16px` 根基准防止 `rem` 双重缩放，`body` 默认行高比采用 `1.33`（`12px` 正文对应 `16px` 行盒，对齐 Orca 左栏 `leading-4`），建立与 Orca 原生左栏上下层级一一对应的 5 档语义阶梯：
    - **区域标题**（`--sc-font-section`）：`12px`（`0.75rem`）半粗体正常大小写，采用柔和次要前景色 `--sc-section-title-fg`（深浅双主题统一映射 `var(--sc-muted-fg)`，在保持柔和层级的同时满足 ≥ 4.5:1 可读对比度），对齐 Orca 左栏 `Bots` / `Workspaces` 区域标题。
    - **主实体名**（`--sc-font-entity`）：`13px`（`0.8125rem`）主前景色（仓库名、上下文模型名、Provider 名称、宿主机名），对齐 Orca 左栏项目与工作区实体行。
    - **线程与列表正文**（`--sc-font-body`）：`12px`（`0.75rem`）主前景色（线程树节点、`Current Task` 标题与步骤、`Issues & PRs` 标题、进度条标签、Context 展开明细），对齐 Orca 左栏线程行。
    - **辅助信息、数值与控件**（`--sc-font-meta`）：`11px`（`0.6875rem`）（`Workspace`/`Chat`、`Thread Tree (L1)` 子标题、分支/diff 指标、进度条数值、纯文字折叠开关、边框控件、模糊账号、提示横幅），对齐 Orca `text-2xs`。
    - **微徽章与刻度浮标**（`--sc-font-micro`）：`10px`（`0.625rem`）（`PR #N`、`Issues & PRs` 状态标签、`Fork` 徽章、趋势图头部/横轴刻度/悬停浮标），对齐 Orca `text-3xs`。
  - 圆角、边框、前景色、次要前景色与悬停态统一复用 `--orca-*` 令牌，深浅双主题零割裂。

#### 同类交互控件统一样式兜底

- **纯文字折叠/展开按钮族**（`Show N additional repos` / `Hide additional repos`、`Show N closed issues` / `Show N closed PRs` / `Hide closed ...`、`Show N closed` / `Hide closed`、`... (N ancestors, click to expand)`）：共用同一套弱化纯文字按钮样式（`11px` 字号），无多余折叠箭头字符，统一内边距（`2px 5px`）、圆角与悬停底色；仓库与事项折叠按钮统一右对齐置于分组底部。
- **图标按钮族**（刷新、Host 图表一键展开、行尾 `Resume in New Terminal` / `Resume in New Worktree`）：统一紧凑尺寸（`20px` / `1.25rem` 方形热区，含线程树 24 px 行内行尾按钮）、圆角、默认透明边框与悬停态。
- **边框控件族**（`Remaining`/`Used`、Host 时间范围下拉菜单、`Retry`）：统一紧凑高度（`20px` / `1.25rem`、`11px` 字号）、`1px solid var(--sc-border)` 边框、`0.25rem` 圆角与悬停反馈。
- **语义状态标签族**（`Issues & PRs` 状态标签与 `Workspace Repos` 的 `PR #N` 标签）：统一圆角矩形（`height: 18px`、`border-radius: 4px`、`font-size: 10px`、`font-weight: 700` 加粗）及深浅主题语义配色；进度条轨道高度统一为 `5px`（`0.3125rem`）。
- **行内点击复制控件族**（Chat 标题、分支名、Host 名称行）：统一悬停高亮与 `data-copied="true"` 绿色反馈态。

### 2. 轻量矢量图标体系与 Orca 原生 Provider 图标（禁用 Emoji）

- **已确定规则**：卡片内所有状态标记、评论计数、折叠指示、按钮图标与 Provider 标识一律使用矢量或原生品牌图标，**严禁使用 emoji**。
- **图标方案**：
  - **常规 UI 图标**：采用现成轻量的 **Lucide** 16×16 线性矢量路径（`stroke="currentColor"`、`stroke-width="1.6"`，按需内联成极简静态 SVG 工厂函数，零外部字体/CDN/打包依赖）；Host 一键展开全部趋势图按钮采用带坐标轴的图表 SVG 图标；PR CI 状态参考 T3 Code 采用语义化圆形 SVG 图标（`check-circle` / `x-circle` / `clock`）。
  - **Provider 品牌图标**：为 Orca 原生 14 家主流 Provider 直接复用与 Orca 原生 `AgentIcon` 一致的 **`16×16` 品牌图标**（`Claude`、`Codex`、`Copilot`、`Grok`、`OpenCode Go` 采用官方矢量 SVG 路径；`Antigravity`、`Gemini`、`Cursor`、`DeepSeek`、`Kimi`、`MiniMax`、`Mistral Vibe`、`ZCode`、`Muse` 采用内联 64×64 PNG data URI 封装于 `<svg><image>` 中，零外部网络请求、零 `<img>` XSS 风险、保留 2px 圆角），未命中时回退通用机器人线性图标。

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

- **`PR #N` 标签按钮**：同步调用 `shell.openExternal` 在默认浏览器打开对应 PR，有 CI 检查时内嵌语义化 CI 状态图标。
- **`Show N additional repos` / `Hide additional repos`**：位于附加仓库列表底部右对齐，点击原地展开或收起附加仓库列表并持久化折叠状态。
- **`Chat` 标题行**：点击复制当前 thread 标题或会话标识，悬停显示完整标题与 Agent 类型。
- **仓库名 / 分支名 / 指标汇总按钮**：点击仓库名或第 2 行右侧整体指标按钮（领先/落后 + 工作区文件状态 + `+N -M`）调用 `commands.run('sidebar.sourceControl.toggle')` 切到 Orca 原生 Source Control 面板（复用已声明的 `workspace:write` 权限）；点击分支名复制分支名称。

### 2. Issues & PRs

- **Issue / PR 整行**：同步调用 `shell.openExternal` 打开外部链接；悬停仅展示完整标题及本地 24 小时制 `YYYY-MM-DD HH:MM` 的创建与更新时间；Issue 打开确认后更新未读评论基线。
- **`Show N closed issues` / `Show N closed PRs` / `Hide closed ...`**：右对齐置于各组底部，原地展开或收起已关闭/已合并项。
- **标题栏刷新图标按钮**：带防抖触发单区块刷新，加载中仅旋转图标本身。

### 3. Tasks & Threads

- **`Thread Tree` 节点与操作按钮**：始终锚定 L1 根节点完整展开；活跃节点点击 `terminal.focus` 聚焦跳转并清除该节点完成未读态；当前页以整行底色加左侧 `2px` 竖条高亮，单行高度固定 `24px` 对齐 Orca 左栏线程行，节点左侧在 `14×14` 标记槽内以 `13px` 原生当前服务商图标配右下角与 Orca 原生一致的状态角标（`Working` 黄色旋转圆环、`Waiting` 橙色呼吸光晕圆点、`Done` 未读翡翠绿点与已读柔和白灰点、`Failed` 红色圆点、`Unknown` 空心灰圈；无服务商信息时退回纯状态标记），悬停补充显示当前模型名与最近一次切换来源；行尾悬停提供 `Resume in New Terminal`（同工作区终端恢复，依赖 `agent:launch`）与 `Resume in New Worktree`（仅 Git 项目可用，依赖 `workspace:create` 与 `agent:launch`）；已关闭子线程按页面开关态归入 `Show N closed` / `Hide closed`，深层祖先支持点击展开。
- **`Current Task` 标题行**：位于全宽淡化内部分割线下方且默认收起（上下留白严格垂直居中），存在进行中步骤时下方预览该条，全完成时右侧内联绿色 `All done`；点击标题行展开或收起完整步骤清单（不绑定 Orca 原生 `view.tasks` 看板按钮）。

### 4. Context

- **标题行 / 进度条**：收起态保持两行紧凑布局，点击头部展开或收起原生分类占比或非零 Token 明细（已移除冗余 `/compact` 按钮）。

### 5. AI Provider（原 Quota）

- **`Remaining` / `Used` 切换按钮**：前端即时切换显示口径并持久化。
- **刷新图标按钮**：带防抖触发单区块刷新。
- **Provider 头部与无框模糊账号**：展示 Orca 原生 `16×16` 品牌图标、名称/套餐与默认自然高斯模糊的无框账号文字；点击账号清晰显示并保持悬停可见，鼠标移开或失焦立即恢复模糊；保持专注当前活跃 Provider，不增加手动切 Provider 交互。

### 6. Host

- **趋势图展开交互**：支持点击任意单条进度条（如 `CPU`）独立展开或收起该条下方的 68px 交互式趋势图，同时区块头右侧提供带坐标轴图表 SVG 图标按钮一键展开或收起全部 4 条趋势图。
- **时间范围选择器**：仅在至少 1 条趋势图展开时，于 Host 顶部右侧图表按钮旁显示原生风格下拉菜单，默认 `1 Hour`，支持 10 档（`10 Minutes` 至 `28 Days`）切换并持久化；全部收起后隐藏。
- **曲线悬停交互**：在展开的趋势图上移动指针显示垂直准星、节点圆点与该时刻精确读数浮标（含时间戳、均值与峰值，内存与磁盘同步显示容量与百分比）。
- **`Host` 名称行**：点击复制宿主机名与硬件规格摘要（轻量可选，零权限）。

### 7. Status Bar

- **底栏条目**：点击执行声明式 `sidebar.right.toggle` 切换右侧栏展开或收起。

## 待确认项

- 无（全卡交互矩阵与独立 UI 呈现优化阶段规范已于 2026-12-29 全部确认）。
