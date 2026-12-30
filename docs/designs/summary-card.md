---
status: active
---

# Summary Card 整体设计（Total Design）

## 目标与定位

打开任意一个 thread，看一眼右侧栏的卡片与底部状态栏，就能掌握当前工作区仓库、关联 Issue 与 PR、任务与线程上下游、Provider 额度以及宿主机忙闲状态，不用在 GitHub、终端和多个面板之间来回切换。

## 术语约定

- **thread**：Orca 里的一个 Agent 对话。
- **工作区（Workspace）**：Orca 的 worktree 或多仓库文件夹工作区，包含一个主仓库、若干附加仓库及多个并行对话。
- **关联事项**：在 thread 或工作区中被 Orca 记为关联的 Issue 与 PR，独立于 Git 分支改动。
- **积木区块（Block）**：插件内具备独立采集、缓存、视图与错误边界的功能模块。

## 三大核心原则

1. **优先 Orca 现成数据**：所有区块优先使用 Orca Host API、CLI 与本机既有状态，尽量不自研重复采集逻辑。
2. **性能永远第一**：按实测耗时做分频调度、异步缓存与闲置退避，严禁在 thread 切换或界面渲染主路径上做阻塞式网络请求与全表扫描；高损耗、重维护的能力宁可裁剪范围或舍弃。
3. **模块化积木架构**：全卡由 7 个独立区块加 1 套底座拼装而成；任一区块异常、超时、超体积或读不到数据只在该区块内降级提示或停更，绝不连累其他 6 个区块或拖垮整个插件。

## 模块化架构与故障隔离

- **零构建原生 TypeScript 运行时**：采用 Orca v2 清单 `execution: "trusted-worker"`，单后台 Node 进程（`src/worker/index.ts` 默认导出 `activate`）加原生 `.ts` HTML 沙箱面板（`src/panel/index.ts`、`ui: "html"`、`whenHidden: "close"`）与原生底部状态栏，Git 安装即可运行。
- **权威上下文与只读总线**：工作区、宿主、作用域与单调递增代次（`generation`）由底座 `context-bus.ts` 统一维护并广播；Context 区块仅为展示消费者，不充当其他区块的运行前置，避免 Context 异常阻塞全局跟随。
- **防串数据与体积隔离**：每份区块快照携带 `scopeKey`、`generation` 与 `version`，按 `(blockId, scopeKey)` 单飞行去重并丢弃旧代次逆序返回；`snapshot.getAll` 只读内存缓存不等待采集，实时变化按区块增量推送（`orca.panels.post`），且单区块输出施加 ≤ 32 KiB 体积上限与序列化保护。
- **可靠面板休眠协议**：不依赖 `document.visibilityState` 或 `beforeunload`；面板打开后向 Worker 发起 15–20 秒正常返回并立即续发的 `ui.presence` 长轮询（带 25 秒 TTL 兜底、调用者 ID 与租约代次防旧请求误删新租约），面板隐藏关闭时 Orca 自动中断信号，Worker 立即休眠非必需轮询。
- **面板与手势安全边界**：每个区块包裹独立 DOM Error Boundary；外部链接点击一律在 Panel 的用户点击同步链路内直接调用 `window.orca.shell.openExternal`，不经 Worker 转发。

## 区块总览与设计索引

本插件共 7 个独立区块，分别对应 7 份区块设计文档（含数据来源、交互规则、性能损耗与独立容错边界），跨区块视觉规范、防抖动刷新与全卡交互矩阵见 [UI 呈现与整体交互设计](ui-and-interaction.md)。右侧栏按以下顺序排列：

| 顺序 | 区块 | 载体 | 功能分类 | 区块设计文档 |
| --- | --- | --- | --- | --- |
| 1 | Workspace Repos（工作区身份、当前对话与多仓库变更） | 右侧栏顶部 | 仅呈现 + 补充开发 | [区块 2：Workspace Repos](blocks/workspace-repos.md) |
| 2 | Tasks & Threads（工作区线程树与当前任务） | 右侧栏（Workspace Repos 下方） | 仅呈现 + 补充开发 | [区块 4：Tasks & Threads](blocks/tasks-and-threads.md) |
| 3 | Issues & PRs（关联事项） | 右侧栏 | 功能 + 呈现（补充开发） | [区块 3：Issues & PRs](blocks/issues-and-prs.md) |
| 4 | Context（对话上下文窗口与 Token 指标） | 右侧栏（AI Provider 上方） | 功能 + 呈现（补充开发） | [区块 1：Context](blocks/context.md) |
| 5 | AI Provider（Provider 额度与重置，内部 blockId 为 `quota`） | 右侧栏 | 仅呈现（直接调用） | [区块 5：AI Provider](blocks/quota.md) |
| 6 | Host（宿主机信息、资源快照与交互趋势图） | 右侧栏底部 | 功能 + 呈现（必须自研） | [区块 6：Host](blocks/machine.md) |
| 7 | Status Bar（全局紧凑摘要） | 底部状态栏 | 仅呈现（直接调用） | [区块 7：Status Bar](blocks/status-bar.md) |

## 全局目标呈现总示意图

以下总示意展示常规活跃态下 7 个区块的目标拼装形态（所有图标均为轻量矢量 SVG，禁用 emoji；以本仓库与同系列公开插件仓库作脱敏样例）：

```text
+--------------------------------------------------+
| Workspace Repos                                  |  区块 2：置顶，承接 Workspace 与 Chat 身份
| Workspace  orca-summary-card                     |
| Chat       feat: summary card layout plan        |
| ------------------------------------------------ |  <- 全宽淡化内部分割线
| orca-summary-card               feat/card-layout |  <- 第 1 行自适应宽度，优先保全仓库名
| [<pr> PR #12 <ok>]         ↑2  4M  +148 -24      |  <- 左圆角加粗 PR 标签（含可选 CI 图标），右整体指标按钮
| ------------------------------------------------ |
| obsidian-mosaic                             main |
|                                          +0 -0   |
|                            Hide additional repos |  <- 折叠按钮统一右对齐置于列表下方
+--------------------------------------------------+
| Tasks & Threads                                  |  区块 4：上组全工作区线程树（L1 根），下组当前任务
| Thread Tree (L1)                                 |
| |● feat: summary card layout plan                |  <- 方案 A：整行底色+左 2px 竖条表当前页，彩色圆点表状态
| ├── ● worker-ui-polish                    ▷  ⊞   |  <- 点击聚焦；行尾仅保留悬停操作图标，无冗余状态字
| ├── ● docs-sync [Fork]                    ▷  ⊞   |  <- Fork 对话带标签直接挂在父线程之下
| └── Show 3 closed                                |  <- 按页面开关态折叠，非打开分支归入此处
| ------------------------------------------------ |  <- 全宽淡化内部分割线（两端无缝）
| Current Task 4/4 >                      All done |  <- 默认收起且在上下横线间垂直居中；有进行中步骤时下方预览
+--------------------------------------------------+
| Issues & PRs                                 <↻> |  区块 3：圆角加粗标签 + 定宽 #N + 评论与语义化 CI 图标
| [<i-open> Open]   #11  refine layout  <msg> 8+2* |
|                             Show 2 closed issues |  <- 右对齐折叠按钮；无未关闭项时默认保留最新 1 条
| ------------------------------------------------ |  <- 全宽淡化内部分割线
| [<p-open> Open]   #12  draft v2 plan <msg> 3 <x> |  <- 自动并入仓库分支 PR；右侧显示评论与 CI 图标
|                                Show 3 closed PRs |
+--------------------------------------------------+
| Context                                          |  区块 1：移至 AI Provider 上方，两行紧凑收起态
| Opus 5.6 · High              145.6k / 700k (21%)>|  <- 点击展开原生分类占比或非零 Token 明细
| [===|------------------------------------------] |  <- 进度条 + 自动压缩阈值竖线
+--------------------------------------------------+
| AI Provider                                      |  区块 5：Orca 原生 16x16 图标 + 无框高斯模糊账号
| <native-icon> Claude · Pro  ░░░░░░░░░░░  [Rem]<↻>|  <- 账号默认自然模糊，点击清晰，移开恢复
| 5H         [================]  100%              |  <- 5H 在上、7D 在下，大写；百分比与时间定宽对齐
| 7D         [=======|--------]   46% ·  1D 17H    |  <- D / H 大写，m 小写
+--------------------------------------------------+
| Host                              [1 Hour v] <📊>|  区块 6：图表图标一键展开；任一展开时显示 10 档时间下拉
| dev-mac · Apple M4 · 10C (4P+6E) / 10G           |  <- 紧凑芯片副标题，完整参数放悬停
| CPU        [====------------]                14% |  <- 修复微窗口 CPU 虚高；点击展开 68px 交互式趋势图
| GPU        [==--------------]                 6% |  <- 新增 GPU 占比，位于 CPU 下方
| Memory     [===========-----]    11.4 /  16  GB  |  <- 斜杠前后留空格且定宽对齐
| Disk       [==========------]     682 / 931  GB  |  <- 后台 60s 轻采 + 3 级时间桶持久化（10m ~ 28d）
+--------------------------------------------------+

Status Bar:  [Quota 46%]  [Waiting 2]                 <- 区块 7：底栏最紧张额度与待回复数
```

## 已确定

由用户在 2026-12-27 至 2026-12-29 确认：

1. **总体定位与三大原则**：单卡聚合、切换 thread 跟随、优先 Orca 现成数据、性能永远第一、7 区块加底座的模块化积木隔离架构。
2. **取舍标准**：卡片只放对话里看不到或容易被刷走的信息；无数据的可选区块自动隐藏，读不到数据时诚实提示不可用。
3. **区块布局顺序**：`Workspace Repos`（置顶，承接原顶部工作区身份信息） → `Tasks & Threads`（紧随 `Workspace Repos` 下方，上组统一 `Thread Tree`，全宽淡化分隔线，下组 `Current Task`） → `Issues & PRs`（Issue 在上、PR 在下） → `Context`（移至 `AI Provider` 上方，展示真实对话上下文与 Token 用量） → `AI Provider`（原 `Quota`，Provider 额度与重置） → `Host`（原 `Machine`，承接原顶部 `Host` 名称并展示宿主机性能与交互式历史趋势） → 底部状态栏。
4. **交互边界**：PR 支持点击，优先对齐 Orca 原生交互，在插件接口未开放内置 PR 视图前通过 Panel 同步手势调用默认浏览器打开。
5. **版本标记规范**：
   - 不使用 `0.1.0` 过渡版本，发布采用日期标签（`YYYY-MM-DD` / `-v2`）加清单 SemVer 映射（`YYYY.<M><DD>.<当日序号>`，其中 `M` 不补零、`DD` 固定两位补零），并同步为同一提交附加 `vYYYY.<M><DD>.<当日序号>` 兼容标签供 Orca Git 安装器自动更新。
6. **各区块已确定设计**：
   - **区块 1（Context）**：原顶部环境身份行拆迁至 `Host` 与 `Workspace Repos`，本区块移至 `AI Provider` 上方并重定义为对话上下文窗口与 Token 指标展示，纯复用本机 `agent-session-domain.db`；收起态仅保留模型/占用头行与进度条两行紧凑形态，点击展开原生分类占比或非零明细（隐藏恒为 0 的 `Output`、`Cache read`、`Cache write`，并移除冗余 `/compact` 按钮）。
   - **区块 2（Workspace Repos）**：承接原顶部 `Workspace` 与 `Chat` 身份信息；第 1 行左仓库名、右分支名（自适应宽度优先保全仓库名，游离 HEAD 显示 `HEAD@<短SHA>`）；第 2 行左圆角矩形加粗分支 PR 标签（`18px` 高、`4px` 圆角、`10px` 加粗 `700`，带可选语义化 CI 图标，后台结合持久化热加载与事件即时合批刷新防冷启动丢失），右为整体可点击指标按钮（非零领先/落后绿色/红色矢量图标、工作区文件状态计数 `S/M/A/D/R/?/*` 与全亮度持续显示的 `+N -M`，点击跳原生 Source Control）；折叠按钮右对齐置于列表下方（`Show N additional repos` / `Hide additional repos`）。
   - **区块 3（Issues & PRs）**：自动并入共享缓存查得的仓库分支 PR；按 `createdAt` 倒序排列，未关闭项默认展开，无未关闭项时各自默认展示最新创建的 1 条已关闭/已合并项，其余项收进底部右对齐折叠按钮；单行布局为圆角矩形加粗状态标签（`18px` 高、`4px` 圆角、`10px` 加粗 `700`） → 标题前固定宽度 `#N` → 截断标题 → 右侧评论数（矢量图标 + 数量）与参考 T3 Code 的语义化 CI 图标；悬停提示仅展示完整标题及本地 24 小时制 `YYYY-MM-DD HH:MM` 的创建与更新时间。
   - **区块 4（Tasks & Threads）**：取消自造 `Side chats` 概念，上组 `Thread Tree` 始终从 L1 根节点完整渲染，统一收纳同工作区派发子线程、带 `Fork` 标签的分叉对话、会话内子代理与独立根对话；采用方案 A 单一职责视觉语言，单行固定 `24px` 高度，节点左侧以 `13px` 原生服务商图标叠加与 Orca 原生完全一致的状态角标（`Working` 黄色旋转圆环、`Waiting` 橙色呼吸光晕圆点、`Done` 未读翡翠绿点/点开已读柔和白灰点、`Failed` 红色圆点、`Unknown` 空心灰圈），当前页用整行柔和底色加左侧 `2px` 主色竖条突出显示，去掉箭头、`(Now)` 与右侧冗余状态文字；本机事件 0 ms 内存叠加推送加 50 ms 单次对账（5 秒兜底），远端 3 秒轮询，按页面打开态折叠已关闭项，行尾悬停提供 `Resume in New Terminal` 与 `Resume in New Worktree`；下组 `Current Task` 默认收起（在上下横线间严格垂直居中），存在进行中步骤时下方预览该条，全完成时右侧内联绿色 `All done`，不放 `view.tasks` 跳转按钮。
   - **区块 5（AI Provider，原 Quota）**：区块标题为 `AI Provider`，默认处于「剩余」模式并透传 Orca 原生 14 家 Provider；图标直接使用与 Orca 原生 `AgentIcon` 一致的 `16×16` 品牌图标（5 家官方矢量 SVG + 9 家内联 64×64 PNG data URI）；账号采用自然无框的高斯模糊隐私保护（点击清晰、悬停保持、移开恢复，未点击不泄露原始邮箱提示）；窗口固定 `5H` 在上、`7D` 在下且大写，右侧百分比与倒计时定宽垂直对齐，`D` / `H` 大写、`m` 小写；正常态去掉多余 `Local active account` 脚注。
   - **区块 6（Host，原 Machine）**：区块标题为 `Host` 并承接原 `Host` 名称；紧凑副标题展示芯片信息（如 `Apple M4 · 10C (4P+6E) / 10G`）；修复微窗口导致的 CPU 虚高缺陷；在 `CPU` 下方增加 `GPU` 占比；数值斜杠 `/` 前后留空格且定宽对齐；支持单条与一键（图表 SVG 图标）展开 68px 交互式趋势图（悬停准星与读数、横轴刻度、休眠断线、去掉 `~32m`），展开时显示 10 档时间范围下拉选择器（`10m` 至 `28d`，默认 `1 Hour`），采用三频采样（面板打开与关面板 5 分钟活跃窗口 5 秒采样并写入纯数值 `SC_HOST1` 插件日志信标，闲置降为 60 秒轻采并按 3 级时间桶定期落盘至插件私有存储）；远程配对工作区优先通过 `orca plugin logs --environment` 每 5 秒拉回远端完整指标与内存趋势图，未安装或无桌面端时自动无感回退 `diagnostics memory` 基础档。
   - **区块 7（Status Bar）**：底部状态栏采用「最紧张额度 + 等待回复数」。
7. **跨区块基础规范与远程降级**：
   - **原生平铺风格、对齐左栏的字号与紧凑间距**：浅色底色使用 `--orca-secondary`、深色底色使用 `color-mix(--orca-secondary 95.5%, --orca-foreground)` 与原生右侧栏融为一体，通栏平铺取消外层卡片盒子；采用对齐 Orca 原生左栏层级的 5 档字号阶梯（`12px` 柔和灰区域标题 / `13px` 主实体名 / `12px` 线程与列表正文 / `11px` 次信息与控件 / `10px` 徽章与刻度，全局行高比 `1.33`），全卡统一继承 Orca 应用字体 `--orca-font-sans` 并对数字列开启 `tabular-nums` 对齐（不强制覆盖 `--orca-font-mono`）；建立三级分隔线体系（主区块全宽分隔线、子区全宽淡化分隔线、仓库条目弱分隔线）与对称紧凑留白（全区块统一 `7px` 上下与 `10px` 左右内边距、标题与正文 `5px`、子区 `6px`、条目 `4px`、线程行高 `24px`、子区严格垂直居中、`AI Provider` 与 `Host` 行间距一致）；全卡同类交互控件统一紧凑样式（按钮与控件高 `20px`、状态标签高 `18px`、进度条轨道高 `5px`）。
   - **图标规范**：常规 UI 图标采用现成轻量线性 SVG，Provider Logo 采用 Orca 原生 `16×16` 品牌图标，禁用 emoji。
   - **零抖动刷新**：切换 thread 采用 Stale-While-Revalidate 不清空塌缩，数据无变化跳过重绘，高频区块原地增量更新 DOM。
   - **统一能力驱动的跨机展示策略与市场元数据**：底座统一解析远端配对环境 ID（`environmentId`）与规范化工作区选择器（`worktreeSelector`）——由于 Orca 的 `workspace.list()` 仅返回本机工作区，未命中本地索引的远端工作区按本机只读 `profile-state.db`（活跃工作区宿主与 `hostRepoCatalogSnapshots`）及 `remote-server-tab-selection.json` 解析归属环境与当前激活远端线程，多环境歧义时 fail-closed 不猜测；各区块不拆两套 UI，而是按能力「能拿到哪些、显示哪些」——远程配对工作区通过 Orca 原生 `--environment` 通道复用同一套视图展示 `Workspace Repos`（主仓、附加仓、分支名与当前对话标题，12 秒轮询）、`Issues & PRs`（含评论数与 CI，30 秒轮询）、`Tasks & Threads`（远端活跃线程、当前高亮与服务商图标，3 秒轮询）及 `Host`（双端均装插件时经 5 秒 `orca plugin logs --environment` 日志信标完整呈现芯片、CPU、GPU、内存、磁盘与近十余分钟趋势图，单端安装或无桌面端自动回退 `diagnostics memory` 基础档）；缺少本地权限或跨机接口的能力（`Context`、`AI Provider` 及本地 Git 增删行数）自动安静省略或隐藏，不渲染假数据、不报 `selector_not_found` 红错。`orca-plugin.json` 完整声明 `icon`、`cover` 与深浅双主题 `screenshots`，确保 Orca 插件市场列表与详情页完整展示真图而非占位骨架。
   - **跨区块细节约定**：详见 [UI 呈现与整体交互设计](ui-and-interaction.md)。

## 待确认

无（核心功能、跨区块视觉与防抖动规范以及全卡交互矩阵均已于 2026-12-29 全部确认，详见 [UI 呈现与整体交互设计](ui-and-interaction.md)）。
