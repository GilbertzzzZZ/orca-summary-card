import {
  DEFAULT_BLOCK_TIMEOUT_MS,
  type BlockCollectContext,
  type BlockCollector,
  type BlockCollectResult
} from '../../core/block-contract.ts'
import { safeTruncateErrorMessage } from '../../core/ipc.ts'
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
  ForkReverseIndexCache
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
  rawAgents: readonly AgentListEntry[] | null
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
    map.set(sid, normalizeSideChatState(entry.state))
  }
  return map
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

      if (useSharedDb && options.sessionDbReader) {
        const reader = options.sessionDbReader
        const sessionId = ctx.scope.sessionId?.trim() ?? ''

        const dbPromise: Promise<SharedDbCycleOutput | null> = canReadLocalSessionDb
          ? runSubCollector(async (): Promise<SharedDbCycleOutput | null> => {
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

                  return {
                    currentTask: ct,
                    currentTaskError: ctErr,
                    threadTree: tt,
                    threadTreeError: ttErr
                  }
                },
                { cacheTag: 'combined', force: ctx.manual }
              )

              if (!cycle.ok) {
                // Soft-hide DB sub-sections when DB or node:sqlite is unavailable;
                // only surface an error if DB exists and failed unexpectedly.
                if (cycle.unavailable) {
                  return {
                    currentTask: null,
                    currentTaskError: null,
                    threadTree: null,
                    threadTreeError: null
                  }
                }
                return {
                  currentTask: null,
                  currentTaskError: cycle.reason,
                  threadTree: null,
                  threadTreeError: cycle.reason
                }
              }

              return cycle.value
            }, 'Session DB')
          : Promise.resolve(null)

        const [agentsSettled, dbSettled] = await Promise.allSettled([agentsPromise, dbPromise])

        if (agentsSettled.status === 'fulfilled') {
          rawAgents = agentsSettled.value
        } else {
          subErrors.sideChats = safeTruncateErrorMessage(agentsSettled.reason)
        }

        if (dbSettled.status === 'fulfilled' && dbSettled.value !== null) {
          currentTask = dbSettled.value.currentTask
          threadTree = dbSettled.value.threadTree
          if (dbSettled.value.currentTaskError) {
            subErrors.currentTask = dbSettled.value.currentTaskError
          }
          if (dbSettled.value.threadTreeError) {
            subErrors.threadTree = dbSettled.value.threadTreeError
          }
        } else if (dbSettled.status === 'rejected') {
          const reason = safeTruncateErrorMessage(dbSettled.reason)
          subErrors.currentTask = reason
          subErrors.threadTree = reason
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
      const sessionStates = buildSessionStateMap(rawAgents)
      threadTree = overlayStatesOnTree(threadTree, sessionStates)

      // Strict sibling filtering: exclude all ancestor/current/descendant lineage sessions from Side chats.
      const lineageIds = collectLineageSessionIds(threadTree)
      let sideChats = null
      if (!subErrors.sideChats && rawAgents !== null) {
        try {
          sideChats = await collectSideChats(options.sideChatsHost, ctx.scope, {
            rawAgents,
            ...(lineageIds.size > 0 ? { excludeSessionIds: lineageIds } : {})
          })
        } catch (err) {
          subErrors.sideChats = safeTruncateErrorMessage(err)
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
