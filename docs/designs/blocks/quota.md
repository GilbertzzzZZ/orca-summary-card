---
status: active
---

# 区块 5 设计：Quota（Provider 额度与重置）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

展示本机当前活跃账户对应 Provider 的实时额度进度、周期重置倒计时与手动重置券提示，采用与区块 6 机器指标一致的紧凑横条风格，避免用户频繁点开底部状态栏或设置页核对额度。

## 呈现内容与交互设计

- **账号归属诚实口径**：因官方 `agents.list` 仅返回 Agent 类型与会话标识而不含会话账户 ID，第一版明确展示「本机当前活跃账户的 Provider 额度」，卡片头部标明 `[Provider · 套餐]` 与当前活跃账户简称（仅当未来可可靠关联会话账户时才标明归属当前 thread，避免同 Provider 多账户误导）。
- **头部行**：左侧显示 `[Provider · 套餐]` 与当前活跃账户标识，右侧提供「剩余 / 已用」模式切换按钮（`[Remaining]` / `[Used]`），切换状态持久化至插件 `storage`。
- **统一单行紧凑横条样式（百分比窗口型 Provider）**：
  - 每条窗口（如 5h 短周期、7d 周额度或 Antigravity 多模型分组桶）以单行三列（固定标签列 + 弹性进度条列 + 固定数值列）复用 `src/panel/components/meter-bar.ts`，与 `CPU`、`Memory`、`Disk` 保持一致的左右对齐风格。
  - 对过长的模型分组名做可读缩写（例如 `Gemini Models · Five Hour` → `Gemini 5h`、`Gemini Models · Weekly` → `Gemini 7d`、`Claude and GPT models · Five Hour` → `Claude/GPT 5h`、`Claude and GPT models · Weekly` → `Claude/GPT 7d`），确保单行内不被挤压且完整原名保留在悬停 tooltip 与 `aria-label` 中。
  - 横条填充长度表示用量占比，按所选模式显示「还剩多少」或「已用多少」。
  - 横条上的竖线 `|` 表示当前周期的时间倒计时刻度，行尾右对齐展示百分比与周期重置倒计时（如 `78% · 3d 18h`）；悬停显示完整分组名、精确重置时刻与数据更新时间。
- **手动重置券只读提示**：当当前 Provider 返回可用重置券（如 `Codex` 的 `rateLimitResetCredits.availableCount > 0` 或 `Antigravity` 预留只读提示）时，在额度区底部追加一行只读提示；无券时隐藏，不放写入按钮。
- **无单 thread 回退与降级**：
  - 当聚焦终端/文件编辑器或处于本机整工作区视图而无单一 `agent` 时，优先回退展示当前工作区 `agents.list` 中最近活跃的 Provider；若工作区无对话，则展示本机已有数据的活跃 Provider 紧凑汇总。
  - 预付费余额型（如 `DeepSeek`）或 API Key 按量计费型自动切换为余额或当日估算花费文本行。
  - 未接入 Orca 额度系统的其他 Agent 诚实提示 `Quota not supported by Orca` 或自动收起，不自研第三方采集器。
  - 处于远程配对工作区时诚实提示 `Unavailable for remote account`，绝不拿本机账号额度冒充远程账号。
- **交互**：点击 `[Remaining]` / `[Used]` 即时在前端切换口径，不触发网络请求；提供带防抖的单区块手动刷新按钮。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 14 家主流 Provider 实时额度、分桶与周期重置 | 仅呈现 · 直接调用 | Orca CLI `orca account list --json` 的 `result.rateLimits` | 覆盖 `Claude`、`Codex`、`Antigravity`、`Copilot`、`Cursor`、`Gemini`、`OpenCode Go`、`Kimi`、`MiniMax`、`Grok`、`ZCode`、`Muse`、`DeepSeek`、`Mistral Vibe` |
| 手动重置券次数与过期时间 | 仅呈现 · 直接调用 | 同上 `rateLimitResetCredits` 字段 | 直接复用，零额外请求 |
| 当前目标 Provider 判定 | 仅呈现 · 直接调用 | 底座只读总线发布的 `agent` 与 `isRemote` | 不直接耦合区块 1 内部状态 |

## 性能与维护损耗评估（原则 2）

- **关键实测发现**：`orca account list --agent <单家> --json` 仅耗时 29–79 ms 但 **不返回 `rateLimits` 字段**；只有全量 `orca account list --json` 返回完整额度，单次实测约 **4.7 秒**。
- **防阻塞与闲置退避策略**：
  - 严禁在切换 thread、打开面板或高频轮询中同步等待 `orca account list --json`。
  - 活跃态下每 **90–120 秒** 后台单飞行异步刷新并常驻内存缓存，切换 thread 时纯内存 0 ms 切换显示。
  - **闲置退避**：当右侧栏面板关闭（`ui.presence` 离线）且持续 5–10 分钟无 `workspace.changed` 或 `agent.status.changed` 事件时，自动将后台轮询间隔拉长至 **5–10 分钟**，防止电脑闲置期间无谓耗电或触发 Provider 限流；收到事件或重新打开面板时立即恢复活跃节奏。
- **多 Provider 维护成本**：Orca 已将 14 家 Provider 统一归整到相同数据结构，一套通用解析器即可覆盖，维护成本极低；不自研未接入工具的第三方采集。

## 独立故障隔离边界（原则 3）

- `orca account list --json` 超时（上限 10 秒）或报错时，优先保留最近有效缓存并标示滞后；连续失败达到熔断阈值时仅本区块停更并等待手动重试。
- 单家 Provider 返回 `status: "error"` 或 `"unavailable"` 时，仅切换到该 Provider 时展示其错误摘要，不影响其他 Provider 与其他 6 个区块。

## 状态示意

```text
# Antigravity（剩余模式，多模型分组桶）
+--------------------------------------------------+
| QUOTA                                            |
| [Antigravity] Account A              [Remaining] |
| Gemini 5h  [==============|-]       95% · 3h 54m |
| Gemini 7d  [===========|----]       78% · 3d 18h |
| 3P 5h      [================]      100%          |
| 3P 7d      [=============|--]       87% · 1d 20h |
+--------------------------------------------------+

# Claude（已用模式）
+--------------------------------------------------+
| QUOTA                                            |
| [Claude · Pro] Account B                  [Used] |
| 5h         [=--------------|-]       3% · 4h 12m |
| Weekly     [========|--------]      54% · 2d 05h |
+--------------------------------------------------+

# Codex（含手动重置券只读提示）
+--------------------------------------------------+
| QUOTA                                            |
| [Codex · ProLite] Account C          [Remaining] |
| Weekly     [===============|-]      97% · 6d 14h |
| Reset credits: 1 available (expires in 12d)      |
+--------------------------------------------------+
```

## 待确认项

- 无（已确认默认处于「剩余」模式，并默认透传 Orca 原生 14 家 Provider）。
