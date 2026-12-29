---
status: completed
---

# Summary Card v2026.1229.6 Implementation Plan

Design: [Summary Card 整体设计](../../designs/summary-card.md), [UI 呈现与整体交互设计](../../designs/ui-and-interaction.md), [Host](../../designs/blocks/machine.md), [Tasks & Threads](../../designs/blocks/tasks-and-threads.md), [Context](../../designs/blocks/context.md), [Workspace Repos](../../designs/blocks/workspace-repos.md), [Status Bar](../../designs/blocks/status-bar.md)

**Goal:** Ship `v2026.1229.6` with marketplace `cover` & `screenshots`, cross-machine Host full tier via zero-SSH `SC_HOST1` log beacons, Orca-native Thread Tree status language & animations with sub-50 ms local event updates, authoritative mid-thread provider/title sync for `AI Provider` & `Chat`, and empirically tuned multi-block polling frequencies.

**Architecture:** Extend `src/core/` with scope-aware `remotePollIntervalMs` scheduling (preserving `keepAliveWhenPanelClosed` background ticks and firing an immediate tick on idle-interval step-down), `SubprocessPool` priority queueing plumbed end-to-end through `orca-cli.ts`, strict prefix-safe `ContextBus.matchesActiveWorkspace(...)`, and `FaultIsolator.patchLatestSnapshot()` + `hasInFlight()` for race-free 0 ms optimistic UI pushes. Build cross-machine Host full tier on Orca's native pairing channel by running lightweight local sampling continuously (even while viewing a remote workspace or with panel closed, reusing `lastLocalDiskTargetPath` to protect 28-day disk history), emitting a strictly allowlisted ≤ 512-byte UTF-8 `SC_HOST1` log beacon, and reading it back via `orca plugin logs --environment <envId> --json` within a unified 5 s timeout budget (with automatic Basic-tier `diagnostics memory` fallback and `scopeKey`/`generation`-validated remote trend history). Align Thread Tree markers, animations, `failed` outcomes, and alias-linked unread-done lifecycle directly to Orca's native `AgentStateDot` / `AgentWorkingSpinner` / `StatusIndicator` components.

**Tech Stack:** Zero-build native TypeScript (`orca` Plugin API v2, `execution: "trusted-worker"`, HTML sandbox panel), Node built-ins (`node:test`, `node:assert`, `node:os`, `node:fs`), `tsc --noEmit`, `orca plugin validate` / `orca plugin test` / `orca plugin release-entry`.

## Global Constraints

- **Scale constraints:** 1 single worker process + 1 HTML panel per Orca desktop; single user across 1–4 paired desktop/server hosts; polling cadences = `Host` 5 s local/remote active (60 s local idle, 0 remote CLI calls when panel closed), `Tasks & Threads` 5 s local fallback + <50 ms event push / 3 s remote, `Workspace Repos` 8 s local / 12 s remote, `Context` 5 s fallback + 75 ms `fs.watch`, `Issues & PRs` 30 s, `AI Provider` 105 s / 5 m idle, `Status Bar` 100 ms event debounce; failure cost = isolated per-block degradation without affecting other blocks or Orca host stability.
- **Zero-build & zero runtime deps:** All runtime files under `src/` are pure TypeScript with `.ts` extensions, zero third-party runtime packages, no build step, no symlinks inside the plugin folder.
- **Strict privacy & public boundary:** `SC_HOST1` log beacons are strictly capped at `<= 512` UTF-8 bytes (well under Orca's 8,192-char log limit), serialize ONLY numeric metrics (`v`, `ts`, `iv` strictly in `{5000, 60000}`, `cpu`, `gpu`, `mem`, `disk`, `load`, core counts) plus a canonical hardware-family chip brand allowlist (exact known silicon patterns only: Apple M-series, Intel Core/Xeon, AMD Ryzen/EPYC/Threadripper, Apple Silicon, ARM64, x86_64; unknown brands omitted — guaranteeing zero paths, hostnames, or usernames can ever pass) and `arch` enum (`arm64` / `x64` / `ia32` / `arm` / `other`); `summary`/`detail` are reconstructed deterministically on parse from sanitized brand + core counts. NEVER write hostnames, usernames, filesystem paths, chat titles, diffs, or account handles into logs or repo files.
- **Manifest & marketplace compliance:** `orca-plugin.json` version `2026.1229.6`, `cover` ≥ 800×500 (≤ 1024 KB, alt ≤ 160 chars), `screenshots` ≥ 1280×800 (≤ 1536 KB each, ≤ 6 items, total images ≤ 8 MB, alt ≤ 160 chars, caption ≤ 120 chars); must pass `orca plugin validate . --json` and `orca plugin release-entry . --json`.
- **Single-process discipline:** Global `SubprocessPool` keeps `maxConcurrency = 3`; priority queueing reorders pending tasks without increasing process fan-out.

## Review Focus

1. **Bidirectional local beacon continuity, idle step-down & multi-volume disk protection:** Viewing a remote workspace (panel open OR closed) must keep emitting local `SC_HOST1` beacons and recording local `historyStore` using `lastLocalDiskTargetPath` (and on cold-start direct remote entry when `lastLocalDiskTargetPath` is null and `homedir()` volume differs from restored `historyStore.getDiskVolumeKey()`, omit `disk` & `diskVolumeKey` from `historyStore.record` so 28-day disk history is never wiped); transitioning from 5 s to 60 s idle must guarantee emitting an `iv: 60000` sample immediately (bypassing 5 s `cacheFresh` on `iv` change and scheduling a follow-up collect if an earlier active collect was in flight) so the remote viewer never sees a false staleness gap at 25 s; waking the panel on a remote scope must always run an immediate remote fetch rather than skipping on a closed-panel placeholder's `sampledAt`. (Pinned in Task 1 & Task 2 tests.)
2. **Remote history isolation & clock-skew handling:** Switching between two remote environments (even with identical `hostLabel` and `diskVolumeKey: null`) or downgrading Full → Basic must never display stale history from another host; `PanelShell` and `MachineView` must validate both `scopeKey` and `generation` on `host.getHistory` responses, and `RemoteHostHistoryRegistry.query` must use `Math.max(nowMs, latestSampleTs)` so slightly fast remote clocks never drop the latest `10m` point. (Pinned in Task 2 & Task 5 tests.)
3. **Alias-linked unread-done lifecycle & race-free reconciliation:** `agent.status.changed` carries provider native `sessionId` while `ContextBus` carries Orca internal `orcaSessionId`; `LiveStateTracker` must link `{ orcaSessionId, nativeSessionId, terminalId, paneKey }` aliases so focused threads never flash green, tab switches/focus clicks clear unread immediately, `mainAgent.outcome === 'failure'` maps to `'failed'` (never green), stale in-flight polls (`pollStartedAt < lastEventAt`) cannot overwrite newer events, and an event arriving mid-poll triggers one trailing reconcile. (Pinned in Task 1, Task 3 & Task 5 tests.)
4. **Prefix-safe, local-only workspace matching:** `ContextBus.matchesActiveWorkspace` must return `false` on empty candidates or null active workspace, restrict `::path` matching strictly to `hostConfirmedLocal && workspacePath` with normalized path separators and Windows drive-letter case, and reject sibling prefix paths (`/repo` vs `/repo-2`). (Pinned in Task 1 tests.)
5. **Multi-copy newest beacon selection, malformed/hostile payload rejection & 5 s total remote budget:** When multiple `.summary-card` copies run on a remote host, reader must inspect up to 2 running copies and select the freshest valid beacon within a shared 5 s budget (1.2 s discovery cap, reserving ≥ 1.5 s for Basic fallback), parse Orca's real `result.lines` object schema (`{ ts?, level?, line }`), reject malformed/oversized/hostile chip strings, and deduplicate overlapping 200-line log reads monotonically (`sampledAt <= maxRecordedTs` skipped). (Pinned in Task 2 tests.)

---

## 执行批次

- **Batch 1（串行 — 主代理底座契约与调度升级）**：执行 **Task 1**（`src/core/{block-contract,scheduler,orca-cli,context-bus,fault-isolator}.ts` 及对应 `tests/core/*.test.ts`）。先定稿共享类型、调度唤醒/闲置换频首发、CLI 优先级透传、双 ID 工作区匹配与在途快照补丁契约，确保 Batch 2 三路并行零阻塞。批后主代理运行 `npm run typecheck` + core 单元测试并做本地阶段提交。
- **Batch 2（3 路并行 — 严格无重叠文件边界）**：同时派发 3 个独立执行 worker 并行实施，各自不得触碰其他任务文件、不得执行 git commit：
  - **Worker 2A（Task 2 — Host 跨机日志信标完整档、5 s / 60 s 三频采样与远端历史隔离）**：负责 `src/blocks/machine/{beacon,types,history-store,collector,view}.ts`、`src/panel/index.ts`（仅 `host.getHistory` 的 `scopeKey`/`generation` 校验）及 `tests/blocks/machine*.test.ts`、`tests/panel/trend-chart.test.ts`。
  - **Worker 2B（Task 3 — Orca 原生状态语言、动效、别名组未读已读追踪与 5 s / 3 s 刷新）**：负责 `src/blocks/tasks-and-threads/{types,live-state-tracker,collector,side-chats-collector,session-db,thread-tree-collector,view}.ts`、`src/panel/styles.css` 及 `tests/blocks/{live-state-tracker,tasks-and-threads-view,thread-tree,side-chats}.test.ts`、`tests/panel/icons-and-shell.test.ts`。
  - **Worker 2C（Task 4 — 其余区块分频调优、线程内切换服务商同步修复与市场封面清单 `2026.1229.6`）**：负责 `src/blocks/context/{profile-state-reader,context-usage-reader,collector}.ts`、`src/blocks/{workspace-repos,status-bar}/collector.ts`、`orca-plugin.json` 及 `tests/blocks/{context,workspace-repos,status-bar}.test.ts`。
  - 批后由主代理逐项核验改动与边界，运行 `npm run typecheck`、`npm run validate`、`npm run test`，按逻辑单元分别做本地阶段提交。
- **Batch 3（串行 — 主代理 Worker 集成接线、集成测试、全量实机验收与计划归档）**：执行 **Task 5**（`src/worker/index.ts`、`tests/core/ipc-integration.test.ts`）与 **Task 6**（文档结构检查、本机 Orca 热重载与真实配对跨机 `orca plugin logs --environment` 验证、`orca plugin release-entry . --json`、计划归档至 `docs/plans/_archive/` 与本地提交），随后冻结提交进入代码 2 级只读外审。

---

### Task 1: Core Scheduling, Pool Priority, Workspace Matching & Optimistic Snapshot Patch

**Files:**
- Modify: `src/core/block-contract.ts`
- Modify: `src/core/scheduler.ts`
- Modify: `src/core/orca-cli.ts`
- Modify: `src/core/context-bus.ts`
- Modify: `src/core/fault-isolator.ts`
- Test: `tests/core/scheduler.test.ts`, `tests/core/orca-cli.test.ts`, `tests/core/context-bus.test.ts`, `tests/core/fault-isolator.test.ts`

**Interfaces:**
- Produces:
  - `BlockCollector.remotePollIntervalMs?: number` in `src/core/block-contract.ts`.
  - `SharedReadBus.matchesActiveWorkspace?(candidate: { readonly workspaceId?: string | null; readonly workspaceListId?: string | null }): boolean` in `src/core/block-contract.ts`.
  - `BlockScheduler` in `src/core/scheduler.ts`:
    - `resolvePollInterval(collector)`: when `isPanelActive()` and `(scope.isRemote || !scope.hostConfirmedLocal)` and `collector.remotePollIntervalMs > 0`, returns `collector.remotePollIntervalMs`; when `!isPanelActive()`, preserves `keepAliveWhenPanelClosed` scheduling (`closedPollIntervalMs` → `idlePollIntervalMs` after 5 min idle) for both `quota` and `machine`.
    - `onScopeChange`: resyncs block timers whenever `this.blockIntervals.get(collector.id) !== this.resolvePollInterval(collector)`.
    - `onPanelWake()`: uses `this.resolvePollInterval(collector)` instead of `collector.pollIntervalMs`; when `(scope.isRemote || !scope.hostConfirmedLocal)` or `existing?.data` indicates remote placeholder (`isRemoteHost === true`), NEVER skips wake collection on `sampledAt` freshness (always fetches immediately on panel wake).
    - `syncIdleCheckTimer()` idle transition: updates `this.blockIntervals.set(collector.id, targetInterval)` FIRST; when a `keepAliveWhenPanelClosed` collector steps from active/closed interval into `idlePollIntervalMs`, invokes `void this.isolator.collect(collector.id)` immediately — and if `this.isolator.hasInFlight(collector.id)` was `true` before that call, chains one follow-up `void this.isolator.collect(collector.id)` right after the in-flight promise settles — BEFORE scheduling the 60 s idle timer so `machine` always broadcasts an `iv: 60000` beacon even if an active 5 s collect was in flight at the exact 5 min boundary.
  - `RunCommandOptions.priority?: 'high' | 'normal'` and `SubprocessPool.run<T>(task, signal?, priority?)` in `src/core/orca-cli.ts`, plumbed all the way from `runOrcaJson` / `runCommand` / `createCliRunner` into `pool.run(...)`.
  - `ContextBus.matchesActiveWorkspace(candidate)` in `src/core/context-bus.ts`: returns `false` if active `workspaceId` is null or both candidate fields are empty; returns `true` on exact match of `workspaceListId`/`workspaceId` against `scope.workspaceId` or `scope.worktreeSelector`; ONLY when `scope.hostConfirmedLocal && !scope.isRemote && scope.workspacePath` is set, extracts the path after `::` (stripping optional `id:` prefix) and compares exact normalized path (forward slashes, trimmed trailing slash except root, lowercase Windows drive letter) against normalized `scope.workspacePath`.
  - `FaultIsolator.hasInFlight(blockId: BlockId): boolean` and `FaultIsolator.patchLatestSnapshot<T>(blockId: BlockId, expectedScopeKey: string, expectedGeneration: number, updater: (prev: T) => T | null): BlockSnapshot<T> | null` in `src/core/fault-isolator.ts`.

- [x] **Step 1: Write failing unit tests for all 5 core capabilities**
  - `tests/core/scheduler.test.ts`:
    - `remotePollIntervalMs` active on remote scope and timer resyncs immediately on local ↔ remote switch.
    - `keepAliveWhenPanelClosed` stays active when panel closes on remote scope (`quota` & `machine` not stopped).
    - `onPanelWake()` on remote scope always triggers immediate `collect()` even if a closed-panel snapshot has a fresh `sampledAt`.
    - Transition to `idlePollIntervalMs` triggers one immediate `collect()` before waiting 60 s.
  - `tests/core/orca-cli.test.ts`:
    - Test `SubprocessPool` AND `createCliRunner` (`runCommand` / `runOrcaJson`) run `priority: 'high'` queued commands ahead of earlier `'normal'` queued commands while keeping FIFO within each priority tier.
  - `tests/core/context-bus.test.ts`:
    - Test `matchesActiveWorkspace` returns `false` on empty candidate / null active workspace, `true` on exact `workspaceListId`/`workspaceId`, `true` on local legacy `repoId::/path/a` matching `workspacePath: '/path/a'` (including Windows `C:\Repo` vs `c:/Repo/`), `false` on sibling `/path/a-2`, and `false` on `::path` when `isRemote === true`.
  - `tests/core/fault-isolator.test.ts`:
    - Test `hasInFlight(blockId)` reports `true` while collecting and `false` after settlement.
    - Test `patchLatestSnapshot` increments `version` and notifies listeners when `scopeKey` & `generation` match, returns `null` on mismatch or `null` updater result, and enforces `sanitizeSnapshotForIpc` payload budget.

- [x] **Step 2: Run targeted core tests to verify failure**
  - Run: `node --test tests/core/scheduler.test.ts tests/core/orca-cli.test.ts tests/core/context-bus.test.ts tests/core/fault-isolator.test.ts`
  - Expected: FAIL.

- [x] **Step 3: Implement minimal core changes**
  - Implement all interfaces above cleanly across `src/core/{block-contract,scheduler,orca-cli,context-bus,fault-isolator}.ts`.

- [x] **Step 4: Run verification and commit**
  - Run: `npm run typecheck && node --test tests/core/scheduler.test.ts tests/core/orca-cli.test.ts tests/core/context-bus.test.ts tests/core/fault-isolator.test.ts`
  - Expected: 0 type errors, all core tests PASS.
  - Commit: `feat(core): add remote poll cadence, pool priority, dual workspace matching, and snapshot patching`

---

### Task 2: Cross-Machine Host Full Tier via Zero-SSH `SC_HOST1` Log Beacon, 5 s / 60 s Sampling & Remote History Isolation

**Files:**
- Create: `src/blocks/machine/beacon.ts`
- Modify: `src/blocks/machine/types.ts`
- Modify: `src/blocks/machine/history-store.ts`
- Modify: `src/blocks/machine/collector.ts`
- Modify: `src/blocks/machine/view.ts`
- Modify: `src/panel/index.ts` (strictly limited to `getHostHistory` response `scopeKey`/`generation` passthrough & validation)
- Create: `tests/blocks/machine-beacon.test.ts`
- Modify: `tests/blocks/machine.test.ts`, `tests/blocks/machine-history.test.ts`, `tests/panel/trend-chart.test.ts`

**Interfaces:**
- Consumes: `BlockCollector.remotePollIntervalMs` (`src/core/block-contract.ts`), `runOrcaJson` with `priority: 'high'` (`src/core/orca-cli.ts`).
- Produces:
  - `src/blocks/machine/beacon.ts`:
    - `HOST_BEACON_PREFIX = 'SC_HOST1 '`
    - `HOST_BEACON_VERSION = 1`
    - `HOST_BEACON_MAX_BYTES = 512` (strict UTF-8 byte ceiling via `Buffer.byteLength`)
    - Strict allowlists:
      - `ALLOWED_BEACON_INTERVALS = new Set([5_000, 60_000])`: `parseHostBeaconLine` rejects any beacon whose `iv` is not `5_000` or `60_000` (preventing artificially large `iv` from keeping stale beacons fresh).
      - `sanitizeBeaconBrand(brand: string | null | undefined): string | undefined`: maps raw CPU brand strings strictly to a canonical hardware family/model allowlist ONLY: Apple Silicon (`/^Apple M[1-9]\d?(?: (?:Pro|Max|Ultra))?$/`), Intel (`Intel Core i3/i5/i7/i9`, `Intel Core Ultra 5/7/9`, `Intel Xeon`), AMD (`AMD Ryzen 3/5/7/9`, `AMD EPYC`, `AMD Threadripper`), or exact generic literals (`Apple Silicon`, `ARM64`, `x86_64`); any unrecognized string (including `../private/data`, `dev-box.local`, `demo_user`, paths, emails, URLs) is omitted (`undefined`).
      - `sanitizeBeaconArch(arch: string | null | undefined): 'arm64' | 'x64' | 'ia32' | 'arm' | 'other'`: strict enum whitelist.
      - `encodeHostBeacon(input)`: emits ONLY `{ v: 1, ts, iv, b?, a?, cc?, pc?, ec?, gc?, cpu?, gpu?, mem?, disk?, load? }` with finite clamped numbers (`iv` clamped/validated to `5_000` or `60_000`); verifies `Buffer.byteLength(line, 'utf8') <= HOST_BEACON_MAX_BYTES` (drops optional fields like `b` if needed, or returns `null` if still over).
      - `parseHostBeaconLine(line: string)`: validates `v === 1`, `ALLOWED_BEACON_INTERVALS.has(iv)`, finite numeric bounds, and reconstructs `HostChipInfo` deterministically from sanitized `b` + `cc`/`pc`/`ec`/`gc`/`a` (never trusting raw unvalidated summary/detail strings).
    - `isHostBeaconFresh(beacon, nowMs)`: fresh when `nowMs - beacon.ts <= Math.max(25_000, beacon.iv * 3)` and `beacon.ts - nowMs <= 60_000`.
    - Exact Orca CLI schemas pinned for `RemoteHostBeaconReader`:
      - `orca plugin list --environment <envId> --json` → `{ ok?: boolean, result?: { plugins?: Array<{ pluginKey?: string, status?: string }> } }`: matches entries whose `pluginKey` ends with `.summary-card`; caches discovered keys for 5 min when found, 60 s retry when none found; uses `1_200 ms` timeout cap.
      - `orca plugin logs <pluginKey> --environment <envId> --json` → `{ ok?: boolean, result?: { pluginKey?: string, lines?: Array<{ ts?: number, level?: string, line?: string } | string> } }`: extracts `typeof item === 'string' ? item : item?.line`, parses all valid `SC_HOST1 ` lines, deduplicates/sorts ascending by `ts`.
      - Multi-copy newest selection: inspects up to 2 running `.summary-card` copies (respecting a shared remaining deadline!) and picks the copy whose newest fresh beacon has the highest `ts` (falling back to idle copies only if no running copy had a fresh beacon and budget permits).
  - `src/blocks/machine/history-store.ts`:
    - `HostHistoryStore.recordIfNew(sample: HostHistorySampleInput, minSpacingMs: number = 2_000): boolean`: tracks `maxRecordedTs`; strictly skips any sample with `sample.sampledAt <= maxRecordedTs || sample.sampledAt - maxRecordedTs < minSpacingMs` so overlapping 200-line log reads never double-count buckets.
    - `HostHistoryStore.getLatestSampleMs(): number | null`: returns `maxRecordedTs > 0 ? maxRecordedTs : null`.
  - `src/blocks/machine/collector.ts`:
    - `MACHINE_POLL_INTERVAL_MS = 5_000`, `MACHINE_CLOSED_POLL_INTERVAL_MS = 5_000`, `MACHINE_IDLE_POLL_INTERVAL_MS = 60_000`, `MACHINE_COLLECTOR_TIMEOUT_MS = 5_000`.
    - Export `RemoteHostHistoryRegistry` (bounded LRU max 8 `envId`s, in-memory only): `ingest(envId, samples)`, `query(envId, range, nowMs?)` (passes `Math.max(nowMs ?? Date.now(), store.getLatestSampleMs() ?? 0)` as query `nowMs` so slightly fast remote clocks never drop the latest `10m` point), `hasHistory(envId)`, `clear()`.
    - `MachineCollectorOptions`: add `idlePollIntervalMs?`, `isPanelActive?`, `getCurrentPollIntervalMs?`, `onBeaconLine?`, `remoteBeaconReader?`, `remoteHistoryRegistry?`, and update `runOrcaJson` option signature to include `priority?: 'high' | 'normal'`.
    - Continuous local sampling helper (`sampleAndRecordLocal(targetPath, signal)`):
      - Tracks `lastLocalDiskTargetPath` (updated whenever a confirmed-local `workspacePath` is seen) and `lastEmittedBeaconIv` (so whenever `currentIv !== lastEmittedBeaconIv`, e.g. `5_000 → 60_000` idle step-down, `collect()` bypasses the 5 s `cacheFresh` guard and immediately emits a beacon with the updated `iv`).
      - Cold-start remote disk protection: when `lastLocalDiskTargetPath === null` (worker booted straight into a remote workspace) and `historyStore.getDiskVolumeKey()` is non-null from persisted storage, compares the probed `homedir()` `disk.volumeKey` against `historyStore.getDiskVolumeKey()`; if they differ, omits `disk` and `diskVolumeKey` from `historyStore.record(...)` so 28-day persisted disk history is never wiped by `clearDiskSeries()` (CPU/GPU/Memory recording and beacon emission continue normally).
      - Runs on local scopes AND once per 5 s / 60 s local cadence even while viewing a remote workspace (panel open or closed), updating `historyStore` and emitting `SC_HOST1` via `onBeaconLine` with `iv = getCurrentPollIntervalMs?.() === MACHINE_IDLE_POLL_INTERVAL_MS ? MACHINE_IDLE_POLL_INTERVAL_MS : MACHINE_POLL_INTERVAL_MS`.
    - Remote scope path:
      - When `isPanelActive?.() === false`: performs **0 remote CLI calls**, runs the background local sample helper so local history + beacon stay alive, and returns the cached remote snapshot (with preserved original `sampledAt` so `onPanelWake` never mistakes it for fresh) or quiet `remote-unavailable`.
      - When panel is active: enforces a shared `4_600 ms` deadline (`1_200 ms` max discovery, `1_500 ms` max beacon log read, reserving `>= 1_500 ms` for `diagnostics memory` Basic fallback). Runs remote beacon/fallback and (when local cadence >= 5 s elapsed) background local vitals update concurrently so bidirectional remote viewing never drops either side's beacon.
  - `src/blocks/machine/view.ts` & `src/panel/index.ts`:
    - `MachineView` tracks `activeScopeKey = snapshot.scopeKey` and `remoteTier = data.remoteTier ?? 'local'`; resets `cachedHistory` and increments `historyReqSeq` whenever `scopeKey` or `remoteTier` changes (never relying solely on `hostLabel` or nullable `diskVolumeKey`).
    - `fetchHistory` verifies `res.scopeKey === live.scopeKey && res.generation === live.generation && live.data.supportsHistory !== false` before rendering; ignores stale/cross-host responses.
    - `buildHostSummaryText` renders chip summary cleanly without appending `· load X.XX` when `remoteTier === 'full'`.

- [x] **Step 1: Write failing unit tests**
  - `tests/blocks/machine-beacon.test.ts`:
    - Pure round-trip encoding/decoding, strict `<= 512` UTF-8 bytes check, canonical brand allowlist accepting real Apple/Intel/AMD models while rejecting `../private/data`, `dev-box.local`, `demo_user`, paths `/Users/...`, emails `a@b.com`, URLs, overlong UTF-8; arch enum allowlist; strict `iv` allowlist rejecting values other than `5000` and `60000`.
    - `isHostBeaconFresh` for `iv: 5000` (fresh 20 s, stale 30 s), `iv: 60000` (fresh 120 s, stale 200 s), and ±clock-skew bounds.
    - `RemoteHostBeaconReader` with real Orca `{ result: { lines: [{ ts, level, line }] } }` and `{ result: { plugins: [{ pluginKey, status }] } }` fixtures: 5 min / 60 s cache, dual-running-copy newest `ts` selection, malformed/corrupt line tolerance, headless Linux empty plugin list fallback, discovery timeout leaving Basic fallback budget.
  - `tests/blocks/machine-history.test.ts`:
    - `recordIfNew` with overlapping batches `[t1,t2,t3]` then `[t2,t3,t4]` verifies bucket `cnt === 1` (no double counting).
    - `10m` range uses `stepSec = 5`, and `RemoteHostHistoryRegistry.query` includes latest point when remote clock is +20 s ahead.
  - `tests/blocks/machine.test.ts`:
    - Update `closedPollIntervalMs === 5_000` and assert `idlePollIntervalMs === 60_000`.
    - Local sample emits `SC_HOST1` with active `5000` and idle `60000` `iv`, and switching `getCurrentPollIntervalMs` from `5000 → 60000` right after a fresh sample bypasses `cacheFresh` to emit `iv: 60000` immediately.
    - Remote active scope runs Full tier via beacon, backfills `RemoteHostHistoryRegistry`, keeps emitting local beacon using `lastLocalDiskTargetPath` (and on cold-start direct remote boot with pre-hydrated external `diskVolumeKey`, omits mismatched `homedir()` disk fields so persisted 28 d disk history is NEVER cleared!), and degrades smoothly to Basic tier when beacon is stale/missing.
    - Remote closed panel makes **0 remote CLI calls** while still ticking local beacon/history.
    - `MachineView` rejects stale `host.getHistory` response with mismatched `scopeKey`/`generation` even when two remote environments share the same `hostLabel` and `diskVolumeKey: null`.

- [x] **Step 2: Run targeted tests to verify failure**
  - Run: `node --test tests/blocks/machine-beacon.test.ts tests/blocks/machine.test.ts tests/blocks/machine-history.test.ts tests/panel/trend-chart.test.ts`
  - Expected: FAIL.

- [x] **Step 3: Implement `beacon.ts`, `types.ts`, `history-store.ts`, `collector.ts`, `view.ts`, and `src/panel/index.ts` history validation**
  - Implement all contracts cleanly with zero overlap outside Task 2 files.

- [x] **Step 4: Run verification**
  - Run: `npm run typecheck && node --test tests/blocks/machine-beacon.test.ts tests/blocks/machine.test.ts tests/blocks/machine-history.test.ts tests/panel/trend-chart.test.ts`
  - Expected: 0 type errors, all tests PASS.

---

### Task 3: Orca-Native Status Visual Language, Animations, Alias-Linked Unread/Read Tracker & 5 s / 3 s Cadence

**Files:**
- Create: `src/blocks/tasks-and-threads/live-state-tracker.ts`
- Modify: `src/blocks/tasks-and-threads/types.ts`
- Modify: `src/blocks/tasks-and-threads/session-db.ts`
- Modify: `src/blocks/tasks-and-threads/side-chats-collector.ts`
- Modify: `src/blocks/tasks-and-threads/thread-tree-collector.ts`
- Modify: `src/blocks/tasks-and-threads/collector.ts`
- Modify: `src/blocks/tasks-and-threads/view.ts`
- Modify: `src/panel/styles.css`
- Create: `tests/blocks/live-state-tracker.test.ts`
- Modify: `tests/blocks/tasks-and-threads-view.test.ts`, `tests/blocks/thread-tree.test.ts`, `tests/blocks/side-chats.test.ts`, `tests/panel/icons-and-shell.test.ts`

**Interfaces:**
- Consumes: `BlockCollector.remotePollIntervalMs`, `RunCommandOptions.priority`.
- Produces:
  - `AgentRawState = 'working' | 'blocked' | 'waiting' | 'done' | 'failed'` and `SideChatState = 'working' | 'waiting' | 'done' | 'failed'` and `ThreadTreeNode.unread?: boolean` in `src/blocks/tasks-and-threads/types.ts`.
  - `SESSION_DB_POLL_INTERVAL_MS = 5_000` in `src/blocks/tasks-and-threads/session-db.ts`; `REMOTE_TASKS_POLL_INTERVAL_MS = 3_000` in `src/blocks/tasks-and-threads/collector.ts`.
  - `LiveStateTracker` in `src/blocks/tasks-and-threads/live-state-tracker.ts` (bounded LRU max 256 alias groups):
    - Unified alias-linked record linking any combination of `{ orcaSessionId, nativeSessionId, terminalId, paneKey }` (merges two records if an incoming call links previously separate IDs).
    - `recordEvent(event: { readonly sessionId?: string | null; readonly terminalId?: string | null; readonly paneKey?: string | null; readonly state?: string | null; readonly outcome?: string | null; readonly receivedAt?: number }, currentIds: { readonly sessionId?: string | null; readonly terminalId?: string | null }): void`: maps `outcome === 'failure'` → `'failed'` (with `unreadDone = false`); maps `working`/`waiting`/`blocked` → clears `failed` and records active state; maps `working|waiting → done` (non-failure) when NOT matching `currentIds` → sets `unreadDone = true`; updates `lastEventAt`.
    - `reconcilePolledStates(entries: readonly PolledThreadState[], pollStartedAt: number, currentSessionId: string | null): void`: links `{ orcaSessionId, nativeSessionId, terminalId }` aliases; for records where `pollStartedAt < record.lastEventAt`, preserves the newer real-time event state/failed outcome (never letting a stale in-flight poll clobber fresh event state!); observes remote/polled `working|waiting → done` transitions as `unreadDone = true` while keeping first-seen historical `done` threads `unreadDone = false`; preserves `'failed'` when `agents.list` reports `'done'` until the thread transitions back to `'working'`/`'waiting'`.
    - `markRead(ids: { readonly sessionId?: string | null; readonly nativeSessionId?: string | null; readonly terminalId?: string | null }): boolean`: clears `unreadDone` on the matching alias group; returns `true` if unread changed.
    - `applyToData(data: TasksAndThreadsData, currentSessionId: string | null): TasksAndThreadsData | null`: links node aliases (`sessionId`, `resumeSessionId`, `terminalId`), clears `unreadDone` on any node with `isCurrent === true`, overlays `state` and `unread` immutably onto matching `ThreadTreeNode`s, returns `null` if nothing changed.
  - `TasksAndThreadsCollectorOptions`: add `readonly liveStateTracker?: LiveStateTracker` and `priority?: 'high' | 'normal'` on `runOrcaJson` options.

- [x] **Step 1: Write failing unit tests**
  - `tests/blocks/live-state-tracker.test.ts`:
    - Alias linking: event arrives with provider native `sessionId` (`native-1`), `reconcilePolledStates` / `applyToData` links `{ orcaSessionId: 'orca-1', nativeSessionId: 'native-1', terminalId: 'term-1' }`; when `orca-1` is `currentSessionId`, `done` event on `native-1` does NOT mark unread green; when unfocused, `working → done` marks unread green and `markRead({ sessionId: 'orca-1' })` clears it permanently (never resurrects via `native-1`).
    - Failure semantics: `outcome: 'failure'` sets `state: 'failed'`, `unread: false`; subsequent `agents.list` reporting `done` does NOT overwrite `'failed'` back to `'done'`; new `'working'` event clears `'failed'`.
    - Stale-poll guard: `reconcilePolledStates` with `pollStartedAt < lastEventAt` preserves the newer event state instead of flashing back to `'working'`.
    - Historical `done` threads on initial observation default to `unread: false`.
  - `tests/blocks/tasks-and-threads-view.test.ts`:
    - Assert markers & attributes for `working` (`.sc-dot-working.sc-working-spinner`), `waiting` (`.sc-dot-waiting`), `done` unread (`.sc-dot-done-unread`, `data-unread="true"`, tooltip `Done · Unread`), `done` read (`.sc-dot-done-read`, `data-unread="false"`, tooltip `Done`), `failed` (`.sc-dot-failed`, tooltip `Failed`), and `unknown` (`.sc-dot-unknown`).
  - `tests/blocks/side-chats.test.ts` & `tests/blocks/thread-tree.test.ts`:
    - Assert `pollIntervalMs === 5_000`, `remotePollIntervalMs === 3_000`, remote `orca agent list` passes `priority: 'high'`, `normalizeSideChatState('failed') === 'failed'`, and subagent `'failed'`/`'error'` maps to `'failed'` in `thread-tree-collector.ts`.

- [x] **Step 2: Run targeted tests to verify failure**
  - Run: `node --test tests/blocks/live-state-tracker.test.ts tests/blocks/tasks-and-threads-view.test.ts tests/blocks/thread-tree.test.ts tests/blocks/side-chats.test.ts tests/panel/icons-and-shell.test.ts`
  - Expected: FAIL.

- [x] **Step 3: Implement tracker, collector/subagent mapping, view markers, and CSS animations**
  - Update `types.ts`, `session-db.ts`, `side-chats-collector.ts`, `thread-tree-collector.ts` (map subagent `failed`/`error` to `'failed'`), `live-state-tracker.ts`, `collector.ts` (record `pollStartedAt` right before `agentsPromise` starts, reconcile + overlay via `liveStateTracker`), `view.ts` (thread `unread?: boolean` through `appendTreeMain` / `renderTreeMarker` / `renderStatusDot` / `buildNodeTooltip`), and `styles.css` (exact Orca dark/light `--sc-status-*` tokens, `@keyframes sc-spin`, `@keyframes sc-waiting-pulse`, opaque corner-dot mask for crisp spinning yellow ring over provider icons, `@media (prefers-reduced-motion: reduce)`).

- [x] **Step 4: Run verification**
  - Run: `npm run typecheck && node --test tests/blocks/live-state-tracker.test.ts tests/blocks/tasks-and-threads-view.test.ts tests/blocks/thread-tree.test.ts tests/blocks/side-chats.test.ts tests/panel/icons-and-shell.test.ts`
  - Expected: 0 type errors, all tests PASS.

---

### Task 4: Multi-Block Cadence Tuning (`Context`, `Workspace Repos`, `Status Bar`), Mid-Thread Provider Sync Fix & Marketplace Manifest Cover/Screenshots

**Files:**
- Modify: `src/blocks/context/profile-state-reader.ts`
- Modify: `src/blocks/context/context-usage-reader.ts`
- Modify: `src/blocks/context/collector.ts`
- Modify: `src/blocks/workspace-repos/collector.ts`
- Modify: `src/blocks/status-bar/collector.ts`
- Modify: `orca-plugin.json`
- Modify: `tests/blocks/context.test.ts`, `tests/blocks/workspace-repos.test.ts`, `tests/blocks/status-bar.test.ts`

**Interfaces:**
- Consumes: `BlockCollector.remotePollIntervalMs` (`src/core/block-contract.ts`).
- Produces:
  - `ActiveThreadResolution` (`status: 'thread'`) adds `readonly hasCustomLabel?: boolean` in `src/blocks/context/profile-state-reader.ts` (`true` when `activeTab.customLabel` is non-empty).
  - `ContextUsageReader` (`src/blocks/context/context-usage-reader.ts`) reads `readSessionRecordMeta(db, sessionId)` (extracting authoritative `provider` via `parsed.provider ?? parsed.agent ?? options?.provider ?? options?.agent ?? providerSwitchDivider?.toAgent` AND `title` via `conversationName ?? providerConversationTitle?.title ?? title ?? name`) BEFORE returning early when `chatState` is null, caches `{ provider, title }` alongside `value` in `CacheEntry`, and exposes `getLastSessionMeta(sessionId: string): { readonly provider: string | null; readonly title: string | null } | null`.
  - `createContextCollector` (`src/blocks/context/collector.ts`):
    - `DEFAULT_CONTEXT_POLL_INTERVAL_MS = 5_000`.
    - When `scope.sessionId !== resolution.sessionId`, updates thread identity immediately with `resolution` fields and returns early (preserving 0 DB read on initial thread switch).
    - When `scope.sessionId === resolution.sessionId`, calls `usageReader.read(resolution.sessionId)`, reads `const meta = usageReader.getLastSessionMeta?.(resolution.sessionId) ?? null`, computes `effectiveAgent = meta?.provider ?? resolution.agent` and `effectiveTitle = resolution.hasCustomLabel ? resolution.sessionTitle : (meta?.title ?? resolution.sessionTitle)`, and calls `bus.updateThreadIdentity(...)` if `scope.agent !== effectiveAgent || scope.sessionTitle !== effectiveTitle` (so mid-thread provider switches like `claude → antigravity` immediately update `AI Provider` and stale `Chat` labels without ping-ponging back to stale `profile-state.db` values, even when `usage` is null).
  - `DEFAULT_WORKSPACE_REPOS_REMOTE_POLL_INTERVAL_MS = 12_000` (`src/blocks/workspace-repos/collector.ts`, wired to `remotePollIntervalMs`)
  - `DEFAULT_DEBOUNCE_MS = 100` (`src/blocks/status-bar/collector.ts`)
  - `orca-plugin.json` version `2026.1229.6` with `cover` (`docs/_assets/hero-dark.png`) and 3 `screenshots` (`hero-dark.png` dark, `hero-light.png` light, `themes-showcase.png` both)

- [x] **Step 1: Write/update tests asserting the new cadences and mid-thread provider sync**
  - `tests/blocks/context.test.ts`:
    - Assert default `pollIntervalMs === 5_000`.
    - Test mid-thread provider switch (`profile-state.db` retains `agentSessionAgent: 'claude'` and stale `label`, while `agent_session_records` updates `provider: 'antigravity'` and `conversationName`): verifies `ContextCollector` updates `bus.getScope().agent` to `'antigravity'` and `sessionTitle` to `conversationName` (while keeping explicit `customLabel` when set), does NOT ping-pong back to `'claude'` on subsequent polls, and works even when `journal_chat_state` has no turns yet.
  - `tests/blocks/workspace-repos.test.ts`: assert `pollIntervalMs === 8_000` and `remotePollIntervalMs === 12_000`.
  - `tests/blocks/status-bar.test.ts`: verify 100 ms debounce passes cleanly.

- [x] **Step 2: Apply context provider-sync fix, collector constant updates, and `orca-plugin.json`**
  - Update `profile-state-reader.ts`, `context-usage-reader.ts`, `context/collector.ts`, `workspace-repos/collector.ts`, `status-bar/collector.ts`, and add `cover` + 3 `screenshots` + `"version": "2026.1229.6"` to `orca-plugin.json` (all `alt` ≤ 160 chars, `caption` ≤ 120 chars).

- [x] **Step 3: Run verification**
  - Run: `npm run typecheck && npm run validate && node --test tests/blocks/context.test.ts tests/blocks/workspace-repos.test.ts tests/blocks/status-bar.test.ts`
  - Expected: `orca plugin validate . --json` reports `ok: true` with `cover` and 3 `screenshots` accepted, 0 type errors, all tests PASS.

---

### Task 5: Worker Integration Wiring (`src/worker/index.ts`) & End-to-End IPC Tests

**Files:**
- Modify: `src/worker/index.ts`
- Modify: `tests/core/ipc-integration.test.ts`

**Interfaces:**
- Consumes: `ContextBus.matchesActiveWorkspace`, `FaultIsolator.patchLatestSnapshot`, `FaultIsolator.hasInFlight`, `RemoteHostHistoryRegistry`, `LiveStateTracker`, `createMachineCollector` beacon/remote-history options, `createTasksAndThreadsCollector` `liveStateTracker` option.
- Produces: Complete end-to-end worker runtime wiring:
  1. `Machine` block wired with `isPanelActive: () => scheduler.isPanelActive()`, `getCurrentPollIntervalMs: () => scheduler.getBlockPollInterval('machine') ?? MACHINE_POLL_INTERVAL_MS`, `onBeaconLine: (line) => { try { orca.log(line) } catch {} }`, and shared `remoteHistoryRegistry`.
  2. `IPC_METHODS.HOST_GET_HISTORY` checks the current latest `machine` snapshot (`isolator.getLatestSnapshot('machine')?.data?.supportsHistory === true`) BEFORE serving remote history: returns `remoteHistoryRegistry.query(scope.environmentId, parsed.range)` ONLY when `scope.isRemote && scope.environmentId && latestMachineSupportsHistory && remoteHistoryRegistry.hasHistory(scope.environmentId)` (carrying current `scope.scopeKey` and `scope.generation`), returns `history: null` whenever downgraded to remote Basic tier or unavailable (even if earlier history remains in memory), and serves `historyStore.query(parsed.range)` on local scopes.
  3. `agent.status.changed` handler:
     - Calls `scheduler.recordActivity()`.
     - Matches active workspace via `bus.matchesActiveWorkspace({ workspaceId: payload?.workspaceId, workspaceListId: payload?.workspaceListId })`; if both IDs are null/empty, permits event ONLY when `payload.terminalId` or `payload.sessionId` matches a node in the current `tasks-and-threads` snapshot.
     - Feeds `liveStateTracker.recordEvent({ sessionId: payload?.sessionId, terminalId: payload?.terminalId, paneKey: payload?.paneKey, state: payload?.state, outcome: payload?.mainAgent?.outcome, receivedAt: payload?.receivedAt ?? Date.now() }, { sessionId: scope.sessionId })`.
     - Immediately attempts `isolator.patchLatestSnapshot('tasks-and-threads', scope.scopeKey, scope.generation, (prev) => liveStateTracker.applyToData(prev, scope.sessionId))` for **0 ms** instant push.
     - Schedules **50 ms** debounced reconcile (`triggerSideChatsRefresh`): normally executes **1** single `isolator.collect('tasks-and-threads')`; runs 1 trailing `isolator.collect` ONLY if `isolator.hasInFlight('tasks-and-threads')` was `true` when starting OR another event arrived during the run.
     - When `(payload?.state === 'working' || payload?.state === 'done')` on a confirmed-local active workspace and panel is active, schedules a **150 ms** debounced `isolator.collect('context')` so both mid-thread provider switches on turn start and post-turn token counts sync immediately.
  4. `bus.onScopeChange` registration order: register `liveStateTracker.markRead({ sessionId: scope.sessionId })` on `bus.onScopeChange` **BEFORE** constructing `new BlockScheduler(bus, isolator, ...)` so `markRead` always executes before `BlockScheduler`'s synchronous scope-change collect runs, guaranteeing same-workspace tab switches produce a fresh-generation snapshot with `unread: false` immediately.
  5. `ACTION_FOCUS_TERMINAL` (after confirmed focus) calls `liveStateTracker.markRead({ terminalId: parsed.terminalId })` and immediately runs `isolator.patchLatestSnapshot('tasks-and-threads', scope.scopeKey, scope.generation, ...)` so clicking an unread thread turns green → white instantly.

- [x] **Step 1: Write failing integration tests in `tests/core/ipc-integration.test.ts`**
  - Test `agent.status.changed` with legacy `repoId::path` matching active workspace emits 0 ms optimistic `block.updated` push, maps `mainAgent.outcome: 'failure'` to `'failed'`, runs single 50 ms reconcile when idle and 1 trailing reconcile when an in-flight collect was already running.
  - Test `bus.onScopeChange` (same-workspace tab switch) and `action.focusTerminal` clear unread immediately (with native/Orca alias linking!).
  - Test `host.getHistory` on remote Full tier returns `scopeKey`/`generation`-tagged remote history, and returns `null` on remote Basic tier.

- [x] **Step 2: Implement `src/worker/index.ts` wiring**
  - Clean up `contextDoneRefreshTimer` and `remoteHistoryRegistry.clear()` / `liveStateTracker.clear()` in `dispose()`.

- [x] **Step 3: Run full test suite and commit**
  - Run: `npm run types && npm run typecheck && npm run validate && npm run test`
  - Expected: All tests PASS, 0 type errors, `orca plugin validate` PASS.
  - Commit: `feat(worker): wire host beacon history, instant status overlay, and tuned refresh cadences`

---

### Task 6: Final Verification, Live Cross-Machine Check, Plan Archival & Tier 2 External Code Review

**Files:**
- Move: `docs/plans/2026-12-29-v6-host-beacon-status-sync-cover.md` → `docs/plans/_archive/2026-12-29-v6-host-beacon-status-sync-cover.md` (with `status: completed` and updated relative links)

- [x] **Step 1: Sync docs & run full repository + live runtime verification**
  - Run docs link & structure checker (`check_docs.py --structure docs`) via the installed `docs-manager` skill script.
  - Run `npm run typecheck && npm run validate && npm run test && orca plugin release-entry . --json`.
  - Live-reload local dev plugin (`orca plugin dev reload .`), confirm `orca plugin list` shows `local.summary-card 2026.1229.6 running`, inspect `orca plugin logs local.summary-card --json` to confirm valid `SC_HOST1` beacon output (≤ 512 UTF-8 bytes, zero PII/paths), and verify real cross-machine `orca plugin logs local.summary-card --environment <paired-host> --json` parsing end-to-end.
  - Scan full branch diff (`git diff origin/main..HEAD` and commit log) against public boundary rules (zero personal/company/machine paths or secrets).

- [x] **Step 2: Archive plan & freeze commit for Tier 2 Code External Review**
  - Move plan to `docs/plans/_archive/2026-12-29-v6-host-beacon-status-sync-cover.md`, set `status: completed`, update relative Design links (`../designs/...` → `../../designs/...`), re-run `check_docs.py --structure docs`, and commit locally.
  - Dispatch **Tier 2 Read-Only Code Review (Round 1/2)** to Codex (`gpt-6.3-astra`, `high`) + Antigravity (`gemini-4-neon`, `high`) against `origin/main..HEAD`.
  - Adjudicate every finding by evidence, fix any valid Critical/High (and worthwhile Medium/Low), re-verify, and run Round 2/2 only if a Critical/High fix changed structure/approach.
  - Push branch `feat/host-beacon-status-sync-cover` and open a formal PR (`Plan: docs/plans/_archive/2026-12-29-v6-host-beacon-status-sync-cover.md`).
