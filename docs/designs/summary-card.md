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

本插件共 7 个独立区块，分别对应 7 份区块设计文档（含数据来源、交互规则、性能损耗与独立容错边界）：

| 编号 | 区块 | 载体 | 功能分类 | 区块设计文档 |
| --- | --- | --- | --- | --- |
| 1 | Context（环境与跟随身份） | 右侧栏顶部 | 仅呈现 + 补充开发 | [区块 1：Context](blocks/context.md) |
| 2 | Workspace Repos（多仓库与变更） | 右侧栏 | 仅呈现 + 补充开发 | [区块 2：Workspace Repos](blocks/workspace-repos.md) |
| 3 | Issues & PRs（关联事项） | 右侧栏 | 功能 + 呈现（补充开发） | [区块 3：Issues & PRs](blocks/issues-and-prs.md) |
| 4 | Tasks & Threads（任务、同工作区对话与家族树） | 右侧栏 | 仅呈现 + 补充开发 | [区块 4：Tasks & Threads](blocks/tasks-and-threads.md) |
| 5 | Quota（Provider 额度与重置） | 右侧栏 | 仅呈现（直接调用） | [区块 5：Quota](blocks/quota.md) |
| 6 | Machine（宿主机资源指标） | 右侧栏底部 | 功能 + 呈现（必须自研） | [区块 6：Machine](blocks/machine.md) |
| 7 | Status Bar（全局紧凑摘要） | 底部状态栏 | 仅呈现（直接调用） | [区块 7：Status Bar](blocks/status-bar.md) |

## 全局目标呈现总示意图

以下总示意展示常规活跃态下 7 个区块的完整拼装形态（以本仓库与同系列公开插件仓库作脱敏样例，右侧注释标明内容与分类）：

```text
+--------------------------------------------------+
| CONTEXT                                          |  区块 1：环境与跟随身份
| [Host] dev-mac                                   |  <- 仅呈现（直接调用）：宿主机标识
| [Workspace] orca-summary-card                    |  <- 仅呈现（直接调用）：工作区名称
| [Chat] feat: summary card layout plan            |  <- 补充开发：当前跟随的 thread 标题
+--------------------------------------------------+
| WORKSPACE REPOS (3)                              |  区块 2：工作区多仓库与代码变更
| orca-summary-card               feat/card-layout |  <- 仅呈现（主仓）+ 补充开发（实时分支）
|   ↑2 ↓0   [PR #12]                     +148 -24  |  <- 补充开发：对比远端主分支、可点击分支 PR 与变更行数
| v Additional Repos (2)                           |  <- 仅呈现：附加仓库可收起分组
|   obsidian-mosaic                           main |  <- 补充开发：附加仓库分支与同步状态
|     ↑0 ↓0                                 +0 -0  |
|   obsidian-material-icon            HEAD@19d54c3 |  <- 补充开发：游离 HEAD 缩写标识
|     ↑0 ↓1                                 +0 -0  |
+--------------------------------------------------+
| ISSUES & PRS                                   ↻   |  区块 3：关联事项（Issue 在上，PR 在下）
| [⊙ Open]   refine summary card layout   #11   8+2* |  <- 单行三段：状态图标色标 + 截断标题与固定 #N + 评论/未读
|   Show 2 closed                                    |  <- 未关闭常驻展开，已关闭默认底部折叠
| [⎇ Open]   docs: draft v1 summary plan  #12   FAIL |  <- 按创建时间倒序，未合并常驻展开，已合并/关闭默认折叠
|   Show 3 closed                                    |
+--------------------------------------------------+
| TASKS & SIDE CHATS                               |  区块 4 上组：当前任务与同工作区对话
| Current Task                               2/4 > |  <- 补充开发：当前任务进度与当前步骤
| > Align quota bar and repo row layout            |
| Side chats                                       |  <- 仅呈现（直接调用）：同工作区其他可识别对话
|   (o) docs-sync                            Done  |
|   (*) research-orca-api                 Working  |
| - - - - - - - - - - - - - - - - - - - - - - - -  |  分隔符：区分同工作区活动与纵向家族树
| THREAD TREE (L3)                                 |  区块 4 下组：纵向家族树（方案 A）
| ┌ Team Leader - Plugins                          |  <- 补充开发：第 1 层根祖先
| │ └─ Worker - Summary Card                       |  <- 补充开发：第 2 层直接父级
| │    └─ ● feat: summary card layout plan  (Now)  |  <- 当前所在第 3 层 thread
| │       ├─ (*) check-quota-schema       Working  |  <- 下一级子线程（L4）
| │       │  └─ (o) verify-bucket-fields     Done  |  <- 更深层级子线程（L5）
| │       └─ (!) check-git-diff           Waiting  |
+--------------------------------------------------+
| QUOTA                                            |  区块 5：本机当前活跃账户 Provider 额度
| [Antigravity] Account A              [Remaining] |  <- 仅呈现（直接调用）：支持已用 / 剩余切换
| Gemini 5h  [==============|-]       95% · 3h 54m |  <- 横条=用量，竖线|=周期倒计时，尾注重置剩余时间
| Gemini 7d  [===========|----]       78% · 3d 18h |
| 3P 5h      [================]      100%          |
| 3P 7d      [=============|--]       87% · 1d 20h |
+--------------------------------------------------+
| MACHINE                                          |  区块 6：本机忙闲与资源指标
| CPU        [====------------]               20%  |  <- 必须自研：本机 CPU 占比
| Memory     [===========-----]       11.8/16 GB   |  <- 必须自研：本机内存用量
| Disk       [==========------]       420/931 GB   |  <- 必须自研：本机磁盘用量
+--------------------------------------------------+

Status Bar:  [Quota 78%]  [Waiting 2]                 <- 区块 7：底栏最紧张额度与待回复数
```

## 已确定

由用户在 2026-12-27 至 2026-12-28 确认：

1. **总体定位与三大原则**：单卡聚合、切换 thread 跟随、优先 Orca 现成数据、性能永远第一、7 区块加底座的模块化积木隔离架构。
2. **取舍标准**：卡片只放对话里看不到或容易被刷走的信息；无数据的可选区块自动隐藏，读不到数据时诚实提示不可用。
3. **区块布局顺序**：环境身份 → 多仓库状态（主仓展开、附加仓可收起、每仓两行） → 关联事项（Issue 在上、PR 在下，与分支改动分开） → 任务与线程（上组 `Current Task` 与 `Side chats`，分隔符，下组 `Thread Tree` 按方案 A 呈现） → Provider 额度（统一横条、已用/剩余切换、竖线倒计时与重置提示） → 宿主机资源 → 底部状态栏。
4. **交互边界**：PR 支持点击，优先对齐 Orca 原生交互，在插件接口未开放内置 PR 视图前通过 Panel 同步手势调用默认浏览器打开。
5. **版本标记与第一版范围（2026-12-28 全部确认）**：
   - 不使用 `0.1.0` 过渡版本，发布采用日期标签（`YYYY-MM-DD` / `-v2`）加清单 SemVer 映射（`YYYY.<M><DD>.<当日序号>`，其中 `M` 不补零、`DD` 固定两位补零），并同步为同一提交附加 `vYYYY.<M><DD>.<当日序号>` 兼容标签供 Orca Git 安装器自动更新。
   - **区块 1**：远程工作区无法可靠跟随单 thread 时按整工作区视图降级。
   - **区块 2**：游离 HEAD 缩写采用 `HEAD@<短SHA>`；第二行仅非默认分支且展开仓库复用批次 4 缓存显示分支 PR。
   - **区块 3**：关联事项按 `createdAt` 倒序排列，所有未关闭项（`OPEN` / `DRAFT` 及离线未知态）默认展开、已关闭/已合并项默认底部折叠；每条采用单行三段式（带图标与语义色状态标签 + 截断标题与固定尾部 `#N` + 评论/未读或 CI 汇总）。
   - **区块 4**：家族树严格限定当前工作区内，融合同工作区 `orchestration.db` 派发父子线程、`forkedFrom` 分叉线程与会话内子代理，活跃子线程默认展开、已完成子线程默认折叠；点击 `Side chats` 或 `Thread Tree` 节点保持纯只读，不申请额外写权限。
   - **区块 5**：额度横条采用单行三列紧凑对齐（缩写长分组名、完整名保留在 tooltip 与 `aria-label`），默认处于「剩余」模式并透传 Orca 原生 14 家 Provider。
   - **区块 6**：第一版仅本机采集、远程工作区降级。
   - **区块 7**：底部状态栏采用「最紧张额度 + 等待回复数」。
   - **暂缓项**：工作区快捷操作入口与卡片内切账号/上下文用量维持暂缓。

## 待确认

第一版需求与默认口径已全部确认，当前无阻塞实施的未决需求项。后续版本扩展项（如多机资源采集、点击会话跳转等）详见对应区块设计文档。
