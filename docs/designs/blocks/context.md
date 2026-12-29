---
status: active
---

# 区块 1 设计：Context（对话上下文窗口与 Token 指标）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

位于右侧栏 **`AI Provider` 区块正上方**，展示当前跟随 thread 的上下文窗口占用、Token 构成与模型/速率状态，帮助用户及时察觉上下文压力并决定是否执行 `/compact` 或新开对话。

- **职责调整（已确定）**：原顶部 `CONTEXT` 区块承载的 `Host` 与 `Workspace` 身份信息与上下文窗口无关，已分别迁入 [区块 6：Host](machine.md) 与 [区块 2：Workspace Repos](workspace-repos.md)；底座 `src/core/context-bus.ts` 继续在后台负责全局工作区、宿主机与活跃 thread 跟随，不依赖本区块存活。

## 呈现内容与交互设计

### 已确定（2026-12-29 全部确认）

- **展示位置**：从卡片最顶部移动至 `AI Provider` 区块上方；原 `Host` 迁入 `Host` 区块，原 `Workspace` 与 `Chat` 迁入 `Workspace Repos` 区块。
- **核心主题与数据来源（纯 Orca DB 优先）**：仅只读本机 `agent-session-domain.db` 的 `journal_items` 与 `agent_session_records`，零外部 transcript 扫描与格式维护成本。
  - **收起态**：仅保留紧凑两行——头部显示模型与推理档位以及 `已用 / 总窗口 (百分比)`（例如 `145.6k / 700k (21%)`）加展开箭头 `>`，下方为带自动压缩阈值竖线（`autoCompactAtTokens`）的进度条，不额外堆砌冗余摘要行。
  - **诚实展示非零字段**：经核查本机 `agent-session-domain.db`，Antigravity 与 Codex 均不向 Orca 写入 `outputTokens` / `cacheReadInputTokens` / `cacheCreationInputTokens` 拆分数据（恒为 0 或缺失）。因此 `Output`、`Cache read`、`Cache write` **仅在真实数值 > 0 时才渲染**；无拆分数据时展开后展示 `Used`、`Free space` 与 `Last turn` 耗时（优先取 `body.durationMs`，缺失时用 `body.completedAt - body.startedAt` 补算）。
  - **点击展开明细**：Claude 直接按 Orca 原生 `categories` 展开完整分类占比（`Free space`、`Messages`、`Autocompact buffer`、`Skills`、`System tools`、`Memory files`、`Custom agents`、`MCP instructions`、`System prompt` 及 `deferred` 延迟加载项）；Codex 与 Antigravity 仅展示非零的真实字段（如 `Used`、`Free space`、`Last turn` 及非零的 `Input` / `Output` / `Cache`）。
- **无活跃对话降级**：聚焦在终端、文件编辑器、无活跃对话或远程工作区（无法读取远端会话上下文库）时自动隐藏或显示单行安静提示，不拿过期会话数据冒充当前对话。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 当前活跃 thread 的 `sessionId`、服务商、标题、模型与推理档位 | 仅呈现 · 补充开发 | 底座 `context-bus.ts` + `profile-state.db` + `agent_session_records`（`provider`、`conversationName`、`options`、`providerSwitchDivider`） | 用 `profile-state.db` 定位活跃页签 `sessionId` 与自定义页签名，再用 `agent_session_records` 权威覆盖线程内中途切换后的最新 `provider` 与默认对话标题，避免 `AI Provider` 与 `Chat` 停留在旧服务商或旧标题 |
| 上下文窗口占用、压缩阈值与分类占比 | 功能 + 呈现 · 补充开发 | 本机 `agent-session-domain.db` 的 `journal_items`（走 `INDEXED BY journal_items_kind` 读取最新 `kind = 'turn'` 的 `body.contextUsage` 与 `body.durationMs`） | 本机实测已确认：Claude 含完整 `usedTokens`、`windowTokens`、`autoCompactAtTokens` 与 `categories`（含 `free_space` 与 `deferred` 项）；Codex 的 `turn` 行 `context_window = 0` 但 `body.contextUsage.used` 仍完整携带 `usedTokens`、`windowTokens`、`percentage` 与 `body.durationMs`；Antigravity 含 `usage`（`inputTokens`、`cacheReadInputTokens`、`cacheCreationInputTokens`、`outputTokens`）与 `window.tokens` |

## 性能与维护损耗评估（原则 2）

- **索引与预算约束**：验证 `journal_items_kind` 存在后，显式执行 `INDEXED BY journal_items_kind WHERE session_id = ? AND epoch = ? AND hidden = 0 AND kind = 'turn' AND sequence > ? ORDER BY ordinal DESC LIMIT 20`（不加 `context_window = 1` 过滤，避免漏掉 Codex 有效记录与触发临时 B-Tree 排序），施加字节预算并跳过 `used.kind === 'unknown'`，单次读取 < 5 ms，严禁全表扫描。
- **双指纹、事件辅助与休眠**：复用底座 `sqlite-readonly.ts` 的 `.db` + `.db-wal` 双指纹缓存，通过 `profile-state.db` 目录 `fs.watch`（75 ms 防抖）实现同工作区切页近实时响应，并在本机 `agent.status.changed` 报告 `working` 或 `done` 后触发 150 ms 防抖刷新（使线程内中途切换服务商发起对话或结束轮次时立即同步最新 `provider` 与上下文用量）；定时兜底轮询放宽为 **5 秒**，并严格绑定 `ui.presence` 面板存活探针，面板隐藏后立即停更。
- **表结构兼容**：`agent-session-domain.db` 属 Orca 私有结构，字段缺失或运行时无 `node:sqlite` 时软降级隐藏本区块，绝不阻塞插件启动或其他区块。

## 独立故障隔离边界（原则 3）

- 本区块异常、超时、超体积或解析失败仅在本区块内降级或自动隐藏；底座 `context-bus.ts` 仍照常向其余 6 个区块广播工作区与会话上下文。

## 状态示意

```text
# 收起态（两行紧凑布局）
+--------------------------------------------------+
| Context                                          |
| Opus 5.6 · High             145.6k / 700k (21%)> |
| [===|------------------------------------------] |
+--------------------------------------------------+

# 展开态（Claude 含原生 categories，示意）
+--------------------------------------------------+
| Context                                          |
| Opus 5.6 · High             145.6k / 700k (21%)▾ |
| [===|------------------------------------------] |
| Free space                                74.5%  |
| Messages                                  11.7%  |
| Autocompact buffer                         4.7%  |
| Skills                                     3.9%  |
| System tools                               1.5%  |
| Memory files                               1.4%  |
| Custom agents                              1.1%  |
| MCP instructions                           0.7%  |
| System prompt                              0.4%  |
| - - - - - - - - - - - - - - - - - - - - - - - -  |
| MCP tools (deferred)                     266.5k  |
| System tools (deferred)                   25.1k  |
+--------------------------------------------------+
```

## 待确认项

- 无（已移除冗余的 `/compact` 复制按钮，仅保留窗口占用、阈值标记与真实非零明细展开）。
