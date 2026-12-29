import {
  MAX_AGGREGATE_SNAPSHOT_BYTES,
  MAX_AGGREGATE_SNAPSHOT_OBJECTS,
  MAX_BLOCK_ERROR_MESSAGE_CHARS,
  MAX_BLOCK_SNAPSHOT_BYTES,
  MAX_BLOCK_SNAPSHOT_DEPTH,
  MAX_BLOCK_SNAPSHOT_OBJECTS,
  isBlockId,
  type ActiveScope,
  type AllowedHostCommandAction,
  type BlockId,
  type BlockSnapshot
} from './block-contract.ts'
import { isResumeSupportedAgent } from '../blocks/tasks-and-threads/types.ts'
import {
  HOST_TREND_RANGES,
  type HostHistoryQueryResult,
  type HostTrendRange
} from '../blocks/machine/types.ts'

export const IPC_METHODS = {
  /** Panel long-poll presence probe (15-20s normal return + immediate renewal, < 30s default Orca timeout). */
  PRESENCE: 'ui.presence',
  /** Instant in-memory snapshot read; never awaits slow collectors. */
  SNAPSHOT_GET_ALL: 'snapshot.getAll',
  /** Explicit per-block manual retry/refresh request. */
  BLOCK_REFRESH: 'block.refresh',
  /** Persists per-workspace Additional Repos collapse/expand state in worker cache. */
  WORKSPACE_REPOS_SET_EXPANDED: 'workspaceRepos.setExpanded',
  /** Updates in-memory Issue read comment count baseline after confirmed openExternal. */
  ISSUES_MARK_READ: 'issuesAndPrs.markRead',
  /** Focuses an existing terminal/pane inside the active workspace. */
  ACTION_FOCUS_TERMINAL: 'action.focusTerminal',
  /** Resumes a provider session inside the active workspace via native sessionId. */
  ACTION_RESUME_SESSION: 'action.resumeSession',
  /** Creates a new Git worktree for the current project and resumes a provider session there. */
  ACTION_RESUME_IN_WORKTREE: 'action.resumeInNewWorktree',
  /** Runs an allowlisted built-in Orca desktop command (e.g. view.tasks, sourceControl). */
  ACTION_RUN_COMMAND: 'action.runCommand',
  /** On-demand query for persisted host resource trend history. */
  HOST_GET_HISTORY: 'host.getHistory'
} as const

export const ALLOWED_HOST_COMMAND_ACTIONS: readonly AllowedHostCommandAction[] = [
  'view.tasks',
  'sidebar.sourceControl.toggle',
  'sidebar.checks.toggle'
] as const

export const IPC_EVENTS = {
  BLOCK_UPDATED: 'block.updated',
  SCOPE_CHANGED: 'scope.changed'
} as const

/** Long-poll lease durations tuned safely below Orca's 30s default / 120s max request timeout. */
export const PRESENCE_POLL_MS = 18_000
export const PRESENCE_REQUEST_TIMEOUT_MS = 24_000
export const PRESENCE_TTL_MS = 25_000

export interface PresenceRequest {
  readonly clientId: string
  readonly leaseGeneration: number
  readonly pollMs?: number
}

export interface PresenceResponse {
  readonly ok: true
  readonly runtimeId: string
  readonly clientId: string
  readonly leaseGeneration: number
  readonly activePanels: number
}

export interface SnapshotGetAllResponse {
  readonly runtimeId: string
  readonly scope: ActiveScope
  readonly snapshots: Partial<Record<BlockId, BlockSnapshot>>
}

export interface BlockRefreshRequest {
  readonly blockId: BlockId
}

export interface BlockRefreshResponse {
  readonly ok: boolean
  readonly runtimeId?: string
  readonly snapshot: BlockSnapshot | null
  readonly error?: string
}

export interface BlockUpdatedEvent {
  readonly runtimeId: string
  readonly snapshot: BlockSnapshot
}

export interface ScopeChangedEvent {
  readonly runtimeId: string
  readonly scope: ActiveScope
}

export interface SnapshotBudgetOptions {
  readonly maxBytes?: number
  readonly maxObjects?: number
  readonly maxDepth?: number
  readonly maxMessageChars?: number
}

export function safeTruncateErrorMessage(
  err: unknown,
  maxChars: number = MAX_BLOCK_ERROR_MESSAGE_CHARS
): string {
  let raw = ''
  try {
    if (err instanceof Error) {
      if (typeof err.message === 'string' && err.message.trim() !== '') {
        raw = err.message
      } else if (typeof err.name === 'string' && err.name.trim() !== '') {
        raw = err.name
      } else {
        raw = 'Error'
      }
    } else if (typeof err === 'string') {
      raw = err
    } else if (typeof err === 'object' && err !== null) {
      const maybeMsg = (err as { message?: unknown }).message
      if (typeof maybeMsg === 'string' && maybeMsg.trim() !== '') {
        raw = maybeMsg
      } else {
        try {
          raw = Object.prototype.toString.call(err)
        } catch {
          raw = 'Unknown error'
        }
      }
    } else if (err !== undefined && err !== null) {
      raw = String(err)
    }
  } catch {
    raw = 'Unknown error'
  }
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) {
    return 'Unknown error'
  }
  if (trimmed.length <= maxChars) {
    return trimmed
  }
  return `${trimmed.slice(0, Math.max(1, maxChars - 3))}...`
}

export function parsePresenceRequest(raw: unknown): PresenceRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.clientId !== 'string' || rec.clientId.trim() === '' || rec.clientId.length > 128) {
    return null
  }
  if (
    typeof rec.leaseGeneration !== 'number' ||
    !Number.isInteger(rec.leaseGeneration) ||
    rec.leaseGeneration < 0
  ) {
    return null
  }
  const pollMs =
    typeof rec.pollMs === 'number' && Number.isFinite(rec.pollMs)
      ? Math.max(1_000, Math.min(20_000, Math.floor(rec.pollMs)))
      : undefined
  return {
    clientId: rec.clientId.trim(),
    leaseGeneration: rec.leaseGeneration,
    ...(pollMs !== undefined ? { pollMs } : {})
  }
}

export interface WorkspaceReposToggleRequest {
  readonly workspaceId: string
  readonly expanded: boolean
}

export interface IssueMarkReadRequest {
  readonly readKey: string
  readonly commentCount: number
}

export interface HostHistoryRequest {
  readonly range: HostTrendRange
}

export interface HostHistoryIpcResponse {
  readonly ok: boolean
  readonly runtimeId: string
  readonly scopeKey: string
  readonly generation: number
  readonly hostLabel: string
  readonly diskVolumeKey: string | null
  readonly history: HostHistoryQueryResult | null
}

export interface ActionFocusTerminalRequest {
  readonly expectedGeneration: number
  readonly targetWorkspaceId: string
  readonly terminalId: string
}

export interface ActionResumeSessionRequest {
  readonly expectedGeneration: number
  readonly targetWorkspaceId: string
  readonly agent: string
  readonly resumeSessionId: string
}

export interface ActionResumeInWorktreeRequest {
  readonly expectedGeneration: number
  readonly targetWorkspaceId: string
  readonly agent: string
  readonly resumeSessionId: string
  readonly title?: string
}

export interface ActionRunCommandRequest {
  readonly expectedGeneration: number
  readonly targetWorkspaceId: string | null
  readonly action: AllowedHostCommandAction
}

function parseExpectedGeneration(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return null
  }
  return value
}

function parseBoundedId(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    return null
  }
  return trimmed
}

export function parseFocusTerminalRequest(raw: unknown): ActionFocusTerminalRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  const expectedGeneration = parseExpectedGeneration(rec.expectedGeneration)
  const targetWorkspaceId = parseBoundedId(rec.targetWorkspaceId, 512)
  const terminalId = parseBoundedId(rec.terminalId, 256)
  if (expectedGeneration === null || !targetWorkspaceId || !terminalId) {
    return null
  }
  return { expectedGeneration, targetWorkspaceId, terminalId }
}

export function parseResumeSessionRequest(raw: unknown): ActionResumeSessionRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  const expectedGeneration = parseExpectedGeneration(rec.expectedGeneration)
  const targetWorkspaceId = parseBoundedId(rec.targetWorkspaceId, 512)
  const agentRaw = parseBoundedId(rec.agent, 64)
  const resumeSessionId = parseBoundedId(rec.resumeSessionId, 256)
  if (
    expectedGeneration === null ||
    !targetWorkspaceId ||
    !agentRaw ||
    !isResumeSupportedAgent(agentRaw) ||
    !resumeSessionId
  ) {
    return null
  }
  return {
    expectedGeneration,
    targetWorkspaceId,
    agent: agentRaw.toLowerCase(),
    resumeSessionId
  }
}

export function parseResumeInWorktreeRequest(raw: unknown): ActionResumeInWorktreeRequest | null {
  const base = parseResumeSessionRequest(raw)
  if (!base) {
    return null
  }
  const rec = raw as Record<string, unknown>
  const rawTitle = typeof rec.title === 'string' ? rec.title.trim().slice(0, 120) : ''
  return rawTitle ? { ...base, title: rawTitle } : base
}

export function parseRunCommandRequest(raw: unknown): ActionRunCommandRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  const expectedGeneration = parseExpectedGeneration(rec.expectedGeneration)
  if (expectedGeneration === null) {
    return null
  }
  if (!('targetWorkspaceId' in rec) || rec.targetWorkspaceId === undefined) {
    return null
  }
  let targetWorkspaceId: string | null = null
  if (rec.targetWorkspaceId !== null) {
    const parsedWs = parseBoundedId(rec.targetWorkspaceId, 512)
    if (!parsedWs) {
      return null
    }
    targetWorkspaceId = parsedWs
  }
  const action = rec.action
  if (
    typeof action !== 'string' ||
    !(ALLOWED_HOST_COMMAND_ACTIONS as readonly string[]).includes(action)
  ) {
    return null
  }
  return {
    expectedGeneration,
    targetWorkspaceId,
    action: action as AllowedHostCommandAction
  }
}

export function parseBlockRefreshRequest(raw: unknown): BlockRefreshRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const blockId = (raw as Record<string, unknown>).blockId
  return isBlockId(blockId) ? { blockId } : null
}

export function parseWorkspaceReposToggleRequest(raw: unknown): WorkspaceReposToggleRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.workspaceId !== 'string' || rec.workspaceId.trim() === '' || rec.workspaceId.length > 512) {
    return null
  }
  if (typeof rec.expanded !== 'boolean') {
    return null
  }
  return {
    workspaceId: rec.workspaceId,
    expanded: rec.expanded
  }
}

export function parseIssueMarkReadRequest(raw: unknown): IssueMarkReadRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.readKey !== 'string' || rec.readKey.trim() === '' || rec.readKey.length > 256) {
    return null
  }
  if (
    typeof rec.commentCount !== 'number' ||
    !Number.isFinite(rec.commentCount) ||
    !Number.isInteger(rec.commentCount) ||
    rec.commentCount < 0
  ) {
    return null
  }
  return {
    readKey: rec.readKey.trim(),
    commentCount: rec.commentCount
  }
}

export function parseHostHistoryRequest(raw: unknown): HostHistoryRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const range = (raw as Record<string, unknown>).range
  if (typeof range !== 'string' || !(HOST_TREND_RANGES as readonly string[]).includes(range)) {
    return null
  }
  return { range: range as HostTrendRange }
}

/**
 * Measures structural cost matching Orca host IPC validation rules:
 * - null / boolean / undefined: 1 byte
 * - number: 8 bytes
 * - string: UTF-8 byte length
 * - Array: 8 bytes + 4 bytes per element + element cost
 * - Object: 4 bytes per key + key UTF-8 bytes + value cost
 * Plus strict object count and nesting depth caps.
 */
export function measureHostPayloadCost(
  value: unknown,
  maxBytes: number,
  maxObjects: number,
  maxDepth: number
):
  | { ok: true; hostBytes: number; objects: number; maxDepthSeen: number }
  | { ok: false; reason: string } {
  const stack: Array<{ val: unknown; depth: number }> = [{ val: value, depth: 0 }]
  let hostBytes = 0
  let objects = 0
  let maxDepthSeen = 0

  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.depth > maxDepthSeen) {
      maxDepthSeen = current.depth
    }
    if (current.depth > maxDepth) {
      return {
        ok: false,
        reason: `Block payload exceeded max nesting depth (${maxDepth})`
      }
    }

    const v = current.val
    if (v === null || v === undefined || typeof v === 'boolean') {
      hostBytes += 1
      if (hostBytes > maxBytes) {
        return { ok: false, reason: `Block payload exceeded ${maxBytes} host byte limit` }
      }
      continue
    }
    if (typeof v === 'number') {
      hostBytes += 8
      if (hostBytes > maxBytes) {
        return { ok: false, reason: `Block payload exceeded ${maxBytes} host byte limit` }
      }
      continue
    }
    if (typeof v === 'string') {
      hostBytes += utf8ByteLength(v)
      if (hostBytes > maxBytes) {
        return { ok: false, reason: `Block payload exceeded ${maxBytes} host byte limit` }
      }
      continue
    }
    if (typeof v !== 'object') {
      return { ok: false, reason: 'Block payload contains unsupported value type' }
    }

    objects += 1
    if (objects > maxObjects) {
      return {
        ok: false,
        reason: `Block payload exceeded max object count (${maxObjects})`
      }
    }

    if (Array.isArray(v)) {
      hostBytes += 8 + v.length * 4
      if (hostBytes > maxBytes) {
        return { ok: false, reason: `Block payload exceeded ${maxBytes} host byte limit` }
      }
      for (let i = v.length - 1; i >= 0; i -= 1) {
        stack.push({ val: v[i], depth: current.depth + 1 })
      }
    } else {
      const keys = Object.keys(v)
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!
        hostBytes += 4 + utf8ByteLength(key)
        if (hostBytes > maxBytes) {
          return { ok: false, reason: `Block payload exceeded ${maxBytes} host byte limit` }
        }
        stack.push({ val: (v as Record<string, unknown>)[key], depth: current.depth + 1 })
      }
    }
  }

  return { ok: true, hostBytes, objects, maxDepthSeen }
}

/**
 * Validates JSON serializability and enforces per-block JSON + Orca host structural byte,
 * object count, nesting depth, and message length caps without mutating `scopeKey` identity.
 */
export function sanitizeSnapshotForIpc<T>(
  snapshot: BlockSnapshot<T>,
  options: number | SnapshotBudgetOptions = {}
): BlockSnapshot<T | null> {
  const opts: SnapshotBudgetOptions = typeof options === 'number' ? { maxBytes: options } : options
  const maxBytes = opts.maxBytes ?? MAX_BLOCK_SNAPSHOT_BYTES
  const maxObjects = opts.maxObjects ?? MAX_BLOCK_SNAPSHOT_OBJECTS
  const maxDepth = opts.maxDepth ?? MAX_BLOCK_SNAPSHOT_DEPTH
  const maxMessageChars = opts.maxMessageChars ?? MAX_BLOCK_ERROR_MESSAGE_CHARS

  // Preserve scopeKey verbatim so long workspace paths never fail exact scopeKey equality.
  const scopeKey = typeof snapshot.scopeKey === 'string' ? snapshot.scopeKey : ''

  const bounded: BlockSnapshot<T> = {
    blockId: snapshot.blockId,
    status: snapshot.status,
    scopeKey,
    generation: snapshot.generation,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    data: snapshot.data,
    ...(snapshot.errorMessage !== undefined
      ? { errorMessage: safeTruncateErrorMessage(snapshot.errorMessage, maxMessageChars) }
      : {}),
    ...(snapshot.degradedReason !== undefined
      ? { degradedReason: safeTruncateErrorMessage(snapshot.degradedReason, maxMessageChars) }
      : {}),
    ...(snapshot.truncated !== undefined ? { truncated: snapshot.truncated } : {})
  }

  try {
    const serialized = JSON.stringify(bounded)
    if (typeof serialized !== 'string') {
      return makeValidatedDegradedSnapshot(
        bounded,
        'Block payload is not JSON-serializable',
        maxBytes,
        maxObjects,
        maxDepth,
        maxMessageChars
      )
    }
    const byteLength = utf8ByteLength(serialized)
    if (byteLength > maxBytes) {
      return makeValidatedDegradedSnapshot(
        bounded,
        `Block payload exceeded ${maxBytes} byte limit (${byteLength} bytes)`,
        maxBytes,
        maxObjects,
        maxDepth,
        maxMessageChars
      )
    }
    const parsed = JSON.parse(serialized) as BlockSnapshot<T>
    const shape = measureHostPayloadCost(parsed, maxBytes, maxObjects, maxDepth)
    if (!shape.ok) {
      return makeValidatedDegradedSnapshot(
        bounded,
        shape.reason,
        maxBytes,
        maxObjects,
        maxDepth,
        maxMessageChars
      )
    }
    return parsed
  } catch (err) {
    const reason = `Block payload serialization failed: ${safeTruncateErrorMessage(err, maxMessageChars)}`
    return makeValidatedDegradedSnapshot(
      bounded,
      reason,
      maxBytes,
      maxObjects,
      maxDepth,
      maxMessageChars
    )
  }
}

/**
 * Applies aggregate JSON + Orca host structural byte and object-count ceilings across the full
 * `snapshot.getAll` map so the combined response always stays safely below Orca's host RPC limits.
 */
export function sanitizeSnapshotMapForIpc(
  snapshots: Partial<Record<BlockId, BlockSnapshot>>,
  options: {
    readonly maxTotalBytes?: number
    readonly maxTotalObjects?: number
    readonly perBlock?: SnapshotBudgetOptions
  } = {}
): Partial<Record<BlockId, BlockSnapshot>> {
  const maxTotalBytes = options.maxTotalBytes ?? MAX_AGGREGATE_SNAPSHOT_BYTES
  const maxTotalObjects = options.maxTotalObjects ?? MAX_AGGREGATE_SNAPSHOT_OBJECTS
  const perBlock = options.perBlock ?? {}
  const perBlockMaxBytes = perBlock.maxBytes ?? MAX_BLOCK_SNAPSHOT_BYTES
  const perBlockMaxObjects = perBlock.maxObjects ?? MAX_BLOCK_SNAPSHOT_OBJECTS
  const perBlockMaxDepth = perBlock.maxDepth ?? MAX_BLOCK_SNAPSHOT_DEPTH
  const perBlockMaxMsg = perBlock.maxMessageChars ?? MAX_BLOCK_ERROR_MESSAGE_CHARS

  const output: Partial<Record<BlockId, BlockSnapshot>> = {}
  let totalBytes = 0
  let totalObjects = 1

  for (const [key, snap] of Object.entries(snapshots) as Array<[BlockId, BlockSnapshot | undefined]>) {
    if (!snap) {
      continue
    }
    const clean = sanitizeSnapshotForIpc(snap, perBlock)
    const cleanJsonBytes = utf8ByteLength(JSON.stringify(clean))
    const cleanShape = measureHostPayloadCost(
      clean,
      perBlockMaxBytes,
      perBlockMaxObjects,
      perBlockMaxDepth
    )
    const cleanCostBytes = Math.max(
      cleanJsonBytes,
      cleanShape.ok ? cleanShape.hostBytes : perBlockMaxBytes + 1
    )
    const cleanObjects = cleanShape.ok ? cleanShape.objects : 1

    if (
      totalBytes + cleanCostBytes > maxTotalBytes ||
      totalObjects + cleanObjects > maxTotalObjects
    ) {
      const compact = makeValidatedDegradedSnapshot(
        clean,
        'Aggregate snapshot response budget exceeded',
        perBlockMaxBytes,
        perBlockMaxObjects,
        perBlockMaxDepth,
        perBlockMaxMsg
      )
      output[key] = compact
      const compactShape = measureHostPayloadCost(
        compact,
        perBlockMaxBytes,
        perBlockMaxObjects,
        perBlockMaxDepth
      )
      totalBytes += Math.max(
        utf8ByteLength(JSON.stringify(compact)),
        compactShape.ok ? compactShape.hostBytes : 0
      )
      totalObjects += 1
      continue
    }

    output[key] = clean
    totalBytes += cleanCostBytes
    totalObjects += cleanObjects
  }

  return output
}

function makeValidatedDegradedSnapshot<T>(
  snapshot: BlockSnapshot<T>,
  reason: string,
  maxBytes: number,
  maxObjects: number,
  maxDepth: number,
  maxMessageChars: number
): BlockSnapshot<null> {
  const safeReason = safeTruncateErrorMessage(reason, Math.min(maxMessageChars, 256))
  const candidate: BlockSnapshot<null> = {
    blockId: snapshot.blockId,
    status: 'degraded',
    scopeKey: snapshot.scopeKey,
    generation: snapshot.generation,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    data: null,
    degradedReason: safeReason,
    truncated: true
  }
  const candidateJsonBytes = utf8ByteLength(JSON.stringify(candidate))
  const candidateShape = measureHostPayloadCost(candidate, maxBytes, maxObjects, maxDepth)
  if (candidateJsonBytes <= maxBytes && candidateShape.ok) {
    return candidate
  }
  return {
    blockId: snapshot.blockId,
    status: 'degraded',
    scopeKey: snapshot.scopeKey.length > maxBytes ? snapshot.scopeKey.slice(0, 256) : snapshot.scopeKey,
    generation: snapshot.generation,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    data: null,
    degradedReason: 'Payload limit exceeded',
    truncated: true
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}
