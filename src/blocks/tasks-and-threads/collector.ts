import {
  DEFAULT_BLOCK_TIMEOUT_MS,
  MAX_BLOCK_SNAPSHOT_BYTES,
  MAX_BLOCK_SNAPSHOT_DEPTH,
  MAX_BLOCK_SNAPSHOT_OBJECTS,
  type BlockCollectContext,
  type BlockCollector,
  type BlockCollectResult
} from '../../core/block-contract.ts'
import { measureHostPayloadCost, safeTruncateErrorMessage } from '../../core/ipc.ts'
import { extractCurrentTaskFromSessionDb } from './current-task-collector.ts'
import { SESSION_DB_POLL_INTERVAL_MS, type SessionDbReader } from './session-db.ts'
import {
  collectSideChats,
  normalizeSideChatState,
  type SideChatsHostAdapter
} from './side-chats-collector.ts'
import {
  collectLineageSessionIds,
  extractThreadTreeFromSessionDb,
  findLineageExcludedSessionIds,
  ForkReverseIndexCache,
  resolveAgentNativeSessions,
  type ResolvedNativeSession
} from './thread-tree-collector.ts'
import type {
  AgentListEntry,
  CurrentTaskData,
  SideChatState,
  TasksAndThreadsData,
  TasksAndThreadsSubSection,
  ThreadTreeData,
  ThreadTreeNode
} from './types.ts'

export interface TasksAndThreadsSubCollectors {
  readonly collectCurrentTask?: (ctx: BlockCollectContext) => Promise<CurrentTaskData | null>
  readonly collectThreadTree?: (ctx: BlockCollectContext) => Promise<ThreadTreeData | null>
}

export interface TasksAndThreadsCollectorOptions extends TasksAndThreadsSubCollectors {
  readonly sideChatsHost: SideChatsHostAdapter
  readonly sessionDbReader?: SessionDbReader
  readonly forkIndexCache?: ForkReverseIndexCache
  readonly pollIntervalMs?: number
}

const SUB_SECTION_LABELS: Record<TasksAndThreadsSubSection, string> = {
  currentTask: 'Current Task',
  sideChats: 'Side chats',
  threadTree: 'Thread Tree'
}

const SUB_COLLECTOR_TIMEOUT_MS = Math.max(500, DEFAULT_BLOCK_TIMEOUT_MS - 500)

interface SharedDbCycleOutput {
  readonly currentTask: CurrentTaskData | null
  readonly currentTaskError: string | null
  readonly threadTree: ThreadTreeData | null
  readonly threadTreeError: string | null
  readonly lineageExcludedIds: readonly string[]
  readonly resolvedNativeSessions: readonly ResolvedNativeSession[]
}

const MAX_COMBINED_DATA_BYTES = MAX_BLOCK_SNAPSHOT_BYTES - 4_096
const MAX_COMBINED_DATA_OBJECTS = MAX_BLOCK_SNAPSHOT_OBJECTS - 32
const MAX_COMBINED_DATA_DEPTH = MAX_BLOCK_SNAPSHOT_DEPTH - 2

function fitsWithinBlockBudget(data: TasksAndThreadsData): boolean {
  try {
    const serialized = JSON.stringify(data)
    if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_COMBINED_DATA_BYTES) {
      return false
    }
    const cost = measureHostPayloadCost(
      data,
      MAX_COMBINED_DATA_BYTES,
      MAX_COMBINED_DATA_OBJECTS,
      MAX_COMBINED_DATA_DEPTH
    )
    return cost.ok
  } catch {
    return false
  }
}

function runSubCollector<T>(
  fn: () => Promise<T | null>,
  label: string,
  timeoutMs: number = SUB_COLLECTOR_TIMEOUT_MS
): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) {
        return
      }
      settled = true
      reject(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    try {
      Promise.resolve(fn()).then(
        (value) => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          resolve(value === undefined ? null : value)
        },
        (err) => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          reject(err)
        }
      )
    } catch (err) {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      reject(err)
    }
  })
}

function buildDegradedReason(
  subErrors: Partial<Record<TasksAndThreadsSubSection, string>>
): string {
  const keys = Object.keys(subErrors) as TasksAndThreadsSubSection[]
  const labels = keys.map((key) => SUB_SECTION_LABELS[key])
  return `${labels.join(', ')} unavailable`
}

function buildSessionStateMap(
  rawAgents: readonly AgentListEntry[] | null,
  resolvedByNativeId?: ReadonlyMap<string, readonly ResolvedNativeSession[]>
): ReadonlyMap<string, SideChatState> {
  const map = new Map<string, SideChatState>()
  if (!rawAgents) {
    return map
  }
  for (const entry of rawAgents) {
    const sid = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
    if (!sid) {
      continue
    }
    const normalized = normalizeSideChatState(entry.state)
    map.set(sid, normalized)
    const matches = resolvedByNativeId?.get(sid)
    if (matches) {
      for (const resolved of matches) {
        map.set(resolved.orcaSessionId, normalized)
      }
    }
  }
  return map
}

function enrichRawAgentsWithTitles(
  rawAgents: readonly AgentListEntry[],
  resolvedByNativeId: ReadonlyMap<string, readonly ResolvedNativeSession[]>
): readonly AgentListEntry[] {
  if (resolvedByNativeId.size === 0) {
    return rawAgents
  }
  return rawAgents.map((entry) => {
    const existingTitle = typeof entry.title === 'string' ? entry.title.trim() : ''
    if (existingTitle.length > 0) {
      return entry
    }
    const sid = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
    if (!sid) {
      return entry
    }
    const matches = resolvedByNativeId.get(sid)
    if (!matches || matches.length === 0) {
      return entry
    }
    const firstWithTitle = matches.find((m) => m.title !== null && m.title.length > 0)
    if (!firstWithTitle?.title) {
      return entry
    }
    return {
      ...entry,
      title: firstWithTitle.title
    }
  })
}

function overlayStatesOnNode(
  node: ThreadTreeNode,
  sessionStates: ReadonlyMap<string, SideChatState>
): ThreadTreeNode {
  const nextState =
    node.kind === 'session' ? (sessionStates.get(node.sessionId) ?? node.state) : node.state
  const nextChildren = node.children.map((child) => overlayStatesOnNode(child, sessionStates))
  return {
    ...node,
    state: nextState,
    children: nextChildren
  }
}

function overlayStatesOnTree(
  tree: ThreadTreeData | null,
  sessionStates: ReadonlyMap<string, SideChatState>
): ThreadTreeData | null {
  if (!tree || sessionStates.size === 0) {
    return tree
  }
  return {
    ...tree,
    current: overlayStatesOnNode(tree.current, sessionStates)
  }
}

/**
 * Creates the Block 4 collector with independent fault isolation across
 * `sideChats`, `currentTask`, and `threadTree`.
 *
 * When `sessionDbReader` is supplied, `currentTask` and `threadTree` execute inside
 * ONE shared read-only SQLite + WAL dual-fingerprint cycle (skipped automatically on
 * remote/unconfirmed hosts with 0 local DB reads), and `Side chats` excludes all
 * ancestor/current/descendant lineage sessions for strict sibling display.
 */
export function createTasksAndThreadsCollector(
  options: TasksAndThreadsCollectorOptions
): BlockCollector<TasksAndThreadsData> {
  const forkIndexCache = options.forkIndexCache ?? new ForkReverseIndexCache()
  const useSharedDb =
    options.sessionDbReader !== undefined &&
    options.collectCurrentTask === undefined &&
    options.collectThreadTree === undefined

  return {
    id: 'tasks-and-threads',
    ...(options.pollIntervalMs !== undefined
      ? { pollIntervalMs: options.pollIntervalMs }
      : options.sessionDbReader
        ? { pollIntervalMs: SESSION_DB_POLL_INTERVAL_MS }
        : {}),
    refreshOnScopeChange: true,
    keepAliveWhenPanelClosed: false,
    timeoutMs: DEFAULT_BLOCK_TIMEOUT_MS,
    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<TasksAndThreadsData>> {
      const subErrors: Partial<Record<TasksAndThreadsSubSection, string>> = {}

      // Fetch workspace agents once so both Side chats and Thread Tree share live states.
      const agentsPromise: Promise<readonly AgentListEntry[] | null> = ctx.scope.workspaceId
        ? runSubCollector(
            () => options.sideChatsHost.listAgents(ctx.scope.workspaceId!),
            'Side chats'
          )
        : Promise.resolve(null)

      const canReadLocalSessionDb =
        !ctx.scope.isRemote &&
        ctx.scope.hostConfirmedLocal &&
        typeof ctx.scope.sessionId === 'string' &&
        ctx.scope.sessionId.trim().length > 0

      let rawAgents: readonly AgentListEntry[] | null = null
      let currentTask: CurrentTaskData | null = null
      let threadTree: ThreadTreeData | null = null
      let dbLineageExcludedIds: ReadonlySet<string> | null = null
      const resolvedByNativeId = new Map<string, ResolvedNativeSession[]>()

      if (useSharedDb && options.sessionDbReader) {
        const reader = options.sessionDbReader
        const sessionId = ctx.scope.sessionId?.trim() ?? ''

        // Resolve agents first (fast host RPC < 2ms) so candidate session IDs can be
        // checked inside the SAME single read-only SQLite open for exact lineage exclusion.
        try {
          rawAgents = await agentsPromise
        } catch (err) {
          subErrors.sideChats = safeTruncateErrorMessage(err)
        }

        const candidateSessionIds: string[] = []
        if (rawAgents) {
          for (const entry of rawAgents) {
            if (typeof entry.sessionId === 'string' && entry.sessionId.trim().length > 0) {
              candidateSessionIds.push(entry.sessionId.trim())
            }
          }
        }
        const candidateSig = candidateSessionIds.slice().sort().join(',')

        const dbResult = canReadLocalSessionDb
          ? await runSubCollector(async (): Promise<SharedDbCycleOutput | null> => {
              const cycle = await reader.readSessionCycle<SharedDbCycleOutput>(
                sessionId,
                (dbCtx) => {
                  let ct: CurrentTaskData | null = null
                  let ctErr: string | null = null
                  try {
                    ct = extractCurrentTaskFromSessionDb(dbCtx, sessionId)
                  } catch (err) {
                    ctErr = safeTruncateErrorMessage(err)
                  }

                  let tt: ThreadTreeData | null = null
                  let ttErr: string | null = null
                  try {
                    tt = extractThreadTreeFromSessionDb(dbCtx, sessionId, {
                      forkIndexCache,
                      currentTitle: ctx.scope.sessionTitle ?? undefined,
                      force: ctx.manual
                    })
                  } catch (err) {
                    ttErr = safeTruncateErrorMessage(err)
                  }

                  const resolvedNativeSessions: ResolvedNativeSession[] = [
                    ...resolveAgentNativeSessions(dbCtx, candidateSessionIds)
                  ]
                  // Also include historical/pre-rotation native IDs already cached in the bounded fork index
                  // so forked children with rotated provider handles still resolve cleanly without extra scans.
                  const forkSnapshot = forkIndexCache.getOrRefresh(dbCtx, { force: false })
                  const seenResolvedPairs = new Set<string>(
                    resolvedNativeSessions.map((r) => `${r.nativeId}\0${r.orcaSessionId}`)
                  )
                  const treeLineageIds = collectLineageSessionIds(tt)
                  for (const [forkedSid, nativeIds] of forkSnapshot.nativeIdsBySession) {
                    for (const nid of nativeIds) {
                      const pairKey = `${nid}\0${forkedSid}`
                      if (!seenResolvedPairs.has(pairKey)) {
                        seenResolvedPairs.add(pairKey)
                        resolvedNativeSessions.push({
                          nativeId: nid,
                          orcaSessionId: forkedSid,
                          title: null
                        })
                      }
                    }
                  }

                  const nativeToOrca = new Map<string, string[]>()
                  for (const item of resolvedNativeSessions) {
                    const list = nativeToOrca.get(item.nativeId) ?? []
                    if (!list.includes(item.orcaSessionId)) {
                      list.push(item.orcaSessionId)
                    }
                    nativeToOrca.set(item.nativeId, list)
                  }

                  const excluded = new Set<string>(treeLineageIds)
                  for (const sid of treeLineageIds) {
                    const historicalNativeIds = forkSnapshot.nativeIdsBySession.get(sid)
                    if (historicalNativeIds) {
                      for (const nid of historicalNativeIds) {
                        excluded.add(nid)
                      }
                    }
                  }
                  try {
                    for (const id of findLineageExcludedSessionIds(
                      dbCtx,
                      sessionId,
                      candidateSessionIds,
                      undefined,
                      nativeToOrca
                    )) {
                      excluded.add(id)
                    }
                  } catch {
                    // Best-effort PK lineage walk; keep display-tree lineage fallback.
                  }

                  return {
                    currentTask: ct,
                    currentTaskError: ctErr,
                    threadTree: tt,
                    threadTreeError: ttErr,
                    lineageExcludedIds: Array.from(excluded),
                    resolvedNativeSessions
                  }
                },
                { cacheTag: `combined:${candidateSig}`, force: ctx.manual }
              )

              if (!cycle.ok) {
                if (cycle.unavailable) {
                  return {
                    currentTask: null,
                    currentTaskError: null,
                    threadTree: null,
                    threadTreeError: null,
                    lineageExcludedIds: [],
                    resolvedNativeSessions: []
                  }
                }
                return {
                  currentTask: null,
                  currentTaskError: cycle.reason,
                  threadTree: null,
                  threadTreeError: cycle.reason,
                  lineageExcludedIds: [],
                  resolvedNativeSessions: []
                }
              }

              // Do not cache transient per-subcollector DB errors for 30s; retry next poll.
              if (cycle.value.currentTaskError || cycle.value.threadTreeError) {
                reader.invalidate()
              }

              return cycle.value
            }, 'Session DB').catch((err) => {
              const reason = safeTruncateErrorMessage(err)
              subErrors.currentTask = reason
              subErrors.threadTree = reason
              return null
            })
          : null

        if (dbResult !== null) {
          currentTask = dbResult.currentTask
          threadTree = dbResult.threadTree
          dbLineageExcludedIds = new Set(dbResult.lineageExcludedIds)
          for (const item of dbResult.resolvedNativeSessions) {
            const list = resolvedByNativeId.get(item.nativeId) ?? []
            list.push(item)
            resolvedByNativeId.set(item.nativeId, list)
          }
          if (dbResult.currentTaskError) {
            subErrors.currentTask = dbResult.currentTaskError
          }
          if (dbResult.threadTreeError) {
            subErrors.threadTree = dbResult.threadTreeError
          }
        }
      } else {
        const [agentsSettled, currentTaskResult, threadTreeResult] = await Promise.allSettled([
          agentsPromise,
          options.collectCurrentTask
            ? runSubCollector(() => options.collectCurrentTask!(ctx), 'Current Task')
            : Promise.resolve(null),
          options.collectThreadTree
            ? runSubCollector(() => options.collectThreadTree!(ctx), 'Thread Tree')
            : Promise.resolve(null)
        ])

        if (agentsSettled.status === 'fulfilled') {
          rawAgents = agentsSettled.value
        } else {
          subErrors.sideChats = safeTruncateErrorMessage(agentsSettled.reason)
        }

        if (currentTaskResult.status === 'fulfilled') {
          currentTask = currentTaskResult.value
        } else {
          subErrors.currentTask = safeTruncateErrorMessage(currentTaskResult.reason)
        }

        if (threadTreeResult.status === 'fulfilled') {
          threadTree = threadTreeResult.value
        } else {
          subErrors.threadTree = safeTruncateErrorMessage(threadTreeResult.reason)
        }
      }

      // Overlay live states from `agents.list` onto forked session nodes in Thread Tree.
      const sessionStates = buildSessionStateMap(rawAgents, resolvedByNativeId)
      threadTree = overlayStatesOnTree(threadTree, sessionStates)

      // Strict sibling filtering: combine PK-walked lineage exclusion with display-tree lineage.
      const lineageIds = new Set<string>(collectLineageSessionIds(threadTree))
      if (dbLineageExcludedIds) {
        for (const id of dbLineageExcludedIds) {
          lineageIds.add(id)
        }
      }
      let sideChats = null
      if (!subErrors.sideChats && rawAgents !== null) {
        try {
          const enrichedAgents = enrichRawAgentsWithTitles(rawAgents, resolvedByNativeId)
          sideChats = await collectSideChats(options.sideChatsHost, ctx.scope, {
            rawAgents: enrichedAgents,
            ...(lineageIds.size > 0 ? { excludeSessionIds: lineageIds } : {})
          })
        } catch (err) {
          subErrors.sideChats = safeTruncateErrorMessage(err)
        }
      }

      // Pre-IPC sub-section budget guard: when combined data exceeds Block 4's 32 KiB / depth
      // IPC ceiling, selectively drop the offending/largest sub-section first so small healthy
      // sibling sub-sections (e.g. a 224-byte Thread Tree) are preserved intact.
      const estimateSectionBytes = (value: unknown): number => {
        if (value === null || value === undefined) {
          return 0
        }
        try {
          const s = JSON.stringify(value)
          return s ? Buffer.byteLength(s, 'utf8') : Number.MAX_SAFE_INTEGER
        } catch {
          return Number.MAX_SAFE_INTEGER
        }
      }

      const sectionExceededMsg: Record<TasksAndThreadsSubSection, string> = {
        currentTask: 'Current Task exceeded snapshot payload budget',
        sideChats: 'Side chats exceeded snapshot payload budget',
        threadTree: 'Thread Tree exceeded snapshot payload budget'
      }

      if (!fitsWithinBlockBudget({ currentTask, sideChats, threadTree })) {
        // Order present sub-sections from largest to smallest so dropping one single offender
        // resolves the overflow while preserving all smaller healthy sub-sections.
        const present: Array<{ key: TasksAndThreadsSubSection; bytes: number }> = []
        if (currentTask !== null) {
          present.push({ key: 'currentTask', bytes: estimateSectionBytes(currentTask) })
        }
        if (threadTree !== null) {
          present.push({ key: 'threadTree', bytes: estimateSectionBytes(threadTree) })
        }
        if (sideChats !== null) {
          present.push({ key: 'sideChats', bytes: estimateSectionBytes(sideChats) })
        }
        present.sort((a, b) => b.bytes - a.bytes)

        // First try removing a single sub-section that restores compliance on its own.
        let resolvedSingle = false
        for (const candidate of present) {
          const trial: TasksAndThreadsData = {
            currentTask: candidate.key === 'currentTask' ? null : currentTask,
            sideChats: candidate.key === 'sideChats' ? null : sideChats,
            threadTree: candidate.key === 'threadTree' ? null : threadTree
          }
          if (fitsWithinBlockBudget(trial)) {
            currentTask = trial.currentTask
            sideChats = trial.sideChats
            threadTree = trial.threadTree
            subErrors[candidate.key] = sectionExceededMsg[candidate.key]
            resolvedSingle = true
            break
          }
        }

        // If removing one sub-section was not enough, drop sequentially from largest to smallest.
        if (!resolvedSingle) {
          for (const candidate of present) {
            if (fitsWithinBlockBudget({ currentTask, sideChats, threadTree })) {
              break
            }
            if (candidate.key === 'currentTask') {
              currentTask = null
            } else if (candidate.key === 'threadTree') {
              threadTree = null
            } else {
              sideChats = null
            }
            subErrors[candidate.key] = sectionExceededMsg[candidate.key]
          }
        }
      }

      const hasSubErrors = Object.keys(subErrors).length > 0
      const hasAnyData = currentTask !== null || sideChats !== null || threadTree !== null
      if (!hasAnyData && !hasSubErrors) {
        return {
          status: 'hidden',
          data: null
        }
      }
      if (!hasAnyData && hasSubErrors) {
        return {
          status: 'error',
          data: null,
          errorMessage: buildDegradedReason(subErrors)
        }
      }

      const truncated = Boolean(
        sideChats?.truncated || currentTask?.truncated || threadTree?.truncated
      )
      const data: TasksAndThreadsData = hasSubErrors
        ? { currentTask, sideChats, threadTree, subErrors }
        : { currentTask, sideChats, threadTree }

      return {
        status: hasSubErrors ? 'degraded' : 'ready',
        data,
        ...(hasSubErrors ? { degradedReason: buildDegradedReason(subErrors) } : {}),
        ...(truncated ? { truncated: true } : {})
      }
    },
    dispose(): void {
      options.sessionDbReader?.invalidate()
      forkIndexCache.invalidate()
    }
  }
}
