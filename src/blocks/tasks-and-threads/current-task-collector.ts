/**
 * Read-only Current Task collector for Block 4 (Tasks & Threads).
 * Extracts the latest active step list for the current epoch and `/clear`
 * boundary (`context_boundary`) from Orca's local `agent-session-domain.db`.
 *
 * Guarantees:
 * - Strictly hits `journal_items_status_tool` and `journal_items_root_position`
 *   partial indexes via backward bounded index scans (DESC + LIMIT).
 * - Filters `hidden = 0 AND root = 1` so subagent tool calls never leak into
 *   the main session's active task list.
 * - Normalizes `todowrite`/`todo_write`, `update_plan`, `update_steps` (including
 *   JSON-encoded string lists), Codex `notification:turn/plan/updated`, and
 *   Antigravity `plan`/`plan_update`/`plan_removed` frames.
 * - Clamps step count (50) and title length (160) to keep IPC payloads tiny.
 */

import { queryBoundedRows } from '../../core/sqlite-readonly.ts'
import type { SessionDbContext, SessionDbReader } from './session-db.ts'
import type { CurrentTaskData, CurrentTaskStep } from './types.ts'

export const DEFAULT_CURRENT_TASK_MAX_ROWS = 200
export const DEFAULT_CURRENT_TASK_MAX_PAYLOAD_BYTES = 512 * 1024
export const DEFAULT_CURRENT_TASK_MAX_STEPS = 50
export const DEFAULT_CURRENT_TASK_MAX_TITLE_LENGTH = 160

/**
 * Matches Orca's `journal_items_status_tool` partial index predicate:
 * `(session_id, epoch, sequence, sequence_index, ordinal) WHERE hidden=0 AND root=1 AND kind IN ('tool-call','diff')`.
 * Non-`tool-call` (`diff`) rows are filtered in JS so SQLite stays on the index.
 */
export const CURRENT_TASK_TOOL_CALL_SQL = `
SELECT sequence, sequence_index, ordinal, kind, payload_json
FROM journal_items
WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1
  AND kind IN ('tool-call', 'diff') AND sequence > ?
ORDER BY sequence DESC, sequence_index DESC, ordinal DESC
`.trim()

/**
 * Matches Orca's `journal_items_root_position` partial index predicate:
 * `(session_id, epoch, sequence, sequence_index, ordinal) WHERE hidden=0 AND root=1`.
 */
export const CURRENT_TASK_STATUS_SQL = `
SELECT sequence, sequence_index, ordinal, kind, payload_json
FROM journal_items
WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1
  AND kind = 'status' AND sequence > ?
ORDER BY sequence DESC, sequence_index DESC, ordinal DESC
`.trim()

export interface CurrentTaskQueryOptions {
  readonly maxRows?: number
  readonly maxPayloadBytes?: number
  readonly maxSteps?: number
  readonly maxTitleLength?: number
}

interface RawJournalItemRow extends Record<string, unknown> {
  readonly sequence?: unknown
  readonly sequence_index?: unknown
  readonly ordinal?: unknown
  readonly kind?: unknown
  readonly payload_json?: unknown
}

interface NormalizedJournalRow {
  readonly sequence: number
  readonly sequenceIndex: number
  readonly ordinal: number
  readonly kind: 'tool-call' | 'status'
  readonly payloadJson: string
}

type PlanEvent =
  | {
      readonly type: 'update'
      readonly planId: string
      readonly steps: readonly CurrentTaskStep[]
      readonly stepsClamped: boolean
    }
  | { readonly type: 'clear'; readonly planId: string | null }
  | { readonly type: 'truncated'; readonly planId: string | null }

const REASON_READ_BUDGET = 'Task history exceeded read budget'
const REASON_PLAN_FRAME_TRUNCATED = 'Plan frame truncated'
const REASON_STEPS_CLAMPED = 'Task steps exceeded display limit'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'bigint') {
    const num = Number(value)
    return Number.isFinite(num) ? num : fallback
  }
  return fallback
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseArrayOrJsonArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) {
    return value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('[')) {
      return null
    }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

function normalizeStepStatus(raw: unknown): CurrentTaskStep['status'] {
  if (typeof raw !== 'string') {
    return 'pending'
  }
  switch (raw.trim().toLowerCase()) {
    case 'done':
    case 'completed':
      return 'done'
    case 'in_progress':
    case 'in-progress':
    case 'inprogress':
    case 'running':
    case 'active':
      return 'in_progress'
    case 'skipped':
    case 'cancelled':
    case 'canceled':
      return 'skipped'
    case 'failed':
    case 'error':
      return 'failed'
    default:
      return 'pending'
  }
}

function clampTitle(raw: string, maxLength: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLength) {
    return collapsed
  }
  if (maxLength <= 1) {
    return collapsed.slice(0, Math.max(0, maxLength))
  }
  return `${collapsed.slice(0, maxLength - 1)}…`
}

function extractStepTitle(
  item: Record<string, unknown>,
  fields: readonly string[],
  maxTitleLength: number
): string | null {
  for (const field of fields) {
    const candidate = item[field]
    if (typeof candidate === 'string') {
      const normalized = clampTitle(candidate, maxTitleLength)
      if (normalized.length > 0) {
        return normalized
      }
    }
  }
  return null
}

function parseStepList(
  rawList: unknown,
  titleFields: readonly string[],
  maxSteps: number,
  maxTitleLength: number,
  planId: string
): PlanEvent | null {
  const arr = parseArrayOrJsonArray(rawList)
  if (!arr) {
    return null
  }
  if (arr.length === 0) {
    return { type: 'clear', planId }
  }

  const steps: CurrentTaskStep[] = []
  let validCount = 0
  for (const entry of arr) {
    if (!isRecord(entry)) {
      continue
    }
    const title = extractStepTitle(entry, titleFields, maxTitleLength)
    if (!title) {
      continue
    }
    validCount += 1
    if (steps.length < maxSteps) {
      steps.push({
        title,
        status: normalizeStepStatus(entry.status)
      })
    }
  }

  if (validCount === 0) {
    return null
  }
  return {
    type: 'update',
    planId,
    steps,
    stepsClamped: validCount > maxSteps
  }
}

function normalizeToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase()
  const lastColon = lower.lastIndexOf(':')
  return lastColon >= 0 ? lower.slice(lastColon + 1) : lower
}

function normalizeAntigravityPlanId(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return null
  }
  if (trimmed === 'acp-plan-default' || trimmed.startsWith('acp-plan:')) {
    return trimmed
  }
  return `acp-plan:${trimmed}`
}

function decodeProviderFramePayload(framePayload: Record<string, unknown>): Record<string, unknown> {
  if (typeof framePayload.head === 'string' && framePayload.head.trim().length > 0) {
    const parsedHead = parseJsonObject(framePayload.head)
    if (parsedHead) {
      return parsedHead
    }
  }
  return framePayload
}

function parseToolCallEvent(
  payload: Record<string, unknown>,
  maxSteps: number,
  maxTitleLength: number
): PlanEvent | null {
  const container = isRecord(payload.body) ? payload.body : payload
  if (isRecord(payload.body) && typeof container.kind === 'string' && container.kind !== 'tool-call') {
    return null
  }

  const state = typeof container.state === 'string' ? container.state.trim().toLowerCase() : ''
  if (state === 'failed' || state === 'error') {
    return null
  }

  if (typeof container.name !== 'string') {
    return null
  }
  const input = isRecord(container.input) ? container.input : null
  if (!input) {
    return null
  }

  const toolPlanId = normalizeAntigravityPlanId(input.planId) ?? 'tool-plan'
  const toolName = normalizeToolName(container.name)
  switch (toolName) {
    case 'update_steps':
      return parseStepList(input.steps, ['title', 'content'], maxSteps, maxTitleLength, toolPlanId)
    case 'todowrite':
    case 'todo_write':
      return parseStepList(input.todos, ['content', 'title', 'text'], maxSteps, maxTitleLength, toolPlanId)
    case 'update_plan':
      return parseStepList(input.plan, ['step', 'title', 'description', 'content'], maxSteps, maxTitleLength, toolPlanId)
    default:
      return null
  }
}

function parseStatusFrameEvent(
  payload: Record<string, unknown>,
  maxSteps: number,
  maxTitleLength: number
): PlanEvent | null {
  const body = isRecord(payload.body) ? payload.body : null
  const providerFrame = isRecord(body?.providerFrame)
    ? body.providerFrame
    : isRecord(payload.providerFrame)
      ? payload.providerFrame
      : null
  if (!providerFrame || typeof providerFrame.kind !== 'string') {
    return null
  }

  const frameKind = providerFrame.kind
  const framePayload = isRecord(providerFrame.payload) ? providerFrame.payload : null

  if (frameKind === 'plan_removed') {
    if (!framePayload) {
      return { type: 'clear', planId: null }
    }
    if (framePayload.truncated === true) {
      return { type: 'truncated', planId: null }
    }
    const decoded = decodeProviderFramePayload(framePayload)
    const planId = normalizeAntigravityPlanId(decoded.planId)
    return { type: 'clear', planId }
  }

  if (!framePayload) {
    return null
  }

  if (framePayload.truncated === true) {
    return { type: 'truncated', planId: null }
  }

  const decoded = decodeProviderFramePayload(framePayload)

  if (frameKind === 'notification:turn/plan/updated') {
    return parseStepList(
      decoded.plan,
      ['step', 'title', 'description', 'content'],
      maxSteps,
      maxTitleLength,
      'codex-plan'
    )
  }

  if (frameKind === 'plan') {
    const rawList = decoded.entries ?? decoded.steps ?? decoded.plan ?? decoded.todos
    return parseStepList(
      rawList,
      ['content', 'title', 'step', 'text', 'description'],
      maxSteps,
      maxTitleLength,
      'acp-plan-default'
    )
  }

  if (frameKind === 'plan_update') {
    // Host Antigravity format: { plan: { planId, type: 'items'|'markdown'|'file', entries: [...] } }
    if (isRecord(decoded.plan)) {
      const planObj = decoded.plan
      const planId = normalizeAntigravityPlanId(planObj.planId) ?? 'acp-plan-default'
      if (planObj.type === 'markdown' || planObj.type === 'file') {
        return { type: 'clear', planId }
      }
      const rawEntries = planObj.entries ?? planObj.steps ?? planObj.todos
      return parseStepList(
        rawEntries,
        ['content', 'title', 'step', 'text', 'description'],
        maxSteps,
        maxTitleLength,
        planId
      )
    }

    // Legacy / direct fallback: { planId?, entries|steps|plan|todos }
    const planId = normalizeAntigravityPlanId(decoded.planId) ?? 'acp-plan-default'
    const rawList = decoded.entries ?? decoded.steps ?? decoded.plan ?? decoded.todos
    return parseStepList(
      rawList,
      ['content', 'title', 'step', 'text', 'description'],
      maxSteps,
      maxTitleLength,
      planId
    )
  }

  return null
}

function normalizeRows(
  rows: readonly RawJournalItemRow[],
  expectedKind: 'tool-call' | 'status'
): NormalizedJournalRow[] {
  const normalized: NormalizedJournalRow[] = []
  for (const row of rows) {
    if (row.kind !== expectedKind) {
      continue
    }
    if (typeof row.payload_json !== 'string' || row.payload_json.length === 0) {
      continue
    }
    normalized.push({
      sequence: toFiniteNumber(row.sequence),
      sequenceIndex: toFiniteNumber(row.sequence_index),
      ordinal: toFiniteNumber(row.ordinal),
      kind: expectedKind,
      payloadJson: row.payload_json
    })
  }
  return normalized
}

interface RowPosition {
  readonly sequence: number
  readonly sequenceIndex: number
  readonly ordinal: number
}

function comparePosition(a: RowPosition, b: RowPosition): number {
  if (a.sequence !== b.sequence) {
    return a.sequence - b.sequence
  }
  if (a.sequenceIndex !== b.sequenceIndex) {
    return a.sequenceIndex - b.sequenceIndex
  }
  return a.ordinal - b.ordinal
}

function extractOldestRawPosition(rows: readonly RawJournalItemRow[]): RowPosition | null {
  let oldest: RowPosition | null = null
  for (const row of rows) {
    const pos: RowPosition = {
      sequence: toFiniteNumber(row.sequence),
      sequenceIndex: toFiniteNumber(row.sequence_index),
      ordinal: toFiniteNumber(row.ordinal)
    }
    if (oldest === null || comparePosition(pos, oldest) < 0) {
      oldest = pos
    }
  }
  return oldest
}

const CURRENT_TASK_TOOL_CALL_POS_PEEK_SQL = `
SELECT sequence, sequence_index, ordinal
FROM journal_items
WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1
  AND kind IN ('tool-call', 'diff') AND sequence > ?
ORDER BY sequence DESC, sequence_index DESC, ordinal DESC
LIMIT 1 OFFSET ?
`.trim()

const CURRENT_TASK_STATUS_POS_PEEK_SQL = `
SELECT sequence, sequence_index, ordinal
FROM journal_items
WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1
  AND kind = 'status' AND sequence > ?
ORDER BY sequence DESC, sequence_index DESC, ordinal DESC
LIMIT 1 OFFSET ?
`.trim()

function peekFirstDroppedPosition(
  ctx: SessionDbContext,
  sql: string,
  params: readonly [string, string | number, number],
  offset: number
): RowPosition | null {
  try {
    const res = queryBoundedRows<{
      sequence?: unknown
      sequence_index?: unknown
      ordinal?: unknown
    }>(ctx.db, sql, [...params, offset], { maxRows: 1, maxPayloadBytes: 1024 })
    const row = res.rows[0]
    if (!row) {
      return null
    }
    return {
      sequence: toFiniteNumber(row.sequence),
      sequenceIndex: toFiniteNumber(row.sequence_index),
      ordinal: toFiniteNumber(row.ordinal)
    }
  } catch {
    return null
  }
}

function compareChronological(a: NormalizedJournalRow, b: NormalizedJournalRow): number {
  return comparePosition(a, b)
}

function buildIncompleteReason(
  frameTruncated: boolean,
  budgetTruncated: boolean,
  stepsClamped: boolean
): string | undefined {
  const reasons: string[] = []
  if (frameTruncated) {
    reasons.push(REASON_PLAN_FRAME_TRUNCATED)
  }
  if (budgetTruncated) {
    reasons.push(REASON_READ_BUDGET)
  }
  if (stepsClamped) {
    reasons.push(REASON_STEPS_CLAMPED)
  }
  return reasons.length > 0 ? reasons.join('; ') : undefined
}

/**
 * Pure synchronous DB extractor intended to run inside a shared
 * `SessionDbReader.readSessionCycle` alongside `thread-tree-collector.ts`.
 */
export function extractCurrentTaskFromSessionDb(
  ctx: SessionDbContext,
  sessionId: string,
  options: CurrentTaskQueryOptions = {}
): CurrentTaskData | null {
  if (!sessionId || !ctx.schema.hasJournalItems) {
    return null
  }
  const chatState = ctx.chatState
  if (chatState === null || chatState.epoch === null) {
    return null
  }

  const maxRows = Math.max(0, Math.floor(options.maxRows ?? DEFAULT_CURRENT_TASK_MAX_ROWS))
  const maxPayloadBytes = Math.max(
    0,
    Math.floor(options.maxPayloadBytes ?? DEFAULT_CURRENT_TASK_MAX_PAYLOAD_BYTES)
  )
  const maxSteps = Math.max(1, Math.floor(options.maxSteps ?? DEFAULT_CURRENT_TASK_MAX_STEPS))
  const maxTitleLength = Math.max(
    1,
    Math.floor(options.maxTitleLength ?? DEFAULT_CURRENT_TASK_MAX_TITLE_LENGTH)
  )
  const budget = { maxRows, maxPayloadBytes }
  const params = [sessionId, chatState.epoch, chatState.contextBoundary] as const

  const toolResult = queryBoundedRows<RawJournalItemRow>(
    ctx.db,
    CURRENT_TASK_TOOL_CALL_SQL,
    params,
    budget
  )
  const statusResult = queryBoundedRows<RawJournalItemRow>(
    ctx.db,
    CURRENT_TASK_STATUS_SQL,
    params,
    budget
  )

  const merged = [
    ...normalizeRows(toolResult.rows, 'tool-call'),
    ...normalizeRows(statusResult.rows, 'status')
  ]
  merged.sort(compareChronological)

  const activePlansById = new Map<
    string,
    {
      readonly steps: readonly CurrentTaskStep[]
      readonly stepsClamped: boolean
      readonly kind: 'tool-call' | 'status'
      readonly position: RowPosition
    }
  >()
  let frameTruncated = false

  for (const row of merged) {
    const payload = parseJsonObject(row.payloadJson)
    if (!payload) {
      continue
    }
    const event =
      row.kind === 'tool-call'
        ? parseToolCallEvent(payload, maxSteps, maxTitleLength)
        : parseStatusFrameEvent(payload, maxSteps, maxTitleLength)
    if (!event) {
      continue
    }
    if (event.type === 'update') {
      // Re-insert so Map iteration order tracks the most recently updated active plan last.
      activePlansById.delete(event.planId)
      activePlansById.set(event.planId, {
        steps: event.steps,
        stepsClamped: event.stepsClamped,
        kind: row.kind,
        position: {
          sequence: row.sequence,
          sequenceIndex: row.sequenceIndex,
          ordinal: row.ordinal
        }
      })
      frameTruncated = false
    } else if (event.type === 'clear') {
      if (event.planId === null) {
        activePlansById.clear()
      } else {
        activePlansById.delete(event.planId)
      }
      frameTruncated = false
    } else {
      frameTruncated = true
    }
  }

  let latestPlan: {
    readonly steps: readonly CurrentTaskStep[]
    readonly stepsClamped: boolean
    readonly kind: 'tool-call' | 'status'
    readonly position: RowPosition
  } | null = null
  for (const entry of activePlansById.values()) {
    latestPlan = entry
  }

  if (!latestPlan || latestPlan.steps.length === 0) {
    return null
  }

  const activeSteps = latestPlan.steps
  const stepsClamped = latestPlan.stepsClamped

  const completed = activeSteps.filter((step) => step.status === 'done').length
  const total = activeSteps.length
  const currentStepTitle =
    activeSteps.find((step) => step.status === 'in_progress')?.title ??
    activeSteps.find((step) => step.status === 'pending')?.title ??
    null

  // Because both queries read newest-first (ORDER BY DESC), a truncated opposing stream only
  // threatens completeness when the FIRST dropped row in that stream sits at or after
  // `latestPlan.position` (meaning a newer update or `plan_removed` could have been dropped).
  // When the opposing stream was truncated, peek the first dropped row's sort tuple via the
  // covering partial index (zero payload bytes read) to avoid false positives when all dropped
  // rows are strictly older than `latestPlan.position`.
  let toolGapAfterLatest = false
  if (latestPlan.kind === 'status' && toolResult.truncated) {
    const oldestToolPos = extractOldestRawPosition(toolResult.rows)
    if (oldestToolPos === null || comparePosition(oldestToolPos, latestPlan.position) >= 0) {
      const firstDropped = peekFirstDroppedPosition(
        ctx,
        CURRENT_TASK_TOOL_CALL_POS_PEEK_SQL,
        params,
        toolResult.rows.length
      )
      toolGapAfterLatest =
        firstDropped === null || comparePosition(firstDropped, latestPlan.position) >= 0
    }
  }

  let statusGapAfterLatest = false
  if (latestPlan.kind === 'tool-call' && statusResult.truncated) {
    const oldestStatusPos = extractOldestRawPosition(statusResult.rows)
    if (oldestStatusPos === null || comparePosition(oldestStatusPos, latestPlan.position) >= 0) {
      const firstDropped = peekFirstDroppedPosition(
        ctx,
        CURRENT_TASK_STATUS_POS_PEEK_SQL,
        params,
        statusResult.rows.length
      )
      statusGapAfterLatest =
        firstDropped === null || comparePosition(firstDropped, latestPlan.position) >= 0
    }
  }

  const budgetTruncated = toolGapAfterLatest || statusGapAfterLatest

  const truncated = frameTruncated || budgetTruncated || stepsClamped
  const incompleteReason = buildIncompleteReason(frameTruncated, budgetTruncated, stepsClamped)

  const result: CurrentTaskData = {
    completed,
    total,
    currentStepTitle,
    steps: activeSteps,
    ...(truncated ? { truncated: true, incompleteReason } : {})
  }
  return result
}

/**
 * Convenience async wrapper around `extractCurrentTaskFromSessionDb`.
 * Uses a dedicated `cacheTag` so standalone callers do not collide with
 * other collectors sharing the same `SessionDbReader` instance.
 */
export async function collectCurrentTask(
  reader: SessionDbReader,
  sessionId: string | null,
  options: CurrentTaskQueryOptions = {}
): Promise<CurrentTaskData | null> {
  if (!sessionId) {
    return null
  }
  const result = await reader.readSessionCycle(
    sessionId,
    (ctx) => extractCurrentTaskFromSessionDb(ctx, sessionId, options),
    { cacheTag: 'current-task' }
  )
  return result.ok ? result.value : null
}
