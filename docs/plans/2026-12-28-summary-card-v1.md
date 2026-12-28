---
status: active
---

# Summary Card 实施总纲 Plan（模块化架构、目录树、评估与分批 PR 路线图）

Design: ../designs/summary-card.md

## 文档定位

本文件是 `summary-card` 首个完整版本（通过 5 个阶段性 PR 汇聚完成）的 **总纲实施计划**，统管全局约束、完整文件级代码目录树、7 区块数据与性能评估总表、已确认取舍、分批 PR 路线图与开发/合入依赖图。

## Global Constraints

- **常驻进程与短时子进程**：每台安装插件的桌面端 Orca 仅运行 1 个常驻 `trusted-worker` 后台 Node 进程与 1 个按需创建/销毁的 `sandboxed-ui` 右侧栏 HTML 面板；短时只读外部子进程（`orca`、`git`、`gh`、`vm_stat`、`df`）统一受底座全局并发池约束（上限 3）。
- **用户数**：面向个人开发者桌面端使用（单机单用户，不涉及多租户并发或分布式状态）。
- **调用频率与休眠**：工作区与 Agent 状态走事件推送；面板可见态由基于 `AbortSignal` 与租约的 `ui.presence` 存活探针精确判定，面板关闭即立刻休眠区块 1/2/3/4/6 的轮询；外部慢查询（`orca account list`、`gh` GraphQL）采用 90–180 秒异步缓存，且面板关闭伴随无事件闲置 5–10 分钟后自动退避至 5–10 分钟。
- **失败代价与隔离边界**：全插件严格只读，任何采集或渲染失败都不得影响用户代码、Git 工作区或其他 Orca 功能；单个区块崩溃、超时、超体积（单区块上限 ≤ 32 KiB）或读不到数据只能在该区块内降级停更，绝不连累其余 6 个区块。

## 完整代码与文档目录树（按 PR 批次标注）

本仓库采用 Orca 原生零构建 `.ts` 模式（`main: "src/worker/index.ts"`、`entry: "src/panel/index.ts"`），Git 提交树直接包含全部运行入口文件，无需构建产物入库：

```text
orca-summary-card/
├── AGENTS.md                                  # 三大原则、架构、目录与公开边界（已落盘）
├── CLAUDE.md                                  # 引用 @AGENTS.md（已存在）
├── README.md                                  # 仓库说明与入口（已存在）
├── orca-plugin.json                           # Orca 插件清单 v2（原生 .ts 零构建） [PR 1]
├── package.json                               # 开发期类型检查、单测与校验脚本 [PR 1]
├── tsconfig.json                              # TypeScript 严格配置 [PR 1]
│
├── src/                                       # 模块化源码根目录（原生 .ts）
│   ├── core/                                  # 底座层：上下文、故障隔离、休眠、CLI 与只读 DB
│   │   ├── block-contract.ts                  # 7 区块枚举、含 scopeKey/generation 快照壳与共享只读接口 [PR 1]
│   │   ├── context-bus.ts                     # 权威工作区/宿主/代次上下文与跨区块只读总线 [PR 1]
│   │   ├── fault-isolator.ts                  # 单区块超时、按作用域防重入、熔断、≤32 KiB 体积上限 [PR 1]
│   │   ├── scheduler.ts                       # 分频调度、ui.presence 存活休眠与闲置退避 [PR 1]
│   │   ├── ipc.ts                             # Worker ↔ Panel 协议（getAll 内存读 + 分区块推送） [PR 1]
│   │   ├── orca-cli.ts                        # 安全子进程池（并发 3、PATH 探测、禁 Git 写锁/联网） [PR 1]
│   │   ├── sqlite-readonly.ts                 # 动态 node:sqlite、db+wal 双指纹与活跃 Profile 解析 [PR 1]
│   │   └── github-cache.ts                    # 共享批量 GraphQL 异步缓存与离线退避 [PR 4]
│   │
│   ├── blocks/                                # 7 块独立积木（仅通过底座只读总线订阅上游快照）
│   │   ├── context/                           # 区块 1：环境与本机 thread 跟随展示消费者 [PR 2]
│   │   │   ├── types.ts
│   │   │   ├── profile-state-reader.ts        # 复用 sqlite-readonly.ts 读取 profile-state.db
│   │   │   ├── collector.ts
│   │   │   └── view.ts
│   │   │
│   │   ├── workspace-repos/                   # 区块 2：多仓库状态与变更（分支 PR 联动在 PR 4） [PR 3]
│   │   │   ├── types.ts                       # [PR 3 / PR 4 增量]
│   │   │   ├── repo-discovery.ts              # 优先 orca worktree show，回退探测 .orca-task-folder.json
│   │   │   ├── git-inspector.ts               # 只读 status / rev-list / merge-base diff（禁写锁与联网）
│   │   │   ├── collector.ts                   # 附加仓收起懒采集 + PR 4 消费分支 PR 缓存
│   │   │   └── view.ts                        # 两行布局、附加仓折叠 LRU 与 Panel 同步点击打开 PR
│   │   │
│   │   ├── issues-and-prs/                    # 区块 3：关联 Issue（上）与 PR（下） [PR 4]
│   │   │   ├── types.ts
│   │   │   ├── reference-reader.ts            # orca reference list --worktree <selector> --json
│   │   │   ├── read-state.ts                  # storage 持久化已读评论数（仅 opened===true 后更新）
│   │   │   ├── collector.ts                   # 合并原生关联与 GitHub 缓存，离线优雅回退
│   │   │   └── view.ts                        # 折叠列表、未读红点与 Panel 同步点击外链
│   │   │
│   │   ├── tasks-and-threads/                 # 区块 4：当前任务、同工作区对话与家族树 [PR 2 + PR 5]
│   │   │   ├── types.ts                       # [PR 2 / PR 5]
│   │   │   ├── side-chats-collector.ts        # 官方 agents.list（PR 2 同工作区对话 / PR 5 补严格平级）
│   │   │   ├── session-db.ts                  # 基于 sqlite-readonly.ts 读 journal_chat_state 与表探针 [PR 5]
│   │   │   ├── current-task-collector.ts      # epoch+context_boundary 索引查 tool-call 与 status 计划帧 [PR 5]
│   │   │   ├── thread-tree-collector.ts       # 主键查祖先链 + 有界分叉缓存 + 子代理索引表（方案 A） [PR 5]
│   │   │   ├── collector.ts                   # 汇总三路独立容错子采集器 [PR 2 / PR 5]
│   │   │   └── view.ts                        # 上组 + 分隔符 + 下组折叠树渲染 [PR 2 / PR 5]
│   │   │
│   │   ├── quota/                             # 区块 5：本机活跃账户 Provider 额度与重置 [PR 2]
│   │   │   ├── types.ts
│   │   │   ├── rate-limits-parser.ts          # 通用解析 14 家 Provider、周期倒计时与重置券
│   │   │   ├── collector.ts                   # 90–120 s 后台异步缓存、闲置退避与无单 thread 回退
│   │   │   └── view.ts                        # 复用 meter-bar.ts、竖线倒计时与剩余/已用即时切换
│   │   │
│   │   ├── machine/                           # 区块 6：本机 CPU / 内存 / 磁盘指标 [PR 3]
│   │   │   ├── types.ts
│   │   │   ├── local-vitals.ts                # os.cpus() + vm_stat / /proc/meminfo + df -k
│   │   │   ├── collector.ts                   # 面板存活态采样 + 远程工作区诚实降级
│   │   │   └── view.ts                        # 复用 meter-bar.ts 与高负载阈值着色
│   │   │
│   │   └── status-bar/                        # 区块 7：底部状态栏常驻摘要 [PR 2]
│   │       ├── types.ts
│   │       └── collector.ts                   # permission 工作区基线 + 事件增量 + 复用区块 5 摘要
│   │
│   ├── worker/                                # 单后台进程入口（export default function activate）
│   │   └── index.ts                           # [PR 1 含自检占位区块 / PR 2–5 注册真实区块]
│   │
│   └── panel/                                 # 薄面板容器（原生 .ts + HTML，无框架） [PR 1]
│       ├── index.ts                           # ui.presence 存活探针、DOM Error Boundary 与分区块挂载
│       ├── styles.css                         # 仅用 Orca 主题 CSS 变量
│       └── components/
│           └── meter-bar.ts                   # 区块 5 与区块 6 共用的轻量横条组件 [PR 1]
│
├── tests/                                     # 按 core / panel / blocks 分层的单元测试与故障注入测试
│   ├── core/
│   │   ├── context-bus.test.ts                # 未索引 fail-closed、删除竞态、代次守卫与宿主标签解码 [PR 1]
│   │   ├── fault-isolator.test.ts             # 抛错/超时/熔断/体积上限/跨代次丢弃测试 [PR 1]
│   │   ├── scheduler.test.ts                  # ui.presence 续租休眠、>120s 持续可见与闲置退避测试 [PR 1]
│   │   ├── orca-cli.test.ts                   # 并发池、PATH 回退、禁 Git 写锁参数测试 [PR 1]
│   │   ├── sqlite-readonly.test.ts            # db+wal 双指纹、动态探测、预算限制与 Profile 解析 [PR 1]
│   │   ├── ipc-integration.test.ts            # Worker ↔ Panel 端到端 IPC 与续租集成测试 [PR 1]
│   │   └── github-cache.test.ts               # 批量 GraphQL 拼装、TTL 与离线退避测试 [PR 4]
│   ├── panel/
│   │   └── error-boundary.test.ts             # 单区块渲染崩溃隔离与局部重试测试 [PR 1]
│   └── blocks/
│       ├── context.test.ts                    # [PR 2]
│       ├── side-chats.test.ts                 # [PR 2]
│       ├── quota.test.ts                      # [PR 2]
│       ├── status-bar.test.ts                 # [PR 2]
│       ├── workspace-repos.test.ts            # [PR 3 / PR 4]
│       ├── machine.test.ts                    # [PR 3]
│       ├── issues-and-prs.test.ts             # [PR 4]
│       ├── session-db.test.ts                 # [PR 5]
│       ├── current-task.test.ts               # [PR 5]
│       ├── thread-tree.test.ts                # [PR 5]
│       └── tasks-and-threads-view.test.ts     # [PR 5]
│
└── docs/                                      # 文档底座（已全部落盘）
    ├── ADR/
    ├── designs/
    │   ├── summary-card.md
    │   └── blocks/
    ├── guides/
    ├── plans/
    └── references/
```

## 7 区块数据源、性能预算与归属总表

基于 Orca v1.4.324 安装包 CLI、插件协议与本机实测（区分样本实测值与正式验收上限）：

| 区块 | 核心数据源 | 样本实测 / 验收上限 | 分类 | 关键约束与避坑 | 归属批次 |
| --- | --- | --- | --- | --- | --- |
| 1. Context | 底座 `context-bus.ts` + 只读 `profile-state.db` | 事件 < 1 ms；DB 1–2 ms / 上限 10 ms | 仅呈现 + 补充开发 | 仅作展示消费者；校验 `.db`+`-wal` 双指纹 | 批次 2 |
| 2. Workspace Repos | `orca worktree show` + 只读 `git`（`merge-base`） | 单仓 ~21 ms / 上限 40 ms | 仅呈现 + 补充开发 | 禁 Git 写锁与隐式联网；附加仓收起懒采集 | 批次 3（PR 联动在批次 4） |
| 3. Issues & PRs | `orca reference list --worktree` + 批量 `gh` GraphQL | CLI 30–60 ms；`gh` ~1.1 s | 功能 + 呈现（补充开发） | 参数固定 `--worktree`；Panel 同步手势开外链 | 批次 4 |
| 4. Tasks & Threads | `agents.list` + 索引只读 `agent-session-domain.db` | 事件 < 1 ms；索引查 ~2 ms / 上限 10 ms | 仅呈现 + 补充开发 | 走 `epoch`+`context_boundary`；补 `status` 计划帧；禁全表扫 | 批次 2（对话）+ 批次 5（任务/家族树） |
| 5. Quota | `orca account list --json` 的 `rateLimits` | 单次全量 ~4.7 s（后台缓存，切换 0 ms） | 仅呈现（直接调用） | 90–120 s 异步缓存 + 闲置退避；诚实标明当前活跃账户 | 批次 2 |
| 6. Machine | Node `os` + macOS `vm_stat` / `df -k` | 本机 < 10 ms / 上限 25 ms | 功能 + 呈现（必须自研） | 第一版仅本机采集、远程降级；随 `ui.presence` 休眠 | 批次 3 |
| 7. Status Bar | `permission` 工作区基线 + 事件防抖重读 + 复用区块 5 摘要 | < 1 ms（零额外轮询） | 仅呈现（直接调用） | 按 `workspaceId` 维护计数表并处理 `statusTruncated`/50 上限降级；点击切换右侧栏 | 批次 2 |

## 已确认取舍与第一版范围（2026-12-28 全部定稿）

1. **版本与兼容标签**：发布采用日期标签（`YYYY-MM-DD` / `-v2`）加清单 SemVer 映射 `YYYY.<M><DD>.<当日序号>`（`M` 不补零、`DD` 固定两位补零，如 `2026.105.1`、`2026.1005.1`），并同步为同一提交附加 `vYYYY.<M><DD>.<当日序号>` 兼容标签供 Orca Git 安装器自动更新。
2. **各区块第一版默认口径**：
   - 区块 1：远程工作区按整工作区视图降级。
   - 区块 2：游离 HEAD 用 `HEAD@<短SHA>`，第二行仅非默认分支且展开仓库复用批次 4 缓存显示分支 PR。
   - 区块 3：关联事项按当前 thread 优先、同工作区折叠，含仅提及 PR，Issue 同时显示总评论数与未读新评论提醒。
   - 区块 4：家族树先覆盖 `forkedFrom` 与会话内子代理，点击节点保持纯只读不申请写权限。
   - 区块 5：额度默认处于「剩余」模式并透传 Orca 原生 14 家 Provider。
   - 区块 6：第一版仅本机采集、远程降级。
   - 区块 7：底栏采用「最紧张额度 + 等待回复数」。

## 分批 PR 路线图与细节 Plan 索引

| 批次 / PR | 目标与定位 | 包含内容 | 细节实施 Plan |
| --- | --- | --- | --- |
| 批次 1 / PR 1 | 模块化积木底座与零构建框架 | `orca-plugin.json`、权威上下文与只读总线、故障隔离壳、`ui.presence` 休眠、`sqlite-readonly.ts`、`meter-bar.ts`、薄面板容器 | [批次 1：底座与模块化框架（已完成）](_archive/2026-12-28-batch-1-foundation.md) |
| 批次 2 / PR 2 | 最快可用的纯原生呈现版 | 区块 1（Context）、区块 5（Quota 异步缓存与闲置退避）、区块 7（Status Bar）、区块 4 的同工作区对话 `Side chats` | [批次 2：原生快速落地区块（已完成）](_archive/2026-12-28-batch-2-native-blocks.md) |
| 批次 3 / PR 3 | 本机低耗时补充开发区块 | 区块 2（Workspace Repos 本地只读 Git 状态）、区块 6（Machine 本机资源指标） | [批次 3：多仓库与本机资源（已完成）](_archive/2026-12-28-batch-3-repos-and-machine.md) |
| 批次 4 / PR 4 | 外部网络接口与缓存复用区块 | 区块 3（Issues & PRs 批量 GraphQL + 新评论记录 + Panel 同步开外链）、区块 2 分支 PR 联动 | [批次 4：关联事项与分支 PR（已完成）](_archive/2026-12-28-batch-4-issues-and-prs.md) |
| 批次 5 / PR 5 | 私有库索引解析与全量验收 | 区块 4 的 `Current Task`（含 `status` 计划帧）与 `Thread Tree`（方案 A）、严格平级过滤与 7 区块整体验收 | [批次 5：当前任务与线程家族树](2026-12-28-batch-5-tasks-and-lineage.md) |

## 执行批次

5 个 PR 按 `Stage 1 → Stage 2 → Stage 3 → Stage 4 → Stage 5` 顺序合入；开发前置依赖图如下（各 Stage 内部可并行模块详见对应批次 Plan）：

```text
Stage 1 (底座、总线、sqlite-readonly、meter-bar)
   └──► Stage 2 (区块 1、4上组对话、5、7)
           ├──► Stage 3 (区块 2、6) ──► Stage 4 (区块 3 + 区块 2 分支 PR) ──┐
           └──► Stage 5 批 5.1–5.2 采集器开发 ─────────────────────────────┴──► Stage 5 批 5.3 全量 7 区块验收与发布
```

1. **Stage 1（串行前置，已完成）**：执行 [批次 1：底座与模块化框架](_archive/2026-12-28-batch-1-foundation.md)，通过 `orca plugin validate`、`orca plugin test` 与故障注入测试后合入 PR 1。
2. **Stage 2（依赖 Stage 1，已完成）**：执行 [批次 2：原生快速落地区块](_archive/2026-12-28-batch-2-native-blocks.md)（内部 4 块并行），实机验证后合入 PR 2。
3. **Stage 3（依赖 Stage 1 与 Stage 2 作用域契约，已完成）**：执行 [批次 3：多仓库与本机资源](_archive/2026-12-28-batch-3-repos-and-machine.md)（区块 2 与区块 6 并行），实机验证本地耗时达标后合入 PR 3。
4. **Stage 4（依赖 Stage 2 与 Stage 3，已完成）**：确认批次 4 待决项后执行 [批次 4：关联事项与分支 PR](_archive/2026-12-28-batch-4-issues-and-prs.md)（批 4.2 双路并行），合入 PR 4。
5. **Stage 5（批 5.1–5.2 依赖 Stage 2；批 5.3 全量验收与发布依赖 Stage 2、3、4 全部合入）**：执行 [批次 5：当前任务与线程家族树](2026-12-28-batch-5-tasks-and-lineage.md)，完成 7 区块全量故障演练、发布树入口核验与文档归档，合入 PR 5。
