---
status: active
---

# 区块 7 设计：Status Bar（底部状态栏）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

作为 Orca 底部状态栏的常驻轻量摘要，让用户即使收起右侧栏，也能随时一眼看到最紧张的配额余量与需要人介入的等待数量。

## 呈现内容与交互设计

- **已确认内容（仅呈现 · 直接调用）**：
  - 紧凑文本（严格控制在 Orca 上限 64 字符内）：例如 `Quota 78% · Waiting 2`。
  - 告警着色：当最紧张剩余额度低于阈值（如 ≤ 20%）或存在等待项（`Waiting > 0`）时，通过 `tone` 切换为 `warning` 或 `danger`。
  - 悬停提示（严格控制在 Orca 上限 256 字符内）：展开显示触发最紧张额度的 Provider 名称、窗口名与重置倒计时，以及等待回复的工作区列表摘要。
- **扩展预留**：若后续需要改为展示「当前机器 CPU 和内存」，可直接复用区块 6 的本机采样缓存，无需额外采样进程。
- **交互（已对齐 Orca 真实边界）**：
  - 点击状态栏条目绑定声明式命令 `{ "action": "sidebar.right.toggle" }`（零额外写权限），用于展开或收起 Orca 右侧栏。
  - **已知平台限制**：Orca v1.4.324 暂未提供定向切换至指定插件面板的内置命令动作或 Worker API，因此无法保证点击后自动切到 `Summary Card` 标签页；待 Orca 开放对应接口后再升级。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 等待回复的 thread 数量 | 仅呈现 · 直接调用 | 按 `workspaceId` 维护计数表：启动时用 `workspace.list({ includeStatus: true })` 筛 `status.state === 'permission'` 工作区并调 `agents.list({ workspaceId })` 统计 `waiting`/`blocked`；收到 `agent.status.changed` 时按对应 `workspaceId` 防抖重读 `agents.list({ workspaceId })` 替换该工作区计数；收到 `workspace.removed` 时清除对应工作区项 | 避免把仅存在于事件的 `paneKey` 与不返回 `paneKey` 的 `agents.list` 直接对齐导致计数漂移；当出现 `truncated`、`statusTruncated`、单工作区达到 50 条上限或事件缺少 `workspaceId` 时，诚实降级展示 `+` 后缀或标注等待工作区数，绝不冒充精确总数 |
| 最紧张额度摘要 | 仅呈现 · 直接调用 | 订阅底座只读总线的区块 5 内存摘要 | 绝不重复发起 `orca account list --json` |
| 状态栏渲染与更新 | 仅呈现 · 直接调用 | Host API `statusBar.update` | Orca 官方原生状态栏接口，仅在文案或色调变化时下发 |

## 性能与维护损耗评估（原则 2）

- **零额外采集开销**：状态栏本身 **不持有独立外部采样命令**，仅在启动时针对 `permission` 工作区做一次初始化，随后仅在收到 `agent.status.changed` 时对受影响工作区做 100 ms 防抖重读并复用区块 5 内存摘要，输出字符串做去重防抖。
- **常驻后台约束与休眠协作**：声明 `statusBarItems` 会使单 Worker 随插件启用保持常驻；因此底座通过 `ui.presence` 存活探针确保右侧栏关闭时区块 1/2/3/4 立即休眠，区块 5 启用闲置退避，区块 6 在活跃窗口维持 5 秒信标采样并在连续 5 分钟无活动后降频为每 60 秒轻采（远程拉取彻底停止），把常驻 CPU 与能耗压到最低。

## 独立故障隔离边界（原则 3）

- 当区块 5（额度）暂不可用时，状态栏自动降级为仅显示 `Waiting N`（不因缺额度而隐藏整个状态栏或报错）。
- 当 `statusBar.update` 抛出异常（例如在不支持桌面状态栏的无头环境）时，本区块静默停用自身，绝不影响右侧栏面板的 6 个区块正常运行。

## 状态示意

```text
# 常规态
Status Bar:  [Quota 78%]  [Waiting 0]

# 告警态（额度偏低且有待回复对话）
Status Bar:  [! Quota 12%]  [! Waiting 2]

# 额度暂不可用时的单边降级态
Status Bar:  [Waiting 2]
```

## 待确认项

- 无（第一版已确认显示「最紧张额度 + 等待回复的 thread 数量」）。
