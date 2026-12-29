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
| 2 | Tasks & Threads（任务、同工作区对话与家族树） | 右侧栏（Workspace Repos 下方） | 仅呈现 + 补充开发 | [区块 4：Tasks & Threads](blocks/tasks-and-threads.md) |
| 3 | Issues & PRs（关联事项） | 右侧栏 | 功能 + 呈现（补充开发） | [区块 3：Issues & PRs](blocks/issues-and-prs.md) |
| 4 | Context（对话上下文窗口与 Token 指标） | 右侧栏（AI Provider 上方） | 功能 + 呈现（补充开发） | [区块 1：Context](blocks/context.md) |
| 5 | AI Provider（Provider 额度与重置，内部 blockId 为 `quota`） | 右侧栏 | 仅呈现（直接调用） | [区块 5：AI Provider](blocks/quota.md) |
| 6 | Host（宿主机信息、资源快照与交互趋势图） | 右侧栏底部 | 功能 + 呈现（必须自研） | [区块 6：Host](blocks/machine.md) |
| 7 | Status Bar（全局紧凑摘要） | 底部状态栏 | 仅呈现（直接调用） | [区块 7：Status Bar](blocks/status-bar.md) |

## 全局目标呈现总示意图

以下总示意展示常规活跃态下 7 个区块的目标拼装形态（所有图标均为轻量矢量 SVG，禁用 emoji；以本仓库与同系列公开插件仓库作脱敏样例）：

```text
+--------------------------------------------------+
| Workspace Repos                                    |  区块 2：置顶，承接 Workspace 与 Chat 身份
| Workspace  orca-summary-card                     |
| Chat       feat: summary card layout plan        |
| orca-summary-card               feat/card-layout |  <- 主仓库常驻展开
|   ↑2(绿) ↓0   [PR #12]             +148(绿) -24(红) |  <- 增删默认绿/红语义色，领先绿/落后红
| Additional Repos (2)                               |  <- 无折叠箭头，与 Show closed 统一纯文字按钮样式；展开平级不缩进
| obsidian-mosaic                             main |
|   ↑0 ↓0                            +0(绿)  -0(红) |
| obsidian-material-icon              HEAD@19d54c3 |
|   ↑0 ↓1                            +0(绿)  -0(红) |
+--------------------------------------------------+
| Issues & PRs                                   <↻> |  区块 3：编号前置定宽 + 右侧矢量评论图标与 CI
| [<i-open> Open]  #11  refine layout   <msg> 8+2* |  <- 状态图标 + 定宽 #N + 截断标题 + 评论图标与数量
|   Show 2 closed                                  |
| [<p-open> Open]  #12  draft v1 plan <msg> 3 FAIL |  <- PR 右侧显示评论数 + 精简 CI 状态
|   Show 3 closed                                  |
+--------------------------------------------------+
| Tasks & Threads                                    |  区块 4：Current Task 默认展开 + SVG 图标 + 清晰树线
| Current Task                               2/4 ▾ |  <- 默认展开
|   <check> Align quota bar layout                 |  <- SVG 图标替代 [x] / [ ]
|   <play>  Refine thread tree lines               |
|   <dot>   Add GPU meter bar                      |
| Side chats                                       |
|   (o) docs-sync [Fork]                     Done  |  <- Fork 对话留在平级 Side chats 并加 Fork 标签
| - - - - - - - - - - - - - - - - - - - - - - - -  |
| THREAD TREE (L3)                                 |  <- 仅派发与子代理；增强竖线与横向连接线
| ┌ Team Leader - Plugins                          |
| │ └─ Worker - Summary Card                       |
| │    └─ ● feat: summary card layout plan  (Now)  |
| │       ├─ (*) check-quota-schema       Working  |  <- 活跃点击聚焦，悬停提供 Resume / Resume in worktree
| │       └─ (!) check-git-diff           Waiting  |
+--------------------------------------------------+
| Context                        145.6k / 700k (21%) |  区块 1：移至 AI Provider 上方，纯复用 Orca DB 上下文与明细
| [===|------------------------------------------] |  <- 进度条 + 自动压缩阈值线，点击展开原生分类占比
| Opus 5.6 · High                  Free 74.5%   ▾  |
+--------------------------------------------------+
| AI Provider                                        |  区块 5：彩色原生风格 Provider SVG Logo + 完整账号 + 定宽对齐
| <claude-color> Claude · Pro  alice@example.com [Rem]<↻>|  <- 完整账号不截断邮箱域名
| 5H         [================]  100%              |  <- 5H 在上、7D 在下，大写；百分比与时间定宽对齐
| 7D         [=======|--------]   46% ·  1D 17H    |  <- D / H 大写，m 小写
+--------------------------------------------------+
| Host                              [1 Hour v] <📊> |  区块 6：图表图标一键展开；任一展开时显示 10 档时间下拉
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
3. **区块布局顺序（2026-12-29 调整）**：`Workspace Repos`（置顶，承接原顶部工作区身份信息） → `Tasks & Threads`（紧随 `Workspace Repos` 下方，上组 `Current Task` 与 `Side chats`，分隔符，下组 `Thread Tree`） → `Issues & PRs`（Issue 在上、PR 在下） → `Context`（移至 `AI Provider` 上方，展示真实对话上下文与 Token 用量） → `AI Provider`（原 `Quota`，Provider 额度与重置） → `Host`（原 `Machine`，承接原顶部 `Host` 名称并展示宿主机性能与交互式历史趋势） → 底部状态栏。
4. **交互边界**：PR 支持点击，优先对齐 Orca 原生交互，在插件接口未开放内置 PR 视图前通过 Panel 同步手势调用默认浏览器打开。
5. **版本标记规范**：
   - 不使用 `0.1.0` 过渡版本，发布采用日期标签（`YYYY-MM-DD` / `-v2`）加清单 SemVer 映射（`YYYY.<M><DD>.<当日序号>`，其中 `M` 不补零、`DD` 固定两位补零），并同步为同一提交附加 `vYYYY.<M><DD>.<当日序号>` 兼容标签供 Orca Git 安装器自动更新。
6. **各区块已确定设计（2026-12-28 至 2026-12-29 全部确认）**：
   - **区块 1（Context）**：原顶部环境身份行拆迁至 `Host` 与 `Workspace Repos`，本区块移至 `AI Provider` 上方并重定义为对话上下文窗口与 Token 指标展示，纯复用本机 `agent-session-domain.db`；仅展示真实非零字段（隐藏恒为 0 的 `Output`、`Cache read`、`Cache write`，无拆分数据时摘要展示 `Used` / `Free` 与耗时）。
   - **区块 2（Workspace Repos）**：承接原顶部 `Workspace` 与 `Chat` 身份信息；第 1 行左仓库名、右领先/落后（绿色向上 / 红色向下矢量图标，为 0 同样保留绿/红色）；第 2 行左分支名（游离 HEAD 显示 `HEAD@<短SHA>`）+ 可选分支 PR 标签、右默认绿/红增删行数 `+N -M`；折叠按钮置于附加仓库列表下方，收起显示 `Show N additional repos`、展开显示 `Hide additional repos`，与 `Show closed` / `Show completed` 交互完全一致。
   - **区块 3（Issues & PRs）**：按 `createdAt` 倒序排列，未关闭项默认展开，无未关闭项时各自默认展示最新创建的 1 条已关闭/已合并项，其余项收进底部折叠按钮；单行布局为状态图标标签 → 标题前固定宽度 `#N` → 截断标题 → 右侧评论数（矢量图标 + 数量），PR 行同时保留精简 CI 状态。
   - **区块 4（Tasks & Threads）**：`Current Task` 默认展开且步骤状态改用 SVG 图标；`forkedFrom` 分叉对话保留在平级 `Side chats` 并加 `Fork` 标签；`Thread Tree` 只表达同工作区派发与会话内子代理，增强竖线与横向连接线；活跃子线程点击 `terminal.focus` 跳转，行尾悬停提供 `Resume` 与 `Resume in new worktree`（新增 `agent:launch`、`workspace:write` 与 `workspace:create` 权限）。
   - **区块 5（AI Provider，原 Quota）**：区块标题改名为 `AI Provider`，默认处于「剩余」模式并透传 Orca 原生 14 家 Provider；显示品牌配色彩色原生风格 SVG Logo；账号显示完整不截断邮箱域名；窗口固定 `5H` 在上、`7D` 在下且大写；右侧百分比与时间剩余各自定宽垂直对齐；时间单位 `D`、`H` 大写，`m` 小写。
   - **区块 6（Host，原 Machine）**：区块标题为 `Host` 并承接原 `Host` 名称；紧凑副标题展示芯片信息（如 `Apple M4 · 10C (4P+6E) / 10G`）；修复微窗口导致的 CPU 虚高缺陷；在 `CPU` 下方增加 `GPU` 占比；数值斜杠 `/` 前后留空格且定宽对齐；支持单条与一键（图表 SVG 图标）展开 68px 交互式趋势图（悬停准星与读数、横轴刻度、休眠断线、去掉 `~32m`），展开时显示 10 档时间范围下拉选择器（`10m` 至 `28d`，默认 `1 Hour`），后台关闭侧栏每 60 秒轻采并按 3 级时间桶定期落盘至插件私有存储，侧栏打开且距上次采样超 8 秒时立即补采一次。
   - **区块 7（Status Bar）**：底部状态栏采用「最紧张额度 + 等待回复数」。
7. **跨区块基础规范与远程降级（2026-12-29 确认）**：
   - **原生平铺风格、字号与控件统一**：画布底色采用 `--orca-card` 与原生侧栏融为一体，去掉外层圆角卡片盒子改为通栏平铺加 `1px` 水平分隔线；正文字号拉齐 Orca 原生侧栏（`14px` 正文 / `12px` 副文字 / `13px` 正常大小写区块标题），遵循 `--orca-font-sans` 与 `--orca-font-mono`；全卡同类交互控件（折叠按钮、图标按钮、胶囊/下拉按钮、行内复制控件）统一视觉样式。
   - **图标规范**：常规 UI 图标采用现成轻量线性 SVG，Provider Logo 采用品牌配色彩色原生风格 SVG，禁用 emoji。
   - **零抖动刷新**：切换 thread 采用 Stale-While-Revalidate 不清空塌缩，数据无变化跳过重绘，高频区块原地增量更新 DOM。
   - **远程工作区策略**：修复 `agents.list` 触发 `selector_not_found` 的红错、通过 `orca environment list` 识别真实远端主机名、去除重复提示与无效 `Retry` 按钮，远端不可用区块保持安静降级。
   - **分阶段推进**：功能与缺陷修复阶段之后，单开独立阶段专门做 UI 呈现优化与整体交互设计，详见 [UI 呈现与整体交互设计](ui-and-interaction.md)。

## 待确认

无（核心功能、跨区块视觉与防抖动规范以及全卡交互矩阵均已于 2026-12-29 全部确认，详见 [UI 呈现与整体交互设计](ui-and-interaction.md)）。
