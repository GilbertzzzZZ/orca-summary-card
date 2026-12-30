---
status: active
---

# 区块 2 设计：Workspace Repos（工作区与多仓库状态）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

位于右侧栏最顶部，承接原顶部 `CONTEXT` 区块的工作区与当前对话身份信息（`Workspace` 与 `Chat`），并独立展示当前 Workspace 下的主仓库与全部附加仓库，让用户一眼看清所在工作区、当前对话、每个仓库分支、相对远端主分支的领先/落后提交数以及当前代码变更量，与区块 3（关联 Issue / PR）严格分离。

## 呈现内容与交互设计

- **区块头与工作区身份（2026-12-29 全部确认）**：
  - 区块头为 `Workspace Repos`（正常大小写），无 Git 仓库的纯文件夹工作区仍可展示工作区与对话身份行（若无任何工作区则自动隐藏）。
  - **承接原顶部 `Workspace` 与 `Chat` 信息**：在仓库列表上方紧凑展示当前工作区名称与当前跟随的 thread 标题（过长单行省略、悬停显示完整名称与 Agent 类型，点击 `Chat` 可复制标题或会话标识）；远程配对工作区复用同一套 `worktree show --environment` 采集并展示真实仓库列表与分支名，自动省略本地 Git diff 与本地 Source Control 跳转，仅在远端不可达或未配对时保持安静单行提示。
- **主仓库常驻展开**：永远固定在第一条，不折叠。
- **附加仓库平级展开与统一样式**：
  - 当存在附加仓库时，按钮统一置于附加仓库列表 **下方并右对齐**（与 `Issues & PRs` 折叠按钮一致）：收起时显示 `Show N additional repos`，展开后平级展示全部附加仓库（不缩进），底部按钮切换为 `Hide additional repos`；不显示折叠箭头图标，持久化至插件 `storage`（有界 LRU，上限 50 个工作区）。
- **单仓库两行结构与整体指标按钮**：
  - **第一行（自适应弹性共享宽度）**：左侧为仓库名（点击打开 Source Control），右侧为当前分支名（点击复制；游离 HEAD 显示 `HEAD@<短SHA>`）；只要同行还有剩余空间两端均不截断，仅当两端总宽超出栏宽时才按需省略，并优先保全仓库名可读性（分支收缩权重高于仓库名）。
  - **第二行（圆角矩形加粗 PR 标签 + 整体可点击指标按钮）**：左侧显示带状态图标的圆角矩形加粗标签 `PR #N`（高 `18px`、圆角 `4px`、`10px` 加粗 `700`，与 `Issues & PRs` 状态标签完全统一；有 CI 检查时在 `#N` 右侧内嵌语义化 CI 矢量图标），后端由 `github-cache.ts` 提供启动持久化热加载（`github.branchPrCache.v1`）+ 120 秒定期刷新 + 新分支注册/展开附加仓/推送变更即时合批刷新 + SWR 容错，彻底消除冷启动与重载后的数分钟空窗；右侧将非零领先/落后计数（绿色向上 SVG 图标 + 领先数、红色向下 SVG 图标 + 落后数）、工作区文件状态计数（非零时显示 `S` 暂存、`M` 修改、`A` 增加、`D` 删除、`R` 重命名、`U` 冲突、`?` 未跟踪、`*` stash）与全亮度持续显示的 `+N -M`（为 `+0 -0` 时不降噪）包裹为 **一个整体可点击按钮**，常态无边框、悬停呈现与 `Hide additional repos` 一致的按钮边框与底色，点击打开原生 Source Control 分页；状态较多时自动换行防溢出。
- **交互设计**：
  - 点击底部的 `Show N additional repos` / `Hide additional repos` 展开或收起附加仓库列表，展开时按需触发附加仓库采集。
  - 点击仓库名或第二行的 `+N -M` 变更数据调用 `commands.run({ action: 'sidebar.sourceControl.toggle' })` 跳转原生 Source Control 分页（受限宿主命令参数，暂不支持指定切入特定子仓）。
  - 点击第二行的 `PR #N` 胶囊按钮跳转该 PR，交互优先对齐 Orca 原生行为；在当前插件接口未开放内置 PR 视图前，由 Panel 在用户点击同步链路内直调 `window.orca.shell.openExternal` 打开对应网页。
  - 悬停 `↑N ↓M` 显示对比基线（如 `vs origin/main`），悬停 `+N -M` 显示变更文件数摘要。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 当前工作区成员仓库清单 | 仅呈现 · 直接调用 | 优先 `orca worktree show --worktree <selector> [--environment <envId>] --json` 的 `taskFolderRoot` / `taskFolderMembers` | 仅过滤 `kind === 'git'` 成员；本机同步做 realpath 与 `.git` 校验（缺失时回退 `.orca-task-folder.json`），远程配对主机直接透传远端仓库名与分支名，不触发本地 `fs`/`git` |
| 实时分支 / 游离 HEAD | 功能 + 呈现 · 补充开发 | 本机只读 `git status --porcelain=v2 --branch` | 必须注入 `GIT_OPTIONAL_LOCKS=0` 禁止刷新索引写锁，实测约 9 ms |
| 相对远端主分支 `↑N ↓M` | 功能 + 呈现 · 补充开发 | 先解析本地已有远端默认分支引用（`origin/HEAD` → `origin/main` → `origin/master`，仅确认一致时参考 `baseRef`），再跑 `git rev-list --left-right --count <base>...HEAD` | 注入 `GIT_NO_LAZY_FETCH=1` 与禁联网参数，实测约 6 ms；无法确认远端默认分支时降级提示 |
| 代码变更行数 `+N -M` | 功能 + 呈现 · 补充开发 | 先算 `git merge-base <base> HEAD`，再跑 `git diff --numstat <mergeBase>` | 避免远端主分支前进时把他人提交反向计入当前分支；无独立分支或无基线时回退为工作区未提交 diff |
| 第二行分支 PR 标签（已确认） | 功能 + 呈现 · 补充开发 | 复用区块 3 共享的 `github-cache.ts`（按 `headRefName` 匹配） | 仅非默认分支且已展开仓库消费缓存，零新增独立网络进程 |

## 性能与维护损耗评估（原则 2）

- **严格只读与禁隐式联网**：仅在底座确认当前工作区属于本机路径后执行 Git 命令，所有命令统一携带 `GIT_OPTIONAL_LOCKS=0`、`GIT_NO_LAZY_FETCH=1` 及禁传输环境变量，避免任何写锁冲突或部分克隆触发隐式联网。
- **实测耗时、分频与验收预算**：单仓库纯本地 Git 计算实测约 21 ms（验收上限 < 40 ms）；本机采用 **8 秒** 轮询周期，远程配对工作区因每次 CLI 约 350–400 ms 且分支与仓库清单变化较慢采用 **12 秒** 轮询周期（切换工作区时均立即刷新）；与区块 6 共用底座全局短时子进程池（总并发上限 3），单命令超时 2 秒。
- **附加仓库懒采集**：`Additional Repos` 处于收起态时跳过附加仓库 Git 计算，仅在展开时按需采集。
- **分支 PR 缓存与零额外请求边界**：第二行分支 PR 只消费共享缓存结果，绝不单独发起额外 `gh` 进程；启动时从插件私有 `storage` 预热最近有效分支 PR，并在新注册同仓分支目标或检测到分支推送活动时即时触发单次合批验证，非同仓或无关联事项时保持零额外网络请求。

## 独立故障隔离边界（原则 3）

- 单个附加仓库的 `.git` 损坏、缺少远端基线或命令超时，只在该仓库第二行显示降级提示（如 `base unknown` 或 `git timeout`），其余仓库照常展示。
- 区块 2 整体异常（例如本机工作区路径暂不可访问）只在本区块内展示降级提示与重试按钮，绝不牵连其他 6 个区块；远程配对工作区保持单行安静提示，不渲染警告横幅与无效重试按钮。

## 状态示意

```text
# 展开态（第一行自适应仓库/分支、第二行左圆角加粗 PR 标签 + 右整体指标按钮、折叠按钮右对齐在底部）
+--------------------------------------------------+
| Workspace Repos                                  |
| Workspace  orca-summary-card                     |
| Chat       feat: summary card layout plan        |
| ------------------------------------------------ |
| orca-summary-card               feat/card-layout |
| [<pr> PR #12 <ok>]         ↑2  4M  +148 -24      |
| ------------------------------------------------ |
| obsidian-mosaic                             main |
|                                          +0 -0   |
| ------------------------------------------------ |
| obsidian-material-icon              HEAD@19d54c3 |
|                                    ↓1    +0 -0   |
|                            Hide additional repos |
+--------------------------------------------------+

# 附加仓库收起态
+--------------------------------------------------+
| Workspace Repos                                  |
| Workspace  orca-summary-card                     |
| Chat       feat: summary card layout plan        |
| ------------------------------------------------ |
| orca-summary-card               feat/card-layout |
| [<pr> PR #12 <ok>]         ↑2  4M  +148 -24      |
|                        Show 2 additional repos   |
+--------------------------------------------------+
```

## 待确认项

- 无（仓库行点击切原生 Source Control、分支名点击复制分支名及全卡交互细则已确认，见 [UI 呈现与整体交互设计](../ui-and-interaction.md)）。
