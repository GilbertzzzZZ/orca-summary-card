/**
 * Read-only reader for Orca's local `profile-state.db` active tab / thread state.
 * Supports modern split-parts (`profile_state_document_parts`) and legacy
 * single-document (`profile_state_documents`) schemas with `.db` + `-wal` caching.
 */

import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_FORCE_RECHECK_MS,
  SqliteReadCache,
  computeSqliteFingerprint,
  queryBoundedRows,
  resolveActiveProfileStateDb,
  resolveOrcaUserDataDir,
  withReadOnlyDatabase,
  type SqliteDatabaseLike,
  type SqliteDriverLoader
} from '../../core/sqlite-readonly.ts'

const DOMAIN_WORKSPACE_SESSION = 'workspaceSession'
const DOMAIN_WORKTREE_IDENTITY_ALIASES = 'worktreeIdentityAliases'
const IDENTITY_PREFIX = 'identity:'
const LOCAL_ALIAS_PREFIX = 'local|'

const MAX_ALIAS_ROWS = 500
const MAX_ALIAS_BYTES = 256 * 1024
const MAX_PART_ROWS = 64
const MAX_PART_BYTES = 512 * 1024
const MAX_PATH_SCAN_ROWS = 500
const MAX_PATH_SCAN_BYTES = 256 * 1024
const MAX_LEGACY_DOC_BYTES = 1024 * 1024
const MAX_CACHED_WORKSPACES = 16

export type ActiveThreadResolution =
  | {
      readonly status: 'thread'
      readonly sessionId: string
      readonly sessionTitle: string | null
      readonly agent: string | null
      readonly hasCustomLabel?: boolean
      readonly tabKind: 'agent-session'
      readonly worktreeKey: string
    }
  | {
      readonly status: 'no-active-chat'
      readonly sessionId: null
      readonly sessionTitle: null
      readonly agent: string | null
      readonly tabKind: string | null
      readonly worktreeKey: string
      readonly degradedNote?: string
    }
  | {
      readonly status: 'unmatched'
      readonly sessionId: null
      readonly sessionTitle: null
      readonly agent: null
      readonly tabKind: null
      readonly degradedNote: string
    }
  | {
      readonly status: 'unavailable'
      readonly sessionId: null
      readonly sessionTitle: null
      readonly agent: null
      readonly tabKind: null
      readonly degradedNote: string
    }

export interface ProfileStateLookupInput {
  readonly workspaceId: string | null
  readonly workspacePath: string | null
}

export interface ProfileStateReaderOptions {
  readonly userDataDir?: string
  readonly dbPath?: string
  readonly forceRecheckMs?: number
  readonly now?: () => number
  readonly sqliteLoader?: SqliteDriverLoader
  readonly timeoutMs?: number
}

interface TabGroupRecord {
  readonly id: string
  readonly activeTabId?: string | null
  readonly tabOrder?: readonly string[]
}

interface UnifiedTabRecord {
  readonly id: string
  readonly entityId?: string | null
  readonly groupId?: string
  readonly contentType?: string
  readonly agentSessionAgent?: string | null
  readonly label?: string | null
  readonly customLabel?: string | null
}

interface WorktreeSessionSlice {
  readonly activeGroupId: string | null
  readonly tabGroups: readonly TabGroupRecord[]
  readonly activeTabId: string | null
  readonly unifiedTabs: readonly UnifiedTabRecord[]
  readonly hasAnyPart: boolean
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

function safeJsonParse(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false }
  }
}

function normalizePathForCompare(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed
  }
  return trimmed.replace(/[\\/]+$/, '')
}

function matchesWorktreePath(candidateKey: string, targetPath: string): boolean {
  const sepIdx = candidateKey.indexOf('::')
  if (sepIdx === -1) {
    return false
  }
  const candidatePath = candidateKey.slice(sepIdx + 2)
  if (candidatePath === targetPath) {
    return true
  }
  return normalizePathForCompare(candidatePath) === normalizePathForCompare(targetPath)
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /no such table/i.test(msg)
}

function parseTabGroups(value: unknown): TabGroupRecord[] {
  if (!Array.isArray(value)) {
    return []
  }
  const out: TabGroupRecord[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string') {
      continue
    }
    const tabOrder = Array.isArray(item.tabOrder)
      ? item.tabOrder.filter((entry): entry is string => typeof entry === 'string')
      : undefined
    out.push({
      id: item.id,
      activeTabId: typeof item.activeTabId === 'string' ? item.activeTabId : null,
      tabOrder
    })
  }
  return out
}

function parseUnifiedTabs(value: unknown): UnifiedTabRecord[] {
  if (!Array.isArray(value)) {
    return []
  }
  const out: UnifiedTabRecord[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string') {
      continue
    }
    out.push({
      id: item.id,
      entityId: typeof item.entityId === 'string' ? item.entityId : null,
      groupId: typeof item.groupId === 'string' ? item.groupId : undefined,
      contentType: typeof item.contentType === 'string' ? item.contentType : undefined,
      agentSessionAgent:
        typeof item.agentSessionAgent === 'string' ? item.agentSessionAgent : null,
      label: typeof item.label === 'string' ? item.label : null,
      customLabel: typeof item.customLabel === 'string' ? item.customLabel : null
    })
  }
  return out
}

function resolveTabFromSlice(
  worktreeKey: string,
  slice: WorktreeSessionSlice
): ActiveThreadResolution | null {
  if (!slice.hasAnyPart) {
    return null
  }
  if (slice.unifiedTabs.length === 0) {
    return {
      status: 'no-active-chat',
      sessionId: null,
      sessionTitle: null,
      agent: null,
      tabKind: null,
      worktreeKey
    }
  }

  let activeTab: UnifiedTabRecord | undefined
  if (slice.activeGroupId) {
    const group = slice.tabGroups.find((entry) => entry.id === slice.activeGroupId)
    if (group?.activeTabId) {
      activeTab = slice.unifiedTabs.find((tab) => tab.id === group.activeTabId)
    }
  }
  if (!activeTab && slice.activeTabId) {
    activeTab = slice.unifiedTabs.find((tab) => tab.id === slice.activeTabId)
  }
  if (!activeTab && !slice.activeGroupId && slice.tabGroups.length === 1) {
    const onlyGroup = slice.tabGroups[0]
    if (onlyGroup?.activeTabId) {
      activeTab = slice.unifiedTabs.find((tab) => tab.id === onlyGroup.activeTabId)
    }
  }

  if (!activeTab) {
    return {
      status: 'no-active-chat',
      sessionId: null,
      sessionTitle: null,
      agent: null,
      tabKind: null,
      worktreeKey
    }
  }

  const contentType = nonEmptyString(activeTab.contentType) ?? 'unknown'
  if (contentType === 'agent-session') {
    const sessionId = nonEmptyString(activeTab.entityId)
    const agent = nonEmptyString(activeTab.agentSessionAgent)
    const customLabel = nonEmptyString(activeTab.customLabel)
    const sessionTitle = customLabel ?? nonEmptyString(activeTab.label)
    if (sessionId) {
      return {
        status: 'thread',
        sessionId,
        sessionTitle,
        agent,
        hasCustomLabel: customLabel !== null,
        tabKind: 'agent-session',
        worktreeKey
      }
    }
    return {
      status: 'no-active-chat',
      sessionId: null,
      sessionTitle: null,
      agent,
      tabKind: 'agent-session',
      worktreeKey,
      degradedNote: 'Active chat tab missing session id'
    }
  }

  return {
    status: 'no-active-chat',
    sessionId: null,
    sessionTitle: null,
    agent: null,
    tabKind: contentType,
    worktreeKey
  }
}

function groupPartPayloads(rows: readonly Record<string, unknown>[]): Map<string, string> {
  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    const partKey = row.part_key
    const payload = row.payload
    if (typeof partKey !== 'string' || typeof payload !== 'string') {
      continue
    }
    const list = grouped.get(partKey)
    if (list) {
      list.push(payload)
    } else {
      grouped.set(partKey, [payload])
    }
  }
  const merged = new Map<string, string>()
  for (const [key, parts] of grouped.entries()) {
    merged.set(key, parts.join(''))
  }
  return merged
}

function resolveAliasFromMap(
  identityToken: string,
  aliasPayloads: Map<string, string>
): string | null {
  for (const [partKey, rawPayload] of aliasPayloads.entries()) {
    const parsedPayload = safeJsonParse(rawPayload)
    if (!parsedPayload.ok || !Array.isArray(parsedPayload.value)) {
      continue
    }
    if (!parsedPayload.value.includes(identityToken)) {
      continue
    }
    const parsedKey = safeJsonParse(partKey)
    const rawAliasKey =
      parsedKey.ok && Array.isArray(parsedKey.value) && typeof parsedKey.value[0] === 'string'
        ? parsedKey.value[0]
        : partKey
    return rawAliasKey.startsWith(LOCAL_ALIAS_PREFIX)
      ? rawAliasKey.slice(LOCAL_ALIAS_PREFIX.length)
      : rawAliasKey
  }
  return null
}

function querySplitPartAlias(db: SqliteDatabaseLike, identityToken: string): string | null {
  try {
    // Filter in SQL via instr(payload, ?) so mature profiles with >500 aliases never truncate newer worktrees.
    const result = queryBoundedRows(
      db,
      `SELECT part_key, ordinal, payload
       FROM profile_state_document_parts
       WHERE domain = ? AND instr(payload, ?) > 0
       ORDER BY ordinal ASC`,
      [DOMAIN_WORKTREE_IDENTITY_ALIASES, identityToken],
      { maxRows: MAX_ALIAS_ROWS, maxPayloadBytes: MAX_ALIAS_BYTES }
    )
    const grouped = groupPartPayloads(result.rows)
    return resolveAliasFromMap(identityToken, grouped)
  } catch (err) {
    if (isMissingTableError(err)) {
      return null
    }
    throw err
  }
}

function querySplitPartPathCandidates(db: SqliteDatabaseLike, workspacePath: string): string[] {
  const normalizedNeedle = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const jsonEscapedRaw = JSON.stringify(workspacePath).slice(1, -1)
  const jsonEscapedNorm = JSON.stringify(normalizedNeedle).slice(1, -1)
  const result = queryBoundedRows(
    db,
    `SELECT DISTINCT part_key
     FROM profile_state_document_parts
     WHERE domain = ?
       AND (
         part_key LIKE '["unifiedTabs",%'
         OR part_key LIKE '["tabGroups",%'
         OR part_key LIKE '["activeTabIdByWorktree",%'
       )
       AND (instr(part_key, ?) > 0 OR instr(part_key, ?) > 0)`,
    [DOMAIN_WORKSPACE_SESSION, jsonEscapedRaw, jsonEscapedNorm],
    { maxRows: MAX_PATH_SCAN_ROWS, maxPayloadBytes: MAX_PATH_SCAN_BYTES }
  )
  const seen = new Set<string>()
  const matches: string[] = []
  for (const row of result.rows) {
    if (typeof row.part_key !== 'string') {
      continue
    }
    const parsedKey = safeJsonParse(row.part_key)
    if (!parsedKey.ok || !Array.isArray(parsedKey.value) || parsedKey.value.length < 2) {
      continue
    }
    const candidateKey = parsedKey.value[1]
    if (typeof candidateKey !== 'string' || seen.has(candidateKey)) {
      continue
    }
    if (matchesWorktreePath(candidateKey, workspacePath)) {
      seen.add(candidateKey)
      matches.push(candidateKey)
    }
  }
  return matches
}

function readSplitWorktreeSlice(db: SqliteDatabaseLike, worktreeKey: string): WorktreeSessionSlice {
  const activeGroupKey = JSON.stringify(['activeGroupIdByWorktree', worktreeKey])
  const tabGroupsKey = JSON.stringify(['tabGroups', worktreeKey])
  const activeTabKey = JSON.stringify(['activeTabIdByWorktree', worktreeKey])
  const unifiedTabsKey = JSON.stringify(['unifiedTabs', worktreeKey])

  const result = queryBoundedRows(
    db,
    `SELECT part_key, ordinal, payload
     FROM profile_state_document_parts
     WHERE domain = ? AND part_key IN (?, ?, ?, ?)
     ORDER BY ordinal ASC`,
    [DOMAIN_WORKSPACE_SESSION, activeGroupKey, tabGroupsKey, activeTabKey, unifiedTabsKey],
    { maxRows: MAX_PART_ROWS, maxPayloadBytes: MAX_PART_BYTES }
  )

  const grouped = groupPartPayloads(result.rows)
  if (grouped.size === 0) {
    return {
      activeGroupId: null,
      tabGroups: [],
      activeTabId: null,
      unifiedTabs: [],
      hasAnyPart: false
    }
  }

  const rawActiveGroup = grouped.get(activeGroupKey)
  const rawTabGroups = grouped.get(tabGroupsKey)
  const rawActiveTab = grouped.get(activeTabKey)
  const rawUnifiedTabs = grouped.get(unifiedTabsKey)

  const parsedActiveGroup = rawActiveGroup ? safeJsonParse(rawActiveGroup) : { ok: false as const }
  const parsedTabGroups = rawTabGroups ? safeJsonParse(rawTabGroups) : { ok: false as const }
  const parsedActiveTab = rawActiveTab ? safeJsonParse(rawActiveTab) : { ok: false as const }
  const parsedUnifiedTabs = rawUnifiedTabs ? safeJsonParse(rawUnifiedTabs) : { ok: false as const }

  return {
    activeGroupId:
      parsedActiveGroup.ok && typeof parsedActiveGroup.value === 'string'
        ? parsedActiveGroup.value
        : null,
    tabGroups: parsedTabGroups.ok ? parseTabGroups(parsedTabGroups.value) : [],
    activeTabId:
      parsedActiveTab.ok && typeof parsedActiveTab.value === 'string'
        ? parsedActiveTab.value
        : null,
    unifiedTabs: parsedUnifiedTabs.ok ? parseUnifiedTabs(parsedUnifiedTabs.value) : [],
    hasAnyPart: true
  }
}

function readFromSplitPartsTable(
  db: SqliteDatabaseLike,
  input: ProfileStateLookupInput
): ActiveThreadResolution | null {
  try {
    const candidates: string[] = []
    const pushUnique = (value: string | null): void => {
      if (value && !candidates.includes(value)) {
        candidates.push(value)
      }
    }

    if (input.workspaceId) {
      if (input.workspaceId.startsWith(IDENTITY_PREFIX)) {
        const identityToken = input.workspaceId.slice(IDENTITY_PREFIX.length)
        if (identityToken) {
          pushUnique(querySplitPartAlias(db, identityToken))
        }
      }
      pushUnique(input.workspaceId)
    }

    for (const candidateKey of candidates) {
      const slice = readSplitWorktreeSlice(db, candidateKey)
      const resolved = resolveTabFromSlice(candidateKey, slice)
      if (resolved) {
        return resolved
      }
    }

    if (input.workspacePath) {
      const pathCandidates = querySplitPartPathCandidates(db, input.workspacePath)
      for (const candidateKey of pathCandidates) {
        if (candidates.includes(candidateKey)) {
          continue
        }
        const slice = readSplitWorktreeSlice(db, candidateKey)
        const resolved = resolveTabFromSlice(candidateKey, slice)
        if (resolved) {
          return resolved
        }
      }
    }

    return null
  } catch (err) {
    if (isMissingTableError(err)) {
      return null
    }
    throw err
  }
}

function readLegacyAlias(db: SqliteDatabaseLike, identityToken: string): string | null {
  try {
    const result = queryBoundedRows(
      db,
      `SELECT payload FROM profile_state_documents WHERE domain = ? LIMIT 1`,
      [DOMAIN_WORKTREE_IDENTITY_ALIASES],
      { maxRows: 1, maxPayloadBytes: MAX_ALIAS_BYTES }
    )
    const row = result.rows[0]
    if (!row || typeof row.payload !== 'string') {
      return null
    }
    const parsed = safeJsonParse(row.payload)
    if (!parsed.ok || !isRecord(parsed.value)) {
      return null
    }
    for (const [aliasKey, aliases] of Object.entries(parsed.value)) {
      if (Array.isArray(aliases) && aliases.includes(identityToken)) {
        return aliasKey.startsWith(LOCAL_ALIAS_PREFIX)
          ? aliasKey.slice(LOCAL_ALIAS_PREFIX.length)
          : aliasKey
      }
    }
    return null
  } catch (err) {
    if (isMissingTableError(err)) {
      return null
    }
    return null
  }
}

function readFromLegacyDocumentsTable(
  db: SqliteDatabaseLike,
  input: ProfileStateLookupInput
): ActiveThreadResolution | null {
  try {
    const result = queryBoundedRows(
      db,
      `SELECT payload FROM profile_state_documents WHERE domain = ? LIMIT 1`,
      [DOMAIN_WORKSPACE_SESSION],
      { maxRows: 1, maxPayloadBytes: MAX_LEGACY_DOC_BYTES }
    )
    const row = result.rows[0]
    if (!row || typeof row.payload !== 'string') {
      return null
    }
    const parsed = safeJsonParse(row.payload)
    if (!parsed.ok || !isRecord(parsed.value)) {
      return {
        status: 'unavailable',
        sessionId: null,
        sessionTitle: null,
        agent: null,
        tabKind: null,
        degradedNote: 'Malformed workspaceSession document in profile-state.db'
      }
    }

    const doc = parsed.value
    const activeGroupMap = isRecord(doc.activeGroupIdByWorktree)
      ? doc.activeGroupIdByWorktree
      : {}
    const tabGroupsMap = isRecord(doc.tabGroups) ? doc.tabGroups : {}
    const activeTabMap = isRecord(doc.activeTabIdByWorktree) ? doc.activeTabIdByWorktree : {}
    const unifiedTabsMap = isRecord(doc.unifiedTabs)
      ? doc.unifiedTabs
      : isRecord(doc.tabsByWorktree)
        ? doc.tabsByWorktree
        : {}

    const candidates: string[] = []
    const pushUnique = (value: string | null): void => {
      if (value && !candidates.includes(value)) {
        candidates.push(value)
      }
    }

    if (input.workspaceId) {
      if (input.workspaceId.startsWith(IDENTITY_PREFIX)) {
        const identityToken = input.workspaceId.slice(IDENTITY_PREFIX.length)
        if (identityToken) {
          pushUnique(readLegacyAlias(db, identityToken))
        }
      }
      pushUnique(input.workspaceId)
    }

    if (input.workspacePath) {
      const allKeys = new Set<string>([
        ...Object.keys(unifiedTabsMap),
        ...Object.keys(tabGroupsMap),
        ...Object.keys(activeTabMap)
      ])
      for (const candidateKey of allKeys) {
        if (matchesWorktreePath(candidateKey, input.workspacePath)) {
          pushUnique(candidateKey)
        }
      }
    }

    for (const candidateKey of candidates) {
      const hasAnyPart =
        Object.prototype.hasOwnProperty.call(activeGroupMap, candidateKey) ||
        Object.prototype.hasOwnProperty.call(tabGroupsMap, candidateKey) ||
        Object.prototype.hasOwnProperty.call(activeTabMap, candidateKey) ||
        Object.prototype.hasOwnProperty.call(unifiedTabsMap, candidateKey)
      if (!hasAnyPart) {
        continue
      }
      const slice: WorktreeSessionSlice = {
        activeGroupId:
          typeof activeGroupMap[candidateKey] === 'string'
            ? (activeGroupMap[candidateKey] as string)
            : null,
        tabGroups: parseTabGroups(tabGroupsMap[candidateKey]),
        activeTabId:
          typeof activeTabMap[candidateKey] === 'string'
            ? (activeTabMap[candidateKey] as string)
            : null,
        unifiedTabs: parseUnifiedTabs(unifiedTabsMap[candidateKey]),
        hasAnyPart: true
      }
      const resolved = resolveTabFromSlice(candidateKey, slice)
      if (resolved) {
        return resolved
      }
    }

    return null
  } catch (err) {
    if (isMissingTableError(err)) {
      return null
    }
    throw err
  }
}

export class ProfileStateReader {
  private readonly userDataDir: string | undefined
  private readonly explicitDbPath: string | undefined
  private readonly forceRecheckMs: number
  private readonly nowFn: () => number
  private readonly sqliteLoader: SqliteDriverLoader | undefined
  private readonly timeoutMs: number
  private readonly caches = new Map<string, SqliteReadCache<ActiveThreadResolution>>()
  private lastDbPath: string | null = null

  constructor(options: ProfileStateReaderOptions = {}) {
    this.userDataDir = options.userDataDir
    this.explicitDbPath = options.dbPath
    this.forceRecheckMs = options.forceRecheckMs ?? DEFAULT_FORCE_RECHECK_MS
    this.nowFn = options.now ?? Date.now
    this.sqliteLoader = options.sqliteLoader
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  }

  resolveDbPath(): string | null {
    if (this.explicitDbPath) {
      return this.explicitDbPath
    }
    const dir = this.userDataDir ?? resolveOrcaUserDataDir()
    return resolveActiveProfileStateDb(dir)
  }

  invalidate(workspaceId?: string): void {
    if (workspaceId === undefined) {
      for (const cache of this.caches.values()) {
        cache.invalidate()
      }
      this.caches.clear()
      return
    }
    const cache = this.caches.get(workspaceId)
    if (cache) {
      cache.invalidate()
      this.caches.delete(workspaceId)
    }
  }

  async resolveActiveThread(input: ProfileStateLookupInput): Promise<ActiveThreadResolution> {
    if (!input.workspaceId && !input.workspacePath) {
      return {
        status: 'unmatched',
        sessionId: null,
        sessionTitle: null,
        agent: null,
        tabKind: null,
        degradedNote: 'No active workspace identifier'
      }
    }

    const dbPath = this.resolveDbPath()
    if (!dbPath) {
      this.invalidate()
      this.lastDbPath = null
      return {
        status: 'unavailable',
        sessionId: null,
        sessionTitle: null,
        agent: null,
        tabKind: null,
        degradedNote: 'Active profile database not found'
      }
    }

    if (this.lastDbPath !== null && this.lastDbPath !== dbPath) {
      this.invalidate()
    }
    this.lastDbPath = dbPath

    const cacheKey = input.workspaceId ?? `path:${input.workspacePath ?? ''}`
    const cache = this.getOrCreateCache(cacheKey)
    const cached = cache.get(dbPath)
    if (cached.hit) {
      return cached.value
    }

    // Capture the .db + -wal fingerprint BEFORE reading so any concurrent WAL commit
    // during the query invalidates the cache on the very next check.
    const preFingerprint = computeSqliteFingerprint(dbPath)

    const dbResult = await withReadOnlyDatabase<ActiveThreadResolution>(
      dbPath,
      (db) => {
        const fromParts = readFromSplitPartsTable(db, input)
        if (fromParts) {
          return fromParts
        }
        const fromLegacy = readFromLegacyDocumentsTable(db, input)
        if (fromLegacy) {
          return fromLegacy
        }
        return {
          status: 'unmatched',
          sessionId: null,
          sessionTitle: null,
          agent: null,
          tabKind: null,
          degradedNote: 'Workspace session not found in profile-state.db'
        }
      },
      {
        timeoutMs: this.timeoutMs,
        loader: this.sqliteLoader
      }
    )

    if (!dbResult.ok) {
      return {
        status: 'unavailable',
        sessionId: null,
        sessionTitle: null,
        agent: null,
        tabKind: null,
        degradedNote: dbResult.reason
      }
    }

    if (dbResult.value.status !== 'unavailable') {
      cache.set(dbPath, dbResult.value, preFingerprint)
    }
    return dbResult.value
  }

  private getOrCreateCache(cacheKey: string): SqliteReadCache<ActiveThreadResolution> {
    const existing = this.caches.get(cacheKey)
    if (existing) {
      return existing
    }
    if (this.caches.size >= MAX_CACHED_WORKSPACES) {
      const oldestKey = this.caches.keys().next().value
      if (oldestKey !== undefined) {
        this.caches.delete(oldestKey)
      }
    }
    const created = new SqliteReadCache<ActiveThreadResolution>({
      forceRecheckMs: this.forceRecheckMs,
      now: this.nowFn
    })
    this.caches.set(cacheKey, created)
    return created
  }
}
