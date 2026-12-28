/**
 * Read-only thread lineage and in-session subagent tree collector for Block 4
 * (`Thread Tree`).
 *
 * Guarantees:
 * - Ancestor walk uses O(depth) primary-key lookups on `agent_session_records`
 *   with cycle detection and a hard depth cap (`MAX_LINEAGE_DEPTH = 16`).
 * - Forked descendants come from a bounded, low-frequency cached reverse index
 *   (`ForkReverseIndexCache`, max 200 most recent forked records by default) so
 *   thread switches never trigger full-table scans.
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
const DONE_STATES = new Set([
  'completed',
  'done',
  'succeeded',
  'finished',
  'failed',
  'cancelled',
  'error'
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

export interface ThreadTreeQueryOptions {
  readonly sessionStates?: ReadonlyMap<string, SideChatState>
  readonly forkIndexCache?: ForkReverseIndexCache
  readonly maxForkRows?: number
  readonly maxDepth?: number
  readonly maxTreeNodes?: number
  readonly currentTitle?: string
  readonly force?: boolean
}

interface ParsedSessionRecord {
  readonly title: string | null
  readonly parentSessionId: string | null
  readonly parentPlainName: string | null
  readonly nativeIds: readonly string[]
}

export interface ResolvedNativeSession {
  readonly nativeId: string
  readonly orcaSessionId: string
  readonly title: string | null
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
  if (isRecord(obj.providerConversationTitle)) {
    const providerSid = asNonEmptyString(obj.providerConversationTitle.providerSessionId)
    if (providerSid) {
      nativeSet.add(providerSid)
    }
  }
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
  }

  return { title, parentSessionId, parentPlainName, nativeIds: Array.from(nativeSet) }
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

function readSessionRecordById(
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

interface AncestorWalkResult {
  readonly currentTitle: string
  readonly ancestors: readonly { readonly sessionId: string; readonly title: string }[]
  readonly truncated: boolean
  readonly reasons: readonly string[]
}

function walkAncestors(
  ctx: SessionDbContext,
  sessionId: string,
  maxDepth: number,
  fallbackCurrentTitle?: string
): AncestorWalkResult {
  const reasons: string[] = []
  let truncated = false

  if (!ctx.schema.hasSessionRecords) {
    return {
      currentTitle: fallbackCurrentTitle ? clampTitle(fallbackCurrentTitle) : clampTitle(sessionId),
      ancestors: [],
      truncated: false,
      reasons
    }
  }

  const visited = new Set<string>([sessionId])
  const reversed: { readonly sessionId: string; readonly title: string }[] = []

  const currentLookup = readSessionRecordById(ctx.db, sessionId)
  if (currentLookup.truncated) {
    truncated = true
    addReason(reasons, 'Session record lookup truncated')
  }

  const currentTitle =
    currentLookup.record?.title ??
    (fallbackCurrentTitle ? clampTitle(fallbackCurrentTitle) : clampTitle(sessionId))
  let nextParentId = currentLookup.record?.parentSessionId ?? null
  let nextParentPlainName = currentLookup.record?.parentPlainName ?? null

  while (nextParentId !== null) {
    if (visited.has(nextParentId)) {
      truncated = true
      addReason(reasons, 'Lineage cycle detected')
      break
    }
    if (reversed.length >= maxDepth - 1) {
      truncated = true
      addReason(reasons, 'Ancestor depth limit reached')
      break
    }

    visited.add(nextParentId)
    const parentLookup = readSessionRecordById(ctx.db, nextParentId)
    if (parentLookup.truncated) {
      truncated = true
      addReason(reasons, 'Session record lookup truncated')
    }

    const parentTitle = parentLookup.record?.title ?? nextParentPlainName ?? nextParentId
    reversed.push({ sessionId: nextParentId, title: parentTitle })

    if (!parentLookup.record) {
      break
    }
    nextParentId = parentLookup.record.parentSessionId
    nextParentPlainName = parentLookup.record.parentPlainName
  }

  reversed.reverse()
  return {
    currentTitle,
    ancestors: reversed,
    truncated,
    reasons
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

function expandForkedChildren(
  parentSessionId: string,
  parentDepth: number,
  maxDepth: number,
  forkIndex: ForkReverseIndexSnapshot,
  visitedSessions: Set<string>,
  remainingNodeBudget: { count: number },
  sessionStates: ReadonlyMap<string, SideChatState> | undefined,
  reasons: string[]
): { readonly nodes: readonly ThreadTreeNode[]; readonly truncated: boolean } {
  const directChildren = forkIndex.childrenByParent.get(parentSessionId)
  if (!directChildren || directChildren.length === 0) {
    return { nodes: [], truncated: false }
  }

  let truncated = false
  const nodes: ThreadTreeNode[] = []
  for (const child of directChildren) {
    if (visitedSessions.has(child.sessionId)) {
      truncated = true
      addReason(reasons, 'Lineage cycle detected')
      continue
    }
    if (parentDepth + 1 > maxDepth) {
      truncated = true
      addReason(reasons, 'Tree depth limit reached')
      break
    }
    if (remainingNodeBudget.count <= 0) {
      truncated = true
      addReason(reasons, 'Tree node budget exceeded')
      break
    }

    remainingNodeBudget.count -= 1
    visitedSessions.add(child.sessionId)
    const nested = expandForkedChildren(
      child.sessionId,
      parentDepth + 1,
      maxDepth,
      forkIndex,
      visitedSessions,
      remainingNodeBudget,
      sessionStates,
      reasons
    )
    if (nested.truncated) {
      truncated = true
    }

    nodes.push({
      sessionId: child.sessionId,
      title: child.title,
      state: sessionStates?.get(child.sessionId) ?? 'unknown',
      kind: 'session',
      children: nested.nodes
    })
  }

  return { nodes, truncated }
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
 * Extracts the thread lineage tree (ancestors, forked child sessions, and
 * per-block in-session subagents) from an open read-only `SessionDbContext`.
 * Returns `null` when the session is isolated (no ancestors and no children).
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

  const ancestorResult = walkAncestors(ctx, sessionId, maxDepth, options.currentTitle)
  if (ancestorResult.truncated) {
    truncated = true
    for (const reason of ancestorResult.reasons) {
      addReason(reasons, reason)
    }
  }

  const forkCache =
    options.forkIndexCache ??
    new ForkReverseIndexCache({ maxForkRows: options.maxForkRows })
  const forkIndex = forkCache.getOrRefresh(ctx, { force: options.force })
  if (forkIndex.indexTruncated) {
    truncated = true
    addReason(reasons, 'Fork index truncated')
  }
  if (forkIndex.errorReason) {
    truncated = true
    addReason(reasons, forkIndex.errorReason)
  }

  const currentDepth = ancestorResult.ancestors.length + 1
  const visitedSessions = new Set<string>([sessionId])
  for (const ancestor of ancestorResult.ancestors) {
    visitedSessions.add(ancestor.sessionId)
  }

  const remainingNodeBudget = { count: Math.max(0, maxTreeNodes - 1) }
  const maxDescendantDepth = Math.min(maxDepth, currentDepth + MAX_DESCENDANT_NEST_DEPTH)

  const forkedRes = expandForkedChildren(
    sessionId,
    currentDepth,
    maxDescendantDepth,
    forkIndex,
    visitedSessions,
    remainingNodeBudget,
    options.sessionStates,
    reasons
  )
  if (forkedRes.truncated) {
    truncated = true
  }

  const subagentRes = readSubagentTreeNodes(
    ctx,
    sessionId,
    currentDepth,
    maxDescendantDepth,
    remainingNodeBudget
  )
  if (subagentRes.truncated) {
    truncated = true
    for (const reason of subagentRes.reasons) {
      addReason(reasons, reason)
    }
  }

  const children = [...forkedRes.nodes, ...subagentRes.nodes]
  if (
    ancestorResult.ancestors.length === 0 &&
    children.length === 0 &&
    !ancestorResult.truncated
  ) {
    return null
  }

  const currentNode: ThreadTreeNode = {
    sessionId,
    title: ancestorResult.currentTitle,
    state: options.sessionStates?.get(sessionId) ?? 'unknown',
    isCurrent: true,
    kind: 'session',
    children
  }

  const base: ThreadTreeData = {
    depth: currentDepth,
    ancestors: ancestorResult.ancestors,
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
        currentTitle: options.currentTitle,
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

  if (options.sessionStates) {
    return overlaySessionStates(cycleResult.value, options.sessionStates)
  }
  return cycleResult.value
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
         ) END AS resolved_title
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
      out.push({
        nativeId,
        orcaSessionId,
        title: rawTitle ? clampTitle(rawTitle) : null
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
export function findLineageExcludedSessionIds(
  ctx: SessionDbContext,
  currentSessionId: string,
  candidateSessionIds: readonly string[],
  maxDepth: number = MAX_LINEAGE_DEPTH,
  nativeToOrcaMap?: ReadonlyMap<string, readonly string[]>
): ReadonlySet<string> {
  const excluded = new Set<string>()
  if (!currentSessionId) {
    return excluded
  }
  excluded.add(currentSessionId)
  if (!ctx.schema.hasSessionRecords) {
    return excluded
  }

  const recordMemo = new Map<string, ParsedSessionRecord | null>()
  const lookupRecord = (sid: string): ParsedSessionRecord | null => {
    if (recordMemo.has(sid)) {
      return recordMemo.get(sid) ?? null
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

  // 1. Exclude currentSessionId (and its native IDs) plus all its ancestors.
  excludeWithNativeIds(currentSessionId)
  let cursor = lookupRecord(currentSessionId)?.parentSessionId ?? null
  let hops = 0
  while (cursor && !excluded.has(cursor) && hops < maxDepth) {
    excludeWithNativeIds(cursor)
    cursor = lookupRecord(cursor)?.parentSessionId ?? null
    hops += 1
  }

  // 2. For each candidate from agents.list (max 50), resolve ALL matching Orca session IDs
  // (handling non-unique adopted_native_id collisions), then walk each candidate's parent
  // chain; if any match belongs to currentSessionId's lineage, exclude both IDs.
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
      const seen = new Set<string>([resolvedOrcaId])
      let p = lookupRecord(resolvedOrcaId)?.parentSessionId ?? null
      let depth = 0
      let matchedLineage = false
      while (p && depth < maxDepth) {
        if (p === currentSessionId) {
          excluded.add(candidate)
          excludeWithNativeIds(resolvedOrcaId)
          matchedLineage = true
          break
        }
        if (seen.has(p)) {
          break
        }
        seen.add(p)
        p = lookupRecord(p)?.parentSessionId ?? null
        depth += 1
      }
      if (matchedLineage) {
        break
      }
    }
  }

  return excluded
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

  visit(tree.current)
  return ids
}
