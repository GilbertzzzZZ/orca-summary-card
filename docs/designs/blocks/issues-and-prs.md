---
status: active
---

# 区块 3 设计：Issues & PRs（关联事项）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

独立展示关联到当前 thread 或工作区的 Issue 与 PR，界面固定将 **Issue 放在上方、PR 放在下方**（仅为展示顺序，不代表开发先后），帮助用户第一时间发现新评论、合并状态变化和检查失败。

## 呈现内容与交互设计

- **空态隐藏**：当前作用域下既无关联 Issue 也无关联 PR 时，整个区块自动隐藏；仅有一类时只显示有数据的那一类，且仅在同时存在 Issue 组与 PR 组时才渲染组间分隔线。
- **单行结构（Issue 与 PR 统一，2026-12-29 调整）**：
  - **最左（定宽圆角矩形加粗状态标签）**：展示带内置 SVG 图标与高对比语义配色的定宽（`4.125rem`、高 `18px`、圆角 `4px`、`10px` 加粗字重 `700`）状态标签（Issue：`Open` 绿、`Closed` 灰/紫；PR：`Open` 绿、`Draft` 灰、`Merged` 紫、`Closed` 红；离线无元信息时回退为 `Issue` / `PR`），与 `Workspace Repos` 的 `PR #N` 标签高度、圆角和字重保持完全一致，保证多行 `#N` 与标题左边缘垂直对齐；Issues 与 PRs 两组之间使用全宽淡化内部分割线衔接。
  - **紧随其后（标题前固定宽度编号 `#N`）**：编号固定放在标题 **前面**，继承 Orca 应用字体并启用 `tabular-nums` 与固定宽度列（`flex-shrink: 0`），使多行标题左边缘垂直对齐且编号永远不会被长标题挤走。
  - **中间（弹性标题）**：标题占满中间弹性空间，超长时单行省略截断，悬停显示完整标题。
  - **最右（矢量评论图标 + 数量 + 参考 T3 Code 的语义化 CI 图标）**：右对齐使用轻量线性 SVG 评论图标加评论数量（有未读增量时高亮 `+K*`）；PR 行在评论数旁按 GitHub `statusCheckRollup` 渲染语义化矢量 CI 图标（通过绿圈对勾 `check-circle`、失败红圈叉 `x-circle`、运行中琥珀时钟 `clock`，悬停提示状态；仓库未配置 CI 检查时自动静默不显示）。
- **排序与折叠策略（Issue 与 PR 统一）**：
  - **创建时间倒序**：默认按 `createdAt` 降序排列（最新创建的在最上面；缺少 `createdAt` 时回退 `updatedAt` 降序，再回退编号降序）。
  - **未关闭常驻展开、全关闭至少展示最新 1 条、折叠按钮右对齐**：所有未关闭项（Issue 的 `OPEN` 及离线未知态；PR 的 `OPEN` / `DRAFT` 及离线未知态）默认全部展开显示；当某一组（Issue 或 PR）不存在任何未关闭项时，默认展示该组最新创建的 1 条已关闭/已合并项，其余项收起在每组底部右对齐的纯文字折叠按钮中（如 `Show N more closed issues` / `Show N closed issues` / `Hide closed issues`，不使用箭头字符），点击原地展开或收起。
- **工作区仓库分支 PR 自动汇入**：除 `orca reference list` 登记的事项外，自动并入 `Workspace Repos` 通过共享 `github-cache.ts` 查得的各仓库活跃分支 PR（含多仓工作区的附加仓库，如附加仓上的开放 PR），按 `owner/repo#pr:number` 去重且零新增独立网络请求。
- **顶部操作对齐**：手动刷新按钮 `↻` 与区块标题 `Issues & PRs` 齐平右对齐，不额外占用空白工具行。
- **交互设计**：
  - 外部链接点击一律在 Panel 的用户 `click` 事件同步链路内直接调用 `window.orca.shell.openExternal(url)`（绝不经 Worker 转发，满足 Orca transient user activation 与 surface 权限限制）。
  - 点击 Issue 时，仅在 `shell.openExternal` 返回 `{ opened: true }` 后才更新该 Issue 的已读评论数基线（用户取消弹窗时不误清未读提醒）。
  - 点击 PR 交互优先对齐 Orca 原生行为；在插件接口未开放内置 PR / Checks 视图前通过 `shell.openExternal` 打开对应网页；若某条关联记录缺失 `url`，保留只读编号且禁用点击。
  - 悬停条目仅展示完整标题及本地 24 小时制 `YYYY-MM-DD HH:MM` 的创建与更新时间（去掉冗余平台标识、秒数与 UTC 尾标）；提供单区块手动刷新按钮以便刚推代码后主动更新。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 关联 Issue / PR 编号、来源与链接 | 仅呈现 · 直接调用 | Orca CLI `orca reference list --worktree <selector> [--environment <envId>] --json` | 参数固定为 `--worktree`；选择器统一由底座规范化（远端配对自动将 `identity:wt2:runtime:<env>:<id>` 转为 `identity:wt2:local:<id>` 并附加 `--environment <envId>`）；单次约 30–60 ms |
| 标题、开关/合并状态、CI、负责人、评论数 | 功能 + 呈现 · 补充开发 | 共享 `github-cache.ts` 后台异步批量调用 `gh api graphql` | Orca 关联记录只存编号与 URL，不含实时元信息；依赖 `gh auth login` 凭据（Worker 环境过滤 `GH_TOKEN`） |
| 新评论已读记录 | 功能 + 呈现 · 补充开发 | Host API `storage.get` / `storage.set` | 插件私有有界键值存储，记录 `<repo>#<num>: commentCount` |

## 性能与维护损耗评估（原则 2）

- **实测耗时**：`orca reference list --worktree` 约 30–60 ms；单次批量 GitHub GraphQL 约 1.0–1.2 秒。
- **防卡顿、防限流与路径兼容**：
  - **合并批查**：把同一工作区内的多条 GitHub Issue 与 PR 合并为单次 GraphQL 查询，压缩网络往返次数。
  - **长 TTL 缓存 + 持久化预热 + 事件即时刷新**：缓存有效期 120 秒，启动时从插件私有 `storage` 预热已知分支 PR 实现零空白首屏；当 `Workspace Repos` 注册新同仓非默认分支（冷启动竞态、展开附加仓或切分支）或检测到分支推送活动时，即时触发单次合批后台刷新并保持单飞行去重，绝不阻塞卡片渲染。
  - **macOS `PATH` 兼容**：GUI 启动的桌面端进程 `PATH` 常缺 Homebrew 路径，`orca-cli.ts` 在 `gh` 报 `ENOENT` 时回退探测 `/opt/homebrew/bin` 与 `/usr/local/bin`。
  - **缺字段容错与跨机复用**：关联记录的 `origins` 或 `sessionId` 缺失时自动归入工作区折叠组；远程配对工作区直接复用 `--environment <envId>` 透传查询并与本机共享 `github-cache.ts` 补齐详情，远端离线或未配对时安静隐藏。
- **优雅降级**：无网络、未登录 `gh` 或触发限流时，仍直接展示 Orca 原生返回的链接与编号，保证可点击；非 GitHub 平台链接（如 GitLab / Linear / Jira）直接展示原生链接，不引入额外平台 SDK。

## 独立故障隔离边界（原则 3）

- GitHub CLI 缺失、Token 过期、网络超时或单条链接 404 时，仅回退本区块的详情增强层并显示 `GitHub offline`，绝不影响其他 6 个区块。
- `orca reference list --worktree` 失败时，仅本区块展示错误与重试按钮，工作区仓库与额度照常显示。

## 状态示意

```text
# 常规态（圆角加粗标签、编号前置定宽、右侧矢量评论与 CI 图标、右对齐折叠按钮、全宽组间分隔线）
+--------------------------------------------------+
| Issues & PRs                                 <↻> |
| [<i-open> Open]   #11  refine layout  <msg> 8+2* |
| [<i-open> Open]   #7   compact quota  <msg> 2    |
|                             Show 2 closed issues |
| ------------------------------------------------ |
| [<p-open> Open]   #12  draft v2 plan <msg> 3 <x> |
|                                Show 3 closed PRs |
+--------------------------------------------------+

# GitHub 离线降级态（仅用 Orca 原生关联数据）
+--------------------------------------------------+
| Issues & PRs                      [GitHub offline] |
| [Issue]   #11                                    |
| [PR]      #12                                    |
+--------------------------------------------------+
```

## 待确认项

- 无（远程工作区已确认修错去噪并保持安静降级，不渲染警告框与无效 `Retry` 按钮；PR 右侧已确认同时展示评论数与 CI 状态）。
