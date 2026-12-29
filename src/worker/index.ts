import type { Disposable, JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { BlockCollector, BlockSnapshot } from '../core/block-contract.ts'
import { createContextCollector } from '../blocks/context/collector.ts'
import { createIssuesAndPrsCollector } from '../blocks/issues-and-prs/collector.ts'
import {
  ISSUES_READ_STATE_STORAGE_KEY,
  MAX_READ_STATE_ENTRIES,
  sanitizeReadStateMap,
  updateReadStateMap,
  type IssueReadStateMap
} from '../blocks/issues-and-prs/read-state.ts'
import { createMachineCollector } from '../blocks/machine/collector.ts'
import { createQuotaCollector, type WorkspaceAgentEntry } from '../blocks/quota/collector.ts'
import {
  createStatusBarController,
  type StatusBarController,
  type StatusBarHostAdapter,
  type StatusBarWorkspaceListResult
} from '../blocks/status-bar/collector.ts'
import { createTasksAndThreadsCollector } from '../blocks/tasks-and-threads/collector.ts'
import { OrchestrationDbReader } from '../blocks/tasks-and-threads/orchestration-db.ts'
import { SessionDbReader } from '../blocks/tasks-and-threads/session-db.ts'
import type { SideChatsHostAdapter } from '../blocks/tasks-and-threads/side-chats-collector.ts'
import { ForkReverseIndexCache } from '../blocks/tasks-and-threads/thread-tree-collector.ts'
import type { AgentListEntry } from '../blocks/tasks-and-threads/types.ts'
import { createWorkspaceReposCollector } from '../blocks/workspace-repos/collector.ts'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  sanitizeExpandedLruMap,
  updateExpandedLruMap,
  type ExpandedByWorkspaceMap
} from '../blocks/workspace-repos/expanded-state.ts'
import { ContextBus, type ContextBusHostAdapter, type WorkspaceContextInput, type WorkspaceListEntryInput } from '../core/context-bus.ts'
import { FaultIsolator, type FaultIsolatorOptions } from '../core/fault-isolator.ts'
import { GitHubCache, makeGitHubCacheScopeKey } from '../core/github-cache.ts'
import {
  IPC_EVENTS,
  IPC_METHODS,
  parseBlockRefreshRequest,
  parseIssueMarkReadRequest,
  parsePresenceRequest,
  parseWorkspaceReposToggleRequest,
  sanitizeSnapshotMapForIpc,
  type BlockRefreshResponse,
  type BlockUpdatedEvent,
  type ScopeChangedEvent,
  type SnapshotGetAllResponse
} from '../core/ipc.ts'
import { BlockScheduler, type BlockSchedulerOptions } from '../core/scheduler.ts'

export interface WorkerRuntimeOptions {
  readonly collectors?: readonly BlockCollector[]
  readonly isolatorOptions?: FaultIsolatorOptions
  readonly schedulerOptions?: BlockSchedulerOptions
}

export interface WorkerRuntime {
  readonly bus: ContextBus
  readonly isolator: FaultIsolator
  readonly scheduler: BlockScheduler
  dispose(): void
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

export async function createWorkerRuntime(
  orca: OrcaWorkerApi,
  options: WorkerRuntimeOptions = {}
): Promise<WorkerRuntime> {
  const disposables: Disposable[] = []
  const bus = new ContextBus()
  const isolator = new FaultIsolator(bus, options.isolatorOptions)
  const scheduler = new BlockScheduler(bus, isolator, options.schedulerOptions)

  let disposed = false
  let sideChatsRefreshTimer: ReturnType<typeof setTimeout> | null = null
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
  let sessionDbReader: SessionDbReader | null = null
  let orchestrationDbReader: OrchestrationDbReader | null = null
  let forkIndexCache: ForkReverseIndexCache | null = null
  let expandedReposMap: ExpandedByWorkspaceMap = {}
  let issueReadStateMap: IssueReadStateMap = {}

  const triggerSideChatsRefresh = (): void => {
    if (disposed || !scheduler.isPanelActive() || !isolator.getCollector('tasks-and-threads')) {
      return
    }
    const targetSeq = ++sideChatsEventSeq
    if (sideChatsTrailingRunning) {
      return
    }
    sideChatsTrailingRunning = true
    const runLoop = async (): Promise<void> => {
      try {
        let lastRunSeq = 0
        while (!disposed && scheduler.isPanelActive() && lastRunSeq < sideChatsEventSeq) {
          // Await any already-in-flight run (e.g. from panel wake), then run one fresh collect
          // if a new event arrived before or during that run.
          const beforeSeq = sideChatsEventSeq
          await isolator.collect('tasks-and-threads')
          if (lastRunSeq === 0 && targetSeq <= beforeSeq) {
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
          }
        })
        const sharedGitHubCache = githubCache
        sessionDbReader = new SessionDbReader()
        orchestrationDbReader = new OrchestrationDbReader()
        forkIndexCache = new ForkReverseIndexCache()
        return [
          createContextCollector(),
          createWorkspaceReposCollector({
            isAdditionalExpanded: (workspaceId: string) => expandedReposMap[workspaceId] === true,
            registerBranchTargets: (workspaceId, targets) => {
              sharedGitHubCache.registerBranchTargets(workspaceId, targets)
            },
            lookupBranchPr: (repoPath, branch) =>
              sharedGitHubCache.lookupBranchPr(repoPath, branch, bus.getScope().workspaceId)
          }),
          createIssuesAndPrsCollector({
            githubCache: sharedGitHubCache,
            getReadCount: (readKey: string) => issueReadStateMap[readKey]
          }),
          createTasksAndThreadsCollector({
            sideChatsHost,
            sessionDbReader,
            orchestrationDbReader,
            forkIndexCache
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
          createMachineCollector(),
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
      if (!disposed && scheduler.isPanelActive() && isolator.getCollector('tasks-and-threads')) {
        const activeWsId = bus.getScope().workspaceId
        const eventWsId = payload?.workspaceListId || payload?.workspaceId || null
        // Skip unrelated workspace churn; refresh when event matches active workspace or lacks workspaceId.
        if (eventWsId && activeWsId && eventWsId !== activeWsId) {
          return
        }
        if (sideChatsRefreshTimer !== null) {
          clearTimeout(sideChatsRefreshTimer)
        }
        sideChatsRefreshTimer = setTimeout(() => {
          sideChatsRefreshTimer = null
          triggerSideChatsRefresh()
        }, 250)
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

  return {
    bus,
    isolator,
    scheduler,
    dispose() {
      if (disposed) {
        return
      }
      disposed = true
      if (sideChatsRefreshTimer !== null) {
        clearTimeout(sideChatsRefreshTimer)
        sideChatsRefreshTimer = null
      }
      statusBarController?.dispose()
      githubCache?.dispose()
      sessionDbReader?.invalidate()
      orchestrationDbReader?.invalidate()
      forkIndexCache?.invalidate()
      scheduler.dispose()
      isolator.dispose()
      bus.dispose()
      while (disposables.length > 0) {
        try {
          disposables.pop()?.dispose()
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}

let activeRuntime: WorkerRuntime | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
  activeRuntime = await createWorkerRuntime(orca)
  orca.log('summary-card worker activated')
}

export function deactivate(): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
}
