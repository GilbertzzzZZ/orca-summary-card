# Orca Summary Card 仓库规则

本仓库维护公开的 [Orca](https://github.com/stablyai/orca) 插件，插件 ID 是 `summary-card`。仓库名带 `orca-` 前缀，插件 ID 不带，因为 Orca 将 `orca-` 开头的 ID 留给官方插件。

## 项目定位

用右侧栏的一张卡片与底部状态栏，集中展示当前 thread 的工作区仓库、关联 Issue 与 PR、当前任务与线程家族树、Provider 额度及宿主机忙闲状态，减少在 GitHub、终端和多个面板之间来回切换。

## 三大核心原则

设计、评估与编码一律依次遵守以下三条原则，与任何功能设想冲突时以原则优先：

1. **优先 Orca 现成数据**：永远优先复用 Orca 官方 Host API、CLI 与已有本机状态，避免自建采集器或重复造轮子；只有在 Orca 未提供且确有必要时才补充开发。
2. **性能永远第一**：所有数据采集与界面渲染均须控制耗时与资源占用，禁止在切换 thread 或渲染主路径上执行阻塞式网络请求与全表扫描；实现简单且损耗可忽略的功能才纳入，维护重或开销高的功能宁可裁剪范围或直接舍弃。
3. **模块化积木架构**：全插件由 7 个独立区块加 1 套底座组成，每个区块拥有独立的采集器、状态缓存、渲染视图与错误边界；任一区块异常、超时或读不到数据只能在该区块内降级报错并停止刷新，绝不影响其他区块，也不得拖垮整个插件或宿主进程。

## 整体架构

插件采用 Orca 原生零构建 TypeScript 架构（`execution: "trusted-worker"` 承载单后台 Node 进程、原生 `.ts` HTML 沙箱面板与底部状态栏，Git 安装即可运行，无需构建产物入库）：

- **底座调度层（`src/core/`）**：托管权威工作区与会话上下文总线（`context-bus.ts`，携带 `scopeKey` 与单调递增 `generation` 代次）、跨区块只读快照总线、按区块独立隔离壳（超时、按 `(blockId, scopeKey)` 防重入、退避熔断、单区块输出体积上限）、基于 `AbortSignal` 与 15–20 s 续租长轮询的面板存活探针（`whenHidden: "close"` 休眠机制）、动态 `node:sqlite` 只读工具（含 `.db` + `-wal` 双指纹与单次行/字节预算）与安全 CLI 执行器。
- **独立积木层（`src/blocks/<block>/`）**：由 6 个侧栏面板区块视图 + 1 个原生底部状态栏区块组成；每个区块独立封装采集（`collector.ts`）与契约类型（`types.ts`），其中 6 个侧栏区块额外包含 HTML 面板视图渲染（`view.ts`），底部状态栏区块通过 Orca 原生状态栏承载而非渲染在侧栏 HTML 面板内。区块间禁止直接读写彼此内部状态，只通过底座只读总线订阅上游只读快照；Context 区块仅为展示消费者，不充当其他区块的前置依赖。
- **薄面板壳（`src/panel/`）**：纯 TypeScript 加原生 DOM 渲染，直接采用 Orca 主题 CSS 变量；初始化调用内存态 `snapshot.getAll`，实时更新接收分区块增量推送；每个区块包裹独立 DOM Error Boundary；外部链接点击一律在 Panel 用户点击同步链路内直调 `window.orca.shell.openExternal`。

## 目录结构

```text
orca-summary-card/
├── AGENTS.md                                  # 本文件：原则、架构、目录与公开边界
├── CLAUDE.md                                  # 引用 @AGENTS.md
├── LICENSE                                    # MIT 开源许可证
├── README.md                                  # 仓库介绍与入口
├── icon.png                                   # Orca 插件图标
├── orca-plugin.json                           # Orca 插件清单 v2（原生 .ts 零构建）
├── package.json                               # 开发期类型检查、测试与校验脚本
├── tsconfig.json                              # TypeScript 严格配置
├── docs/
│   ├── _assets/                               # README 使用的脱敏公开截图（须遵守公开边界）
│   ├── ADR/                                   # 重大决策记录
│   ├── designs/                               # 长期设计文档（不带日期，不链接 Plan）
│   │   ├── summary-card.md                    # 整体设计（Total Design）
│   │   ├── ui-and-interaction.md              # 跨区块 UI 呈现、防抖动刷新与全卡交互矩阵
│   │   └── blocks/                            # 7 份区块独立设计文档
│   │       ├── context.md                     # 区块 1：对话上下文窗口与 Token 指标
│   │       ├── workspace-repos.md             # 区块 2：工作区身份与多仓库状态
│   │       ├── issues-and-prs.md              # 区块 3：关联 Issue 与 PR
│   │       ├── tasks-and-threads.md           # 区块 4：工作区线程树与当前任务
│   │       ├── quota.md                       # 区块 5：AI Provider 额度与重置
│   │       ├── machine.md                     # 区块 6：Host 宿主机信息、资源与趋势图
│   │       └── status-bar.md                  # 区块 7：底部状态栏
│   ├── guides/                                # 开发、测试与发布操作手册
│   ├── plans/                                 # 一次性实施计划（已完成归档在 _archive/）
│   └── references/                            # 外部事实与调研依据
├── src/                                       # 模块化源码目录（原生 .ts，零构建运行）
│   ├── core/                                  # 底座层
│   │   ├── block-contract.ts                  # 7 区块枚举、快照壳（含 scope/generation）与共享只读接口
│   │   ├── context-bus.ts                     # 权威工作区/宿主/代次上下文与跨区块只读总线
│   │   ├── fault-isolator.ts                  # 超时、按作用域防重入、退避熔断、体积上限与重试
│   │   ├── scheduler.ts                       # 双频调度、ui.presence 存活休眠与空闲退避
│   │   ├── ipc.ts                             # Worker ↔ Panel 契约（getAll 内存读 + 分区块推送 + 交互动作）
│   │   ├── orca-cli.ts                        # 安全只读子进程池（并发上限、PATH 探测、禁 Git 写锁/联网）
│   │   ├── remote-workspace-resolver.ts       # 本机只读远端配对环境与激活对话页解析器
│   │   ├── sqlite-readonly.ts                 # 动态 node:sqlite、db+wal 双指纹与活跃 Profile 路径解析
│   │   └── github-cache.ts                    # 共享批量 GraphQL 异步缓存、分支 PR 持久化与离线退避
│   ├── blocks/                                # 7 块独立积木
│   │   ├── context/                           # 区块 1：对话上下文窗口与本机跟随
│   │   │   ├── types.ts
│   │   │   ├── profile-state-reader.ts
│   │   │   ├── context-usage-reader.ts
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   ├── workspace-repos/                   # 区块 2：多仓库与本地 Git 状态
│   │   │   ├── types.ts
│   │   │   ├── expanded-state.ts
│   │   │   ├── repo-discovery.ts
│   │   │   ├── git-inspector.ts
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   ├── issues-and-prs/                    # 区块 3：关联 Issue 与 PR
│   │   │   ├── types.ts
│   │   │   ├── reference-reader.ts
│   │   │   ├── read-state.ts
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   ├── tasks-and-threads/                 # 区块 4：工作区线程树与当前任务
│   │   │   ├── types.ts
│   │   │   ├── side-chats-collector.ts
│   │   │   ├── session-db.ts
│   │   │   ├── orchestration-db.ts
│   │   │   ├── current-task-collector.ts
│   │   │   ├── thread-tree-collector.ts
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   ├── quota/                             # 区块 5：AI Provider 额度与重置
│   │   │   ├── types.ts
│   │   │   ├── rate-limits-parser.ts
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   ├── machine/                           # 区块 6：Host 宿主机资源与 3 级历史趋势
│   │   │   ├── types.ts
│   │   │   ├── history-store.ts
│   │   │   ├── local-vitals.ts
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   └── status-bar/                        # 区块 7：底部状态栏常驻摘要
│   │       ├── types.ts
│   │       └── collector.ts
│   ├── worker/                                # 单后台进程入口（export default function activate）
│   │   └── index.ts
│   └── panel/                                 # 薄面板入口、样式、原生图标库、错误边界、横条与趋势图
│       ├── index.ts
│       ├── styles.css
│       └── components/
│           ├── icons.ts
│           ├── provider-icon-data.ts
│           ├── meter-bar.ts
│           └── trend-chart.ts
└── tests/                                     # 按 core / panel / blocks 分层的单元测试与故障注入测试
    ├── core/
    │   ├── context-bus.test.ts
    │   ├── fault-isolator.test.ts
    │   ├── scheduler.test.ts
    │   ├── orca-cli.test.ts
    │   ├── remote-workspace-resolver.test.ts
    │   ├── sqlite-readonly.test.ts
    │   ├── ipc-integration.test.ts
    │   └── github-cache.test.ts
    ├── panel/
    │   ├── error-boundary.test.ts
    │   ├── icons-and-shell.test.ts
    │   ├── trend-chart.test.ts
    │   └── typography-and-spacing.test.ts
    └── blocks/
        ├── context.test.ts
        ├── side-chats.test.ts
        ├── quota.test.ts
        ├── status-bar.test.ts
        ├── workspace-repos.test.ts
        ├── machine.test.ts
        ├── machine-history.test.ts
        ├── issues-and-prs.test.ts
        ├── session-db.test.ts
        ├── current-task.test.ts
        ├── thread-tree.test.ts
        └── tasks-and-threads-view.test.ts
```

## 版本规则

- 不使用 `0.1.0` 类过渡编号；以发布日期（`Asia/Shanghai` 时区）作为发布版本标记。
- Git 标签与 GitHub Release 采用 `YYYY-MM-DD`，同日多次发布依次追加 `-v2`、`-v3`（小写 `v`），例如 `2026-12-28` → `2026-12-28-v2`；次日从新日期重新开始，已发布版本号不复用。
- Orca 插件清单 `orca-plugin.json` 的 `version` 字段受官方严格 SemVer 正则校验，采用与日期一一对应的映射格式 `YYYY.<M><DD>.<当日序号>`：月份 `M` 不补零，日期 `DD` 固定两位补零（例如 1 月 5 日为 `2026.105.1`，10 月 5 日为 `2026.1005.1`，12 月 28 日次版为 `2026.1228.2`），确保正则校验通过且版本单调递增。
- **Orca Git 更新兼容规则（已确认）**：因 Orca 原生 `orca plugin install` 与 `orca plugin update` 只将 `vX.Y.Z` 或 `X.Y.Z` 识别为版本标签，每次正式发布除创建 `YYYY-MM-DD` / `-v2` 日期标签与 GitHub Release 外，同步为同一提交附加 `vYYYY.<M><DD>.<当日序号>` 兼容标签（例如 `v2026.1228.1`），保障 Orca 自动更新正常工作。
- 发布提交树必须包含 `orca-plugin.json` 引用的全部运行入口文件，因 Orca 安装插件不会代为执行构建命令。

## 动手前先读

- 改需求、架构或写代码前，先读 [整体设计](docs/designs/summary-card.md) 及对应区块的 `docs/designs/blocks/<block>.md`。
- 选择数据来源前，核对 [调研记录](docs/references/orca-plugin-research.md) 与当前本机 Orca 版本实测结论。

## 需求状态

- 设计文档区分「已确定」和「待确认」两部分，只有用户明确说过或选定的内容才能写进「已确定」。
- 待确认的内容不能当成已定需求直接实现，先请用户选择。
- 用户作出选择后，当次同步更新对应设计文档与计划文档。

## 公开边界

本仓库公开，任何提交都不得包含：

- 公司、私有仓库和内部项目的名称。
- 个人的机器名、本机绝对路径、邮箱和账号信息。
- 带有以上内容的截图、日志和示例数据；文档、`docs/_assets/` 中的 README 截图与示意图一律使用本仓库或同系列公开插件仓库及脱敏标识。
