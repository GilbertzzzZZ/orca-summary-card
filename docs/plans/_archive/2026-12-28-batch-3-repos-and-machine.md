---
status: completed
---

# 批次 3 实施 Plan：多仓库与本机资源区块（PR 3）

Design: ../../designs/blocks/workspace-repos.md, ../../designs/blocks/machine.md

## 已确认默认口径（2026-12-28）

- 游离 HEAD 缩写采用 `HEAD@<短SHA>`。

## 目标与范围

在批次 1（底座、共享子进程池、`meter-bar.ts`）与批次 2（权威作用域契约）就绪后，落地两个纯本机执行、单次耗时极低的实用区块，完全不引入外部网络依赖：

- **区块 2（Workspace Repos 基础版）**：优先读取 `orca worktree show --worktree <selector> --json` 发现主仓库与附加仓库（缺失时回退探测 `.orca-task-folder.json` 含父目录校验），主仓库常驻展开、附加仓库收起态懒采集并持久化折叠状态（单 key 有界 LRU 上限 50）；每仓两行展示名称、实时分支（含游离 HEAD 缩写）、相对远端主分支提交差 `↑N ↓M` 与相对 `merge-base` 的代码变更行数 `+N -M`。
- **区块 6（Machine 本机版）**：复用 `src/panel/components/meter-bar.ts`，展示本机 `CPU`、`Memory`、`Disk` 三项指标与高负载告警色；处于远程工作区时诚实提示未启用远程采集。

## Global Constraints

- **常驻进程与短时子进程**：复用单常驻 worker；本机只读 `git`、`orca worktree show`、`vm_stat`、`df` 全部接入底座 `orca-cli.ts` 共享并发池（全局总并发上限 3，避免两区块叠加超限）。
- **严格只读与禁联网**：所有 Git 命令必须通过底座封装注入 `GIT_OPTIONAL_LOCKS=0`、`GIT_NO_LAZY_FETCH=1` 与禁网络传输配置，且仅在底座 `context-bus.ts` 确认属于本机路径后才执行。
- **用户数**：个人桌面端单用户。
- **调用频率与休眠**：随 `workspace.changed` 触发，面板存活态（`ui.presence`）每 5–10 秒采样，面板关闭即刻停表；附加仓收起时跳过附加仓 Git 计算。
- **性能验收预算**：单仓库本地 Git 实测 ~21 ms、验收上限 < 40 ms；本机资源采样实测 < 10 ms、验收上限 < 25 ms。
- **失败代价**：单仓 Git 失败只降级该仓显示，单条系统命令失败只将该指标置为 `N/A`；严禁执行 `git fetch` 或任何索引刷新写操作。

## 交付文件与模块边界

- **区块 2（`src/blocks/workspace-repos/`）**：
  - `types.ts`：仓库两行数据结构与预留的 `branchPr` 可选字段（供批次 4 挂载）。
  - `repo-discovery.ts`：优先调用 `orca worktree show --worktree <selector> --json` 读取 `taskFolderRoot` / `taskFolderMembers`（仅过滤 `kind === 'git'`，不把成员创建基线 `baseRef` 直接当作远端默认分支）；缺失时回退探测 `workspacePath/.orca-task-folder.json` 及 `dirname(workspacePath)/.orca-task-folder.json`（校验 `checkoutPath` 归属）与 `.git`。
  - `git-inspector.ts`：经底座只读 Git 封装执行 `git status --porcelain=v2 --branch`、优先解析本地已有远端默认分支引用（`origin/HEAD` → `origin/main` → `origin/master`，仅确认与远端默认分支一致时参考 `baseRef`，无法确认时降级提示）、`git rev-list --left-right --count <base>...HEAD`、`git merge-base <base> HEAD` 与 `git diff --numstat <mergeBase>`（无独立分支或无基线时回退工作区未提交 diff，单命令 2 s 超时）。
  - `collector.ts`：消费底座 `ActiveScope`，确认本机路径后执行采集，附加仓收起态跳过 Git 计算，单仓失败隔离。
  - `view.ts`：两行紧凑渲染、`Additional Repos (N)` 折叠交互与单 key 有界 LRU 持久化、游离 HEAD 缩写与悬停详情。
- **区块 6（`src/blocks/machine/`）**：
  - `types.ts`、`local-vitals.ts`（Node `os.cpus()` 差值算 CPU + macOS `vm_stat` / Linux `/proc/meminfo` 算内存 + `df -k <工作区目录>` 算磁盘）、`collector.ts`（消费底座 `isRemote` / `workspacePath`，本机采样 + 远程工作区诚实降级）、`view.ts`（复用 `src/panel/components/meter-bar.ts` 与阈值着色）。
- **测试（`tests/blocks/`）**：
  - `tests/blocks/workspace-repos.test.ts`：用临时合成 Git 仓库测试正常分支、领先/落后远端主分支（含远端主分支前进后 `merge-base` 不把他人提交算入 `+N -M`）、游离 HEAD、脏工作区、附加仓折叠懒采集、无远端空仓降级、父目录 `.orca-task-folder.json` 识别与禁写锁参数透传。
  - `tests/blocks/machine.test.ts`：测试 `vm_stat` / `df -k` 解析、单项命令失败降级与远程工作区降级。

## 执行批次

区块 2 与区块 6 无共享改动文件，直接 2 路并行开发后接入组装：

1. **批 3.1（2 路并行，两个独立区块）**：
   - 子任务 A（区块 2 Workspace Repos）：`src/blocks/workspace-repos/*`、`tests/blocks/workspace-repos.test.ts`。
   - 子任务 B（区块 6 Machine）：`src/blocks/machine/*`、`tests/blocks/machine.test.ts`。
   - 批后主代理验证：全量单元测试通过，实测单仓 Git 采集耗时 < 40 ms、本机资源采样耗时 < 25 ms，确认两区块共用底座并发池不超 3。
2. **批 3.2（串行，接入底座与实机验证）**：
   - 文件边界：`src/worker/index.ts`、`src/panel/index.ts`。
   - 批后主代理验证：在多仓库工作区实机验证主仓展开、附加仓收起/展开持久化、`↑N ↓M` 与 `merge-base` 变更行数准确，以及面板关闭后后台采集彻底停表。
