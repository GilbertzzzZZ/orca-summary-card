/**
 * Read-only thread lineage and in-session subagent tree collector for Block 4
 * (`Thread Tree`).
 *
 * Guarantees:
 * - Only in-session subagents are extracted from `agent-session-domain.db` here;
 *   `forkedFrom` edges are NOT pulled into Thread Tree (forked chats stay in Side chats).
 * - Provider native resume IDs (`adopted_native_id` / `providerHandleChain[-1].handle`)
 *   and `agent` are parsed separately from internal Orca `session_id` keys.
 * - `ForkReverseIndexCache` remains bounded and exported for compatibility.
 * - In-session subagents are resolved independently per `subagent_id` from each
 *   matching `body.blocks` entry (`type === 'subagent' && id === subagent_id`),
 *   never from row-level `live_work`.
 */

import { queryBoundedRows, type SqliteDatabaseLike } from '../../core/sqlite-readonly.ts'
import type { SessionDbContext, SessionDbReader } from './session-db.ts'
import type { SideChatState, ThreadTreeData, ThreadTreeNode } from './types.ts'

export const MAX_LINEAGE_DEPTH = 16
/** Caps recursive nested `children` depth so JSON nesting stays safely below Orca's 32-level IPC ceiling. */
export const MAX_DESCENDANT_NEST_DEPTH = 10
export const MAX_TREE_TITLE_CHARS = 160
export const MAX_FORK_INDEX_ROWS = 200
export const MAX_FORK_INDEX_PAYLOAD_BYTES = 512 * 1024
export const FORK_INDEX_REFRESH_MS = 30_000
export const MAX_TREE_NODES = 40
export const MAX_UNBUDGETED_TREE_NODES = 200

const MAX_RECORD_LOOKUP_BYTES = 128 * 1024
const MAX_SUBAGENT_NAME_ROWS = 200
const MAX_SUBAGENT_NAME_BYTES = 256 * 1024
const MAX_SUBAGENT_DISTINCT_ITEMS = 50
const MAX_SUBAGENT_ITEM_ROWS = 100
const MAX_SUBAGENT_ITEM_BYTES = 512 * 1024
const MAX_PRODUCER_PARENT_ROWS = 200
const MAX_PRODUCER_PARENT_BYTES = 256 * 1024

const WORKING_STATES = new Set(['running', 'working', 'in_progress', 'started'])
const WAITING_STATES = new Set([
  'waiting',
  'pending',
  'blocked',
  'needs_input',
  'awaiting_approval'
])
const FAILED_STATES = new Set(['failed', 'error'])
const DONE_STATES = new Set([
  'completed',
  'done',
  'succeeded',
  'finished',
  'cancelled'
])

export interface ForkedChildRef {
  readonly sessionId: string
  readonly title: string
  readonly nativeIds: readonly string[]
}

export interface ForkReverseIndexOptions {
  readonly maxForkRows?: number
  readonly maxPayloadBytes?: number
  readonly refreshIntervalMs?: number
  readonly now?: () => number
}

export interface ForkReverseIndexSnapshot {
  readonly childrenByParent: ReadonlyMap<string, readonly ForkedChildRef[]>
  readonly nativeIdsBySession: ReadonlyMap<string, readonly string[]>
  readonly indexTruncated: boolean
  readonly refreshedAt: number
  readonly refreshCount: number
  readonly errorReason?: string
}

export type WorkspaceMatchStatus = 'match' | 'conflict' | 'unknown'

export interface WorkspaceLookupResult {
  readonly workspaceId: string | null
  readonly unreadable: boolean
}

export interface CurrentWorkspaceResolution {
  readonly workspaceId: string | null
  readonly conflicted: boolean
}

export interface ThreadTreeQueryOptions {
  readonly sessionStates?: ReadonlyMap<string, SideChatState>
  readonly forkIndexCache?: ForkReverseIndexCache
  readonly maxForkRows?: number
  readonly maxDepth?: number
  readonly maxTreeNodes?: number
  readonly skipNodeBudget?: boolean
  readonly currentTitle?: string
  readonly currentWorkspaceId?: string | null
  readonly force?: boolean
}

export interface ParsedSessionRecord {
  readonly title: string | null
  readonly parentSessionId: string | null
  readonly parentPlainName: string | null
  readonly nativeIds: readonly string[]
  readonly resumeSessionId: string | null
  readonly agent: string | null
  readonly model: string | null
  readonly switchedFromAgent: string | null
  readonly switchedFromModel: string | null
  readonly workspaceId: string | null
}

export interface ResolvedNativeSession {
  readonly nativeId: string
  readonly orcaSessionId: string
  readonly title: string | null
  readonly forkedFromSessionId?: string | null
  readonly forkedFromPlainName?: string | null
  readonly workspaceId?: string | null
  readonly agent?: string | null
}

interface SubagentBlockInfo {
  readonly title: string
  readonly state: SideChatState | 'unknown'
}

interface SubagentRef {
  readonly subagentId: string
  readonly itemId: string
}

interface ForkIndexCacheEntry {
  readonly dbPath: string
  readonly fingerprint: string
  readonly refreshedAt: number
  readonly snapshot: ForkReverseIndexSnapshot
}

const defaultForkCaches = new WeakMap<SessionDbReader, ForkReverseIndexCache>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function clampTitle(value: string, maxChars: number = MAX_TREE_TITLE_CHARS): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) {
    return collapsed
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

function parseSessionRecord(raw: unknown): ParsedSessionRecord | null {
  const obj = parseJsonObject(raw)
  if (!obj) {
    return null
  }
  const providerConvTitle = isRecord(obj.providerConversationTitle)
    ? asNonEmptyString(obj.providerConversationTitle.title)
    : null
  const rawTitle =
    asNonEmptyString(obj.conversationName) ??
    providerConvTitle ??
    asNonEmptyString(obj.title) ??
    asNonEmptyString(obj.name)
  const title = rawTitle ? clampTitle(rawTitle) : null

  let parentSessionId: string | null = null
  let parentPlainName: string | null = null
  if (isRecord(obj.forkedFrom)) {
    parentSessionId = asNonEmptyString(obj.forkedFrom.sessionId)
    const rawPlain = asNonEmptyString(obj.forkedFrom.plainName)
    parentPlainName = rawPlain ? clampTitle(rawPlain) : null
  }

  const nativeSet = new Set<string>()
  let providerConvSessionId: string | null = null
  if (isRecord(obj.providerConversationTitle)) {
    const providerSid = asNonEmptyString(obj.providerConversationTitle.providerSessionId)
    if (providerSid) {
      providerConvSessionId = providerSid
      nativeSet.add(providerSid)
    }
  }
  let resumeSessionId: string | null = null
  let lastHandleProvider: string | null = null
  if (Array.isArray(obj.providerHandleChain)) {
    for (const link of obj.providerHandleChain) {
      if (!isRecord(link) || !isRecord(link.handle)) {
        continue
      }
      for (const field of ['nativeId', 'sessionId', 'threadId'] as const) {
        const val = asNonEmptyString(link.handle[field])
        if (val) {
          nativeSet.add(val)
        }
      }
    }
    for (let i = obj.providerHandleChain.length - 1; i >= 0; i -= 1) {
      const link = obj.providerHandleChain[i]
      if (!isRecord(link)) {
        continue
      }
      if (!lastHandleProvider) {
        lastHandleProvider =
          asNonEmptyString(link.provider) ??
          (isRecord(link.handle)
            ? asNonEmptyString(link.handle.agent) ?? asNonEmptyString(link.handle.provider)
            : null)
      }
      if (!resumeSessionId && isRecord(link.handle)) {
        resumeSessionId =
          asNonEmptyString(link.handle.nativeId) ??
          asNonEmptyString(link.handle.sessionId) ??
          asNonEmptyString(link.handle.threadId)
      }
      if (resumeSessionId && lastHandleProvider) {
        break
      }
    }
  }
  if (!resumeSessionId) {
    resumeSessionId = providerConvSessionId
  }

  const optionsObj = isRecord(obj.options) ? obj.options : null
  const switchDivider = isRecord(obj.providerSwitchDivider) ? obj.providerSwitchDivider : null
  const agent =
    asNonEmptyString(obj.provider) ??
    asNonEmptyString(obj.agent) ??
    (optionsObj ? asNonEmptyString(optionsObj.provider) ?? asNonEmptyString(optionsObj.agent) : null) ??
    lastHandleProvider
  const model =
    (optionsObj ? asNonEmptyString(optionsObj.model) : null) ??
    (switchDivider
      ? asNonEmptyString(switchDivider.toModelLabel) ?? asNonEmptyString(switchDivider.toModel)
      : null)
  const switchedFromAgent = switchDivider ? asNonEmptyString(switchDivider.fromAgent) : null
  const switchedFromModel = switchDivider
    ? asNonEmptyString(switchDivider.fromModelLabel) ?? asNonEmptyString(switchDivider.fromModel)
    : null

  const workspaceId = isRecord(obj.location) ? asNonEmptyString(obj.location.workspaceId) : null

  return {
    title,
    parentSessionId,
    parentPlainName,
    nativeIds: Array.from(nativeSet),
    resumeSessionId,
    agent,
    model,
    switchedFromAgent,
    switchedFromModel,
    workspaceId
  }
}

function normalizeSubagentState(raw: unknown): SideChatState | 'unknown' {
  const text = asNonEmptyString(raw)
  if (!text) {
    return 'unknown'
  }
  const normalized = text.toLowerCase()
  if (WORKING_STATES.has(normalized)) {
    return 'working'
  }
  if (WAITING_STATES.has(normalized)) {
    return 'waiting'
  }
  if (FAILED_STATES.has(normalized)) {
    return 'failed'
  }
  if (DONE_STATES.has(normalized)) {
    return 'done'
  }
  return 'unknown'
}

function addReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason)
  }
}

export function readSessionRecordById(
  db: SqliteDatabaseLike,
  sessionId: string
): { readonly record: ParsedSessionRecord | null; readonly truncated: boolean } {
  const res = queryBoundedRows<{ session_id?: unknown; record_json?: unknown }>(
    db,
    'SELECT session_id, record_json FROM agent_session_records WHERE session_id = ?',
    [sessionId],
    { maxRows: 1, maxPayloadBytes: MAX_RECORD_LOOKUP_BYTES }
  )
  const row = res.rows[0]
  if (!row) {
    return { record: null, truncated: res.truncated }
  }
  return {
    record: parseSessionRecord(row.record_json),
    truncated: res.truncated
  }
}

function readRecordWorkspaceId(
  db: SqliteDatabaseLike,
  sessionId: string
): WorkspaceLookupResult {
  try {
    const res = queryBoundedRows<{
      valid_json?: unknown
      ws?: unknown
    }>(
      db,
      `SELECT
         json_valid(record_json) AS valid_json,
         CASE WHEN json_valid(record_json)
           THEN json_extract(record_json, '$.location.workspaceId')
           ELSE NULL
         END AS ws
       FROM agent_session_records
       WHERE session_id = ?`,
      [sessionId],
      { maxRows: 1, maxPayloadBytes: 4 * 1024 }
    )
    if (res.truncated) {
      return { workspaceId: null, unreadable: true }
    }
    const row = res.rows[0]
    if (!row) {
      return { workspaceId: null, unreadable: false }
    }
    if (row.valid_json !== 1 && row.valid_json !== true) {
      return { workspaceId: null, unreadable: true }
    }
    return { workspaceId: asNonEmptyString(row.ws), unreadable: false }
  } catch {
    return { workspaceId: null, unreadable: true }
  }
}

function readChatStateWorkspaceId(
  db: SqliteDatabaseLike,
  sessionId: string
): WorkspaceLookupResult {
  try {
    const res = queryBoundedRows<{ workspace_id?: unknown }>(
      db,
      'SELECT workspace_id FROM journal_chat_state WHERE session_id = ?',
      [sessionId],
      { maxRows: 1, maxPayloadBytes: 4 * 1024 }
    )
    if (res.truncated) {
      return { workspaceId: null, unreadable: true }
    }
    return { workspaceId: asNonEmptyString(res.rows[0]?.workspace_id), unreadable: false }
  } catch {
    return { workspaceId: null, unreadable: true }
  }
}

/**
 * Resolves the canonical current workspace ID by reading BOTH
 * `journal_chat_state.workspace_id` (independent of `context_boundary`) and
 * SQL-projected `agent_session_records.location.workspaceId` (works even for
 * records > 128 KiB). Distinguishes truly absent (`conflicted: false`) from
 * disagreeing or unreadable sources (`conflicted: true`).
 */
export function resolveCurrentWorkspaceStatus(
  ctx: SessionDbContext,
  sessionId: string
): CurrentWorkspaceResolution {
  if (!sessionId) {
    return { workspaceId: null, conflicted: false }
  }

  let chatRes: WorkspaceLookupResult = { workspaceId: null, unreadable: false }
  if (ctx.schema.hasChatWorkspaceId) {
    if (ctx.chatState?.sessionId === sessionId) {
      chatRes = { workspaceId: asNonEmptyString(ctx.chatState.workspaceId), unreadable: false }
    } else {
      chatRes = readChatStateWorkspaceId(ctx.db, sessionId)
    }
  }

  const recordRes: WorkspaceLookupResult = ctx.schema.hasSessionRecords
    ? readRecordWorkspaceId(ctx.db, sessionId)
    : { workspaceId: null, unreadable: false }

  if (chatRes.unreadable || recordRes.unreadable) {
    return { workspaceId: null, conflicted: true }
  }
  if (chatRes.workspaceId && recordRes.workspaceId && chatRes.workspaceId !== recordRes.workspaceId) {
    return { workspaceId: null, conflicted: true }
  }
  return {
    workspaceId: chatRes.workspaceId ?? recordRes.workspaceId ?? null,
    conflicted: false
  }
}

/**
 * Resolves the canonical current workspace ID by reading BOTH
 * `journal_chat_state.workspace_id` and `agent_session_records.location.workspaceId`.
 * Returns `null` when neither exists OR when sources disagree or cannot be read safely.
 */
export function resolveCurrentWorkspaceId(
  ctx: SessionDbContext,
  sessionId: string
): string | null {
  return resolveCurrentWorkspaceStatus(ctx, sessionId).workspaceId
}

/**
 * Checks ALL known workspace sources for `sessionId` (SQL-projected
 * `agent_session_records.location.workspaceId` and `journal_chat_state.workspace_id`)
 * against `expectedWorkspaceId`:
 * - `'match'`: all sources are readable, at least one is present, and every present source equals `expectedWorkspaceId`.
 * - `'conflict'`: any source cannot be safely read (fail-closed) OR does not equal `expectedWorkspaceId`.
 * - `'unknown'`: all available sources were safely read and none contains a workspace ID.
 */
export function checkSessionWorkspace(
  ctx: SessionDbContext,
  sessionId: string,
  expectedWorkspaceId: string,
  recordWorkspaceMemo?: Map<string, WorkspaceLookupResult>,
  chatWorkspaceMemo?: Map<string, WorkspaceLookupResult>
): WorkspaceMatchStatus {
  if (!sessionId || !expectedWorkspaceId) {
    return 'unknown'
  }
  const sources: string[] = []

  if (ctx.schema.hasSessionRecords) {
    let recRes: WorkspaceLookupResult
    if (recordWorkspaceMemo?.has(sessionId)) {
      recRes = recordWorkspaceMemo.get(sessionId)!
    } else {
      recRes = readRecordWorkspaceId(ctx.db, sessionId)
      recordWorkspaceMemo?.set(sessionId, recRes)
    }
    if (recRes.unreadable) {
      return 'conflict'
    }
    if (recRes.workspaceId) {
      sources.push(recRes.workspaceId)
    }
  }

  if (ctx.schema.hasChatWorkspaceId) {
    let chatRes: WorkspaceLookupResult
    if (chatWorkspaceMemo?.has(sessionId)) {
      chatRes = chatWorkspaceMemo.get(sessionId)!
    } else if (ctx.chatState?.sessionId === sessionId) {
      chatRes = { workspaceId: asNonEmptyString(ctx.chatState.workspaceId), unreadable: false }
      chatWorkspaceMemo?.set(sessionId, chatRes)
    } else {
      chatRes = readChatStateWorkspaceId(ctx.db, sessionId)
      chatWorkspaceMemo?.set(sessionId, chatRes)
    }
    if (chatRes.unreadable) {
      return 'conflict'
    }
    if (chatRes.workspaceId) {
      sources.push(chatRes.workspaceId)
    }
  }

  if (sources.length === 0) {
    return 'unknown'
  }
  if (sources.some((ws) => ws !== expectedWorkspaceId)) {
    return 'conflict'
  }
  return 'match'
}

function emptyForkIndexSnapshot(
  refreshedAt: number,
  refreshCount: number,
  errorReason?: string
): ForkReverseIndexSnapshot {
  const base: ForkReverseIndexSnapshot = {
    childrenByParent: new Map(),
    nativeIdsBySession: new Map(),
    indexTruncated: false,
    refreshedAt,
    refreshCount
  }
  return errorReason ? { ...base, errorReason } : base
}

/**
 * Bounded reverse index (`parentSessionId -> childSessionIds[]`) cached across
 * thread switches to avoid full-table scans of `agent_session_records`.
 */
export class ForkReverseIndexCache {
  private readonly maxForkRows: number
  private readonly maxPayloadBytes: number
  private readonly refreshIntervalMs: number
  private readonly nowFn: () => number
  private entry: ForkIndexCacheEntry | null = null
  private refreshes = 0

  constructor(options: ForkReverseIndexOptions = {}) {
    this.maxForkRows = Math.max(1, Math.floor(options.maxForkRows ?? MAX_FORK_INDEX_ROWS))
    this.maxPayloadBytes = Math.max(
      1,
      Math.floor(options.maxPayloadBytes ?? MAX_FORK_INDEX_PAYLOAD_BYTES)
    )
    this.refreshIntervalMs = Math.max(
      0,
      Math.floor(options.refreshIntervalMs ?? FORK_INDEX_REFRESH_MS)
    )
    this.nowFn = options.now ?? Date.now
  }

  get refreshCount(): number {
    return this.refreshes
  }

  invalidate(): void {
    this.entry = null
  }

  getOrRefresh(ctx: SessionDbContext, options: { readonly force?: boolean } = {}): ForkReverseIndexSnapshot {
    const now = this.nowFn()
    if (!ctx.schema.hasSessionRecords) {
      return emptyForkIndexSnapshot(now, this.refreshes)
    }

    if (
      !options.force &&
      this.entry !== null &&
      this.entry.dbPath === ctx.dbPath &&
      (this.entry.fingerprint === ctx.fingerprint ||
        now - this.entry.refreshedAt < this.refreshIntervalMs)
    ) {
      return this.entry.snapshot
    }

    this.refreshes += 1
    const childrenByParent = new Map<string, ForkedChildRef[]>()
    const nativeIdsBySession = new Map<string, readonly string[]>()
    let indexTruncated = false
    let errorReason: string | undefined

    try {
      // Bound the scanned window BEFORE filtering by `"forkedFrom"` so tables with tens of
      // thousands of unforked sessions never degrade into a full-table scan.
      const res = queryBoundedRows<{ session_id?: unknown; record_json?: unknown }>(
        ctx.db,
        `SELECT session_id, record_json
         FROM (
           SELECT rowid, session_id, record_json
           FROM agent_session_records
           ORDER BY rowid DESC
           LIMIT ?
         )
         WHERE instr(record_json, '"forkedFrom"') > 0`,
        [this.maxForkRows],
        { maxRows: this.maxForkRows, maxPayloadBytes: this.maxPayloadBytes }
      )
      indexTruncated = res.truncated

      if (!indexTruncated) {
        const probe = queryBoundedRows<{ _more?: unknown }>(
          ctx.db,
          'SELECT 1 AS _more FROM agent_session_records ORDER BY rowid DESC LIMIT 1 OFFSET ?',
          [this.maxForkRows],
          { maxRows: 1, maxPayloadBytes: 1024 }
        )
        if (probe.rows.length > 0) {
          indexTruncated = true
        }
      }

      for (const row of res.rows) {
        const childId = asNonEmptyString(row.session_id)
        if (!childId) {
          continue
        }
        const parsed = parseSessionRecord(row.record_json)
        if (!parsed?.parentSessionId) {
          continue
        }
        const list = childrenByParent.get(parsed.parentSessionId) ?? []
        list.push({
          sessionId: childId,
          title: parsed.title ?? clampTitle(childId),
          nativeIds: parsed.nativeIds
        })
        childrenByParent.set(parsed.parentSessionId, list)
        if (parsed.nativeIds.length > 0) {
          nativeIdsBySession.set(childId, parsed.nativeIds)
        }
      }
    } catch {
      errorReason = 'Fork reverse index query failed'
    }

    const baseSnapshot: ForkReverseIndexSnapshot = {
      childrenByParent,
      nativeIdsBySession,
      indexTruncated,
      refreshedAt: now,
      refreshCount: this.refreshes
    }
    const snapshot = errorReason ? { ...baseSnapshot, errorReason } : baseSnapshot

    this.entry = {
      dbPath: ctx.dbPath,
      fingerprint: ctx.fingerprint,
      refreshedAt: now,
      snapshot
    }
    return snapshot
  }
}

interface SubagentReadResult {
  readonly nodes: readonly ThreadTreeNode[]
  readonly truncated: boolean
  readonly reasons: readonly string[]
}

function extractSubagentBlockFromPayload(
  payload: Record<string, unknown>,
  subagentId: string
): SubagentBlockInfo | null {
  const body = isRecord(payload.body) ? payload.body : null
  const blocks = body && Array.isArray(body.blocks) ? body.blocks : null
  if (!blocks) {
    return null
  }

  let match: SubagentBlockInfo | null = null
  for (const block of blocks) {
    if (!isRecord(block)) {
      continue
    }
    if (block.type !== 'subagent' || block.id !== subagentId) {
      continue
    }
    const rawTitle =
      asNonEmptyString(block.label) ??
      asNonEmptyString(block.agentType) ??
      subagentId
    match = {
      title: clampTitle(rawTitle),
      state: normalizeSubagentState(block.state)
    }
  }
  return match
}

function readSubagentTreeNodes(
  ctx: SessionDbContext,
  sessionId: string,
  currentDepth: number,
  maxDepth: number,
  remainingNodeBudget: { count: number }
): SubagentReadResult {
  const reasons: string[] = []
  let truncated = false
  const epoch = ctx.chatState?.epoch ?? null

  if (!ctx.schema.hasSubagentNames || !ctx.schema.hasJournalItems || epoch === null) {
    return { nodes: [], truncated: false, reasons }
  }

  let nameRows: readonly {
    subagent_id?: unknown
    item_id?: unknown
    sequence?: unknown
    sequence_index?: unknown
    ordinal?: unknown
  }[] = []
  try {
    // Query DESC so maxRows=200 always retains the NEWEST subagent updates instead of the oldest.
    const res = queryBoundedRows<{
      subagent_id?: unknown
      item_id?: unknown
      sequence?: unknown
      sequence_index?: unknown
      ordinal?: unknown
    }>(
      ctx.db,
      `SELECT subagent_id, item_id, sequence, sequence_index, ordinal
       FROM journal_item_subagent_names
       WHERE session_id = ? AND epoch = ? AND hidden = 0
       ORDER BY sequence DESC, sequence_index DESC, ordinal DESC`,
      [sessionId, epoch],
      { maxRows: MAX_SUBAGENT_NAME_ROWS, maxPayloadBytes: MAX_SUBAGENT_NAME_BYTES }
    )
    nameRows = res.rows
    if (res.truncated) {
      truncated = true
      addReason(reasons, 'Subagent index truncated')
    }
  } catch {
    return { nodes: [], truncated: true, reasons: ['Subagent index query failed'] }
  }

  if (nameRows.length === 0) {
    return { nodes: [], truncated, reasons }
  }

  // Rows arrive newest-first (DESC); keep the FIRST-seen (latest) reference per subagent_id.
  const newestFirstBySubagent = new Map<string, SubagentRef>()
  for (const row of nameRows) {
    const subagentId = asNonEmptyString(row.subagent_id)
    const itemId = asNonEmptyString(row.item_id)
    if (!subagentId || !itemId) {
      continue
    }
    if (!newestFirstBySubagent.has(subagentId)) {
      newestFirstBySubagent.set(subagentId, { subagentId, itemId })
    }
  }

  // Reverse into chronological presentation order while preserving each subagent's latest item ref.
  const latestRefBySubagent = new Map<string, SubagentRef>(
    Array.from(newestFirstBySubagent.entries()).reverse()
  )

  if (latestRefBySubagent.size === 0) {
    return { nodes: [], truncated, reasons }
  }

  // Keep distinct item_ids ordered by latest appearance and cap to the newest MAX_SUBAGENT_DISTINCT_ITEMS.
  const orderedItemIds: string[] = []
  const seenItems = new Set<string>()
  const refsChronological = Array.from(latestRefBySubagent.values())
  for (let i = refsChronological.length - 1; i >= 0; i -= 1) {
    const ref = refsChronological[i]
    if (!ref || seenItems.has(ref.itemId)) {
      continue
    }
    seenItems.add(ref.itemId)
    orderedItemIds.push(ref.itemId)
    if (orderedItemIds.length >= MAX_SUBAGENT_DISTINCT_ITEMS) {
      if (i > 0) {
        truncated = true
        addReason(reasons, 'Subagent payload lookup capped')
      }
      break
    }
  }

  const payloadsByItemId = new Map<string, Record<string, unknown>>()
  if (orderedItemIds.length > 0) {
    try {
      const placeholders = orderedItemIds.map(() => '?').join(', ')
      const itemRes = queryBoundedRows<{ item_id?: unknown; payload_json?: unknown }>(
        ctx.db,
        `SELECT item_id, payload_json
         FROM journal_items
         WHERE session_id = ? AND epoch = ? AND item_id IN (${placeholders})`,
        [sessionId, epoch, ...orderedItemIds],
        { maxRows: MAX_SUBAGENT_ITEM_ROWS, maxPayloadBytes: MAX_SUBAGENT_ITEM_BYTES }
      )
      if (itemRes.truncated) {
        truncated = true
        addReason(reasons, 'Subagent item payload budget exceeded')
      }
      for (const row of itemRes.rows) {
        const itemId = asNonEmptyString(row.item_id)
        const payload = parseJsonObject(row.payload_json)
        if (itemId && payload) {
          payloadsByItemId.set(itemId, payload)
        }
      }
    } catch {
      truncated = true
      addReason(reasons, 'Subagent payload query failed')
    }
  }

  const infoBySubagent = new Map<string, SubagentBlockInfo>()
  for (const [subagentId, ref] of latestRefBySubagent) {
    const payload = payloadsByItemId.get(ref.itemId)
    const blockInfo = payload ? extractSubagentBlockFromPayload(payload, subagentId) : null
    infoBySubagent.set(
      subagentId,
      blockInfo ?? {
        title: subagentId,
        state: 'unknown'
      }
    )
  }

  const parentBySubagent = new Map<string, string>()
  if (ctx.schema.hasProducerParent) {
    try {
      const parentRes = queryBoundedRows<{
        producer_agent_id?: unknown
        producer_parent_ref?: unknown
      }>(
        ctx.db,
        `SELECT producer_agent_id, producer_parent_ref
         FROM journal_items
         WHERE session_id = ? AND epoch = ? AND hidden = 0 AND producer_parent_ref IS NOT NULL`,
        [sessionId, epoch],
        { maxRows: MAX_PRODUCER_PARENT_ROWS, maxPayloadBytes: MAX_PRODUCER_PARENT_BYTES }
      )
      if (parentRes.truncated) {
        truncated = true
        addReason(reasons, 'Subagent parent index truncated')
      }
      for (const row of parentRes.rows) {
        const agentId = asNonEmptyString(row.producer_agent_id)
        const parentRef = asNonEmptyString(row.producer_parent_ref)
        if (!agentId || !parentRef || agentId === parentRef) {
          continue
        }
        if (infoBySubagent.has(agentId) && infoBySubagent.has(parentRef)) {
          parentBySubagent.set(agentId, parentRef)
        }
      }
    } catch {
      // Optional enrichment only; ignore producer_parent_ref query errors.
    }
  }

  // Group subagents by verified acyclic parent. Any cycle member is promoted safely to top-level.
  const childIdsByParent = new Map<string, string[]>()
  const rootIds: string[] = []
  for (const subagentId of infoBySubagent.keys()) {
    const directParent = parentBySubagent.get(subagentId)
    if (!directParent) {
      rootIds.push(subagentId)
      continue
    }

    const chain = new Set<string>([subagentId])
    let cursor: string | undefined = directParent
    let hasCycle = false
    let hopCount = 0
    while (cursor !== undefined) {
      if (chain.has(cursor)) {
        hasCycle = true
        break
      }
      hopCount += 1
      if (hopCount >= maxDepth) {
        hasCycle = true
        truncated = true
        addReason(reasons, 'Subagent depth limit reached')
        break
      }
      chain.add(cursor)
      cursor = parentBySubagent.get(cursor)
    }

    if (hasCycle) {
      if (chain.has(cursor ?? '')) {
        truncated = true
        addReason(reasons, 'Subagent hierarchy cycle detected')
      }
      rootIds.push(subagentId)
      continue
    }

    const siblings = childIdsByParent.get(directParent) ?? []
    siblings.push(subagentId)
    childIdsByParent.set(directParent, siblings)
  }

  const emitted = new Set<string>()
  const buildSubagentNode = (subagentId: string, depth: number): ThreadTreeNode | null => {
    if (emitted.has(subagentId)) {
      truncated = true
      addReason(reasons, 'Subagent hierarchy cycle detected')
      return null
    }
    if (depth > maxDepth) {
      truncated = true
      addReason(reasons, 'Subagent depth limit reached')
      return null
    }
    if (remainingNodeBudget.count <= 0) {
      truncated = true
      addReason(reasons, 'Tree node budget exceeded')
      return null
    }

    remainingNodeBudget.count -= 1
    emitted.add(subagentId)
    const info = infoBySubagent.get(subagentId) ?? { title: subagentId, state: 'unknown' }
    const childIds = childIdsByParent.get(subagentId) ?? []
    const children: ThreadTreeNode[] = []
    for (const childId of childIds) {
      const childNode = buildSubagentNode(childId, depth + 1)
      if (childNode) {
        children.push(childNode)
      }
    }

    return {
      sessionId: subagentId,
      title: info.title,
      state: info.state,
      kind: 'subagent',
      children
    }
  }

  // Allocate node budget to the NEWEST root subagents first so recent active subagents
  // are never evicted by older completed ones, then preserve chronological display order.
  const nodesNewestFirst: ThreadTreeNode[] = []
  for (let i = rootIds.length - 1; i >= 0; i -= 1) {
    const rootId = rootIds[i]!
    const node = buildSubagentNode(rootId, currentDepth + 1)
    if (node) {
      nodesNewestFirst.push(node)
    }
  }
  const nodes = nodesNewestFirst.reverse()

  return { nodes, truncated, reasons }
}

export function nodeSubtreeHasActive(node: ThreadTreeNode, remainingDepth = MAX_LINEAGE_DEPTH): boolean {
  if (node.state === 'working' || node.state === 'waiting') {
    return true
  }
  if (remainingDepth <= 0) {
    return false
  }
  return node.children.some((child) => nodeSubtreeHasActive(child, remainingDepth - 1))
}

export function nodeSubtreeHasOpen(node: ThreadTreeNode, remainingDepth = MAX_LINEAGE_DEPTH): boolean {
  const selfOpen =
    node.isCurrent === true ||
    (typeof node.isOpen === 'boolean'
      ? node.isOpen
      : node.state === 'working' || node.state === 'waiting')
  if (selfOpen) {
    return true
  }
  if (remainingDepth <= 0) {
    return false
  }
  return node.children.some((child) => nodeSubtreeHasOpen(child, remainingDepth - 1))
}

export function nodeSubtreeLastActiveAt(
  node: ThreadTreeNode,
  remainingDepth = MAX_LINEAGE_DEPTH
): number {
  let latest = typeof node.lastActiveAt === 'number' && Number.isFinite(node.lastActiveAt) ? node.lastActiveAt : 0
  if (remainingDepth <= 0) {
    return latest
  }
  for (const child of node.children) {
    const childLatest = nodeSubtreeLastActiveAt(child, remainingDepth - 1)
    if (childLatest > latest) {
      latest = childLatest
    }
  }
  return latest
}

export function allocateNodeBudgetActiveFirst(
  children: readonly ThreadTreeNode[],
  maxTotalNodes: number
): { readonly children: readonly ThreadTreeNode[]; readonly truncated: boolean } {
  const budget = { count: Math.max(0, maxTotalNodes - 1) }
  let truncated = false

  const admitted = new Set<ThreadTreeNode>()
  const openPriorityList: ThreadTreeNode[] = []
  const closedPriorityList: ThreadTreeNode[] = []

  const collectPriority = (nodes: readonly ThreadTreeNode[], depth: number): void => {
    if (depth > MAX_LINEAGE_DEPTH) {
      return
    }
    for (const node of nodes) {
      if (nodeSubtreeHasOpen(node)) {
        openPriorityList.push(node)
      } else {
        closedPriorityList.push(node)
      }
      collectPriority(node.children, depth + 1)
    }
  }
  collectPriority(children, 1)

  for (const node of openPriorityList) {
    if (budget.count <= 0) {
      truncated = true
      break
    }
    budget.count -= 1
    admitted.add(node)
  }

  for (const node of closedPriorityList) {
    if (budget.count <= 0) {
      truncated = true
      break
    }
    budget.count -= 1
    admitted.add(node)
  }

  const prune = (nodes: readonly ThreadTreeNode[]): ThreadTreeNode[] => {
    const out: ThreadTreeNode[] = []
    for (const node of nodes) {
      if (!admitted.has(node)) {
        truncated = true
        continue
      }
      out.push({
        ...node,
        children: prune(node.children)
      })
    }
    return out
  }

  return {
    children: prune(children),
    truncated
  }
}

function overlaySessionStatesOnNode(
  node: ThreadTreeNode,
  sessionStates: ReadonlyMap<string, SideChatState>
): ThreadTreeNode {
  const nextState =
    node.kind === 'session' ? (sessionStates.get(node.sessionId) ?? 'unknown') : node.state
  const nextChildren = node.children.map((child) => overlaySessionStatesOnNode(child, sessionStates))
  return {
    ...node,
    state: nextState,
    children: nextChildren
  }
}

function overlaySessionStates(
  tree: ThreadTreeData,
  sessionStates: ReadonlyMap<string, SideChatState>
): ThreadTreeData {
  return {
    ...tree,
    current: overlaySessionStatesOnNode(tree.current, sessionStates)
  }
}

/**
 * Extracts the session-DB portion of the thread tree (current session metadata +
 * per-block in-session subagents) from an open read-only `SessionDbContext`.
 * `forkedFrom` edges are intentionally excluded so forked chats remain in `Side chats`.
 * Returns `null` when the session has no in-session subagents.
 */
export function extractThreadTreeFromSessionDb(
  ctx: SessionDbContext,
  sessionId: string,
  options: ThreadTreeQueryOptions = {}
): ThreadTreeData | null {
  if (!sessionId) {
    return null
  }

  const maxDepth = Math.max(1, Math.min(MAX_LINEAGE_DEPTH, Math.floor(options.maxDepth ?? MAX_LINEAGE_DEPTH)))
  const maxTreeNodes = Math.max(1, Math.floor(options.maxTreeNodes ?? MAX_TREE_NODES))
  const reasons: string[] = []
  let truncated = false

  const currentLookup = ctx.schema.hasSessionRecords
    ? readSessionRecordById(ctx.db, sessionId)
    : { record: null, truncated: false }
  if (currentLookup.truncated) {
    truncated = true
    addReason(reasons, 'Session record lookup truncated')
  }

  const currentTitle =
    currentLookup.record?.title ??
    (options.currentTitle ? clampTitle(options.currentTitle) : clampTitle(sessionId))
  const currentDepth = 1
  const subagentNodeBudget = { count: Math.max(0, maxTreeNodes - 1) }
  const maxDescendantDepth = Math.min(maxDepth, currentDepth + MAX_DESCENDANT_NEST_DEPTH)

  const subagentRes = readSubagentTreeNodes(
    ctx,
    sessionId,
    currentDepth,
    maxDescendantDepth,
    subagentNodeBudget
  )
  if (subagentRes.truncated) {
    truncated = true
    for (const reason of subagentRes.reasons) {
      addReason(reasons, reason)
    }
  }

  let children: readonly ThreadTreeNode[] = subagentRes.nodes
  if (!options.skipNodeBudget) {
    const budgeted = allocateNodeBudgetActiveFirst(children, maxTreeNodes)
    children = budgeted.children
    if (budgeted.truncated) {
      truncated = true
      addReason(reasons, 'Tree node budget exceeded')
    }
  }
  if (children.length === 0) {
    return null
  }

  const currentNode: ThreadTreeNode = {
    sessionId,
    title: currentTitle,
    state: options.sessionStates?.get(sessionId) ?? 'unknown',
    isCurrent: true,
    kind: 'session',
    ...(currentLookup.record?.agent ? { agent: currentLookup.record.agent } : {}),
    ...(currentLookup.record?.resumeSessionId
      ? { resumeSessionId: currentLookup.record.resumeSessionId }
      : {}),
    children
  }

  const base: ThreadTreeData = {
    depth: currentDepth,
    ancestors: [],
    current: currentNode
  }
  if (truncated) {
    return {
      ...base,
      truncated: true,
      incompleteReason: reasons.join('; ')
    }
  }
  return base
}

/**
 * Collects the thread tree through the shared `SessionDbReader` cache cycle.
 * Live `sessionStates` are overlaid after cache retrieval so status changes
 * reflect immediately without reopening SQLite when the DB fingerprint is unchanged.
 */
export async function collectThreadTree(
  reader: SessionDbReader,
  sessionId: string | null,
  options: ThreadTreeQueryOptions = {}
): Promise<ThreadTreeData | null> {
  if (!sessionId) {
    return null
  }

  let forkIndexCache = options.forkIndexCache
  if (!forkIndexCache) {
    forkIndexCache = defaultForkCaches.get(reader)
    if (!forkIndexCache) {
      forkIndexCache = new ForkReverseIndexCache({ maxForkRows: options.maxForkRows })
      defaultForkCaches.set(reader, forkIndexCache)
    }
  }

  const cycleResult = await reader.readSessionCycle(
    sessionId,
    (ctx) =>
      extractThreadTreeFromSessionDb(ctx, sessionId, {
        forkIndexCache,
        maxForkRows: options.maxForkRows,
        maxDepth: options.maxDepth,
        maxTreeNodes: options.maxTreeNodes,
        skipNodeBudget: true,
        currentTitle: options.currentTitle,
        currentWorkspaceId: options.currentWorkspaceId,
        force: options.force
      }),
    {
      cacheTag: 'thread-tree',
      force: options.force
    }
  )

  if (!cycleResult.ok || !cycleResult.value) {
    return null
  }

  const overlaid = options.sessionStates
    ? overlaySessionStates(cycleResult.value, options.sessionStates)
    : cycleResult.value
  if (options.skipNodeBudget) {
    return overlaid
  }
  const maxTreeNodes = Math.max(1, Math.floor(options.maxTreeNodes ?? MAX_TREE_NODES))
  const budgeted = allocateNodeBudgetActiveFirst(overlaid.current.children, maxTreeNodes)
  if (!budgeted.truncated) {
    return {
      ...overlaid,
      current: {
        ...overlaid.current,
        children: budgeted.children
      }
    }
  }
  const existingReasons = overlaid.incompleteReason
    ? overlaid.incompleteReason.split('; ').filter(Boolean)
    : []
  addReason(existingReasons, 'Tree node budget exceeded')
  return {
    ...overlaid,
    current: {
      ...overlaid.current,
      children: budgeted.children
    },
    truncated: true,
    incompleteReason: existingReasons.join('; ')
  }
}

/**
 * Maps provider native session IDs (as returned by Orca's `agents.list` RPC)
 * to Orca internal session IDs and conversation titles using Orca's
 * `agent_session_records_adopted_native` B-tree index (`INDEXED BY`, O(log N)).
 * Projects only lightweight title fields in SQL and orders newest-first (`rowid DESC`)
 * so duplicate non-unique native IDs are preserved deterministically without full-blob bloat.
 */
export function resolveAgentNativeSessions(
  ctx: SessionDbContext,
  candidateIds: readonly string[]
): readonly ResolvedNativeSession[] {
  if (!ctx.schema.hasSessionRecords || !ctx.schema.hasAdoptedNativeIndex || candidateIds.length === 0) {
    return []
  }

  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of candidateIds) {
    const id = asNonEmptyString(raw)
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    unique.push(id)
    if (unique.length >= 50) {
      break
    }
  }
  if (unique.length === 0) {
    return []
  }

  try {
    const placeholders = unique.map(() => '?').join(', ')
    const res = queryBoundedRows<{
      session_id?: unknown
      adopted_native_id?: unknown
      resolved_title?: unknown
      forked_from_session_id?: unknown
      forked_from_plain_name?: unknown
      record_workspace_id?: unknown
      record_provider?: unknown
    }>(
      ctx.db,
      `SELECT
         session_id,
         adopted_native_id,
         CASE WHEN json_valid(record_json) THEN COALESCE(
           NULLIF(TRIM(json_extract(record_json, '$.conversationName')), ''),
           NULLIF(TRIM(json_extract(record_json, '$.providerConversationTitle.title')), ''),
           NULLIF(TRIM(json_extract(record_json, '$.title')), ''),
           NULLIF(TRIM(json_extract(record_json, '$.name')), '')
         ) END AS resolved_title,
         CASE WHEN json_valid(record_json)
           THEN json_extract(record_json, '$.forkedFrom.sessionId')
         END AS forked_from_session_id,
         CASE WHEN json_valid(record_json)
           THEN json_extract(record_json, '$.forkedFrom.plainName')
         END AS forked_from_plain_name,
         CASE WHEN json_valid(record_json)
           THEN json_extract(record_json, '$.location.workspaceId')
         END AS record_workspace_id,
         CASE WHEN json_valid(record_json) THEN COALESCE(
           NULLIF(TRIM(json_extract(record_json, '$.provider')), ''),
           NULLIF(TRIM(json_extract(record_json, '$.agent')), '')
         ) END AS record_provider
       FROM agent_session_records INDEXED BY agent_session_records_adopted_native
       WHERE adopted_native_id IN (${placeholders})
       ORDER BY rowid DESC`,
      unique,
      { maxRows: 150, maxPayloadBytes: 256 * 1024 }
    )

    const out: ResolvedNativeSession[] = []
    for (const row of res.rows) {
      const orcaSessionId = asNonEmptyString(row.session_id)
      const nativeId = asNonEmptyString(row.adopted_native_id)
      if (!orcaSessionId || !nativeId) {
        continue
      }
      const rawTitle = asNonEmptyString(row.resolved_title)
      const forkedFromSessionId = asNonEmptyString(row.forked_from_session_id)
      const rawForkPlain = asNonEmptyString(row.forked_from_plain_name)
      const workspaceId = asNonEmptyString(row.record_workspace_id)
      const agent = asNonEmptyString(row.record_provider)
      out.push({
        nativeId,
        orcaSessionId,
        title: rawTitle ? clampTitle(rawTitle) : null,
        forkedFromSessionId,
        forkedFromPlainName: rawForkPlain ? clampTitle(rawForkPlain) : null,
        workspaceId,
        agent
      })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Decouples strict sibling filtering from display-capped Thread Tree rendering:
 * walks each candidate sessionId's primary-key ancestor chain (memoized, bounded
 * by `MAX_LINEAGE_DEPTH`) to exclude ALL real ancestors, current, and forked
 * descendants from `Side chats` — even if > 40 nodes or outside the 200-row fork index.
 * Supports multi-value `nativeToOrcaMap` so duplicate non-unique native IDs never
 * hide a forked lineage match behind an unrelated row.
 */
export interface LineageExclusionResult {
  readonly excluded: ReadonlySet<string>
  /** Verified `[currentSessionId, ..., descendantId]` paths within `MAX_DESCENDANT_NEST_DEPTH`. */
  readonly descendantPaths: readonly (readonly string[])[]
}

/**
 * Decouples strict sibling filtering from display-capped Thread Tree rendering:
 * walks each candidate sessionId's primary-key ancestor chain (memoized, bounded
 * by `MAX_LINEAGE_DEPTH`) to exclude ALL real ancestors, current, and forked/dispatched
 * descendants from `Side chats` — even if > 40 nodes or outside the 100-row / 200-row windows.
 * Also returns verified descendant paths within `MAX_DESCENDANT_NEST_DEPTH` so active
 * (`waiting`/`working`) historical descendants can be spliced back into `Thread Tree`
 * before active-first budgeting instead of vanishing from both views.
 */
export function findLineageExcludedWithPaths(
  ctx: SessionDbContext,
  currentSessionId: string,
  candidateSessionIds: readonly string[],
  maxDepth: number = MAX_LINEAGE_DEPTH,
  nativeToOrcaMap?: ReadonlyMap<string, readonly string[]>,
  currentWorkspaceId?: string | null,
  extraParentLookup?: (sessionId: string, mode: 'ancestor' | 'descendant') => string | null
): LineageExclusionResult {
  const excluded = new Set<string>()
  const descendantPaths: (readonly string[])[] = []
  if (!currentSessionId) {
    return { excluded, descendantPaths }
  }
  excluded.add(currentSessionId)
  if (!ctx.schema.hasSessionRecords && !extraParentLookup) {
    return { excluded, descendantPaths }
  }

  const recordMemo = new Map<string, ParsedSessionRecord | null>()
  const lookupRecord = (sid: string): ParsedSessionRecord | null => {
    if (recordMemo.has(sid)) {
      return recordMemo.get(sid) ?? null
    }
    if (!ctx.schema.hasSessionRecords) {
      recordMemo.set(sid, null)
      return null
    }
    const res = readSessionRecordById(ctx.db, sid)
    recordMemo.set(sid, res.record)
    return res.record
  }

  const excludeWithNativeIds = (sid: string): void => {
    excluded.add(sid)
    const rec = lookupRecord(sid)
    if (rec) {
      for (const nativeId of rec.nativeIds) {
        excluded.add(nativeId)
      }
    }
  }

  // 1. Exclude currentSessionId (and its native IDs) plus all confirmed same-workspace ancestors
  // reachable via orchestration.db upward edges (`forkedFrom` chats stay in Side chats).
  excludeWithNativeIds(currentSessionId)
  if (currentWorkspaceId === null) {
    return { excluded, descendantPaths }
  }

  const ancestorQueue: Array<{ readonly sid: string; readonly depth: number }> = [
    { sid: currentSessionId, depth: 0 }
  ]
  const visitedAncestors = new Set<string>([currentSessionId])
  while (extraParentLookup && ancestorQueue.length > 0 && visitedAncestors.size < 64) {
    const next = ancestorQueue.shift()!
    if (next.depth >= maxDepth) {
      continue
    }
    const orchParent = extraParentLookup(next.sid, 'ancestor')
    if (!orchParent || visitedAncestors.has(orchParent)) {
      continue
    }
    visitedAncestors.add(orchParent)
    excludeWithNativeIds(orchParent)
    ancestorQueue.push({ sid: orchParent, depth: next.depth + 1 })
  }

  // 2. For each candidate from agents.list (max 50), resolve ALL matching Orca session IDs
  // (handling non-unique adopted_native_id collisions), then walk each candidate's
  // orchestration.db parent chains only; pure forked sessions are NOT excluded from Side chats.
  for (const rawCandidate of candidateSessionIds) {
    const candidate = asNonEmptyString(rawCandidate)
    if (!candidate || excluded.has(candidate)) {
      continue
    }
    const mappedIds = nativeToOrcaMap?.get(candidate)
    const orcaIdsToCheck = mappedIds && mappedIds.length > 0 ? mappedIds : [candidate]

    for (const resolvedOrcaId of orcaIdsToCheck) {
      if (excluded.has(resolvedOrcaId)) {
        excluded.add(candidate)
        break
      }
      if (!extraParentLookup) {
        continue
      }
      const seen = new Set<string>([resolvedOrcaId])
      const walkQueue: Array<{
        readonly sid: string
        readonly depth: number
        readonly trail: readonly string[]
      }> = [{ sid: resolvedOrcaId, depth: 0, trail: [resolvedOrcaId] }]
      let matchedLineage = false

      while (walkQueue.length > 0 && seen.size < 64) {
        const current = walkQueue.shift()!
        if (current.depth >= maxDepth) {
          continue
        }
        const orchParent = extraParentLookup(current.sid, 'descendant')
        if (!orchParent) {
          continue
        }

        if (orchParent === currentSessionId) {
          excluded.add(candidate)
          excludeWithNativeIds(resolvedOrcaId)
          if (current.trail.length <= MAX_DESCENDANT_NEST_DEPTH) {
            descendantPaths.push([currentSessionId, ...current.trail])
          }
          matchedLineage = true
          break
        }
        if (!seen.has(orchParent)) {
          seen.add(orchParent)
          walkQueue.push({
            sid: orchParent,
            depth: current.depth + 1,
            trail: [orchParent, ...current.trail]
          })
        }
      }
      if (matchedLineage) {
        break
      }
    }
  }

  return { excluded, descendantPaths }
}

export function findLineageExcludedSessionIds(
  ctx: SessionDbContext,
  currentSessionId: string,
  candidateSessionIds: readonly string[],
  maxDepth: number = MAX_LINEAGE_DEPTH,
  nativeToOrcaMap?: ReadonlyMap<string, readonly string[]>,
  currentWorkspaceId?: string | null,
  extraParentLookup?: (sessionId: string, mode: 'ancestor' | 'descendant') => string | null
): ReadonlySet<string> {
  return findLineageExcludedWithPaths(
    ctx,
    currentSessionId,
    candidateSessionIds,
    maxDepth,
    nativeToOrcaMap,
    currentWorkspaceId,
    extraParentLookup
  ).excluded
}

/**
 * Returns all session IDs belonging to the thread lineage (`ancestors`, `current`,
 * and recursive `kind === 'session'` descendants) so `Side chats` can strictly
 * exclude parent/child threads. In-session `subagent` IDs are excluded.
 */
export function collectLineageSessionIds(tree: ThreadTreeData | null): ReadonlySet<string> {
  const ids = new Set<string>()
  if (!tree) {
    return ids
  }

  for (const ancestor of tree.ancestors) {
    ids.add(ancestor.sessionId)
  }

  const visitedNodes = new Set<ThreadTreeNode>()
  const visit = (node: ThreadTreeNode): void => {
    if (visitedNodes.has(node)) {
      return
    }
    visitedNodes.add(node)
    if (node.kind === 'session') {
      ids.add(node.sessionId)
    }
    for (const child of node.children) {
      visit(child)
    }
  }

  const roots = tree.roots && tree.roots.length > 0 ? tree.roots : [tree.current]
  for (const root of roots) {
    visit(root)
  }
  return ids
}
