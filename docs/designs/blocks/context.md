---
status: active
---

# 区块 1 设计：Context（环境与跟随身份）

所属整体设计：[Summary Card 整体设计](../summary-card.md)

## 区块定位

位于卡片最顶部，告诉用户当前卡片正在展示哪台宿主机、哪个工作区以及哪一条 thread。为严格遵守模块化隔离原则，**权威工作区、宿主机与代次上下文由底座 `src/core/context-bus.ts` 维护**，本区块仅作为展示消费者，不充当其他区块的运行前置。

## 呈现内容与交互设计

- **宿主机行（`[Host]`）**：展示当前工作区所在宿主机标识；可解析主机名时显示名称，否则诚实展示 `local`、`remote` 或 `unknown`，不伪造主机名。
- **工作区行（`[Workspace]`）**：展示当前聚焦工作区的显示名称，过长时单行截断，悬停气泡显示完整名称。
- **对话身份行（`[Chat]` / `[Scope]`）**：
  - 本机聚焦到具体对话标签时，显示 `[Chat] <thread 标题>`，悬停显示完整标题与所属 Agent 类型。
  - 处于远程配对工作区且无法可靠识别单 thread 时，显式显示 `[Scope] Workspace view (remote)`，绝不拿过期记录冒充当前 thread。
  - 聚焦在终端、文件编辑器或无工作区时，显示简短状态提示（如 `No active chat`），不伪造标题。
- **交互**：本区块保持只读；点击标题行允许复制当前 thread 标题或会话标识（可选轻量交互，不触发写操作）。

## 数据来源评估（原则 1）

| 数据项 | 分类 | Orca 现成来源 | 说明 |
| --- | --- | --- | --- |
| 当前工作区名、ID 与分支 | 仅呈现 · 直接调用 | 底座订阅 `workspace.readContext` + `workspace.changed` | 官方推送，零轮询 |
| 宿主机标识与本机/远程判定 | 仅呈现 · 直接调用 | 底座读取 `workspace.list` 的 `hostId`（可为空，空时按本机/未知降级） | 官方 Host API，不依赖额外 CLI |
| 当前选中 thread 标题与会话 ID | 功能 + 呈现 · 补充开发 | 底座共享 `sqlite-readonly.ts` 只读本机 `profile-state.db` | 官方接口暂未暴露，通过动态 `node:sqlite` 补齐 |

## 性能与维护损耗评估（原则 2）

- **实测耗时**：`workspace.changed` 为事件驱动（< 1 ms）；只读 `profile-state.db` 单次查询约 1–2 ms。
- **防漏检与休眠机制**：
  - `profile-state.db` 处于 SQLite WAL 模式，文件指纹必须同时拼接主库与 WAL（`.db` + `.db-wal` 的 `mtime:size`），并在切换工作区、切换 Profile 或到达兜底复查周期时强制重读，避免仅看主库漏检更新。
  - 路径解析严格遵循 `ORCA_USER_DATA_PATH` 与 `orca-profile-index.json` 的 `activeProfileId`。
  - 轮询（1.5–2 秒轻检测）完全由底座的 `ui.presence` 面板存活探针控制，面板关闭中断信号后立即休眠。
- **维护风险与应对**：`profile-state.db` 属 Orca 私有表结构，且不同运行时可能缺少 `node:sqlite`；读取逻辑通过动态探测加载，结构不匹配或驱动不可用时立刻软降级为「整工作区视图」，不拖垮插件启动。

## 独立故障隔离边界（原则 3）

- Context 视图或本机 DB 跟随器抛错、超时或熔断，只在本区块内展示降级提示；底座 `context-bus.ts` 仍照常向区块 2–7 广播官方工作区上下文，其余 6 个区块不受影响。
- 若未聚焦任何工作区（`workspace.readContext` 返回 `null`），本区块显示空态提示，依赖工作区的区块自动隐藏，区块 5（本机额度）、区块 6（本机资源）与区块 7（底栏）仍照常显示。

## 状态示意

```text
# 本机常规态
+--------------------------------------------------+
| CONTEXT                                          |
| [Host] dev-mac                                   |
| [Workspace] orca-summary-card                    |
| [Chat] feat: summary card layout plan            |
+--------------------------------------------------+

# 远程工作区降级态
+--------------------------------------------------+
| CONTEXT                                          |
| [Host] remote-box                                |
| [Workspace] orca-summary-card                    |
| [Scope] Workspace view (remote)                  |
+--------------------------------------------------+
```

## 待确认项

- 无（远程工作区第一版已确认按整工作区视图降级）。
