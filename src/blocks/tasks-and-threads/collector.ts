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
import {
  hasRequiredOrchestrationIndexes,
  readParentDispatch,
  type OrchestrationChildNode,
  type OrchestrationDbReader,
  type OrchestrationLineageResult
} from './orchestration-db.ts'
import { SESSION_DB_POLL_INTERVAL_MS, type SessionDbReader } from './session-db.ts'
import {
  collectSideChats,
  normalizeSideChatState,
  type SideChatsHostAdapter
} from './side-chats-collector.ts'
import {
  allocateNodeBudgetActiveFirst,
  checkSessionWorkspace,
  collectLineageSessionIds,
  extractThreadTreeFromSessionDb,
  findLineageExcludedWithPaths,
  ForkReverseIndexCache,
  MAX_DESCENDANT_NEST_DEPTH,
  MAX_LINEAGE_DEPTH,
  MAX_TREE_NODES,
  nodeSubtreeHasActive,
  readSessionRecordById,
  resolveAgentNativeSessions,
  resolveCurrentWorkspaceStatus,
  type ParsedSessionRecord,
  type ResolvedNativeSession,
  type WorkspaceLookupResult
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
  readonly orchestrationDbReader?: OrchestrationDbReader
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
  readonly orchestrationTransientError?: boolean
  readonly lineageExcludedIds: readonly string[]
  readonly resolvedNativeSessions: readonly ResolvedNativeSession[]
}

function addMergeReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason)
  }
}

function mergeNodeState(
  a: SideChatState | 'unknown',
  b: SideChatState | 'unknown'
): SideChatState | 'unknown' {
  if (a === 'working' || b === 'working') {
    return 'working'
  }
  if (a === 'waiting' || b === 'waiting') {
    return 'waiting'
  }
  if (a === 'unknown' || b === 'unknown') {
    return a !== 'unknown' ? a : b
  }
  return 'done'
}

function buildMergedChildrenUnbudgeted(
  parentSessionId: string,
  forkedChildren: readonly ThreadTreeNode[],
  orchChildrenByParent: ReadonlyMap<string, readonly OrchestrationChildNode[]>,
  visitedSessions: Set<string>,
  depth: number,
  maxDepth: number,
  reasons: string[]
): { readonly nodes: readonly ThreadTreeNode[]; readonly truncated: boolean } {
  let truncated = false
  const orchList = orchChildrenByParent.get(parentSessionId) ?? []
  const sessionMap = new Map<
    string,
    {
      title: string
      state: SideChatState | 'unknown'
      seqRowid: number
      subChildren: ThreadTreeNode[]
    }
  >()
  const subagentNodes: ThreadTreeNode[] = []

  for (const orchChild of orchList) {
    if (visitedSessions.has(orchChild.sessionId)) {
      truncated = true
      addMergeReason(reasons, 'Lineage cycle detected')
      continue
    }
    sessionMap.set(orchChild.sessionId, {
      title: orchChild.title,
      state: orchChild.state,
      seqRowid: orchChild.seqRowid,
      subChildren: []
    })
  }

  for (const child of forkedChildren) {
    if (child.kind === 'subagent') {
      subagentNodes.push(child)
      continue
    }
    if (visitedSessions.has(child.sessionId)) {
      truncated = true
      addMergeReason(reasons, 'Lineage cycle detected')
      continue
    }
    const existing = sessionMap.get(child.sessionId)
    if (existing) {
      const preferForkTitle = existing.title === child.sessionId && child.title !== child.sessionId
      existing.title = preferForkTitle ? child.title : existing.title
      existing.state = mergeNodeState(existing.state, child.state)
      existing.subChildren = [...existing.subChildren, ...child.children]
    } else {
      sessionMap.set(child.sessionId, {
        title: child.title,
        state: child.state,
        seqRowid: 0,
        subChildren: [...child.children]
      })
    }
  }

  const orderedEntries = Array.from(sessionMap.entries()).sort((a, b) => {
    const aActive = a[1].state === 'working' || a[1].state === 'waiting'
    const bActive = b[1].state === 'working' || b[1].state === 'waiting'
    if (aActive !== bActive) {
      return aActive ? -1 : 1
    }
    const aDone = a[1].state === 'done'
    const bDone = b[1].state === 'done'
    if (aDone !== bDone) {
      return aDone ? 1 : -1
    }
    return b[1].seqRowid - a[1].seqRowid
  })

  const merged: ThreadTreeNode[] = []
  for (const [childId, entry] of orderedEntries) {
    if (depth > maxDepth) {
      truncated = true
      addMergeReason(reasons, 'Tree depth limit reached')
      break
    }
    visitedSessions.add(childId)
    const nested = buildMergedChildrenUnbudgeted(
      childId,
      entry.subChildren,
      orchChildrenByParent,
      visitedSessions,
      depth + 1,
      maxDepth,
      reasons
    )
    if (nested.truncated) {
      truncated = true
    }
    merged.push({
      sessionId: childId,
      title: entry.title,
      state: entry.state,
      kind: 'session',
      children: nested.nodes
    })
  }

  // Keep in-session subagents ordered with active first as well.
  const orderedSubagents = [...subagentNodes].sort((a, b) => {
    const aActive = nodeSubtreeHasActive(a)
    const bActive = nodeSubtreeHasActive(b)
    if (aActive !== bActive) {
      return aActive ? -1 : 1
    }
    return 0
  })

  return {
    nodes: [...merged, ...orderedSubagents],
    truncated
  }
}

function mergeThreadTreeWithOrchestration(
  sessionTree: ThreadTreeData | null,
  orchLineage: OrchestrationLineageResult | null,
  currentSessionId: string,
  fallbackCurrentTitle: string,
  options: { readonly skipNodeBudget?: boolean } = {}
): ThreadTreeData | null {
  if (!orchLineage) {
    return sessionTree
  }
  const hasOrchAncestors = orchLineage.ancestors.length > 0
  const hasOrchChildren = (orchLineage.childrenByParent.get(currentSessionId)?.length ?? 0) > 0
  if (!sessionTree && !hasOrchAncestors && !hasOrchChildren && !orchLineage.truncated) {
    return null
  }

  const reasons: string[] = []
  let truncated = Boolean(sessionTree?.truncated || orchLineage.truncated)
  if (sessionTree?.incompleteReason) {
    for (const r of sessionTree.incompleteReason.split('; ')) {
      if (r) {
        addMergeReason(reasons, r)
      }
    }
  }
  if (orchLineage.incompleteReason) {
    for (const r of orchLineage.incompleteReason.split('; ')) {
      if (r) {
        addMergeReason(reasons, r)
      }
    }
  }

  // Merge ancestors: preserve session ancestors order, prepend any non-duplicate orchestration ancestors.
  const baseAncestors = sessionTree?.ancestors ?? []
  const seenAncestors = new Set<string>([currentSessionId])
  for (const a of baseAncestors) {
    seenAncestors.add(a.sessionId)
  }
  const prepended: { readonly sessionId: string; readonly title: string }[] = []
  for (const a of orchLineage.ancestors) {
    if (!seenAncestors.has(a.sessionId)) {
      seenAncestors.add(a.sessionId)
      prepended.push(a)
    }
  }
  let mergedAncestors = [...prepended, ...baseAncestors]
  if (mergedAncestors.length > MAX_LINEAGE_DEPTH - 1) {
    mergedAncestors = mergedAncestors.slice(mergedAncestors.length - (MAX_LINEAGE_DEPTH - 1))
    truncated = true
    addMergeReason(reasons, 'Ancestor depth limit reached')
  }

  const visitedSessions = new Set<string>([currentSessionId])
  for (const a of mergedAncestors) {
    visitedSessions.add(a.sessionId)
  }

  const unbudgeted = buildMergedChildrenUnbudgeted(
    currentSessionId,
    sessionTree?.current.children ?? [],
    orchLineage.childrenByParent,
    visitedSessions,
    1,
    MAX_DESCENDANT_NEST_DEPTH,
    reasons
  )
  if (unbudgeted.truncated) {
    truncated = true
  }

  let finalChildren: readonly ThreadTreeNode[] = unbudgeted.nodes
  if (!options.skipNodeBudget) {
    const budgeted = allocateNodeBudgetActiveFirst(unbudgeted.nodes, MAX_TREE_NODES)
    finalChildren = budgeted.children
    if (budgeted.truncated) {
      truncated = true
      addMergeReason(reasons, 'Tree node budget exceeded')
    }
  }

  const currentDepth = mergedAncestors.length + 1
  if (mergedAncestors.length === 0 && finalChildren.length === 0 && !truncated) {
    return null
  }

  const currentNode: ThreadTreeNode = {
    sessionId: currentSessionId,
    title: sessionTree?.current.title ?? fallbackCurrentTitle,
    state: sessionTree?.current.state ?? 'unknown',
    isCurrent: true,
    kind: 'session',
    children: finalChildren
  }

  const result: ThreadTreeData = {
    depth: currentDepth,
    ancestors: mergedAncestors,
    current: currentNode
  }
  if (truncated) {
    return {
      ...result,
      truncated: true,
      incompleteReason: reasons.length > 0 ? reasons.join('; ') : 'Thread tree truncated'
    }
  }
  return result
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

function spliceDescendantPathsIntoTree(
  tree: ThreadTreeData | null,
  currentSessionId: string,
  fallbackCurrentTitle: string,
  descendantPaths: readonly (readonly string[])[],
  resolveTitle: (sessionId: string) => string
): ThreadTreeData | null {
  if (descendantPaths.length === 0) {
    return tree
  }

  interface MutableTreeNode {
    sessionId: string
    title: string
    state: SideChatState | 'unknown'
    isCurrent?: boolean
    kind: 'session' | 'subagent'
    children: MutableTreeNode[]
  }

  const cloneNode = (node: ThreadTreeNode): MutableTreeNode => ({
    sessionId: node.sessionId,
    title: node.title,
    state: node.state,
    ...(node.isCurrent ? { isCurrent: true } : {}),
    kind: node.kind,
    children: node.children.map(cloneNode)
  })

  const root: MutableTreeNode = tree
    ? cloneNode(tree.current)
    : {
        sessionId: currentSessionId,
        title: fallbackCurrentTitle,
        state: 'unknown',
        isCurrent: true,
        kind: 'session',
        children: []
      }

  const ancestorsSet = new Set<string>((tree?.ancestors ?? []).map((a) => a.sessionId))
  let mutated = false

  for (const pathIds of descendantPaths) {
    if (pathIds.length < 2 || pathIds[0] !== currentSessionId) {
      continue
    }
    let cursor = root
    for (let i = 1; i < pathIds.length && i <= MAX_DESCENDANT_NEST_DEPTH; i += 1) {
      const sid = pathIds[i]!
      if (sid === currentSessionId || ancestorsSet.has(sid)) {
        break
      }
      let nextChild = cursor.children.find((c) => c.kind === 'session' && c.sessionId === sid)
      if (!nextChild) {
        nextChild = {
          sessionId: sid,
          title: resolveTitle(sid),
          state: 'done',
          kind: 'session',
          children: []
        }
        cursor.children.push(nextChild)
        mutated = true
      }
      cursor = nextChild
    }
  }

  if (!mutated) {
    return tree
  }
  if (!tree) {
    return {
      depth: 1,
      ancestors: [],
      current: root
    }
  }
  return {
    ...tree,
    current: root
  }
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
  sessionStates: ReadonlyMap<string, SideChatState>,
  sortActiveFirst: boolean
): ThreadTreeNode {
  const nextState =
    node.kind === 'session' ? (sessionStates.get(node.sessionId) ?? node.state) : node.state
  let nextChildren = node.children.map((child) =>
    overlayStatesOnNode(child, sessionStates, sortActiveFirst)
  )
  if (sortActiveFirst && nextChildren.length > 1) {
    nextChildren = [...nextChildren].sort((a, b) => {
      const aActive = nodeSubtreeHasActive(a)
      const bActive = nodeSubtreeHasActive(b)
      if (aActive !== bActive) {
        return aActive ? -1 : 1
      }
      return 0
    })
  }
  return {
    ...node,
    state: nextState,
    children: nextChildren
  }
}

function applyLiveStatesAndBudgetOnTree(
  tree: ThreadTreeData | null,
  sessionStates: ReadonlyMap<string, SideChatState>,
  applyNodeBudget: boolean
): ThreadTreeData | null {
  if (!tree) {
    return null
  }
  const overlaidCurrent =
    sessionStates.size > 0 || applyNodeBudget
      ? overlayStatesOnNode(tree.current, sessionStates, applyNodeBudget)
      : tree.current

  if (!applyNodeBudget) {
    return overlaidCurrent === tree.current ? tree : { ...tree, current: overlaidCurrent }
  }

  const budgeted = allocateNodeBudgetActiveFirst(overlaidCurrent.children, MAX_TREE_NODES)
  const reasons = tree.incompleteReason
    ? tree.incompleteReason.split('; ').filter(Boolean)
    : []
  const truncated = Boolean(tree.truncated || budgeted.truncated)
  if (budgeted.truncated) {
    addMergeReason(reasons, 'Tree node budget exceeded')
  }
  const nextTree: ThreadTreeData = {
    ...tree,
    current: {
      ...overlaidCurrent,
      children: budgeted.children
    }
  }
  if (truncated) {
    return {
      ...nextTree,
      truncated: true,
      incompleteReason: reasons.length > 0 ? reasons.join('; ') : 'Thread tree truncated'
    }
  }
  return nextTree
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
        const orchReader = options.orchestrationDbReader
        const orchFp =
          canReadLocalSessionDb && orchReader ? orchReader.getFingerprint() : 'none'
        if (canReadLocalSessionDb && orchReader && orchFp !== 'missing') {
          await orchReader.warmDriver()
        }

        const candidateSig = candidateSessionIds.slice().sort().join(',')
        const workspacePathSig = ctx.scope.workspacePath ?? ''

        const dbResult = canReadLocalSessionDb
          ? await runSubCollector(async (): Promise<SharedDbCycleOutput | null> => {
              const cycle = await reader.readSessionCycle<SharedDbCycleOutput>(
                sessionId,
                (dbCtx) => {
                  const wsResolution = resolveCurrentWorkspaceStatus(dbCtx, sessionId)
                  let currentWorkspaceId = wsResolution.workspaceId
                  if (
                    currentWorkspaceId === null &&
                    !wsResolution.conflicted &&
                    orchReader &&
                    orchFp !== 'missing' &&
                    ctx.scope.workspacePath
                  ) {
                    currentWorkspaceId = orchReader.resolveWorkspaceIdByPathSync(
                      sessionId,
                      ctx.scope.workspacePath
                    )
                  }

                  let ct: CurrentTaskData | null = null
                  let ctErr: string | null = null
                  try {
                    ct = extractCurrentTaskFromSessionDb(dbCtx, sessionId)
                  } catch (err) {
                    ctErr = safeTruncateErrorMessage(err)
                  }

                  let sessionTree: ThreadTreeData | null = null
                  let ttErr: string | null = null
                  try {
                    sessionTree = extractThreadTreeFromSessionDb(dbCtx, sessionId, {
                      forkIndexCache,
                      currentTitle: ctx.scope.sessionTitle ?? undefined,
                      currentWorkspaceId,
                      skipNodeBudget: true,
                      force: ctx.manual
                    })
                  } catch (err) {
                    ttErr = safeTruncateErrorMessage(err)
                  }

                  const recordMemo = new Map<string, ParsedSessionRecord | null>()
                  const recordWorkspaceMemo = new Map<string, WorkspaceLookupResult>()
                  const chatWorkspaceMemo = new Map<string, WorkspaceLookupResult>()
                  const lookupRecordMemo = (sid: string): ParsedSessionRecord | null => {
                    if (recordMemo.has(sid)) {
                      return recordMemo.get(sid) ?? null
                    }
                    if (!dbCtx.schema.hasSessionRecords) {
                      recordMemo.set(sid, null)
                      return null
                    }
                    const rec = readSessionRecordById(dbCtx.db, sid).record
                    recordMemo.set(sid, rec)
                    return rec
                  }

                  const forkSnapshot = forkIndexCache.getOrRefresh(dbCtx, { force: false })

                  let orchLineage: OrchestrationLineageResult | null = null
                  if (orchReader && orchFp !== 'missing' && currentWorkspaceId !== null) {
                    const wsId = currentWorkspaceId
                    orchLineage = orchReader.readLineageSync(
                      sessionId,
                      wsId,
                      (peerId) =>
                        checkSessionWorkspace(
                          dbCtx,
                          peerId,
                          wsId,
                          recordWorkspaceMemo,
                          chatWorkspaceMemo
                        ),
                      {
                        force: ctx.manual,
                        cacheTag: `${wsId}::${dbCtx.fingerprint}::${forkSnapshot.refreshCount}`,
                        resolveTitle: (peerId) => lookupRecordMemo(peerId)?.title ?? null,
                        getForkedParent: (sid) => {
                          const rec = lookupRecordMemo(sid)
                          if (!rec?.parentSessionId) {
                            return null
                          }
                          return {
                            sessionId: rec.parentSessionId,
                            title: rec.parentPlainName
                          }
                        },
                        getForkedChildren: (sid) => forkSnapshot.childrenByParent.get(sid) ?? []
                      }
                    )
                  }

                  const fallbackCurrentTitle =
                    lookupRecordMemo(sessionId)?.title ?? ctx.scope.sessionTitle ?? sessionId
                  let tt = mergeThreadTreeWithOrchestration(
                    sessionTree,
                    orchLineage,
                    sessionId,
                    fallbackCurrentTitle,
                    { skipNodeBudget: true }
                  )

                  const resolvedNativeSessions: ResolvedNativeSession[] = [
                    ...resolveAgentNativeSessions(dbCtx, candidateSessionIds)
                  ]
                  // Also include historical/pre-rotation native IDs already cached in the bounded fork index
                  // so forked children with rotated provider handles still resolve cleanly without extra scans.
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

                  const excluded = new Set<string>(treeLineageIds)
                  const registerLineageNativeIds = (sid: string): void => {
                    excluded.add(sid)
                    const rec = lookupRecordMemo(sid)
                    if (rec) {
                      for (const nid of rec.nativeIds) {
                        excluded.add(nid)
                        const pairKey = `${nid}\0${sid}`
                        if (!seenResolvedPairs.has(pairKey)) {
                          seenResolvedPairs.add(pairKey)
                          resolvedNativeSessions.push({
                            nativeId: nid,
                            orcaSessionId: sid,
                            title: rec.title
                          })
                        }
                      }
                    }
                  }

                  // Decouple Side chats exclusion from the 40-node display cap: include ALL
                  // confirmed same-workspace orchestration & mixed lineage IDs and their native IDs.
                  if (orchLineage) {
                    for (const orchSid of orchLineage.allLineageSessionIds) {
                      registerLineageNativeIds(orchSid)
                    }
                  }

                  for (const sid of treeLineageIds) {
                    registerLineageNativeIds(sid)
                    const historicalNativeIds = forkSnapshot.nativeIdsBySession.get(sid)
                    if (historicalNativeIds) {
                      for (const nid of historicalNativeIds) {
                        excluded.add(nid)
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

                  const agentTitleById = new Map<string, string>()
                  if (rawAgents) {
                    for (const entry of rawAgents) {
                      const entrySid = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
                      const entryTitle = typeof entry.title === 'string' ? entry.title.trim() : ''
                      if (entrySid && entryTitle) {
                        agentTitleById.set(entrySid, entryTitle)
                        const mapped = nativeToOrca.get(entrySid)
                        if (mapped) {
                          for (const orcaId of mapped) {
                            if (!agentTitleById.has(orcaId)) {
                              agentTitleById.set(orcaId, entryTitle)
                            }
                          }
                        }
                      }
                    }
                  }

                  try {
                    const discoveredDescendantPaths: (readonly string[])[] = []
                    const runLineageExclusion = (
                      orchParentLookup?: (
                        sid: string,
                        mode: 'ancestor' | 'descendant'
                      ) => string | null
                    ): void => {
                      const exclRes = findLineageExcludedWithPaths(
                        dbCtx,
                        sessionId,
                        candidateSessionIds,
                        MAX_LINEAGE_DEPTH,
                        nativeToOrca,
                        currentWorkspaceId,
                        orchParentLookup
                      )
                      for (const id of exclRes.excluded) {
                        excluded.add(id)
                      }
                      for (const pathIds of exclRes.descendantPaths) {
                        discoveredDescendantPaths.push(pathIds)
                      }
                    }

                    if (
                      orchReader &&
                      orchFp !== 'missing' &&
                      currentWorkspaceId !== null &&
                      candidateSessionIds.length > 0
                    ) {
                      const wsId = currentWorkspaceId
                      const opened = orchReader.withOpenDbSync((orchDb, orchSchema) => {
                        if (!hasRequiredOrchestrationIndexes(orchSchema)) {
                          runLineageExclusion()
                          return
                        }
                        const parentMemo = new Map<
                          string,
                          ReturnType<typeof readParentDispatch>
                        >()
                        const getOrchParent = (
                          sid: string,
                          mode: 'ancestor' | 'descendant'
                        ): string | null => {
                          let dispatch = parentMemo.get(sid)
                          if (dispatch === undefined) {
                            dispatch = readParentDispatch(orchDb, sid, orchSchema)
                            parentMemo.set(sid, dispatch)
                          }
                          if (!dispatch || dispatch.worktreeId !== wsId) {
                            return null
                          }
                          const parentId = dispatch.creatorSessionId
                          if (mode === 'ancestor') {
                            return checkSessionWorkspace(
                              dbCtx,
                              parentId,
                              wsId,
                              recordWorkspaceMemo,
                              chatWorkspaceMemo
                            ) === 'match'
                              ? parentId
                              : null
                          }
                          const childStatus = checkSessionWorkspace(
                            dbCtx,
                            sid,
                            wsId,
                            recordWorkspaceMemo,
                            chatWorkspaceMemo
                          )
                          if (childStatus === 'conflict') {
                            return null
                          }
                          const parentStatus = checkSessionWorkspace(
                            dbCtx,
                            parentId,
                            wsId,
                            recordWorkspaceMemo,
                            chatWorkspaceMemo
                          )
                          return parentStatus === 'conflict' ? null : parentId
                        }
                        runLineageExclusion(getOrchParent)
                      })
                      if (!opened.ok) {
                        runLineageExclusion()
                      }
                    } else {
                      runLineageExclusion()
                    }

                    if (discoveredDescendantPaths.length > 0) {
                      tt = spliceDescendantPathsIntoTree(
                        tt,
                        sessionId,
                        fallbackCurrentTitle,
                        discoveredDescendantPaths,
                        (sid) => lookupRecordMemo(sid)?.title ?? agentTitleById.get(sid) ?? sid
                      )
                    }
                  } catch {
                    // Best-effort PK lineage walk; keep display-tree lineage fallback.
                  }

                  return {
                    currentTask: ct,
                    currentTaskError: ctErr,
                    threadTree: tt,
                    threadTreeError: ttErr,
                    ...(orchLineage?.transientError ? { orchestrationTransientError: true } : {}),
                    lineageExcludedIds: Array.from(excluded),
                    resolvedNativeSessions
                  }
                },
                {
                  cacheTag: `combined:${candidateSig}:${orchFp}:${workspacePathSig}`,
                  force: ctx.manual
                }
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
              if (
                cycle.value.currentTaskError ||
                cycle.value.threadTreeError ||
                cycle.value.orchestrationTransientError
              ) {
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

      // Overlay live states from `agents.list` FIRST, then apply the 40-node active-first
      // display budget so a `waiting`/`working` older child is never dropped before overlay.
      const sessionStates = buildSessionStateMap(rawAgents, resolvedByNativeId)
      threadTree = applyLiveStatesAndBudgetOnTree(
        threadTree,
        sessionStates,
        useSharedDb && options.sessionDbReader !== undefined
      )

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
      options.orchestrationDbReader?.invalidate()
      forkIndexCache.invalidate()
    }
  }
}
