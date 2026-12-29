/**
 * Read-only adapter for Orca's local `orchestration.db`.
 *
 * Guarantees:
 * - Strictly `readOnly: true` with `timeout: 250` ms via `src/core/sqlite-readonly.ts`
 *   (or its cached driver for synchronous same-cycle reads inside `SessionDbReader`).
 * - Pure `statSync` `.db` + `-wal` dual fingerprint exposed via `getFingerprint()` for
 *   zero-lag combined cache invalidation without opening SQLite.
 * - Probes tables and indexes via `PRAGMA table_info` / `PRAGMA index_list`; uses
 *   `INDEXED BY` strictly and degrades silently when DB, tables, or required indexes
 *   are absent — NEVER performs a full-table scan.
 * - Strictly enforces current-workspace isolation on every upward and downward edge.
 */

import { closeSync, existsSync as defaultExistsSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  computeSqliteFingerprint,
  DEFAULT_BUSY_TIMEOUT_MS,
  loadSqliteDriver,
  queryBoundedRows,
  resolveOrcaUserDataDir,
  withReadOnlyDatabase,
  type SqliteDatabaseLike,
  type SqliteDriverLoader,
  type SqliteDriverModule
} from '../../core/sqlite-readonly.ts'
import type { SideChatState } from './types.ts'

export const ORCHESTRATION_DB_FILE = 'orchestration.db'
export const ORCHESTRATION_DB_FORCE_RECHECK_MS = 30_000

export const MAX_ORCH_PARENT_CANDIDATES = 20
export const MAX_ORCH_ACTIVE_CHILDREN = 50
export const MAX_ORCH_ACTIVE_PAYLOAD_BYTES = 256 * 1024
export const MAX_ORCH_RECENT_CHILDREN = 100
export const MAX_ORCH_RECENT_PAYLOAD_BYTES = 512 * 1024
export const MAX_ORCH_LINEAGE_DEPTH = 16
export const MAX_ORCH_DESCENDANT_NEST_DEPTH = 10
export const MAX_ORCH_VISITED_NODES = 200
export const MAX_ORCH_TITLE_CHARS = 160

const REQUIRED_DISPATCH_CONTEXT_COLS = [
  'id',
  'creator_orca_session_id',
  'assignee_orca_session_id',
  'status'
] as const
const REQUIRED_WORKER_DISPATCH_COLS = ['dispatch_id', 'worktree_id', 'state'] as const
const REQUIRED_TASKS_COLS = ['id', 'task_title', 'display_name'] as const
const REQUIRED_QUESTION_THREADS_COLS = ['dispatch_id', 'status'] as const

const IDX_CREATOR = 'idx_dispatch_creator_orca_session_id'
const IDX_ASSIGNEE = 'idx_dispatch_assignee_orca_session_id'
const IDX_ACTIVE_CREATOR = 'idx_dispatch_active_creator_orca_session'
const IDX_QUESTIONS_DISPATCH_STATUS = 'idx_questions_dispatch_status'

const ACTIVE_DISPATCH_STATUSES = new Set(['pending', 'dispatched'])
const ACTIVE_WORKER_STATES = new Set(['starting', 'ready'])

export type WorkspaceMatchStatus = 'match' | 'conflict' | 'unknown'

export interface OrchestrationDbSchema {
  readonly hasDispatchContexts: boolean
  readonly hasWorkerDispatches: boolean
  readonly hasTasks: boolean
  readonly hasCreatorIndex: boolean
  readonly hasAssigneeIndex: boolean
  readonly hasActiveCreatorIndex: boolean
  readonly hasPendingQuestionsIndex: boolean
}

export interface OrchestrationParentDispatch {
  readonly creatorSessionId: string
  readonly worktreeId: string | null
  readonly status: string | null
  readonly state: string | null
}

export interface OrchestrationChildDispatch {
  readonly dispatchId: string
  readonly assigneeSessionId: string
  readonly title: string
  readonly hasExplicitTitle: boolean
  readonly state: SideChatState
  readonly isActive: boolean
  readonly worktreeId: string | null
  readonly seqRowid: number
}

export interface OrchestrationChildNode {
  readonly sessionId: string
  readonly title: string
  readonly state: SideChatState | 'unknown'
  readonly isActive: boolean
  readonly seqRowid: number
}

export interface OrchestrationLineageResult {
  readonly ancestors: readonly { readonly sessionId: string; readonly title: string }[]
  readonly childrenByParent: ReadonlyMap<string, readonly OrchestrationChildNode[]>
  readonly allLineageSessionIds: ReadonlySet<string>
  readonly truncated: boolean
  readonly incompleteReason?: string
  readonly transientError?: boolean
}

export interface MixedForkedParentRef {
  readonly sessionId: string
  readonly title: string | null
}

export interface MixedForkedChildRef {
  readonly sessionId: string
  readonly title: string
}

export interface OrchestrationLineageOptions {
  readonly maxDepth?: number
  readonly maxDescendantNestDepth?: number
  readonly maxVisitedNodes?: number
  readonly force?: boolean
  readonly cacheTag?: string
  readonly resolveTitle?: (sessionId: string) => string | null
  readonly getForkedParent?: (sessionId: string) => MixedForkedParentRef | null
  readonly getForkedChildren?: (sessionId: string) => readonly MixedForkedChildRef[]
}

export interface OrchestrationDbReaderOptions {
  readonly dbPath?: string
  readonly userDataDir?: string
  readonly timeoutMs?: number
  readonly forceRecheckMs?: number
  readonly loader?: SqliteDriverLoader
  readonly existsSync?: (targetPath: string) => boolean
  readonly fingerprintFn?: (dbPath: string) => string
  readonly now?: () => number
}

interface RawChildRow {
  [key: string]: unknown
  id?: unknown
  assignee_orca_session_id?: unknown
  status?: unknown
  state?: unknown
  worktree_id?: unknown
  task_title?: unknown
  display_name?: unknown
  has_pending_question?: unknown
  seq_rowid?: unknown
}

interface CachedLineageEntry {
  readonly dbPath: string
  readonly sessionId: string
  readonly workspaceId: string
  readonly cacheTag: string
  readonly fingerprint: string
  readonly checkedAt: number
  readonly value: OrchestrationLineageResult
}

export function resolveOrchestrationDb(userDataDir?: string): string {
  return path.join(userDataDir ?? resolveOrcaUserDataDir(), ORCHESTRATION_DB_FILE)
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toFiniteNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'bigint') {
    return Number(value)
  }
  return 0
}

function clampTitle(value: string, maxChars: number = MAX_ORCH_TITLE_CHARS): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) {
    return collapsed
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

function addReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason)
  }
}

function emptyLineage(options: { readonly transientError?: boolean } = {}): OrchestrationLineageResult {
  const base: OrchestrationLineageResult = {
    ancestors: [],
    childrenByParent: new Map(),
    allLineageSessionIds: new Set(),
    truncated: false
  }
  return options.transientError ? { ...base, transientError: true } : base
}

function readTableColumns(db: SqliteDatabaseLike, tableName: string): Set<string> {
  const cols = new Set<string>()
  try {
    const res = queryBoundedRows<{ name?: unknown }>(
      db,
      `PRAGMA table_info(${tableName})`,
      [],
      { maxRows: 200, maxPayloadBytes: 64 * 1024 }
    )
    for (const row of res.rows) {
      if (typeof row.name === 'string' && row.name.length > 0) {
        cols.add(row.name)
      }
    }
  } catch {
    return cols
  }
  return cols
}

function hasNamedIndex(db: SqliteDatabaseLike, tableName: string, indexName: string): boolean {
  try {
    const res = queryBoundedRows<{ name?: unknown }>(
      db,
      `PRAGMA index_list(${tableName})`,
      [],
      { maxRows: 100, maxPayloadBytes: 32 * 1024 }
    )
    return res.rows.some((row) => row.name === indexName)
  } catch {
    return false
  }
}

function hasAllColumns(actual: ReadonlySet<string>, required: readonly string[]): boolean {
  return required.every((col) => actual.has(col))
}

export function probeOrchestrationDbSchema(db: SqliteDatabaseLike): OrchestrationDbSchema {
  const dcCols = readTableColumns(db, 'dispatch_contexts')
  const wdCols = readTableColumns(db, 'worker_dispatches')
  const tasksCols = readTableColumns(db, 'tasks')
  const questionCols = readTableColumns(db, 'question_threads')

  const hasDispatchContexts = hasAllColumns(dcCols, REQUIRED_DISPATCH_CONTEXT_COLS)
  const hasWorkerDispatches = hasAllColumns(wdCols, REQUIRED_WORKER_DISPATCH_COLS)
  const hasTasks =
    hasDispatchContexts &&
    dcCols.has('task_id') &&
    hasAllColumns(tasksCols, REQUIRED_TASKS_COLS)
  const hasPendingQuestionsIndex =
    hasAllColumns(questionCols, REQUIRED_QUESTION_THREADS_COLS) &&
    hasNamedIndex(db, 'question_threads', IDX_QUESTIONS_DISPATCH_STATUS)

  return {
    hasDispatchContexts,
    hasWorkerDispatches,
    hasTasks,
    hasCreatorIndex: hasDispatchContexts && hasNamedIndex(db, 'dispatch_contexts', IDX_CREATOR),
    hasAssigneeIndex: hasDispatchContexts && hasNamedIndex(db, 'dispatch_contexts', IDX_ASSIGNEE),
    hasActiveCreatorIndex:
      hasDispatchContexts && hasNamedIndex(db, 'dispatch_contexts', IDX_ACTIVE_CREATOR),
    hasPendingQuestionsIndex
  }
}

function mapDispatchState(
  status: string | null,
  workerState: string | null,
  hasPendingQuestion: boolean = false
): {
  readonly isActive: boolean
  readonly state: SideChatState
} {
  const normalizedStatus = status ? status.toLowerCase() : ''
  const normalizedWorkerState = workerState ? workerState.toLowerCase() : ''
  const isActive =
    ACTIVE_DISPATCH_STATUSES.has(normalizedStatus) ||
    ACTIVE_WORKER_STATES.has(normalizedWorkerState)
  return {
    isActive,
    state: isActive ? (hasPendingQuestion ? 'waiting' : 'working') : 'done'
  }
}

export function readParentDispatch(
  db: SqliteDatabaseLike,
  sessionId: string,
  schema: OrchestrationDbSchema
): OrchestrationParentDispatch | null {
  if (
    !sessionId ||
    !schema.hasDispatchContexts ||
    !schema.hasWorkerDispatches ||
    !schema.hasAssigneeIndex
  ) {
    return null
  }
  try {
    const res = queryBoundedRows<{
      creator_orca_session_id?: unknown
      worktree_id?: unknown
      status?: unknown
      state?: unknown
    }>(
      db,
      `SELECT dc.creator_orca_session_id, wd.worktree_id, dc.status, wd.state
       FROM dispatch_contexts dc INDEXED BY ${IDX_ASSIGNEE}
       LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
       WHERE dc.assignee_orca_session_id = ?
       ORDER BY dc.rowid DESC
       LIMIT ${MAX_ORCH_PARENT_CANDIDATES}`,
      [sessionId],
      { maxRows: MAX_ORCH_PARENT_CANDIDATES, maxPayloadBytes: 32 * 1024 }
    )
    const row = res.rows[0]
    if (!row) {
      return null
    }
    // Reject if the assignee has conflicting non-null worktree_id values across dispatch rounds
    // (consistent with downward readChildDispatches, independent of row insertion order).
    const distinctWorktrees = new Set<string>()
    for (const candidateRow of res.rows) {
      const wt = asNonEmptyString(candidateRow.worktree_id)
      if (wt) {
        distinctWorktrees.add(wt)
      }
    }
    if (distinctWorktrees.size > 1) {
      return null
    }
    const creatorSessionId = asNonEmptyString(row.creator_orca_session_id)
    if (!creatorSessionId) {
      return null
    }
    return {
      creatorSessionId,
      worktreeId: asNonEmptyString(row.worktree_id),
      status: asNonEmptyString(row.status),
      state: asNonEmptyString(row.state)
    }
  } catch {
    return null
  }
}

export interface ReadChildDispatchesResult {
  readonly rows: readonly OrchestrationChildDispatch[]
  readonly truncated: boolean
  readonly rejectedAssigneeIds: ReadonlySet<string>
}

export function readChildDispatches(
  db: SqliteDatabaseLike,
  creatorSessionId: string,
  schema: OrchestrationDbSchema,
  options: { readonly expectedWorkspaceId?: string } = {}
): ReadChildDispatchesResult {
  if (
    !creatorSessionId ||
    !schema.hasDispatchContexts ||
    !schema.hasWorkerDispatches ||
    !schema.hasCreatorIndex
  ) {
    return { rows: [], truncated: false, rejectedAssigneeIds: new Set() }
  }

  const taskSelect = schema.hasTasks
    ? 't.task_title, t.display_name'
    : 'NULL AS task_title, NULL AS display_name'
  const taskJoin = schema.hasTasks ? 'LEFT JOIN tasks t ON t.id = dc.task_id' : ''
  const pendingQuestionSelect = schema.hasPendingQuestionsIndex
    ? `EXISTS (SELECT 1 FROM question_threads qt INDEXED BY ${IDX_QUESTIONS_DISPATCH_STATUS} WHERE qt.dispatch_id = dc.id AND qt.status = 'pending') AS has_pending_question`
    : '0 AS has_pending_question'

  let truncated = false
  const collectedRaw: RawChildRow[] = []

  try {
    // 1. Active-first query guarantees long-running workers are never evicted by >100 historical rows.
    if (schema.hasActiveCreatorIndex) {
      const activeRes = queryBoundedRows<RawChildRow>(
        db,
        `SELECT dc.id, dc.assignee_orca_session_id, dc.status, wd.state, wd.worktree_id, ${taskSelect}, ${pendingQuestionSelect}, dc.rowid AS seq_rowid
         FROM dispatch_contexts dc INDEXED BY ${IDX_ACTIVE_CREATOR}
         LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
         ${taskJoin}
         WHERE dc.creator_orca_session_id = ? AND dc.status IN ('pending', 'dispatched')
         ORDER BY dc.rowid DESC`,
        [creatorSessionId],
        {
          maxRows: MAX_ORCH_ACTIVE_CHILDREN,
          maxPayloadBytes: MAX_ORCH_ACTIVE_PAYLOAD_BYTES
        }
      )
      if (activeRes.truncated) {
        truncated = true
      }
      for (const row of activeRes.rows) {
        collectedRaw.push(row)
      }
    }

    // 2. Recent historical query fills in completed dispatches and provides fallback when partial index is absent.
    const recentRes = queryBoundedRows<RawChildRow>(
      db,
      `SELECT dc.id, dc.assignee_orca_session_id, dc.status, wd.state, wd.worktree_id, ${taskSelect}, ${pendingQuestionSelect}, dc.rowid AS seq_rowid
       FROM dispatch_contexts dc INDEXED BY ${IDX_CREATOR}
       LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
       ${taskJoin}
       WHERE dc.creator_orca_session_id = ?
       ORDER BY dc.rowid DESC`,
      [creatorSessionId],
      {
        maxRows: MAX_ORCH_RECENT_CHILDREN,
        maxPayloadBytes: MAX_ORCH_RECENT_PAYLOAD_BYTES
      }
    )
    if (recentRes.truncated) {
      truncated = true
    }
    for (const row of recentRes.rows) {
      collectedRaw.push(row)
    }
  } catch {
    return { rows: [], truncated: true, rejectedAssigneeIds: new Set() }
  }

  const expectedWs = options.expectedWorkspaceId
  const rejectedAssigneeIds = new Set<string>()
  const deduped = new Map<string, OrchestrationChildDispatch>()

  for (const row of collectedRaw) {
    const assigneeSessionId = asNonEmptyString(row.assignee_orca_session_id)
    const dispatchId = asNonEmptyString(row.id)
    if (!assigneeSessionId || !dispatchId) {
      continue
    }
    const worktreeId = asNonEmptyString(row.worktree_id)
    if (expectedWs !== undefined) {
      if (worktreeId !== expectedWs) {
        // Any dispatch row pointing outside or missing the expected workspace disqualifies this edge.
        if (worktreeId !== null) {
          rejectedAssigneeIds.add(assigneeSessionId)
        }
        continue
      }
    }

    const status = asNonEmptyString(row.status)
    const workerState = asNonEmptyString(row.state)
    const hasPendingQuestion = toFiniteNumber(row.has_pending_question) > 0
    const { isActive, state } = mapDispatchState(status, workerState, hasPendingQuestion)
    const explicitTitle = asNonEmptyString(row.display_name) ?? asNonEmptyString(row.task_title)
    const seqRowid = toFiniteNumber(row.seq_rowid)

    const candidate: OrchestrationChildDispatch = {
      dispatchId,
      assigneeSessionId,
      title: explicitTitle ? clampTitle(explicitTitle) : clampTitle(assigneeSessionId),
      hasExplicitTitle: explicitTitle !== null,
      state,
      isActive,
      worktreeId,
      seqRowid
    }

    const existing = deduped.get(assigneeSessionId)
    if (!existing) {
      deduped.set(assigneeSessionId, candidate)
      continue
    }

    // Multi-round follow-up deduplication: active wins over historical; otherwise newest seq_rowid wins.
    const candidateWins =
      (candidate.isActive && !existing.isActive) ||
      (candidate.isActive === existing.isActive && candidate.seqRowid > existing.seqRowid)

    if (candidateWins) {
      deduped.set(assigneeSessionId, {
        ...candidate,
        title: candidate.hasExplicitTitle ? candidate.title : existing.title,
        hasExplicitTitle: candidate.hasExplicitTitle || existing.hasExplicitTitle
      })
    } else if (!existing.hasExplicitTitle && candidate.hasExplicitTitle) {
      deduped.set(assigneeSessionId, {
        ...existing,
        title: candidate.title,
        hasExplicitTitle: true
      })
    }
  }

  // Exclude any assignee that had a conflicting cross-workspace dispatch row.
  for (const rejectedId of rejectedAssigneeIds) {
    deduped.delete(rejectedId)
  }

  const rows = Array.from(deduped.values()).sort((a, b) => {
    if (a.isActive !== b.isActive) {
      return a.isActive ? -1 : 1
    }
    return b.seqRowid - a.seqRowid
  })

  return { rows, truncated, rejectedAssigneeIds }
}

export function hasRequiredOrchestrationIndexes(schema: OrchestrationDbSchema): boolean {
  return (
    schema.hasDispatchContexts &&
    schema.hasWorkerDispatches &&
    schema.hasCreatorIndex &&
    schema.hasAssigneeIndex
  )
}

function normalizeWorkspacePath(workspacePath: string): string | null {
  const trimmed = workspacePath.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed === '/') {
    return '/'
  }
  const stripped = trimmed.replace(/\/+$/, '')
  return stripped.length > 0 ? stripped : '/'
}

function matchesWorkspacePathSuffix(worktreeId: string, normalizedPath: string): boolean {
  const trimmed = worktreeId.trim()
  if (!trimmed) {
    return false
  }
  return trimmed === normalizedPath || trimmed.endsWith(`::${normalizedPath}`)
}

/**
 * Fallback canonical workspace resolution when `agent-session-domain.db` has no
 * workspace ID recorded for `sessionId` (and no conflict): inspects `sessionId`'s
 * indexed dispatch rows in `orchestration.db` and returns the unique `worktree_id`
 * whose suffix matches `::${workspacePath}` (or exact `workspacePath`).
 * Returns `null` when absent, ambiguous, or required indexes are missing.
 */
export function resolveWorkspaceIdByPath(
  db: SqliteDatabaseLike,
  sessionId: string,
  workspacePath: string,
  schema: OrchestrationDbSchema
): string | null {
  if (!sessionId || !hasRequiredOrchestrationIndexes(schema)) {
    return null
  }
  const normPath = normalizeWorkspacePath(workspacePath)
  if (!normPath) {
    return null
  }

  const matchedWorktrees = new Set<string>()
  try {
    const assigneeRes = queryBoundedRows<{ worktree_id?: unknown }>(
      db,
      `SELECT wd.worktree_id
       FROM dispatch_contexts dc INDEXED BY ${IDX_ASSIGNEE}
       LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
       WHERE dc.assignee_orca_session_id = ?
       ORDER BY dc.rowid DESC
       LIMIT ${MAX_ORCH_PARENT_CANDIDATES}`,
      [sessionId],
      { maxRows: MAX_ORCH_PARENT_CANDIDATES, maxPayloadBytes: 32 * 1024 }
    )
    if (assigneeRes.truncated) {
      return null
    }
    for (const row of assigneeRes.rows) {
      const wt = asNonEmptyString(row.worktree_id)
      if (!wt) {
        continue
      }
      if (matchesWorkspacePathSuffix(wt, normPath)) {
        matchedWorktrees.add(wt)
      } else {
        // Conflicting assignee worktree for the current session -> do not guess.
        return null
      }
    }
  } catch {
    return null
  }

  // Inspect raw (non-deduplicated) child dispatch rows so two rounds for the SAME assignee
  // matching distinct canonical worktrees (e.g. A::/tmp/a and B::/tmp/a) are detected as
  // ambiguous instead of being collapsed by assignee deduplication.
  try {
    if (schema.hasActiveCreatorIndex) {
      const activeRes = queryBoundedRows<{ worktree_id?: unknown }>(
        db,
        `SELECT wd.worktree_id
         FROM dispatch_contexts dc INDEXED BY ${IDX_ACTIVE_CREATOR}
         LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
         WHERE dc.creator_orca_session_id = ? AND dc.status IN ('pending', 'dispatched')
         ORDER BY dc.rowid DESC`,
        [sessionId],
        {
          maxRows: MAX_ORCH_ACTIVE_CHILDREN,
          maxPayloadBytes: MAX_ORCH_ACTIVE_PAYLOAD_BYTES
        }
      )
      for (const row of activeRes.rows) {
        const wt = asNonEmptyString(row.worktree_id)
        if (wt && matchesWorkspacePathSuffix(wt, normPath)) {
          matchedWorktrees.add(wt)
        }
      }
    }

    const recentRes = queryBoundedRows<{ worktree_id?: unknown }>(
      db,
      `SELECT wd.worktree_id
       FROM dispatch_contexts dc INDEXED BY ${IDX_CREATOR}
       LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
       WHERE dc.creator_orca_session_id = ?
       ORDER BY dc.rowid DESC`,
      [sessionId],
      {
        maxRows: MAX_ORCH_VISITED_NODES,
        maxPayloadBytes: MAX_ORCH_RECENT_PAYLOAD_BYTES
      }
    )
    for (const row of recentRes.rows) {
      const wt = asNonEmptyString(row.worktree_id)
      if (wt && matchesWorkspacePathSuffix(wt, normPath)) {
        matchedWorktrees.add(wt)
      }
    }
  } catch {
    return null
  }

  if (matchedWorktrees.size !== 1) {
    return null
  }
  return matchedWorktrees.values().next().value ?? null
}

function computeLineageFromOpenDb(
  db: SqliteDatabaseLike,
  sessionId: string,
  currentWorkspaceId: string,
  isSessionInWorkspace: (peerSessionId: string) => WorkspaceMatchStatus,
  options: OrchestrationLineageOptions
): OrchestrationLineageResult {
  const schema = probeOrchestrationDbSchema(db)
  if (!hasRequiredOrchestrationIndexes(schema)) {
    return emptyLineage()
  }

  const maxDepth = Math.max(
    1,
    Math.min(MAX_ORCH_LINEAGE_DEPTH, Math.floor(options.maxDepth ?? MAX_ORCH_LINEAGE_DEPTH))
  )
  const maxDescendantNestDepth = Math.max(
    1,
    Math.floor(options.maxDescendantNestDepth ?? MAX_ORCH_DESCENDANT_NEST_DEPTH)
  )
  const maxVisitedNodes = Math.max(1, Math.floor(options.maxVisitedNodes ?? MAX_ORCH_VISITED_NODES))
  const reasons: string[] = []
  let truncated = false
  const allLineageSessionIds = new Set<string>()

  const resolveNextUpwardParent = (
    cursor: string
  ): { readonly sessionId: string; readonly title: string } | null => {
    const parentDispatch = readParentDispatch(db, cursor, schema)
    if (
      parentDispatch &&
      parentDispatch.worktreeId === currentWorkspaceId &&
      isSessionInWorkspace(parentDispatch.creatorSessionId) === 'match'
    ) {
      const resolvedTitle = options.resolveTitle?.(parentDispatch.creatorSessionId)
      return {
        sessionId: parentDispatch.creatorSessionId,
        title: resolvedTitle
          ? clampTitle(resolvedTitle)
          : clampTitle(parentDispatch.creatorSessionId)
      }
    }

    if (options.getForkedParent) {
      const forkedParent = options.getForkedParent(cursor)
      if (
        forkedParent &&
        (cursor === sessionId || isSessionInWorkspace(cursor) === 'match') &&
        isSessionInWorkspace(forkedParent.sessionId) === 'match'
      ) {
        const resolvedTitle =
          forkedParent.title ?? options.resolveTitle?.(forkedParent.sessionId) ?? null
        return {
          sessionId: forkedParent.sessionId,
          title: resolvedTitle ? clampTitle(resolvedTitle) : clampTitle(forkedParent.sessionId)
        }
      }
    }
    return null
  }

  // 1. Unified upward parent walk across orchestration.db AND forkedFrom edges
  // (strictly same-workspace: stops immediately on unknown or conflicting workspace).
  const ancestorsReversed: { readonly sessionId: string; readonly title: string }[] = []
  const visitedAncestors = new Set<string>([sessionId])
  {
    let cursor = sessionId
    while (ancestorsReversed.length < maxDepth - 1) {
      const nextParent = resolveNextUpwardParent(cursor)
      if (!nextParent) {
        break
      }
      if (visitedAncestors.has(nextParent.sessionId)) {
        truncated = true
        addReason(reasons, 'Orchestration lineage cycle detected')
        break
      }
      visitedAncestors.add(nextParent.sessionId)
      allLineageSessionIds.add(nextParent.sessionId)
      ancestorsReversed.push(nextParent)
      cursor = nextParent.sessionId
    }
    if (ancestorsReversed.length >= maxDepth - 1) {
      const extra = resolveNextUpwardParent(cursor)
      if (extra && !visitedAncestors.has(extra.sessionId)) {
        truncated = true
        addReason(reasons, 'Orchestration ancestor depth limit reached')
      }
    }
  }
  const ancestors = ancestorsReversed.reverse()

  // 2. Unified recursive downward child walk (BFS, active-first, strictly same-workspace)
  // traversing BOTH orchestration.db dispatches AND forkedFrom children at every confirmed node.
  const childrenByParent = new Map<string, readonly OrchestrationChildNode[]>()
  {
    const visited = new Set<string>([sessionId, ...allLineageSessionIds])
    const queue: Array<{ readonly parentId: string; readonly depth: number }> = [
      { parentId: sessionId, depth: 0 }
    ]

    while (queue.length > 0) {
      const next = queue.shift()!
      if (next.depth >= maxDescendantNestDepth) {
        continue
      }

      const childRes = readChildDispatches(db, next.parentId, schema, {
        expectedWorkspaceId: currentWorkspaceId
      })
      if (childRes.truncated) {
        truncated = true
        addReason(reasons, 'Orchestration dispatch query truncated')
      }

      const acceptedChildren: OrchestrationChildNode[] = []
      const acceptedById = new Set<string>()

      for (const child of childRes.rows) {
        const childId = child.assigneeSessionId
        if (child.worktreeId !== currentWorkspaceId) {
          continue
        }
        // Downward edge: reject if ANY known session-DB source conflicts with currentWorkspaceId.
        if (isSessionInWorkspace(childId) === 'conflict') {
          continue
        }
        if (visited.has(childId)) {
          if (ancestors.some((a) => a.sessionId === childId) || childId === sessionId) {
            truncated = true
            addReason(reasons, 'Orchestration lineage cycle detected')
          }
          continue
        }
        if (visited.size >= maxVisitedNodes) {
          truncated = true
          addReason(reasons, 'Orchestration descendant visit limit reached')
          break
        }

        visited.add(childId)
        allLineageSessionIds.add(childId)
        acceptedById.add(childId)

        const fallbackTitle = child.hasExplicitTitle
          ? child.title
          : (options.resolveTitle?.(childId) ?? child.title)
        acceptedChildren.push({
          sessionId: childId,
          title: clampTitle(fallbackTitle),
          state: child.state,
          isActive: child.isActive,
          seqRowid: child.seqRowid
        })

        if (next.depth + 1 < maxDescendantNestDepth) {
          queue.push({ parentId: childId, depth: next.depth + 1 })
        }
      }

      if (options.getForkedChildren) {
        const forkedChildren = options.getForkedChildren(next.parentId)
        for (const forked of forkedChildren) {
          const childId = forked.sessionId
          if (acceptedById.has(childId)) {
            continue
          }
          // Strict workspace isolation for forkedFrom edges: child MUST explicitly match currentWorkspaceId.
          if (isSessionInWorkspace(childId) !== 'match') {
            continue
          }
          if (visited.has(childId)) {
            if (ancestors.some((a) => a.sessionId === childId) || childId === sessionId) {
              truncated = true
              addReason(reasons, 'Orchestration lineage cycle detected')
            }
            continue
          }
          if (visited.size >= maxVisitedNodes) {
            truncated = true
            addReason(reasons, 'Orchestration descendant visit limit reached')
            break
          }

          visited.add(childId)
          allLineageSessionIds.add(childId)
          acceptedById.add(childId)

          acceptedChildren.push({
            sessionId: childId,
            title: clampTitle(forked.title),
            state: 'unknown',
            isActive: false,
            seqRowid: 0
          })

          if (next.depth + 1 < maxDescendantNestDepth) {
            queue.push({ parentId: childId, depth: next.depth + 1 })
          }
        }
      }

      if (acceptedChildren.length > 0) {
        childrenByParent.set(next.parentId, acceptedChildren)
      }
    }
  }

  const base: OrchestrationLineageResult = {
    ancestors,
    childrenByParent,
    allLineageSessionIds,
    truncated
  }
  if (reasons.length > 0) {
    return { ...base, incompleteReason: reasons.join('; ') }
  }
  return base
}

function isClosedWalDatabaseFile(dbPath: string): boolean {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file:')) {
    return false
  }
  if (defaultExistsSync(`${dbPath}-wal`) || defaultExistsSync(`${dbPath}-shm`)) {
    return false
  }
  let fd: number | null = null
  try {
    fd = openSync(dbPath, 'r')
    const header = Buffer.alloc(20)
    const bytesRead = readSync(fd, header, 0, 20, 0)
    if (bytesRead < 20) {
      return false
    }
    return (
      header.subarray(0, 16).toString('utf8') === 'SQLite format 3\0' &&
      header[18] === 2 &&
      header[19] === 2
    )
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Fingerprint-cached read-only reader for Orca's `orchestration.db`.
 * Supports both standalone async reads (`readLineage`) and warmed synchronous reads
 * (`warmDriver` + `readLineageSync`) so `collector.ts` can verify peer workspaces
 * against an already-open `agent-session-domain.db` cycle with zero extra DB opens.
 */
export class OrchestrationDbReader {
  private readonly explicitDbPath?: string
  private readonly userDataDir?: string
  private readonly timeoutMs: number
  private readonly forceRecheckMs: number
  private readonly loader?: SqliteDriverLoader
  private readonly existsSyncFn: (targetPath: string) => boolean
  private readonly fingerprintFn: (dbPath: string) => string
  private readonly nowFn: () => number
  private cachedDriver: SqliteDriverModule | null = null
  private cachedEntry: CachedLineageEntry | null = null

  constructor(options: OrchestrationDbReaderOptions = {}) {
    this.explicitDbPath = options.dbPath
    this.userDataDir = options.userDataDir
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    this.forceRecheckMs = options.forceRecheckMs ?? ORCHESTRATION_DB_FORCE_RECHECK_MS
    this.loader = options.loader
    this.existsSyncFn = options.existsSync ?? defaultExistsSync
    this.fingerprintFn = options.fingerprintFn ?? computeSqliteFingerprint
    this.nowFn = options.now ?? Date.now
  }

  resolveDbPath(): string {
    if (this.explicitDbPath) {
      return this.explicitDbPath
    }
    return resolveOrchestrationDb(this.userDataDir)
  }

  /**
   * Returns `'missing'` when the DB file does not exist, or the `.db` + `-wal`
   * stat fingerprint otherwise. Pure `statSync`, zero SQLite opens.
   */
  getFingerprint(): string {
    const dbPath = this.resolveDbPath()
    if (!this.existsSyncFn(dbPath)) {
      return 'missing'
    }
    return this.fingerprintFn(dbPath)
  }

  invalidate(): void {
    this.cachedEntry = null
  }

  /**
   * Lazily warms and caches the `node:sqlite` driver for synchronous use inside
   * an already-open `SessionDbReader` cycle.
   */
  async warmDriver(): Promise<boolean> {
    if (this.cachedDriver) {
      return true
    }
    const result = await loadSqliteDriver(this.loader)
    if (!result.ok) {
      return false
    }
    this.cachedDriver = result.driver
    return true
  }

  private lookupCache(
    dbPath: string,
    sessionId: string,
    workspaceId: string,
    cacheTag: string,
    preFingerprint: string,
    force: boolean
  ): OrchestrationLineageResult | null {
    if (force || !this.cachedEntry) {
      return null
    }
    const now = this.nowFn()
    if (
      this.cachedEntry.dbPath === dbPath &&
      this.cachedEntry.sessionId === sessionId &&
      this.cachedEntry.workspaceId === workspaceId &&
      this.cachedEntry.cacheTag === cacheTag &&
      this.cachedEntry.fingerprint === preFingerprint &&
      now - this.cachedEntry.checkedAt < this.forceRecheckMs
    ) {
      return this.cachedEntry.value
    }
    return null
  }

  private storeCache(
    dbPath: string,
    sessionId: string,
    workspaceId: string,
    cacheTag: string,
    preFingerprint: string,
    value: OrchestrationLineageResult
  ): void {
    this.cachedEntry = {
      dbPath,
      sessionId,
      workspaceId,
      cacheTag,
      fingerprint: preFingerprint,
      checkedAt: this.nowFn(),
      value
    }
  }

  async readLineage(
    sessionId: string,
    currentWorkspaceId: string | null,
    isSessionInWorkspace: (peerSessionId: string) => WorkspaceMatchStatus,
    options: OrchestrationLineageOptions = {}
  ): Promise<OrchestrationLineageResult> {
    if (!sessionId || !currentWorkspaceId) {
      return emptyLineage()
    }
    const dbPath = this.resolveDbPath()
    if (!this.existsSyncFn(dbPath)) {
      this.cachedEntry = null
      return emptyLineage()
    }

    const preFingerprint = this.fingerprintFn(dbPath)
    const cacheTag = options.cacheTag ?? ''
    const cached = this.lookupCache(
      dbPath,
      sessionId,
      currentWorkspaceId,
      cacheTag,
      preFingerprint,
      options.force === true
    )
    if (cached) {
      return cached
    }

    const result = await withReadOnlyDatabase(
      dbPath,
      (db) =>
        computeLineageFromOpenDb(db, sessionId, currentWorkspaceId, isSessionInWorkspace, options),
      {
        timeoutMs: this.timeoutMs,
        loader: this.loader
      }
    )

    if (!result.ok) {
      return emptyLineage({ transientError: result.unavailable !== true })
    }

    this.storeCache(dbPath, sessionId, currentWorkspaceId, cacheTag, preFingerprint, result.value)
    return result.value
  }

  /**
   * Executes a bounded read-only callback against an open `orchestration.db` using
   * the warmed synchronous driver. Returns `{ ok: false }` cleanly when the DB or
   * driver is unavailable or fails to open.
   */
  withOpenDbSync<T>(
    fn: (db: SqliteDatabaseLike, schema: OrchestrationDbSchema) => T
  ): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly transientError: boolean } {
    if (!this.cachedDriver) {
      return { ok: false, transientError: false }
    }
    const dbPath = this.resolveDbPath()
    if (!this.existsSyncFn(dbPath)) {
      this.cachedEntry = null
      return { ok: false, transientError: false }
    }
    const openTarget = isClosedWalDatabaseFile(dbPath)
      ? `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`
      : dbPath
    let db: SqliteDatabaseLike | null = null
    try {
      db = new this.cachedDriver.DatabaseSync(openTarget, {
        readOnly: true,
        timeout: this.timeoutMs
      })
      const schema = probeOrchestrationDbSchema(db)
      return { ok: true, value: fn(db, schema) }
    } catch {
      return { ok: false, transientError: true }
    } finally {
      if (db) {
        try {
          db.close()
        } catch {
          // Best-effort close.
        }
      }
    }
  }

  /**
   * Resolves canonical `worktree_id` by exact `::${workspacePath}` suffix using
   * `sessionId`'s indexed rows when `agent-session-domain.db` lacks a workspace ID.
   */
  resolveWorkspaceIdByPathSync(sessionId: string, workspacePath: string | null): string | null {
    if (!sessionId || !workspacePath) {
      return null
    }
    const res = this.withOpenDbSync((db, schema) =>
      resolveWorkspaceIdByPath(db, sessionId, workspacePath, schema)
    )
    return res.ok ? res.value : null
  }

  /**
   * Synchronous read using a previously warmed driver (`await reader.warmDriver()`).
   * Intended for running inside `SessionDbReader.readSessionCycle` so workspace checks
   * reuse the already-open `agent-session-domain.db` handle without reopening it.
   */
  readLineageSync(
    sessionId: string,
    currentWorkspaceId: string | null,
    isSessionInWorkspace: (peerSessionId: string) => WorkspaceMatchStatus,
    options: OrchestrationLineageOptions = {}
  ): OrchestrationLineageResult {
    if (!sessionId || !currentWorkspaceId || !this.cachedDriver) {
      return emptyLineage()
    }
    const dbPath = this.resolveDbPath()
    if (!this.existsSyncFn(dbPath)) {
      this.cachedEntry = null
      return emptyLineage()
    }

    const preFingerprint = this.fingerprintFn(dbPath)
    const cacheTag = options.cacheTag ?? ''
    const cached = this.lookupCache(
      dbPath,
      sessionId,
      currentWorkspaceId,
      cacheTag,
      preFingerprint,
      options.force === true
    )
    if (cached) {
      return cached
    }

    const opened = this.withOpenDbSync((db) =>
      computeLineageFromOpenDb(db, sessionId, currentWorkspaceId, isSessionInWorkspace, options)
    )
    if (!opened.ok) {
      return emptyLineage({ transientError: opened.transientError })
    }
    this.storeCache(dbPath, sessionId, currentWorkspaceId, cacheTag, preFingerprint, opened.value)
    return opened.value
  }
}
