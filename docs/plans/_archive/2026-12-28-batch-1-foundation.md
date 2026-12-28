---
status: completed
---

# 批次 1 实施 Plan：底座与模块化积木框架（PR 1）

Design: ../../designs/summary-card.md

## 目标与范围

搭建 `summary-card` 插件的零构建原生 TypeScript 工程框架与模块化积木底座，确保后续 7 个区块解耦插拔，并从第一天起具备权威上下文广播、跨代次防串数据、单区块超时/熔断/体积隔离、基于 `AbortSignal` 与租约的面板休眠以及共享只读 SQLite 基础设施。本批内置一个自检占位区块用于端到端联调与故障注入验证。

## Global Constraints

- **常驻进程与子进程**：1 个常驻 `trusted-worker` Node 进程 + 1 个按需生命周期（`whenHidden: "close"`）的原生 `.ts` HTML 沙箱面板；短时子进程统一归入底座全局并发池（上限 3）。
- **用户数**：个人桌面端单用户。
- **休眠机制**：放弃不可靠的 `document.visibilityState` / `beforeunload`，采用 `ui.presence` 续租长轮询协议——Panel 打开后发起 15–20 s 正常返回并立即续发的长轮询（低于 Orca 默认 30 s / 最长 120 s 请求超时上限），Worker 按调用者 ID 与租约代次维护 25 s 兜底 TTL，避免旧请求超时取消误删新租约；面板关闭瞬间 Orca 触发 `AbortSignal`，Worker 立即回收租约并进入休眠。
- **失败代价**：任一注册区块抛错、超时、超体积（> 32 KiB）或返回不可序列化数据时，底座必须拦截并输出该区块独立的 `error` / `degraded` 状态，绝不抛出未捕获异常或拖垮 `snapshot.getAll` 与其他区块。

## 交付文件与模块边界

- **插件清单与开发配置**：
  - `orca-plugin.json`：完整最小合法 v2 清单——`manifestVersion: 2`、`execution: "trusted-worker"`、`pluginApi: 1`、`engines.orca: ">=1.4.302"`、`id: "summary-card"`、`name: "Summary Card"`、SemVer 日期映射版本、`main: "src/worker/index.ts"`；`capabilities` 使用对象数组（`workspace:read`、`agent:read`、`storage:own`，不申请未使用的 `settings:own`）；显式声明 `contributes.events`（`workspace.changed`、`workspace.removed`、`agent.status.changed`）、`contributes.panels`（`entry: "src/panel/index.ts"`、`ui: "html"`、`whenHidden: "close"`）、`contributes.commands`（声明式 `{ "id": "summary-card.toggleSidebar", "title": "Toggle Summary Card Sidebar", "action": "sidebar.right.toggle" }`）与 `contributes.statusBarItems`（绑定该命令）。
  - `package.json`、`tsconfig.json`：仅放开发期校验脚本（`orca plugin types .`、`tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json` 与 Node 单测），零运行时构建依赖，确保 Git 安装即用。
- **底座核心（`src/core/`）**：
  - `src/core/block-contract.ts`：定义 `BlockId`（7 个区块枚举）、`ActiveScope`（`workspaceId`、`workspacePath`、`hostId`、`isRemote`、`sessionId`、`agent`、`scopeKey`、`generation`）、`BlockSnapshot<T>`（携带 `scopeKey`、`generation`、`version`、`status`、`updatedAt`、`errorMessage`）、`SharedReadBus` 跨区块只读订阅契约（提前冻结 `context` 与 `quotaSummary` 只读接口供批次 2 并行使用）、`BlockCollector` 与 `BlockView` 接口。
  - `src/core/context-bus.ts`：订阅 `workspace.readContext`、`workspace.changed` 与 `workspace.list`，维护并广播权威 `ActiveScope`（切换工作区/会话时递增 `generation`），为所有区块提供统一宿主/工作区/作用域判定。
  - `src/core/fault-isolator.ts`：按 `(blockId, scopeKey)` 单飞行去重、丢弃旧 `generation` 逆序返回、可配置超时（默认 3 s，可按区块覆写）、连续失败退避熔断、JSON 序列化校验与单区块体积上限（≤ 32 KiB，远低于 Orca 256 KiB 推送与 1 MiB 请求限制），支持单区块手动 `retry(blockId)`。
  - `src/core/scheduler.ts`：维护 `ui.presence` 活跃面板租约表（按面板调用者 ID + 租约代次记录，每次 15–20 s 长轮询正常返回续租，25 s TTL 兜底，仅当取消事件匹配当前代次且无活跃续租时才递减活跃面板数），归零即休眠依赖可见态的轮询，同时支持常驻区块（如 Quota）的 5–10 分钟无事件闲置退避。
  - `src/core/ipc.ts`：基于 `orca.panels.handle` / `orca.plugin.request` / `orca.panels.post` / `orca.plugin.on` 封装类型安全协议——`ui.presence`（15–20 s 续租长轮询探针，携带调用者 ID 与租约代次）、`snapshot.getAll`（纯内存读取已校验缓存，绝不等待慢采集）、`block.refresh`（单区块手动重试）以及分区块增量推送事件；明确规定外部链接打开一律在 Panel 点击同步链路内直调 `window.orca.shell.openExternal`，不走 Worker IPC。
  - `src/core/orca-cli.ts`：统一安全只读子进程池（`execFile` 无 shell 拼接、全局并发上限 3、超时与输出上限、取消信号）；调用 `orca` 优先 `process.env.ORCA_CLI_COMMAND || 'orca'`；调用 `gh` / `git` 在 `ENOENT` 时回退探测 `/opt/homebrew/bin` 与 `/usr/local/bin`；提供只读 Git 环境变量辅助器（强制注入 `GIT_OPTIONAL_LOCKS=0`、`GIT_NO_LAZY_FETCH=1` 与禁网络传输参数）。
  - `src/core/sqlite-readonly.ts`：共享轻量只读 SQLite 封装——动态 `import('node:sqlite')`（缺失时返回不可用原因，绝不静态导入拖垮插件启动）、同时拼接主库与 WAL 双指纹（`${stamp(db)}|${stamp(db + '-wal')}`）加兜底强制复查间隔、遵循 `ORCA_USER_DATA_PATH` + `orca-profile-index.json` 定位活跃 Profile 目录、强制 `readOnly: true` 与短锁等待 `timeout: 250`，并对单次同步查询强制施加行数（默认 ≤ 200 行）与载荷字节（默认 ≤ 512 KiB）预算以防阻塞共享 Worker 事件循环。
- **入口组装与共享面板组件（`src/worker/` 与 `src/panel/`）**：
  - `src/worker/index.ts`：按 Orca 规范 `export default function activate(orca)`，组装底座与自检占位区块（`health-probe` 仅开发自测或空态时占位，后续批次切换为真实 7 区块）。
  - `src/panel/index.ts`、`src/panel/styles.css`、`src/panel/components/meter-bar.ts`：薄面板容器（原生 `.ts` 入口通过注入 `<link rel="stylesheet" href="./styles.css">` 加载样式，避免浏览器原生 ESM 报错），启动即建立 15–20 s 续租循环 `ui.presence` 探针与初始 `snapshot.getAll` 加载，订阅分区块增量推送，每区块包裹独立 DOM Error Boundary，提供区块 5 与区块 6 共用的轻量横条组件 `meter-bar.ts`（含倒计时竖线 `|` 与告警色调）。
- **自动化测试（`tests/core/` 与 `tests/panel/`）**：
  - `tests/core/fault-isolator.test.ts`：覆盖同步抛错、异步 reject、超时、A→B→A 逆序代次丢弃、不可序列化值与 > 32 KiB 超大快照隔离。
  - `tests/core/scheduler.test.ts`：覆盖 `ui.presence` 15–20 s 续租持续可见超过 120 s 不误休眠、旧租约取消不误删新租约、快速关闭重开、面板关闭中断立即休眠与闲置退避。
  - `tests/core/orca-cli.test.ts`：覆盖全局并发池上限 3、macOS `PATH` 回退探测与 Git 禁写锁/禁联网参数注入。
  - `tests/core/sqlite-readonly.test.ts`：覆盖 WAL 模式仅改 `-wal` 时双指纹命中、行/字节预算截断保护、动态驱动缺失软降级与活跃 Profile 路径解析。
  - `tests/panel/error-boundary.test.ts`：覆盖单区块渲染崩溃原地降级且其余区块照常更新。

## 执行批次

本批次拆分为 1 个串行契约脚手架批 + 1 个 4 路并行底座实现批 + 1 个串行组装验证批：

1. **批 1.1（串行，清单、零构建配置与全部核心契约）**：
   - 文件边界：`orca-plugin.json`、`package.json`、`tsconfig.json`、`src/core/block-contract.ts`、`src/core/context-bus.ts`、`src/core/ipc.ts`。
   - 批后主代理验证：`tsc --noEmit` 通过与 `orca-plugin.json` 结构/字段静态核对通过（完整 `orca plugin validate . --json` 须检查 `main` 与 `entry` 入口文件真实存在，统一在批 1.3 入口齐备后执行），跨区块只读总线、代次与 `ui.presence` 续租契约冻结完成。
2. **批 1.2（4 路并行，底座实现）**：
   - 子任务 A（故障隔离与休眠调度）：`src/core/fault-isolator.ts`、`src/core/scheduler.ts`、`tests/core/fault-isolator.test.ts`、`tests/core/scheduler.test.ts`。
   - 子任务 B（安全子进程池）：`src/core/orca-cli.ts`、`tests/core/orca-cli.test.ts`。
   - 子任务 C（共享只读 SQLite 工具）：`src/core/sqlite-readonly.ts`、`tests/core/sqlite-readonly.test.ts`。
   - 子任务 D（薄面板容器、错误边界与共用横条）：`src/panel/index.ts`、`src/panel/styles.css`、`src/panel/components/meter-bar.ts`、`tests/panel/error-boundary.test.ts`。
   - 批后主代理验证：全量单元测试通过，确认四路文件零重叠。
3. **批 1.3（串行，端到端组装、联调与实机冒烟）**：
   - 文件边界：`src/worker/index.ts`、`tests/core/ipc-integration.test.ts`。
   - 批后主代理验证：运行 `tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json` 与全量单测；确认发布提交树含清单引用的全部 `.ts` 入口；在本机 Orca 桌面端加载验证面板挂载、隐藏关闭触发 Worker 休眠及状态栏切换右侧栏正常且无控制台报错。
