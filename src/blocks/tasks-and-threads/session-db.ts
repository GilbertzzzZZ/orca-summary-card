/**
 * Shared read-only adapter for Orca's local `agent-session-domain.db`.
 * Both `current-task-collector.ts` and `thread-tree-collector.ts` share a single
 * `.db` + `-wal` dual-fingerprint check, schema probe, and read-only SQLite open/close
 * cycle via `src/core/sqlite-readonly.ts`.
 *
 * Guarantees:
 * - Strictly `readOnly: true` with `timeout: 250` ms; never creates write locks or WAL files.
 * - Captures `.db` + `-wal` fingerprint BEFORE opening the database.
 * - Soft-degrades (`ok: false, unavailable: true`) when `node:sqlite`, the DB file,
 *   or expected tables/columns are missing.
 */

import { existsSync as defaultExistsSync } from 'node:fs'
import {
  computeSqliteFingerprint,
  DEFAULT_BUSY_TIMEOUT_MS,
  queryBoundedRows,
  resolveOrcaUserDataDir,
  resolveSessionDomainDb,
  withReadOnlyDatabase,
  type SqliteDatabaseLike,
  type SqliteDriverLoader
} from '../../core/sqlite-readonly.ts'

export const SESSION_DB_POLL_INTERVAL_MS = 5_000
export const SESSION_DB_FORCE_RECHECK_MS = 30_000

export interface SessionDbSchema {
  readonly hasChatState: boolean
  readonly hasChatWorkspaceId: boolean
  readonly hasChatLastActivityAt: boolean
  readonly hasSessionTabs: boolean
  readonly hasJournalItems: boolean
  readonly hasSessionRecords: boolean
  readonly hasAdoptedNativeId: boolean
  readonly hasAdoptedNativeIndex: boolean
  readonly hasSubagentNames: boolean
  readonly hasProducerParent: boolean
}

export type SessionEpoch = string | number

export interface JournalChatStateRow {
  readonly sessionId: string
  readonly workspaceId: string | null
  readonly epoch: SessionEpoch | null
  readonly lastSequence: number
  readonly contextBoundary: number
}

export interface SessionDbContext {
  readonly db: SqliteDatabaseLike
  readonly dbPath: string
  readonly fingerprint: string
  readonly schema: SessionDbSchema
  readonly chatState: JournalChatStateRow | null
}

export type SessionDbOpenResult<T> =
  | { readonly ok: true; readonly value: T; readonly fingerprint: string; readonly fromCache: boolean }
  | { readonly ok: false; readonly reason: string; readonly unavailable: boolean }

export interface SessionDbReaderOptions {
  readonly dbPath?: string
  readonly userDataDir?: string
  readonly timeoutMs?: number
  readonly forceRecheckMs?: number
  readonly loader?: SqliteDriverLoader
  readonly existsSync?: (targetPath: string) => boolean
  readonly fingerprintFn?: (dbPath: string) => string
  readonly now?: () => number
}

const REQUIRED_CHAT_STATE_COLS = ['session_id', 'epoch', 'context_boundary'] as const
const REQUIRED_JOURNAL_ITEMS_COLS = [
  'session_id',
  'epoch',
  'item_id',
  'sequence',
  'sequence_index',
  'ordinal',
  'hidden',
  'root',
  'kind',
  'payload_json'
] as const
const REQUIRED_SESSION_RECORDS_COLS = ['session_id', 'record_json'] as const
const REQUIRED_SUBAGENT_NAMES_COLS = [
  'session_id',
  'epoch',
  'subagent_id',
  'item_id',
  'sequence',
  'sequence_index',
  'ordinal',
  'hidden'
] as const
const REQUIRED_PRODUCER_COLS = ['producer_agent_id', 'producer_parent_ref', 'lifecycle_state'] as const

function readTableColumns(
  db: SqliteDatabaseLike,
  tableName: string,
  includeVirtual = false
): Set<string> {
  const cols = new Set<string>()
  const pragma = includeVirtual ? `PRAGMA table_xinfo(${tableName})` : `PRAGMA table_info(${tableName})`
  try {
    const res = queryBoundedRows<{ name?: unknown }>(
      db,
      pragma,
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

function hasNamedIndex(
  db: SqliteDatabaseLike,
  tableName: string,
  indexName: string
): boolean {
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

/**
 * Probes table and column availability in `agent-session-domain.db` so schema
 * changes in future Orca versions degrade cleanly instead of throwing SQL errors.
 */
export function probeSessionDbSchema(db: SqliteDatabaseLike): SessionDbSchema {
  const chatStateCols = readTableColumns(db, 'journal_chat_state')
  const sessionTabsCols = readTableColumns(db, 'agent_session_tabs')
  const journalItemsCols = readTableColumns(db, 'journal_items')
  const sessionRecordsCols = readTableColumns(db, 'agent_session_records', true)
  const subagentNamesCols = readTableColumns(db, 'journal_item_subagent_names')

  const hasJournalItems = hasAllColumns(journalItemsCols, REQUIRED_JOURNAL_ITEMS_COLS)
  const hasSessionRecords = hasAllColumns(sessionRecordsCols, REQUIRED_SESSION_RECORDS_COLS)
  const hasAdoptedNativeId = hasSessionRecords && sessionRecordsCols.has('adopted_native_id')
  const hasAdoptedNativeIndex =
    hasAdoptedNativeId &&
    hasNamedIndex(db, 'agent_session_records', 'agent_session_records_adopted_native')
  const hasSessionTabs =
    hasAllColumns(sessionTabsCols, ['session_id']) &&
    hasNamedIndex(db, 'agent_session_tabs', 'agent_session_tabs_session')
  return {
    hasChatState: hasAllColumns(chatStateCols, REQUIRED_CHAT_STATE_COLS),
    hasChatWorkspaceId: hasAllColumns(chatStateCols, ['session_id', 'workspace_id']),
    hasChatLastActivityAt: hasAllColumns(chatStateCols, ['session_id', 'last_activity_at']),
    hasSessionTabs,
    hasJournalItems,
    hasSessionRecords,
    hasAdoptedNativeId,
    hasAdoptedNativeIndex,
    hasSubagentNames: hasAllColumns(subagentNamesCols, REQUIRED_SUBAGENT_NAMES_COLS),
    hasProducerParent: hasJournalItems && hasAllColumns(journalItemsCols, REQUIRED_PRODUCER_COLS)
  }
}

function toEpochOrNull(value: unknown): SessionEpoch | null {
  if (typeof value === 'string') {
    return value.length > 0 ? value : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'bigint') {
    return Number(value)
  }
  return null
}

function toFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'bigint') {
    return Number(value)
  }
  return null
}

/**
 * Primary-key lookup on `journal_chat_state` for the active session's current `epoch`
 * and `/clear` boundary (`context_boundary`).
 */
export function readJournalChatState(
  db: SqliteDatabaseLike,
  sessionId: string,
  includeWorkspaceId = true
): JournalChatStateRow | null {
  if (!sessionId) {
    return null
  }
  const workspaceCol = includeWorkspaceId ? 'workspace_id' : 'NULL AS workspace_id'
  try {
    const result = queryBoundedRows<{
      session_id?: unknown
      workspace_id?: unknown
      epoch?: unknown
      last_sequence?: unknown
      context_boundary?: unknown
    }>(
      db,
      `SELECT session_id, ${workspaceCol}, epoch, last_sequence, context_boundary FROM journal_chat_state WHERE session_id = ?`,
      [sessionId],
      { maxRows: 1, maxPayloadBytes: 16 * 1024 }
    )
    const row = result.rows[0]
    if (!row || typeof row.session_id !== 'string') {
      return null
    }
    return {
      sessionId: row.session_id,
      workspaceId: typeof row.workspace_id === 'string' ? row.workspace_id : null,
      epoch: toEpochOrNull(row.epoch),
      lastSequence: toFiniteNumberOrNull(row.last_sequence) ?? 0,
      contextBoundary: toFiniteNumberOrNull(row.context_boundary) ?? 0
    }
  } catch {
    return null
  }
}

const MAX_BATCH_SESSION_IDS = 250

/**
 * Indexed lookup on `agent_session_tabs(session_id)` matching Orca's native
 * left-sidebar open-page set without performing a full-table scan.
 */
export function readOpenSessionTabIds(
  db: SqliteDatabaseLike,
  sessionIds: readonly string[],
  schema: SessionDbSchema
): ReadonlySet<string> {
  const openIds = new Set<string>()
  if (!schema.hasSessionTabs || sessionIds.length === 0) {
    return openIds
  }
  const unique = Array.from(new Set(sessionIds.filter((s) => s.length > 0))).slice(
    0,
    MAX_BATCH_SESSION_IDS
  )
  if (unique.length === 0) {
    return openIds
  }
  const placeholders = unique.map(() => '?').join(', ')
  try {
    const res = queryBoundedRows<{ session_id?: unknown }>(
      db,
      `SELECT DISTINCT session_id
       FROM agent_session_tabs INDEXED BY agent_session_tabs_session
       WHERE session_id IN (${placeholders})`,
      unique,
      { maxRows: unique.length, maxPayloadBytes: 64 * 1024 }
    )
    for (const row of res.rows) {
      if (typeof row.session_id === 'string' && row.session_id.length > 0) {
        openIds.add(row.session_id)
      }
    }
  } catch {
    return openIds
  }
  return openIds
}

/**
 * Primary-key batch lookup on `journal_chat_state.last_activity_at` matching
 * Orca's native sidebar `last active` timestamp ordering.
 */
export function readSessionLastActivityMap(
  db: SqliteDatabaseLike,
  sessionIds: readonly string[],
  schema: SessionDbSchema
): ReadonlyMap<string, number> {
  const out = new Map<string, number>()
  if (!schema.hasChatLastActivityAt || sessionIds.length === 0) {
    return out
  }
  const unique = Array.from(new Set(sessionIds.filter((s) => s.length > 0))).slice(
    0,
    MAX_BATCH_SESSION_IDS
  )
  if (unique.length === 0) {
    return out
  }
  const placeholders = unique.map(() => '?').join(', ')
  try {
    const res = queryBoundedRows<{ session_id?: unknown; last_activity_at?: unknown }>(
      db,
      `SELECT session_id, last_activity_at
       FROM journal_chat_state
       WHERE session_id IN (${placeholders})`,
      unique,
      { maxRows: unique.length, maxPayloadBytes: 64 * 1024 }
    )
    for (const row of res.rows) {
      const ts = toFiniteNumberOrNull(row.last_activity_at)
      if (typeof row.session_id === 'string' && row.session_id.length > 0 && ts !== null && ts > 0) {
        out.set(row.session_id, ts)
      }
    }
  } catch {
    return out
  }
  return out
}

interface CycleCacheEntry {
  readonly dbPath: string
  readonly sessionId: string
  readonly fingerprint: string
  readonly checkedAt: number
  readonly value: unknown
}

/**
 * Shared fingerprint-cached reader for `agent-session-domain.db`.
 * Both `Current Task` and `Thread Tree` share one cycle read per active session,
 * avoiding duplicate DB opens and redundant WAL checks.
 */
export class SessionDbReader {
  private readonly explicitDbPath?: string
  private readonly userDataDir?: string
  private readonly timeoutMs: number
  private readonly forceRecheckMs: number
  private readonly loader?: SqliteDriverLoader
  private readonly existsSyncFn: (targetPath: string) => boolean
  private readonly fingerprintFn: (dbPath: string) => string
  private readonly nowFn: () => number
  private cachedCycle: CycleCacheEntry | null = null

  constructor(options: SessionDbReaderOptions = {}) {
    this.explicitDbPath = options.dbPath
    this.userDataDir = options.userDataDir
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    this.forceRecheckMs = options.forceRecheckMs ?? SESSION_DB_FORCE_RECHECK_MS
    this.loader = options.loader
    this.existsSyncFn = options.existsSync ?? defaultExistsSync
    this.fingerprintFn = options.fingerprintFn ?? computeSqliteFingerprint
    this.nowFn = options.now ?? Date.now
  }

  resolveDbPath(): string {
    if (this.explicitDbPath) {
      return this.explicitDbPath
    }
    const baseDir = this.userDataDir ?? resolveOrcaUserDataDir()
    return resolveSessionDomainDb(baseDir)
  }

  invalidate(): void {
    this.cachedCycle = null
  }

  /**
   * Executes a single read-only DB open for `sessionId` with `.db` + `-wal` dual-fingerprint
   * caching. When `cacheKey` matches the previous read and the dual fingerprint is unchanged
   * within `forceRecheckMs`, returns the cached value in 0 ms without reopening SQLite.
   */
  async readSessionCycle<T>(
    sessionId: string,
    reader: (ctx: SessionDbContext) => T,
    options: { readonly force?: boolean; readonly cacheTag?: string } = {}
  ): Promise<SessionDbOpenResult<T>> {
    const dbPath = this.resolveDbPath()
    if (!this.existsSyncFn(dbPath)) {
      this.cachedCycle = null
      return {
        ok: false,
        reason: 'Orca session database not found',
        unavailable: true
      }
    }

    // Capture combined `.db` + `-wal` fingerprint BEFORE opening the read-only DB so
    // concurrent WAL commits during read cannot poison the cache under an old stamp.
    const preFingerprint = this.fingerprintFn(dbPath)
    const now = this.nowFn()
    const effectiveSessionKey = options.cacheTag ? `${sessionId}::${options.cacheTag}` : sessionId

    if (
      !options.force &&
      this.cachedCycle !== null &&
      this.cachedCycle.dbPath === dbPath &&
      this.cachedCycle.sessionId === effectiveSessionKey &&
      this.cachedCycle.fingerprint === preFingerprint &&
      now - this.cachedCycle.checkedAt < this.forceRecheckMs
    ) {
      return {
        ok: true,
        value: this.cachedCycle.value as T,
        fingerprint: preFingerprint,
        fromCache: true
      }
    }

    const dbResult = await withReadOnlyDatabase(
      dbPath,
      (db) => {
        const schema = probeSessionDbSchema(db)
        const chatState = schema.hasChatState
          ? readJournalChatState(db, sessionId, schema.hasChatWorkspaceId)
          : null
        return reader({
          db,
          dbPath,
          fingerprint: preFingerprint,
          schema,
          chatState
        })
      },
      {
        timeoutMs: this.timeoutMs,
        loader: this.loader
      }
    )

    if (!dbResult.ok) {
      return {
        ok: false,
        reason: dbResult.reason,
        unavailable: dbResult.unavailable === true
      }
    }

    this.cachedCycle = {
      dbPath,
      sessionId: effectiveSessionKey,
      fingerprint: preFingerprint,
      checkedAt: this.nowFn(),
      value: dbResult.value
    }

    return {
      ok: true,
      value: dbResult.value,
      fingerprint: preFingerprint,
      fromCache: false
    }
  }
}
