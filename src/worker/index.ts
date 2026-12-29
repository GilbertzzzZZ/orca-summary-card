import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import path from 'node:path'
import type { Disposable, JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type {
  ActionFocusTerminalResult,
  ActionResumeInWorktreeResult,
  ActionResumeSessionResult,
  ActionRunCommandResult,
  BlockCollector,
  BlockSnapshot
} from '../core/block-contract.ts'
import { createContextCollector } from '../blocks/context/collector.ts'
import { ContextUsageReader } from '../blocks/context/context-usage-reader.ts'
import { createIssuesAndPrsCollector } from '../blocks/issues-and-prs/collector.ts'
import {
  ISSUES_READ_STATE_STORAGE_KEY,
  MAX_READ_STATE_ENTRIES,
  sanitizeReadStateMap,
  updateReadStateMap,
  type IssueReadStateMap
} from '../blocks/issues-and-prs/read-state.ts'
import {
  MACHINE_POLL_INTERVAL_MS,
  RemoteHostHistoryRegistry,
  createMachineCollector
} from '../blocks/machine/collector.ts'
import {
  HostHistoryStore,
  type HostHistoryStorageAdapter
} from '../blocks/machine/history-store.ts'
import type { MachineBlockData } from '../blocks/machine/types.ts'
import { createQuotaCollector, type WorkspaceAgentEntry } from '../blocks/quota/collector.ts'
import {
  createStatusBarController,
  type StatusBarController,
  type StatusBarHostAdapter,
  type StatusBarWorkspaceListResult
} from '../blocks/status-bar/collector.ts'
import { createTasksAndThreadsCollector } from '../blocks/tasks-and-threads/collector.ts'
import { LiveStateTracker } from '../blocks/tasks-and-threads/live-state-tracker.ts'
import { OrchestrationDbReader } from '../blocks/tasks-and-threads/orchestration-db.ts'
import { SessionDbReader } from '../blocks/tasks-and-threads/session-db.ts'
import type { SideChatsHostAdapter } from '../blocks/tasks-and-threads/side-chats-collector.ts'
import { ForkReverseIndexCache } from '../blocks/tasks-and-threads/thread-tree-collector.ts'
import type {
  AgentListEntry,
  TasksAndThreadsData,
  ThreadTreeNode
} from '../blocks/tasks-and-threads/types.ts'
import { createWorkspaceReposCollector } from '../blocks/workspace-repos/collector.ts'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  sanitizeExpandedLruMap,
  updateExpandedLruMap,
  type ExpandedByWorkspaceMap
} from '../blocks/workspace-repos/expanded-state.ts'
import {
  ContextBus,
  type ContextBusHostAdapter,
  type ResolvedRemoteEnvironment,
  type WorkspaceContextInput,
  type WorkspaceListEntryInput
} from '../core/context-bus.ts'
import { FaultIsolator, type FaultIsolatorOptions } from '../core/fault-isolator.ts'
import {
  BRANCH_PR_STORAGE_KEY,
  GitHubCache,
  makeGitHubCacheScopeKey
} from '../core/github-cache.ts'
import {
  IPC_EVENTS,
  IPC_METHODS,
  parseBlockRefreshRequest,
  parseFocusTerminalRequest,
  parseHostHistoryRequest,
  parseIssueMarkReadRequest,
  parsePresenceRequest,
  parseResumeInWorktreeRequest,
  parseResumeSessionRequest,
  parseRunCommandRequest,
  parseWorkspaceReposToggleRequest,
  safeTruncateErrorMessage,
  sanitizeSnapshotMapForIpc,
  type BlockRefreshResponse,
  type BlockUpdatedEvent,
  type HostHistoryIpcResponse,
  type ScopeChangedEvent,
  type SnapshotGetAllResponse
} from '../core/ipc.ts'
import { runOrcaJson } from '../core/orca-cli.ts'
import {
  readRemoteActiveSessionId,
  resolveUnindexedRemoteHostId
} from '../core/remote-workspace-resolver.ts'
import { BlockScheduler, type BlockSchedulerOptions } from '../core/scheduler.ts'
import {
  resolveActiveProfileStateDb,
  resolveOrcaUserDataDir
} from '../core/sqlite-readonly.ts'

export interface WorkerRuntimeOptions {
  readonly collectors?: readonly BlockCollector[]
  readonly isolatorOptions?: FaultIsolatorOptions
  readonly schedulerOptions?: BlockSchedulerOptions
  readonly historyStore?: HostHistoryStore
  readonly historyStorage?: HostHistoryStorageAdapter
  readonly remoteHistoryRegistry?: RemoteHostHistoryRegistry
  readonly liveStateTracker?: LiveStateTracker
  readonly resolveRemoteEnvironmentName?: (
    envId: string
  ) => Promise<string | ResolvedRemoteEnvironment | null>
}

export interface WorkerRuntime {
  readonly bus: ContextBus
  readonly isolator: FaultIsolator
  readonly scheduler: BlockScheduler
  dispose(): Promise<void>
}

const HOST_HISTORY_FLUSH_TIMEOUT_MS = 1_500

function createHostHistoryStorageAdapter(orca: OrcaWorkerApi): HostHistoryStorageAdapter {
  return {
    async get(key: string): Promise<unknown> {
      const res = (await orca.host.call('storage.get', { key })) as { value?: unknown } | null
      return res?.value ?? null
    },
    async set(key: string, value: unknown): Promise<void> {
      await orca.host.call('storage.set', { key, value: value as JsonValue })
    }
  }
}

function createHostAdapter(orca: OrcaWorkerApi): ContextBusHostAdapter {
  return {
    async readContext(): Promise<WorkspaceContextInput | null> {
      const res = await orca.host.call('workspace.readContext')
      return (res as WorkspaceContextInput | null) ?? null
    },
    async listWorkspaces(): Promise<readonly WorkspaceListEntryInput[]> {
      const res = (await orca.host.call('workspace.list')) as {
        workspaces?: readonly WorkspaceListEntryInput[]
      } | null
      return Array.isArray(res?.workspaces) ? res.workspaces : []
    },
    onWorkspaceChanged(listener) {
      const sub = orca.events.on('workspace.changed', (payload) => {
        listener((payload?.context as WorkspaceContextInput | null) ?? null)
      })
      return () => sub.dispose()
    },
    onWorkspaceRemoved(listener) {
      const sub = orca.events.on('workspace.removed', (payload) => {
        listener({
          workspaceId: payload?.workspaceId,
          workspaceListId: payload?.workspaceListId
        })
      })
      return () => sub.dispose()
    }
  }
}

function createSideChatsHostAdapter(orca: OrcaWorkerApi): SideChatsHostAdapter {
  return {
    async listAgents(workspaceId?: string): Promise<readonly AgentListEntry[]> {
      const res = (await orca.host.call(
        'agents.list',
        workspaceId ? { workspaceId } : undefined
      )) as { agents?: readonly AgentListEntry[] } | null
      return Array.isArray(res?.agents) ? res.agents : []
    }
  }
}

function createStatusBarHostAdapter(orca: OrcaWorkerApi): StatusBarHostAdapter {
  return {
    async listWorkspacesWithStatus(): Promise<StatusBarWorkspaceListResult> {
      const res = (await orca.host.call('workspace.list', {
        includeStatus: true
      })) as StatusBarWorkspaceListResult | null
      return {
        workspaces: Array.isArray(res?.workspaces) ? res.workspaces : [],
        truncated: Boolean(res?.truncated),
        ...(res?.statusTruncated !== undefined ? { statusTruncated: res.statusTruncated } : {})
      }
    },
    async listAgents(workspaceId: string) {
      const res = (await orca.host.call('agents.list', { workspaceId })) as {
        agents?: readonly { state: string }[]
      } | null
      return Array.isArray(res?.agents) ? res.agents : []
    },
    async updateStatusBar(payload) {
      await orca.host.call('statusBar.update', payload)
    },
    onAgentStatusChanged(listener) {
      const sub = orca.events.on('agent.status.changed', (payload) => {
        listener({
          workspaceId: payload?.workspaceId,
          workspaceListId: payload?.workspaceListId,
          state: payload?.state
        })
      })
      return () => sub.dispose()
    },
    onWorkspaceRemoved(listener) {
      const sub = orca.events.on('workspace.removed', (payload) => {
        listener({
          workspaceId: payload?.workspaceId,
          workspaceListId: payload?.workspaceListId
        })
      })
      return () => sub.dispose()
    }
  }
}

function makeInvalidParamsError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

function makeConflictError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'conflict' })
}

const REMOTE_ENV_CACHE_TTL_MS = 5 * 60_000
const REMOTE_ENV_FAILURE_RETRY_MS = 10_000

export function createRemoteEnvironmentResolver(
  runJson: typeof runOrcaJson = runOrcaJson,
  nowFn: () => number = Date.now
): (envId: string) => Promise<ResolvedRemoteEnvironment | null> {
  let cacheExpiresAt = 0
  let cacheMap = new Map<string, ResolvedRemoteEnvironment>()
  let inFlight: Promise<Map<string, ResolvedRemoteEnvironment>> | null = null

  const loadMap = async (): Promise<Map<string, ResolvedRemoteEnvironment>> => {
    const now = nowFn()
    if (cacheExpiresAt > now) {
      return cacheMap
    }
    if (inFlight) {
      return inFlight
    }
    inFlight = (async () => {
      try {
        const res = (await runJson(['environment', 'list', '--json'], { timeoutMs: 2_000 })) as {
          result?: {
            environments?: Array<{
              id?: unknown
              runtimeId?: unknown
              name?: unknown
            }>
          }
        } | null
        const next = new Map<string, ResolvedRemoteEnvironment>()
        const list = res?.result?.environments
        if (Array.isArray(list)) {
          for (const item of list) {
            const id = typeof item?.id === 'string' ? item.id.trim() : ''
            const name = typeof item?.name === 'string' ? item.name.trim() : ''
            if (!id || !name) {
              continue
            }
            const entry: ResolvedRemoteEnvironment = { envId: id, name }
            next.set(id, entry)
            if (typeof item.runtimeId === 'string' && item.runtimeId.trim()) {
              next.set(item.runtimeId.trim(), entry)
            }
          }
        }
        cacheMap = next
        cacheExpiresAt = nowFn() + REMOTE_ENV_CACHE_TTL_MS
        return cacheMap
      } catch {
        cacheExpiresAt = nowFn() + REMOTE_ENV_FAILURE_RETRY_MS
        return cacheMap
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }

  return async (envId: string): Promise<ResolvedRemoteEnvironment | null> => {
    const map = await loadMap()
    return map.get(envId) ?? null
  }
}

function deriveWorktreeNameFromTitle(title: string | undefined, sessionId: string): string {
  const base = (title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const suffix = sessionId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase() || 'resume'
  return base ? `resume-${base}-${suffix}` : `resume-${suffix}`
}

function treeContainsIdentity(
  node: ThreadTreeNode | null | undefined,
  sessionId: string | null,
  terminalId: string | null
): boolean {
  if (!node) {
    return false
  }
  if (
    (sessionId && (node.sessionId === sessionId || node.resumeSessionId === sessionId)) ||
    (terminalId && node.terminalId === terminalId)
  ) {
    return true
  }
  for (const child of node.children) {
    if (treeContainsIdentity(child, sessionId, terminalId)) {
      return true
    }
  }
  return false
}

export async function createWorkerRuntime(
  orca: OrcaWorkerApi,
  options: WorkerRuntimeOptions = {}
): Promise<WorkerRuntime> {
  const disposables: Disposable[] = []
  const bus = new ContextBus({
    localHostname: () => osHostname(),
    resolveRemoteEnvironmentName:
      options.resolveRemoteEnvironmentName ??
      (options.collectors === undefined ? createRemoteEnvironmentResolver() : undefined),
    resolveUnindexedWorkspaceHost:
      options.collectors === undefined ? resolveUnindexedRemoteHostId : undefined
  })
  const isolator = new FaultIsolator(bus, options.isolatorOptions)
  const liveStateTracker = options.liveStateTracker ?? new LiveStateTracker()
  const remoteHistoryRegistry = options.remoteHistoryRegistry ?? new RemoteHostHistoryRegistry()

  // Register markRead BEFORE constructing BlockScheduler so same-workspace tab switches
  // clear unreadDone before the scheduler triggers synchronous scope-change collection.
  const unsubLiveMarkRead = bus.onScopeChange((scope) => {
    if (scope.sessionId) {
      liveStateTracker.markRead({ sessionId: scope.sessionId })
    }
  })
  disposables.push({ dispose: unsubLiveMarkRead })

  const scheduler = new BlockScheduler(bus, isolator, options.schedulerOptions)

  let disposed = false
  let disposePromise: Promise<void> | null = null
  let sideChatsRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let contextEventRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let profileStateWatcher: FSWatcher | null = null
  let profileStateDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let sideChatsEventSeq = 0
  let sideChatsTrailingRunning = false
  let quotaCacheSeq = 0
  let quotaTrailingRunning = false
  let workspaceReposToggleSeq = 0
  let workspaceReposTrailingRunning = false
  let githubIssuesSeq = 0
  let githubIssuesTrailingRunning = false
  let githubReposSeq = 0
  let githubReposTrailingRunning = false
  let statusBarController: StatusBarController | null = null
  let githubCache: GitHubCache | null = null
  let contextUsageReader: ContextUsageReader | null = null
  let sessionDbReader: SessionDbReader | null = null
  let orchestrationDbReader: OrchestrationDbReader | null = null
  let forkIndexCache: ForkReverseIndexCache | null = null
  let expandedReposMap: ExpandedByWorkspaceMap = {}
  let issueReadStateMap: IssueReadStateMap = {}
  const historyStore = options.historyStore ?? new HostHistoryStore()
  const historyStorage = options.historyStorage ?? createHostHistoryStorageAdapter(orca)

  const triggerSideChatsRefresh = (): void => {
    if (disposed || !scheduler.isPanelActive() || !isolator.getCollector('tasks-and-threads')) {
      return
    }
    sideChatsEventSeq += 1
    if (sideChatsTrailingRunning) {
      return
    }
    sideChatsTrailingRunning = true
    const runLoop = async (): Promise<void> => {
      try {
        let lastRunSeq = 0
        while (!disposed && scheduler.isPanelActive() && lastRunSeq < sideChatsEventSeq) {
          const beforeSeq = sideChatsEventSeq
          const hadInFlight = isolator.hasInFlight('tasks-and-threads')
          await isolator.collect('tasks-and-threads')
          // Run 1 trailing reconcile ONLY when the first call attached to an already-in-flight
          // run (so it may predate this event) and no newer event already queued another loop pass.
          if (
            hadInFlight &&
            !disposed &&
            scheduler.isPanelActive() &&
            sideChatsEventSeq === beforeSeq
          ) {
            await isolator.collect('tasks-and-threads')
          }
          lastRunSeq = beforeSeq
        }
      } finally {
        sideChatsTrailingRunning = false
      }
    }
    void runLoop()
  }

  const triggerQuotaCacheCommit = (): void => {
    if (disposed || !isolator.getCollector('quota')) {
      return
    }
    quotaCacheSeq += 1
    if (quotaTrailingRunning) {
      return
    }
    quotaTrailingRunning = true
    const runLoop = async (): Promise<void> => {
      try {
        let committedSeq = 0
        while (!disposed && committedSeq < quotaCacheSeq) {
          const target = quotaCacheSeq
          // First call may join an already-in-flight collect that started before cache updated;
          // the follow-up collect guarantees FaultIsolator commits the post-cache snapshot.
          await isolator.collect('quota')
          if (!disposed) {
            await isolator.collect('quota')
          }
          committedSeq = target
        }
      } finally {
        quotaTrailingRunning = false
      }
    }
    void runLoop()
  }

  const triggerWorkspaceReposRefresh = (): void => {
    if (disposed || !scheduler.isPanelActive() || !isolator.getCollector('workspace-repos')) {
      return
    }
    workspaceReposToggleSeq += 1
    if (workspaceReposTrailingRunning) {
      return
    }
    workspaceReposTrailingRunning = true
    const runLoop = async (): Promise<void> => {
      try {
        let committedSeq = 0
        while (!disposed && scheduler.isPanelActive() && committedSeq < workspaceReposToggleSeq) {
          const target = workspaceReposToggleSeq
          // Join any already-in-flight poll; if its snapshot still reflects the old collapse
          // state, execute one fresh collect so the new expanded/collapsed state commits promptly.
          const first = await isolator.collect('workspace-repos')
          const activeWsId = bus.getScope().workspaceId
          const desiredExpanded = activeWsId ? expandedReposMap[activeWsId] === true : false
          const firstData = first?.data as { additionalExpanded?: boolean } | null | undefined
          if (
            !disposed &&
            scheduler.isPanelActive() &&
            (!firstData || firstData.additionalExpanded !== desiredExpanded)
          ) {
            await isolator.collect('workspace-repos')
          }
          committedSeq = target
        }
      } finally {
        workspaceReposTrailingRunning = false
      }
    }
    void runLoop()
  }

  const triggerIssuesTrailingRefresh = (): void => {
    if (disposed || !scheduler.isPanelActive() || !isolator.getCollector('issues-and-prs')) {
      return
    }
    githubIssuesSeq += 1
    if (githubIssuesTrailingRunning) {
      return
    }
    githubIssuesTrailingRunning = true
    const runLoop = async (): Promise<void> => {
      try {
        let committedSeq = 0
        while (!disposed && scheduler.isPanelActive() && committedSeq < githubIssuesSeq) {
          const target = githubIssuesSeq
          // Join any pre-update in-flight collect, then run one fresh collect to commit updated cache/read state.
          await isolator.collect('issues-and-prs')
          if (!disposed && scheduler.isPanelActive()) {
            await isolator.collect('issues-and-prs')
          }
          committedSeq = target
        }
      } finally {
        githubIssuesTrailingRunning = false
      }
    }
    void runLoop()
  }

  const triggerReposTrailingRefresh = (): void => {
    if (disposed || !scheduler.isPanelActive() || !isolator.getCollector('workspace-repos')) {
      return
    }
    githubReposSeq += 1
    if (githubReposTrailingRunning) {
      return
    }
    githubReposTrailingRunning = true
    const runLoop = async (): Promise<void> => {
      try {
        let committedSeq = 0
        while (!disposed && scheduler.isPanelActive() && committedSeq < githubReposSeq) {
          const target = githubReposSeq
          await isolator.collect('workspace-repos')
          if (!disposed && scheduler.isPanelActive()) {
            await isolator.collect('workspace-repos')
          }
          committedSeq = target
        }
      } finally {
        githubReposTrailingRunning = false
      }
    }
    void runLoop()
  }

  const triggerGitHubCacheRefresh = (
    updatedCacheScopeKey: string | null,
    includeWorkspaceRepos: boolean
  ): void => {
    if (disposed || !scheduler.isPanelActive()) {
      return
    }
    if (updatedCacheScopeKey !== null) {
      const currentScope = bus.getScope()
      const activeCacheKey = makeGitHubCacheScopeKey(currentScope.workspaceId, currentScope.scopeKey)
      if (activeCacheKey !== updatedCacheScopeKey) {
        return
      }
    }
    triggerIssuesTrailingRefresh()
    if (includeWorkspaceRepos) {
      triggerReposTrailingRefresh()
    }
  }

  const useDefaultCollectors = options.collectors === undefined
  const collectors: readonly BlockCollector[] = useDefaultCollectors
    ? (() => {
        const sideChatsHost = createSideChatsHostAdapter(orca)
        statusBarController = createStatusBarController({
          bus,
          host: createStatusBarHostAdapter(orca)
        })
        githubCache = new GitHubCache({
          onCacheUpdated: (cacheScopeKey) => {
            triggerGitHubCacheRefresh(cacheScopeKey, true)
          },
          onBranchPrsChanged: (entries) => {
            if (disposed) {
              return
            }
            void orca.host
              .call('storage.set', {
                key: BRANCH_PR_STORAGE_KEY,
                value: entries as unknown as JsonValue
              })
              .catch(() => {})
          }
        })
        const sharedGitHubCache = githubCache
        contextUsageReader = new ContextUsageReader()
        sessionDbReader = new SessionDbReader()
        orchestrationDbReader = new OrchestrationDbReader()
        forkIndexCache = new ForkReverseIndexCache()
        return [
          createContextCollector({ usageReader: contextUsageReader }),
          createWorkspaceReposCollector({
            isAdditionalExpanded: (workspaceId: string) => expandedReposMap[workspaceId] === true,
            registerBranchTargets: (workspaceId, targets) => {
              sharedGitHubCache.registerBranchTargets(workspaceId, targets)
            },
            onBranchActivity: (workspaceId, owner, repo, headRefName) => {
              sharedGitHubCache.notifyBranchActivity(workspaceId, owner, repo, headRefName)
            },
            lookupBranchPr: (repoPath, branch) =>
              sharedGitHubCache.lookupBranchPr(repoPath, branch, bus.getScope().workspaceId)
          }),
          createIssuesAndPrsCollector({
            githubCache: sharedGitHubCache,
            getBranchPrReferences: (workspaceId: string) =>
              sharedGitHubCache.listWorkspaceBranchPrs(workspaceId).map((entry) => {
                const canonicalKey = `gh:${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}#pr:${entry.pr.number}`
                return {
                  id: canonicalKey,
                  canonicalKey,
                  kind: 'pr' as const,
                  provider: 'github',
                  number: entry.pr.number,
                  label: `#${entry.pr.number}`,
                  title: entry.title ?? `#${entry.pr.number}`,
                  url: entry.pr.url,
                  githubRef: {
                    owner: entry.owner,
                    repo: entry.repo,
                    kind: 'pr' as const,
                    number: entry.pr.number
                  },
                  inCurrentThread: true
                }
              }),
            getReadCount: (readKey: string) => issueReadStateMap[readKey]
          }),
          createTasksAndThreadsCollector({
            sideChatsHost,
            sessionDbReader,
            orchestrationDbReader,
            forkIndexCache,
            readRemoteActiveSessionId,
            liveStateTracker
          }),
          createQuotaCollector({
            listWorkspaceAgents: async (workspaceId: string): Promise<readonly WorkspaceAgentEntry[]> => {
              const agents = await sideChatsHost.listAgents(workspaceId)
              return agents.map((a) => ({
                agent: a.agent,
                stateStartedAt: a.stateStartedAt
              }))
            },
            onCacheUpdated: () => {
              triggerQuotaCacheCommit()
            }
          }),
          createMachineCollector({
            historyStore,
            historyStorage,
            isPanelActive: () => scheduler.isPanelActive(),
            getCurrentPollIntervalMs: () =>
              scheduler.getBlockPollInterval('machine') ?? MACHINE_POLL_INTERVAL_MS,
            onBeaconLine: (line) => {
              try {
                orca.log(line)
              } catch {
                // Non-fatal beacon logging failure.
              }
            },
            remoteHistoryRegistry
          }),
          statusBarController.collector
        ]
      })()
    : options.collectors!

  for (const collector of collectors) {
    scheduler.register(collector)
  }

  const pushSnapshot = (snapshot: BlockSnapshot) => {
    if (!scheduler.isPanelActive()) {
      return
    }
    try {
      const payload: BlockUpdatedEvent = { runtimeId: bus.runtimeId, snapshot }
      orca.panels.post(IPC_EVENTS.BLOCK_UPDATED, payload as unknown as JsonValue)
    } catch {
      // Never let a transient panel post failure crash the worker.
    }
  }

  const unsubSnapshot = isolator.onSnapshot(pushSnapshot)
  disposables.push({ dispose: unsubSnapshot })

  const unsubScope = bus.onScopeChange((scope) => {
    if (!scheduler.isPanelActive()) {
      return
    }
    try {
      const payload: ScopeChangedEvent = { runtimeId: bus.runtimeId, scope }
      orca.panels.post(IPC_EVENTS.SCOPE_CHANGED, payload as unknown as JsonValue)
    } catch {
      // Best-effort scope notification.
    }
  })
  disposables.push({ dispose: unsubScope })

  disposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      scheduler.recordActivity()
      if (disposed) {
        return
      }
      const scope = bus.getScope()
      const hasWorkspaceCandidate = Boolean(
        (typeof payload?.workspaceListId === 'string' && payload.workspaceListId.trim().length > 0) ||
          (typeof payload?.workspaceId === 'string' && payload.workspaceId.trim().length > 0)
      )

      let matchesWorkspace = false
      if (hasWorkspaceCandidate) {
        matchesWorkspace = bus.matchesActiveWorkspace({
          workspaceId: payload?.workspaceId,
          workspaceListId: payload?.workspaceListId
        })
      } else {
        const latestTasks = isolator.getSnapshot('tasks-and-threads')?.data as
          | TasksAndThreadsData
          | null
          | undefined
        const tree = latestTasks?.threadTree
        const sid = typeof payload?.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : null
        const tid = typeof payload?.terminalId === 'string' && payload.terminalId.trim() ? payload.terminalId.trim() : null
        if (tree && (sid || tid)) {
          matchesWorkspace =
            treeContainsIdentity(tree.current, sid, tid) ||
            Boolean(tree.roots?.some((root) => treeContainsIdentity(root, sid, tid)))
        }
      }

      liveStateTracker.recordEvent(
        {
          sessionId: payload?.sessionId,
          terminalId: payload?.terminalId,
          paneKey: payload?.paneKey,
          state: payload?.state,
          outcome: payload?.mainAgent?.outcome,
          receivedAt: typeof payload?.receivedAt === 'number' ? payload.receivedAt : Date.now()
        },
        { sessionId: matchesWorkspace ? scope.sessionId : null }
      )

      if (!matchesWorkspace || !scheduler.isPanelActive()) {
        return
      }

      if (isolator.getCollector('tasks-and-threads')) {
        isolator.patchLatestSnapshot<TasksAndThreadsData>(
          'tasks-and-threads',
          scope.scopeKey,
          scope.generation,
          (prev) => liveStateTracker.applyToData(prev, scope.sessionId)
        )
        if (sideChatsRefreshTimer !== null) {
          clearTimeout(sideChatsRefreshTimer)
        }
        sideChatsRefreshTimer = setTimeout(() => {
          sideChatsRefreshTimer = null
          triggerSideChatsRefresh()
        }, 50)
      }

      if (
        scope.hostConfirmedLocal &&
        !scope.isRemote &&
        (payload?.state === 'working' || payload?.state === 'done') &&
        isolator.getCollector('context')
      ) {
        if (contextEventRefreshTimer !== null) {
          clearTimeout(contextEventRefreshTimer)
        }
        contextEventRefreshTimer = setTimeout(() => {
          contextEventRefreshTimer = null
          if (!disposed && scheduler.isPanelActive()) {
            void isolator.collect('context')
          }
        }, 150)
        contextEventRefreshTimer.unref?.()
      }
    })
  )

  disposables.push(
    orca.panels.handle(
      IPC_METHODS.PRESENCE,
      async (input: JsonValue | undefined, context: PanelRequestContext) => {
        const parsed = parsePresenceRequest(input)
        if (!parsed) {
          throw makeInvalidParamsError('Invalid ui.presence request payload')
        }
        const callerId = context.panel?.id || parsed.clientId
        // Push the current live scope when a panel first establishes its presence lease
        // so switches between snapshot.getAll and ui.presence (or initial snapshot errors) never leave stale bindings.
        if (parsed.leaseGeneration === 0) {
          try {
            const scopePayload: ScopeChangedEvent = {
              runtimeId: bus.runtimeId,
              scope: bus.getScope()
            }
            orca.panels.post(IPC_EVENTS.SCOPE_CHANGED, scopePayload as unknown as JsonValue)
          } catch {
            // Best-effort scope sync on initial presence.
          }
        }
        return (await scheduler.handlePresence(
          parsed,
          callerId,
          context.signal
        )) as unknown as JsonValue
      }
    )
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.SNAPSHOT_GET_ALL, () => {
      const response: SnapshotGetAllResponse = {
        runtimeId: bus.runtimeId,
        scope: bus.getScope(),
        snapshots: sanitizeSnapshotMapForIpc(isolator.getAllSnapshots())
      }
      return response as unknown as JsonValue
    })
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.BLOCK_REFRESH, async (input: JsonValue | undefined) => {
      const parsed = parseBlockRefreshRequest(input)
      if (!parsed) {
        throw makeInvalidParamsError('Invalid block.refresh request payload')
      }
      const genBefore = bus.getScope().generation
      let snapshot = await isolator.retry(parsed.blockId)
      // If the block itself advanced scope generation (e.g. Context discovering a new active thread),
      // re-collect once on the fresh generation instead of reporting ok: false.
      if (snapshot === null && !disposed && bus.getScope().generation !== genBefore) {
        snapshot = await isolator.collect(parsed.blockId, { manual: true })
      }
      const response: BlockRefreshResponse = {
        ok: snapshot !== null,
        runtimeId: bus.runtimeId,
        snapshot
      }
      return response as unknown as JsonValue
    })
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.WORKSPACE_REPOS_SET_EXPANDED, (input: JsonValue | undefined) => {
      const parsed = parseWorkspaceReposToggleRequest(input)
      if (!parsed) {
        throw makeInvalidParamsError('Invalid workspaceRepos.setExpanded request payload')
      }
      const prevExpanded = expandedReposMap[parsed.workspaceId] === true
      expandedReposMap = updateExpandedLruMap(
        expandedReposMap,
        parsed.workspaceId,
        parsed.expanded,
        MAX_EXPANDED_LRU_ENTRIES
      )
      if (prevExpanded !== parsed.expanded && bus.getScope().workspaceId === parsed.workspaceId) {
        triggerWorkspaceReposRefresh()
      }
      return { ok: true } as unknown as JsonValue
    })
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.ISSUES_MARK_READ, (input: JsonValue | undefined) => {
      const parsed = parseIssueMarkReadRequest(input)
      if (!parsed) {
        throw makeInvalidParamsError('Invalid issuesAndPrs.markRead request payload')
      }
      const prev = issueReadStateMap[parsed.readKey]
      const nextCount = prev !== undefined ? Math.max(prev, parsed.commentCount) : parsed.commentCount
      issueReadStateMap = updateReadStateMap(
        issueReadStateMap,
        parsed.readKey,
        nextCount,
        MAX_READ_STATE_ENTRIES
      )
      if (prev !== nextCount && isolator.getCollector('issues-and-prs')) {
        // Only refresh Issues & PRs; do not run Block 2 Git commands on Issue read-state changes.
        triggerGitHubCacheRefresh(null, false)
      }
      return { ok: true } as unknown as JsonValue
    })
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.HOST_GET_HISTORY, (input: JsonValue | undefined) => {
      const parsed = parseHostHistoryRequest(input)
      if (!parsed) {
        throw makeInvalidParamsError('Invalid host.getHistory request payload')
      }
      const scope = bus.getScope()
      if (scope.isRemote || !scope.hostConfirmedLocal) {
        const latestMachine = isolator.getSnapshot('machine')
        const machineData = latestMachine?.data as MachineBlockData | null | undefined
        const envId = scope.environmentId?.trim() ?? ''
        const canServeRemoteHistory = Boolean(
          envId &&
            machineData?.supportsHistory === true &&
            remoteHistoryRegistry.hasHistory(envId)
        )
        const remoteHistory = canServeRemoteHistory
          ? remoteHistoryRegistry.query(envId, parsed.range)
          : null
        const response: HostHistoryIpcResponse = {
          ok: true,
          runtimeId: bus.runtimeId,
          scopeKey: scope.scopeKey,
          generation: scope.generation,
          hostLabel: scope.hostLabel,
          diskVolumeKey: null,
          history: remoteHistory
        }
        return response as unknown as JsonValue
      }
      const history = historyStore.query(parsed.range)
      const response: HostHistoryIpcResponse = {
        ok: true,
        runtimeId: bus.runtimeId,
        scopeKey: scope.scopeKey,
        generation: scope.generation,
        hostLabel: scope.hostLabel,
        diskVolumeKey: history.diskVolumeKey,
        history
      }
      return response as unknown as JsonValue
    })
  )

  const assertActiveScope = (
    expectedGeneration: number,
    targetWorkspaceId: string | null
  ): void => {
    const scope = bus.getScope()
    if (scope.generation !== expectedGeneration) {
      throw makeConflictError('Scope changed while action was pending')
    }
    if (scope.workspaceId !== targetWorkspaceId) {
      throw makeConflictError('Target workspace does not match active workspace')
    }
  }

  disposables.push(
    orca.panels.handle(
      IPC_METHODS.ACTION_FOCUS_TERMINAL,
      async (input: JsonValue | undefined): Promise<JsonValue> => {
        const parsed = parseFocusTerminalRequest(input)
        if (!parsed) {
          throw makeInvalidParamsError('Invalid action.focusTerminal request payload')
        }
        assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)
        try {
          let belongs = false
          try {
            const termList = (await orca.host.call('terminal.list', {
              workspaceId: parsed.targetWorkspaceId
            })) as { terminals?: ReadonlyArray<{ id?: string }> } | null
            if (Array.isArray(termList?.terminals)) {
              belongs = termList.terminals.some((t) => t?.id === parsed.terminalId)
            }
          } catch {
            // Fall back to agents.list check below.
          }
          if (!belongs) {
            try {
              const agentList = (await orca.host.call('agents.list', {
                workspaceId: parsed.targetWorkspaceId
              })) as { agents?: ReadonlyArray<{ terminalId?: string | null }> } | null
              if (Array.isArray(agentList?.agents)) {
                belongs = agentList.agents.some((a) => a?.terminalId === parsed.terminalId)
              }
            } catch {
              // Ownership could not be confirmed.
            }
          }
          if (!belongs) {
            throw makeConflictError('Terminal does not belong to target workspace')
          }
          // Re-verify active scope after async lookups before focusing the terminal.
          assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)
          const res = (await orca.host.call('terminal.focus', {
            terminalId: parsed.terminalId
          })) as { focused?: boolean } | null
          const liveScope = bus.getScope()
          if (
            res?.focused === true &&
            liveScope.workspaceId === parsed.targetWorkspaceId &&
            liveStateTracker.markRead({ terminalId: parsed.terminalId })
          ) {
            isolator.patchLatestSnapshot<TasksAndThreadsData>(
              'tasks-and-threads',
              liveScope.scopeKey,
              liveScope.generation,
              (prev) => liveStateTracker.applyToData(prev, liveScope.sessionId)
            )
          }
          const out: ActionFocusTerminalResult = {
            ok: true,
            focused: Boolean(res?.focused)
          }
          return out as unknown as JsonValue
        } catch (err) {
          if ((err as { code?: string })?.code === 'conflict') {
            throw err
          }
          const out: ActionFocusTerminalResult = {
            ok: false,
            error: safeTruncateErrorMessage(err)
          }
          return out as unknown as JsonValue
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      IPC_METHODS.ACTION_RESUME_SESSION,
      async (input: JsonValue | undefined): Promise<JsonValue> => {
        const parsed = parseResumeSessionRequest(input)
        if (!parsed) {
          throw makeInvalidParamsError('Invalid action.resumeSession request payload')
        }
        assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)
        try {
          const res = (await orca.host.call('agent.resume', {
            workspaceId: parsed.targetWorkspaceId,
            agent: parsed.agent as Parameters<OrcaWorkerApi['host']['call']>[1] extends { agent: infer A }
              ? A
              : never,
            sessionId: parsed.resumeSessionId
          } as never)) as { terminalId?: string; started?: boolean } | null
          let focused = false
          if (res?.terminalId) {
            const live = bus.getScope()
            if (
              live.generation === parsed.expectedGeneration &&
              live.workspaceId === parsed.targetWorkspaceId
            ) {
              try {
                const focusRes = (await orca.host.call('terminal.focus', {
                  terminalId: res.terminalId
                })) as { focused?: boolean } | null
                focused = Boolean(focusRes?.focused)
              } catch {
                // Best-effort focus after resume.
              }
            }
          }
          const out: ActionResumeSessionResult = {
            ok: true,
            ...(res?.terminalId ? { terminalId: res.terminalId } : {}),
            started: Boolean(res?.started),
            focused
          }
          return out as unknown as JsonValue
        } catch (err) {
          if ((err as { code?: string })?.code === 'conflict') {
            throw err
          }
          const out: ActionResumeSessionResult = {
            ok: false,
            error: safeTruncateErrorMessage(err)
          }
          return out as unknown as JsonValue
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      IPC_METHODS.ACTION_RESUME_IN_WORKTREE,
      async (input: JsonValue | undefined): Promise<JsonValue> => {
        const parsed = parseResumeInWorktreeRequest(input)
        if (!parsed) {
          throw makeInvalidParamsError('Invalid action.resumeInNewWorktree request payload')
        }
        assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)
        try {
          const wsList = (await orca.host.call('workspace.list')) as {
            workspaces?: ReadonlyArray<WorkspaceListEntryInput>
          } | null
          const targetWs = Array.isArray(wsList?.workspaces)
            ? wsList.workspaces.find((w) => w.id === parsed.targetWorkspaceId) ?? null
            : null
          if (!targetWs || targetWs.kind === 'folder' || !targetWs.projectId) {
            const out: ActionResumeInWorktreeResult = {
              ok: false,
              status: 'failed',
              error: 'Resume in new worktree requires a Git project workspace'
            }
            return out as unknown as JsonValue
          }

          // Guard against creating an orphan worktree when the session is already running.
          try {
            const existingAgents = (await orca.host.call('agents.list', {
              workspaceId: parsed.targetWorkspaceId
            })) as {
              agents?: ReadonlyArray<{ sessionId?: string | null; terminalId?: string | null }>
            } | null
            const running = Array.isArray(existingAgents?.agents)
              ? existingAgents.agents.find(
                  (a) => a?.sessionId === parsed.resumeSessionId && Boolean(a.terminalId)
                )
              : undefined
            if (running?.terminalId) {
              assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)
              let focused = false
              try {
                const focusRes = (await orca.host.call('terminal.focus', {
                  terminalId: running.terminalId
                })) as { focused?: boolean } | null
                focused = Boolean(focusRes?.focused)
              } catch {
                // Best-effort focus.
              }
              const out: ActionResumeInWorktreeResult = {
                ok: true,
                status: 'already-running',
                workspaceId: parsed.targetWorkspaceId,
                terminalId: running.terminalId,
                started: false,
                focused
              }
              return out as unknown as JsonValue
            }
          } catch (lookupErr) {
            if ((lookupErr as { code?: string })?.code === 'conflict') {
              throw lookupErr
            }
            // Proceed to create if agent list lookup is unavailable.
          }

          // Re-verify active scope immediately before the first mutating side effect (workspace.create).
          assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)

          const createParams: {
            projectId: string
            hostId?: string
            name: string
            open: boolean
          } = {
            projectId: targetWs.projectId,
            name: deriveWorktreeNameFromTitle(parsed.title, parsed.resumeSessionId),
            open: true
          }
          if (targetWs.hostId !== null && targetWs.hostId !== undefined) {
            createParams.hostId = targetWs.hostId
          }

          const created = (await orca.host.call('workspace.create', createParams)) as {
            workspaceId?: string
          } | null
          const createdWorkspaceId = created?.workspaceId
          if (!createdWorkspaceId) {
            const out: ActionResumeInWorktreeResult = {
              ok: false,
              status: 'failed',
              error: 'Failed to create new worktree'
            }
            return out as unknown as JsonValue
          }

          try {
            const resumed = (await orca.host.call('agent.resume', {
              workspaceId: createdWorkspaceId,
              agent: parsed.agent,
              sessionId: parsed.resumeSessionId
            } as never)) as { terminalId?: string; started?: boolean } | null
            if (!resumed || resumed.started === false) {
              const out: ActionResumeInWorktreeResult = {
                ok: false,
                status: 'partial-workspace-created',
                workspaceId: createdWorkspaceId,
                ...(resumed?.terminalId ? { terminalId: resumed.terminalId } : {}),
                started: false,
                error: 'Worktree created, but session is already active elsewhere or did not start'
              }
              return out as unknown as JsonValue
            }
            let focused = false
            if (resumed.terminalId) {
              const liveWsId = bus.getScope().workspaceId
              // Only focus if the user is still on the newly created or originating workspace.
              if (liveWsId === createdWorkspaceId || liveWsId === parsed.targetWorkspaceId) {
                try {
                  const focusRes = (await orca.host.call('terminal.focus', {
                    terminalId: resumed.terminalId
                  })) as { focused?: boolean } | null
                  focused = Boolean(focusRes?.focused)
                } catch {
                  // Best-effort focus.
                }
              }
            }
            const out: ActionResumeInWorktreeResult = {
              ok: true,
              status: 'resumed',
              workspaceId: createdWorkspaceId,
              ...(resumed.terminalId ? { terminalId: resumed.terminalId } : {}),
              started: true,
              focused
            }
            return out as unknown as JsonValue
          } catch (resumeErr) {
            const out: ActionResumeInWorktreeResult = {
              ok: false,
              status: 'partial-workspace-created',
              workspaceId: createdWorkspaceId,
              error: `Worktree created, but resume failed: ${safeTruncateErrorMessage(resumeErr)}`
            }
            return out as unknown as JsonValue
          }
        } catch (err) {
          if ((err as { code?: string })?.code === 'conflict') {
            throw err
          }
          const out: ActionResumeInWorktreeResult = {
            ok: false,
            status: 'failed',
            error: safeTruncateErrorMessage(err)
          }
          return out as unknown as JsonValue
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      IPC_METHODS.ACTION_RUN_COMMAND,
      async (input: JsonValue | undefined): Promise<JsonValue> => {
        const parsed = parseRunCommandRequest(input)
        if (!parsed) {
          throw makeInvalidParamsError('Invalid action.runCommand request payload')
        }
        assertActiveScope(parsed.expectedGeneration, parsed.targetWorkspaceId)
        try {
          const res = (await orca.host.call('commands.run', {
            action: parsed.action
          })) as { ran?: boolean } | null
          const out: ActionRunCommandResult = {
            ok: true,
            ran: Boolean(res?.ran)
          }
          return out as unknown as JsonValue
        } catch (err) {
          if ((err as { code?: string })?.code === 'conflict') {
            throw err
          }
          const out: ActionRunCommandResult = {
            ok: false,
            error: safeTruncateErrorMessage(err)
          }
          return out as unknown as JsonValue
        }
      }
    )
  )

  if (useDefaultCollectors) {
    // Hydrate persisted Additional Repos collapse state (non-fatal if storage is unavailable).
    try {
      const stored = (await orca.host.call('storage.get', {
        key: ADDITIONAL_EXPANDED_STORAGE_KEY
      })) as { value?: unknown } | null
      expandedReposMap = sanitizeExpandedLruMap(stored?.value, MAX_EXPANDED_LRU_ENTRIES)
    } catch {
      expandedReposMap = {}
    }

    // Hydrate persisted Issue read-state baselines (non-fatal if storage is unavailable).
    try {
      const storedRead = (await orca.host.call('storage.get', {
        key: ISSUES_READ_STATE_STORAGE_KEY
      })) as { value?: unknown } | null
      issueReadStateMap = sanitizeReadStateMap(storedRead?.value, MAX_READ_STATE_ENTRIES)
    } catch {
      issueReadStateMap = {}
    }

    // Hydrate persisted branch PR cache for zero-gap startup display (non-fatal if storage is unavailable).
    if (githubCache) {
      try {
        const storedBranchPrs = (await orca.host.call('storage.get', {
          key: BRANCH_PR_STORAGE_KEY
        })) as { value?: unknown } | null
        githubCache.hydrateBranchPrs(storedBranchPrs?.value)
      } catch {
        // Non-fatal; start with empty in-memory branch PR cache.
      }
    }

    // Hydrate persisted 3-tier host resource history (non-fatal if storage is unavailable).
    try {
      await historyStore.hydrate(historyStorage)
    } catch {
      // Non-fatal; start with empty in-memory history.
    }
  }

  await bus.start(createHostAdapter(orca))
  if (statusBarController) {
    // Attach listeners synchronously; let scheduler.start() drive initial baseline under FaultIsolator timeout.
    statusBarController.attachListeners()
  } else {
    // Softly initialize status bar text for custom test runtimes without StatusBarController.
    try {
      await orca.host.call('statusBar.update', {
        id: 'summary-card-status',
        text: 'Summary Card',
        tooltip: 'Summary Card ready',
        tone: 'neutral',
        visible: true
      })
    } catch {
      // Non-fatal outside desktop UI.
    }
  }
  scheduler.start()

  // Watch Orca's local profile-state.db directory for tab switches within the same
  // workspace so active thread changes propagate to Summary Card in ~100 ms instead of
  // waiting for the 1.8 s context poll interval.
  if (useDefaultCollectors) {
    try {
      const profileDbPath = resolveActiveProfileStateDb(resolveOrcaUserDataDir())
      if (profileDbPath) {
        const profileDir = path.dirname(profileDbPath)
        const profileBase = path.basename(profileDbPath)
        profileStateWatcher = fsWatch(profileDir, { persistent: false }, (_eventType, filename) => {
          if (disposed || !scheduler.isPanelActive()) {
            return
          }
          if (typeof filename === 'string' && !filename.startsWith(profileBase)) {
            return
          }
          if (profileStateDebounceTimer !== null) {
            clearTimeout(profileStateDebounceTimer)
          }
          profileStateDebounceTimer = setTimeout(() => {
            profileStateDebounceTimer = null
            if (disposed || !scheduler.isPanelActive()) {
              return
            }
            void isolator.collect('context')
          }, 75)
          profileStateDebounceTimer.unref?.()
        })
        profileStateWatcher.on('error', () => {
          // Non-fatal: periodic context polling remains as fallback.
        })
      }
    } catch {
      // Non-fatal when profile directory does not exist yet.
    }
  }

  return {
    bus,
    isolator,
    scheduler,
    dispose(): Promise<void> {
      if (disposePromise) {
        return disposePromise
      }
      disposed = true
      if (sideChatsRefreshTimer !== null) {
        clearTimeout(sideChatsRefreshTimer)
        sideChatsRefreshTimer = null
      }
      if (contextEventRefreshTimer !== null) {
        clearTimeout(contextEventRefreshTimer)
        contextEventRefreshTimer = null
      }
      if (profileStateDebounceTimer !== null) {
        clearTimeout(profileStateDebounceTimer)
        profileStateDebounceTimer = null
      }
      if (profileStateWatcher !== null) {
        try {
          profileStateWatcher.close()
        } catch {
          // Best-effort watcher cleanup.
        }
        profileStateWatcher = null
      }
      // Abort scheduler and in-flight collectors first so no concurrent writes race the final flush.
      scheduler.dispose()
      isolator.dispose()

      disposePromise = (async () => {
        let flushTimeout: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            historyStore.maybeFlush(historyStorage, true),
            new Promise<void>((resolve) => {
              flushTimeout = setTimeout(resolve, HOST_HISTORY_FLUSH_TIMEOUT_MS)
            })
          ])
        } catch {
          // Swallow flush errors so worker shutdown never fails or hangs.
        } finally {
          if (flushTimeout !== null) {
            clearTimeout(flushTimeout)
          }
        }
        statusBarController?.dispose()
        githubCache?.dispose()
        contextUsageReader?.invalidate()
        sessionDbReader?.invalidate()
        orchestrationDbReader?.invalidate()
        forkIndexCache?.invalidate()
        remoteHistoryRegistry.clear()
        liveStateTracker.clear()
        bus.dispose()
        while (disposables.length > 0) {
          try {
            disposables.pop()?.dispose()
          } catch {
            // Best-effort cleanup.
          }
        }
      })()
      return disposePromise
    }
  }
}

let activeRuntime: WorkerRuntime | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeRuntime) {
    const previous = activeRuntime
    activeRuntime = null
    await previous.dispose()
  }
  activeRuntime = await createWorkerRuntime(orca)
  orca.log('summary-card worker activated')
}

export async function deactivate(): Promise<void> {
  if (activeRuntime) {
    const previous = activeRuntime
    activeRuntime = null
    await previous.dispose()
  }
}
