/**
 * Read-only SQLite reader for Orca's local `agent-session-domain.db` context window usage.
 * Worker-only module: strictly read-only, indexed via `journal_items_kind`, bounded in
 * row count and byte budget, and cached by `(sessionId, .db + -wal fingerprint)`.
 */

import { existsSync as defaultExistsSync } from 'node:fs'
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_FORCE_RECHECK_MS,
  computeSqliteFingerprint,
  queryBoundedRows,
  resolveOrcaUserDataDir,
  resolveSessionDomainDb,
  withReadOnlyDatabase,
  type SqliteDatabaseLike,
  type SqliteDriverLoader
} from '../../core/sqlite-readonly.ts'
import type { ContextCategoryItem, ContextWindowUsage } from './types.ts'

export const DEFAULT_CONTEXT_USAGE_MAX_ROWS = 20
export const DEFAULT_CONTEXT_USAGE_MAX_BYTES = 256 * 1024

/**
 * Intentionally omits `context_window = 1` because Codex sessions store valid
 * `report` contextUsage payloads on `kind = 'turn'` rows with `context_window = 0`.
 */
export const CONTEXT_USAGE_QUERY = `
  SELECT payload_json
  FROM journal_items INDEXED BY journal_items_kind
  WHERE session_id = ? AND epoch = ? AND hidden = 0 AND kind = 'turn' AND sequence > ?
  ORDER BY ordinal DESC
  LIMIT 20
`.trim()

export interface ContextUsageReaderOptions {
  readonly dbPath?: string
  readonly userDataDir?: string
  readonly timeoutMs?: number
  readonly forceRecheckMs?: number
  readonly maxRows?: number
  readonly maxBytes?: number
  readonly now?: () => number
  readonly sqliteLoader?: SqliteDriverLoader
  readonly existsSync?: (targetPath: string) => boolean
  readonly fingerprintFn?: (dbPath: string) => string
}

interface ChatStateMeta {
  readonly epoch: string | number
  readonly contextBoundary: number
}

interface SessionRecordMeta {
  readonly model: string | null
  readonly effort: string | null
  readonly provider: string | null
  readonly title: string | null
}

interface CacheEntry {
  readonly dbPath: string
  readonly sessionId: string
  readonly fingerprint: string
  readonly checkedAt: number
  readonly value: ContextWindowUsage | null
  readonly sessionMeta: { readonly provider: string | null; readonly title: string | null }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeModel(value: unknown): string | null {
  const str = nonEmptyString(value)
  if (!str || str.toLowerCase() === 'unknown') {
    return null
  }
  return str
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value
  }
  return null
}

function finitePositive(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  return null
}

function toEpoch(value: unknown): string | number | null {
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

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10
}

function computePercent(tokens: number | null, windowTokens: number | null): number | null {
  if (tokens === null || windowTokens === null || windowTokens <= 0) {
    return null
  }
  return roundOneDecimal((tokens / windowTokens) * 100)
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function readChatState(db: SqliteDatabaseLike, sessionId: string): ChatStateMeta | null {
  try {
    const res = queryBoundedRows<{ epoch?: unknown; context_boundary?: unknown }>(
      db,
      'SELECT epoch, context_boundary FROM journal_chat_state WHERE session_id = ?',
      [sessionId],
      { maxRows: 1, maxPayloadBytes: 16 * 1024 }
    )
    const row = res.rows[0]
    if (!row) {
      return null
    }
    const epoch = toEpoch(row.epoch)
    if (epoch === null) {
      return null
    }
    const rawBoundary = row.context_boundary
    const contextBoundary =
      typeof rawBoundary === 'number' && Number.isFinite(rawBoundary)
        ? rawBoundary
        : typeof rawBoundary === 'bigint'
          ? Number(rawBoundary)
          : 0
    return { epoch, contextBoundary }
  } catch {
    return null
  }
}

function readSessionRecordMeta(db: SqliteDatabaseLike, sessionId: string): SessionRecordMeta {
  const empty: SessionRecordMeta = { model: null, effort: null, provider: null, title: null }
  try {
    const res = queryBoundedRows<{ record_json?: unknown }>(
      db,
      'SELECT record_json FROM agent_session_records WHERE session_id = ?',
      [sessionId],
      { maxRows: 1, maxPayloadBytes: 64 * 1024 }
    )
    const row = res.rows[0]
    if (!row || typeof row.record_json !== 'string') {
      return empty
    }
    const parsed = safeJsonParse(row.record_json)
    if (!isRecord(parsed)) {
      return empty
    }
    const options = isRecord(parsed.options) ? parsed.options : null
    const switchDivider = isRecord(parsed.providerSwitchDivider)
      ? parsed.providerSwitchDivider
      : null
    const providerConversationTitle = isRecord(parsed.providerConversationTitle)
      ? parsed.providerConversationTitle
      : null
    return {
      model: normalizeModel(options?.model),
      effort: nonEmptyString(options?.effort),
      provider:
        nonEmptyString(parsed.provider) ??
        nonEmptyString(parsed.agent) ??
        nonEmptyString(options?.provider) ??
        nonEmptyString(options?.agent) ??
        nonEmptyString(switchDivider?.toAgent),
      title:
        nonEmptyString(parsed.conversationName) ??
        nonEmptyString(providerConversationTitle?.title) ??
        nonEmptyString(parsed.title) ??
        nonEmptyString(parsed.name)
    }
  } catch {
    return empty
  }
}

function hasJournalItemsKindIndex(db: SqliteDatabaseLike): boolean {
  try {
    const res = queryBoundedRows<{ name?: unknown }>(
      db,
      'PRAGMA index_list(journal_items)',
      [],
      { maxRows: 100, maxPayloadBytes: 32 * 1024 }
    )
    return res.rows.some((row) => row.name === 'journal_items_kind')
  } catch {
    return false
  }
}

function parseCategories(
  raw: unknown,
  windowTokens: number | null
): {
  categories: ContextCategoryItem[]
  deferredCategories: ContextCategoryItem[]
  freeSpaceItem: ContextCategoryItem | null
} {
  const categories: ContextCategoryItem[] = []
  const deferredCategories: ContextCategoryItem[] = []
  let freeSpaceItem: ContextCategoryItem | null = null

  if (!Array.isArray(raw)) {
    return { categories, deferredCategories, freeSpaceItem }
  }

  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue
    }
    const tokens = finiteNonNegative(entry.tokens)
    if (tokens === null) {
      continue
    }
    const id = nonEmptyString(entry.id) ?? nonEmptyString(entry.name) ?? 'unknown'
    const name = nonEmptyString(entry.name) ?? id
    const explicitPercent = finiteNonNegative(entry.percent) ?? finiteNonNegative(entry.percentage)
    const percent = explicitPercent !== null ? explicitPercent : computePercent(tokens, windowTokens)
    const deferred = entry.deferred === true

    const item: ContextCategoryItem = { id, name, tokens, percent, deferred }
    if (deferred) {
      deferredCategories.push(item)
    } else {
      categories.push(item)
    }
    if (id === 'free_space' && freeSpaceItem === null) {
      freeSpaceItem = item
    }
  }

  return { categories, deferredCategories, freeSpaceItem }
}

function extractCapturedAt(
  payload: Record<string, unknown>,
  body: Record<string, unknown>,
  contextUsage: Record<string, unknown>,
  used: Record<string, unknown>
): number | null {
  const windowObj = isRecord(contextUsage.window) ? contextUsage.window : null
  return (
    finiteNonNegative(used.capturedAt) ??
    finiteNonNegative(windowObj?.capturedAt) ??
    finiteNonNegative(body.completedAt) ??
    finiteNonNegative(payload.observedAt)
  )
}

function parseTurnContextUsage(
  payloadJson: string,
  recordMeta: SessionRecordMeta
): ContextWindowUsage | null {
  const payload = safeJsonParse(payloadJson)
  if (!isRecord(payload)) {
    return null
  }
  const body = isRecord(payload.body) ? payload.body : null
  if (!body) {
    return null
  }
  const contextUsage = isRecord(body.contextUsage) ? body.contextUsage : null
  if (!contextUsage) {
    return null
  }
  const used = isRecord(contextUsage.used) ? contextUsage.used : null
  if (!used) {
    return null
  }

  const kind = used.kind
  if (kind !== 'report' && kind !== 'estimate') {
    return null
  }

  let durationMs = finitePositive(body.durationMs)
  if (durationMs === null) {
    const completedAt = finitePositive(body.completedAt)
    const start = finitePositive(body.startedAt) ?? finitePositive(body.requestedAt)
    if (completedAt !== null && start !== null && completedAt > start) {
      durationMs = completedAt - start
    }
  }
  const model = normalizeModel(used.model) ?? recordMeta.model
  const effort = recordMeta.effort
  const capturedAt = extractCapturedAt(payload, body, contextUsage, used)
  const windowObj = isRecord(contextUsage.window) ? contextUsage.window : null

  if (kind === 'report') {
    const usedTokens = finiteNonNegative(used.usedTokens)
    const windowTokens = finitePositive(used.windowTokens) ?? finitePositive(windowObj?.tokens)
    const rawPercent = finiteNonNegative(used.percentage) ?? finiteNonNegative(used.percent)
    const percent = rawPercent !== null ? rawPercent : computePercent(usedTokens, windowTokens)
    const autoCompactAtTokens = finitePositive(used.autoCompactAtTokens)

    const { categories, deferredCategories, freeSpaceItem } = parseCategories(
      used.categories,
      windowTokens
    )

    let freeSpaceTokens: number | null = null
    let freeSpacePercent: number | null = null
    if (freeSpaceItem !== null) {
      freeSpaceTokens = freeSpaceItem.tokens
      freeSpacePercent = freeSpaceItem.percent
    } else if (usedTokens !== null && windowTokens !== null && windowTokens > 0) {
      freeSpaceTokens = Math.max(0, windowTokens - usedTokens)
      freeSpacePercent = computePercent(freeSpaceTokens, windowTokens)
    }

    const usageObj = isRecord(used.usage) ? used.usage : null

    return {
      usedTokens,
      windowTokens,
      percent,
      autoCompactAtTokens,
      inputTokens: finiteNonNegative(usageObj?.inputTokens),
      outputTokens: finiteNonNegative(usageObj?.outputTokens),
      cacheReadTokens: finiteNonNegative(usageObj?.cacheReadInputTokens),
      cacheCreationTokens: finiteNonNegative(usageObj?.cacheCreationInputTokens),
      durationMs,
      model,
      effort,
      categories,
      deferredCategories,
      freeSpaceTokens,
      freeSpacePercent,
      sourceKind: 'report',
      capturedAt
    }
  }

  // kind === 'estimate'
  const usageObj = isRecord(used.usage) ? used.usage : null
  if (!usageObj) {
    return null
  }
  const rawInput = finiteNonNegative(usageObj.inputTokens)
  const rawOutput = finiteNonNegative(usageObj.outputTokens)
  const rawCacheRead = finiteNonNegative(usageObj.cacheReadInputTokens)
  const rawCacheCreate = finiteNonNegative(usageObj.cacheCreationInputTokens)
  if (
    rawInput === null &&
    rawOutput === null &&
    rawCacheRead === null &&
    rawCacheCreate === null
  ) {
    return null
  }

  const inputTokens = rawInput ?? 0
  const outputTokens = rawOutput ?? 0
  const cacheReadTokens = rawCacheRead ?? 0
  const cacheCreationTokens = rawCacheCreate ?? 0
  const usedTokens = inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens
  const windowTokens = finitePositive(windowObj?.tokens) ?? finitePositive(used.windowTokens)
  const percent = computePercent(usedTokens, windowTokens)
  const freeSpaceTokens =
    windowTokens !== null && windowTokens > 0 ? Math.max(0, windowTokens - usedTokens) : null
  const freeSpacePercent = computePercent(freeSpaceTokens, windowTokens)

  return {
    usedTokens,
    windowTokens,
    percent,
    autoCompactAtTokens: null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    durationMs,
    model,
    effort,
    categories: [],
    deferredCategories: [],
    freeSpaceTokens,
    freeSpacePercent,
    sourceKind: 'estimate',
    capturedAt
  }
}

export class ContextUsageReader {
  private readonly explicitDbPath?: string
  private readonly userDataDir?: string
  private readonly timeoutMs: number
  private readonly forceRecheckMs: number
  private readonly maxRows: number
  private readonly maxBytes: number
  private readonly nowFn: () => number
  private readonly sqliteLoader?: SqliteDriverLoader
  private readonly existsSyncFn: (targetPath: string) => boolean
  private readonly fingerprintFn: (dbPath: string) => string
  private cache: CacheEntry | null = null

  constructor(options: ContextUsageReaderOptions = {}) {
    this.explicitDbPath = options.dbPath
    this.userDataDir = options.userDataDir
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    this.forceRecheckMs = options.forceRecheckMs ?? DEFAULT_FORCE_RECHECK_MS
    this.maxRows = Math.max(1, Math.min(options.maxRows ?? DEFAULT_CONTEXT_USAGE_MAX_ROWS, 20))
    this.maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_CONTEXT_USAGE_MAX_BYTES)
    this.nowFn = options.now ?? Date.now
    this.sqliteLoader = options.sqliteLoader
    this.existsSyncFn = options.existsSync ?? defaultExistsSync
    this.fingerprintFn = options.fingerprintFn ?? computeSqliteFingerprint
  }

  resolveDbPath(): string {
    if (this.explicitDbPath) {
      return this.explicitDbPath
    }
    const baseDir = this.userDataDir ?? resolveOrcaUserDataDir()
    return resolveSessionDomainDb(baseDir)
  }

  invalidate(): void {
    this.cache = null
  }

  getLastSessionMeta(
    sessionId: string
  ): { readonly provider: string | null; readonly title: string | null } | null {
    return this.cache && this.cache.sessionId === sessionId ? this.cache.sessionMeta : null
  }

  async read(sessionId: string): Promise<ContextWindowUsage | null> {
    if (!sessionId) {
      return null
    }
    const dbPath = this.resolveDbPath()
    if (!this.existsSyncFn(dbPath)) {
      this.cache = null
      return null
    }

    // Capture `.db` + `-wal` dual fingerprint BEFORE opening so concurrent WAL
    // commits during the query cannot poison the cache under an old stamp.
    const preFingerprint = this.fingerprintFn(dbPath)
    const now = this.nowFn()
    if (
      this.cache !== null &&
      this.cache.dbPath === dbPath &&
      this.cache.sessionId === sessionId &&
      this.cache.fingerprint === preFingerprint &&
      now - this.cache.checkedAt < this.forceRecheckMs
    ) {
      return this.cache.value
    }

    const dbResult = await withReadOnlyDatabase<{
      readonly value: ContextWindowUsage | null
      readonly sessionMeta: { readonly provider: string | null; readonly title: string | null }
    }>(
      dbPath,
      (db) => {
        // Read session record metadata BEFORE checking journal_chat_state so brand-new,
        // zero-turn, or freshly switched threads still expose authoritative provider/title.
        const recordMeta = readSessionRecordMeta(db, sessionId)
        const sessionMeta = { provider: recordMeta.provider, title: recordMeta.title }
        const chatState = readChatState(db, sessionId)
        if (!chatState) {
          return { value: null, sessionMeta }
        }
        if (!hasJournalItemsKindIndex(db)) {
          return { value: null, sessionMeta }
        }

        const stmt = db.prepare(CONTEXT_USAGE_QUERY)
        let bytesRead = 0
        let rowsScanned = 0
        for (const row of stmt.iterate(sessionId, chatState.epoch, chatState.contextBoundary)) {
          if (rowsScanned >= this.maxRows) {
            break
          }
          const payloadJson = row.payload_json
          if (typeof payloadJson !== 'string') {
            rowsScanned += 1
            continue
          }
          const rowBytes = Buffer.byteLength(payloadJson, 'utf8')
          if (bytesRead + rowBytes > this.maxBytes) {
            break
          }
          bytesRead += rowBytes
          rowsScanned += 1

          const parsed = parseTurnContextUsage(payloadJson, recordMeta)
          if (parsed !== null) {
            return { value: parsed, sessionMeta }
          }
        }
        return { value: null, sessionMeta }
      },
      {
        timeoutMs: this.timeoutMs,
        loader: this.sqliteLoader
      }
    )

    if (!dbResult.ok) {
      return null
    }

    this.cache = {
      dbPath,
      sessionId,
      fingerprint: preFingerprint,
      checkedAt: this.nowFn(),
      value: dbResult.value.value,
      sessionMeta: dbResult.value.sessionMeta
    }
    return dbResult.value.value
  }
}
