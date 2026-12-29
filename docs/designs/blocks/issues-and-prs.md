---
status: active
---

# 区块 3 设计：Issues & PRs（关联事项）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

独立展示关联到当前 thread 或工作区的 Issue 与 PR，界面固定将 **Issue 放在上方、PR 放在下方**（仅为展示顺序，不代表开发先后），帮助用户第一时间发现新评论、合并状态变化和检查失败。

## 呈现内容与交互设计

- **空态隐藏**：当前作用域下既无关联 Issue 也无关联 PR 时，整个区块自动隐藏；仅有一类时只显示有数据的那一类，且仅在同时存在 Issue 组与 PR 组时才渲染组间分隔线。
- **单行三段式条目布局（Issue 与 PR 统一）**：
  - **左段（状态图标 + 语义色标签）**：每个条目最左侧展示带内置 SVG 图标与高对比语义配色的紧凑状态标签（Issue：`Open` 绿、`Closed` 灰/紫；PR：`Open` 绿、`Draft` 灰、`Merged` 紫、`Closed` 红；离线无元信息时回退为 `Issue` / `PR`），兼容深浅双主题。
  - **中段（截断标题 + 固定尾部编号 `#N`）**：标题超长时省略截断，紧跟其后固定保留 `#N` 编号（`flex-shrink: 0`），确保标题再长也不会将编号挤出可视区域。
  - **右段（关键附加信息）**：右对齐展示精简信号，Issue 为评论数与未读增量（0 评论隐藏；有未读时高亮 `+K*`），PR 为检查汇总状态图标/标签（`CI:OK` / `CI:FAIL` / `CI:PEND`）。
- **排序与折叠策略（Issue 与 PR 统一）**：
  - **创建时间倒序**：默认按 `createdAt` 降序排列（最新创建的在最上面；缺少 `createdAt` 时回退 `updatedAt` 降序，再回退编号降序）。
  - **未关闭常驻展开、已关闭默认折叠**：所有未关闭项（Issue 的 `OPEN` 及离线未知态；PR 的 `OPEN` / `DRAFT` 及离线未知态）默认全部展开显示；已完成或关闭项（Issue 的 `CLOSED`；PR 的 `MERGED` / `CLOSED`）默认收起在每组底部的紧凑折叠按钮中（如 `Show N closed` / `Hide closed`，不使用怪异字符 `v`/`^`），点击原地展开或收起。
- **顶部操作对齐**：手动刷新按钮 `↻` 与区块标题 `ISSUES & PRS` 齐平右对齐，不额外占用空白工具行。
- **交互设计**：
  - 外部链接点击一律在 Panel 的用户 `click` 事件同步链路内直接调用 `window.orca.shell.openExternal(url)`（绝不经 Worker 转发，满足 Orca transient user activation 与 surface 权限限制）。
  - 点击 Issue 时，仅在 `shell.openExternal` 返回 `{ opened: true }` 后才更新该 Issue 的已读评论数基线（用户取消弹窗时不误清未读提醒）。
  - 点击 PR 交互优先对齐 Orca 原生行为；在插件接口未开放内置 PR / Checks 视图前通过 `shell.openExternal` 打开对应网页；若某条关联记录缺失 `url`，保留只读编号且禁用点击。
  - 悬停条目显示完整标题、创建/更新时间、负责人与检查项摘要；提供单区块手动刷新按钮以便刚推代码后主动更新。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 关联 Issue / PR 编号、来源与链接 | 仅呈现 · 直接调用 | Orca CLI `orca reference list --worktree <selector> --json` | 参数固定为 `--worktree`；选择器规范为 `identity:` 与 `folder:` 透传、其余补 `id:` 前缀；单次约 30–60 ms |
| 标题、开关/合并状态、CI、负责人、评论数 | 功能 + 呈现 · 补充开发 | 共享 `github-cache.ts` 后台异步批量调用 `gh api graphql` | Orca 关联记录只存编号与 URL，不含实时元信息；依赖 `gh auth login` 凭据（Worker 环境过滤 `GH_TOKEN`） |
| 新评论已读记录 | 功能 + 呈现 · 补充开发 | Host API `storage.get` / `storage.set` | 插件私有有界键值存储，记录 `<repo>#<num>: commentCount` |

## 性能与维护损耗评估（原则 2）

- **实测耗时**：`orca reference list --worktree` 约 30–60 ms；单次批量 GitHub GraphQL 约 1.0–1.2 秒。
- **防卡顿、防限流与路径兼容**：
  - **合并批查**：把同一工作区内的多条 GitHub Issue 与 PR 合并为单次 GraphQL 查询，压缩网络往返次数。
  - **长 TTL 缓存 + 后台刷新**：缓存有效期 90–180 秒，切换 thread 时秒出缓存快照并按需后台刷新，绝不阻塞卡片渲染。
  - **macOS `PATH` 兼容**：GUI 启动的桌面端进程 `PATH` 常缺 Homebrew 路径，`orca-cli.ts` 在 `gh` 报 `ENOENT` 时回退探测 `/opt/homebrew/bin` 与 `/usr/local/bin`。
  - **缺字段容错**：关联记录的 `origins` 或 `sessionId` 缺失时自动归入工作区折叠组；远程工作区第一版不跨机透传 `--environment`，直接按本机可达记录或降级处理。
- **优雅降级**：无网络、未登录 `gh` 或触发限流时，仍直接展示 Orca 原生返回的链接与编号，保证可点击；非 GitHub 平台链接（如 GitLab / Linear / Jira）直接展示原生链接，不引入额外平台 SDK。

## 独立故障隔离边界（原则 3）

- GitHub CLI 缺失、Token 过期、网络超时或单条链接 404 时，仅回退本区块的详情增强层并显示 `GitHub offline`，绝不影响其他 6 个区块。
- `orca reference list --worktree` 失败时，仅本区块展示错误与重试按钮，工作区仓库与额度照常显示。

## 状态示意

```text
# 常规态（未关闭项常驻展开、已关闭项默认底部折叠）
+--------------------------------------------------+
| ISSUES & PRS                                   ↻ |
| [⊙ Open]   refine summary card layout  #11  8+2* |
| [⊙ Open]   compact quota single row     #7       |
|   Show 2 closed                                  |
| ------------------------------------------------ |
| [⎇ Open]   docs: draft v1 summary plan #12  FAIL |
|   Show 3 closed                                  |
+--------------------------------------------------+

# GitHub 离线降级态（仅用 Orca 原生关联数据）
+--------------------------------------------------+
| ISSUES & PRS                    [GitHub offline] |
| [Issue]    #11                                   |
| [PR]       #12                                   |
+--------------------------------------------------+
```

## 待确认项

- 无（已确认按 `createdAt` 倒序、未关闭项默认展开、已关闭/已合并项默认折叠、单行三段式含状态图标配色与固定尾部 `#N`）。
