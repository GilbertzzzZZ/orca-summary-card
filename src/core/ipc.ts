import {
  MAX_AGGREGATE_SNAPSHOT_BYTES,
  MAX_AGGREGATE_SNAPSHOT_OBJECTS,
  MAX_BLOCK_ERROR_MESSAGE_CHARS,
  MAX_BLOCK_SNAPSHOT_BYTES,
  MAX_BLOCK_SNAPSHOT_DEPTH,
  MAX_BLOCK_SNAPSHOT_OBJECTS,
  isBlockId,
  type ActiveScope,
  type BlockId,
  type BlockSnapshot
} from './block-contract.ts'

export const IPC_METHODS = {
  /** Panel long-poll presence probe (15-20s normal return + immediate renewal, < 30s default Orca timeout). */
  PRESENCE: 'ui.presence',
  /** Instant in-memory snapshot read; never awaits slow collectors. */
  SNAPSHOT_GET_ALL: 'snapshot.getAll',
  /** Explicit per-block manual retry/refresh request. */
  BLOCK_REFRESH: 'block.refresh'
} as const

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
      raw = typeof err.message === 'string' && err.message.trim() !== '' ? err.message : err.name || 'Error'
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
  const trimmed = raw.trim()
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

export function parseBlockRefreshRequest(raw: unknown): BlockRefreshRequest | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const blockId = (raw as Record<string, unknown>).blockId
  return isBlockId(blockId) ? { blockId } : null
}

function measureStructure(
  value: unknown,
  maxObjects: number,
  maxDepth: number
): { ok: true; objects: number; maxDepthSeen: number } | { ok: false; reason: string } {
  const stack: Array<{ val: unknown; depth: number }> = [{ val: value, depth: 0 }]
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
    if (typeof v !== 'object' || v === null) {
      continue
    }
    objects += 1
    if (objects > maxObjects) {
      return {
        ok: false,
        reason: `Block payload exceeded max object count (${maxObjects})`
      }
    }
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i -= 1) {
        stack.push({ val: v[i], depth: current.depth + 1 })
      }
    } else {
      for (const child of Object.values(v)) {
        stack.push({ val: child, depth: current.depth + 1 })
      }
    }
  }

  return { ok: true, objects, maxDepthSeen }
}

/**
 * Validates JSON serializability and enforces per-block byte, object count, nesting depth,
 * and message length caps so one pathological block can never break `snapshot.getAll` or `panels.post`.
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

  const bounded: BlockSnapshot<T> = {
    blockId: snapshot.blockId,
    status: snapshot.status,
    scopeKey: safeTruncateErrorMessage(snapshot.scopeKey, 256),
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
        maxMessageChars
      )
    }
    const byteLength = utf8ByteLength(serialized)
    if (byteLength > maxBytes) {
      return makeValidatedDegradedSnapshot(
        bounded,
        `Block payload exceeded ${maxBytes} byte limit (${byteLength} bytes)`,
        maxBytes,
        maxMessageChars
      )
    }
    const parsed = JSON.parse(serialized) as BlockSnapshot<T>
    const shape = measureStructure(parsed, maxObjects, maxDepth)
    if (!shape.ok) {
      return makeValidatedDegradedSnapshot(bounded, shape.reason, maxBytes, maxMessageChars)
    }
    return parsed
  } catch (err) {
    const reason = `Block payload serialization failed: ${safeTruncateErrorMessage(err, maxMessageChars)}`
    return makeValidatedDegradedSnapshot(bounded, reason, maxBytes, maxMessageChars)
  }
}

/**
 * Applies aggregate byte and object-count ceilings across the full `snapshot.getAll` map
 * so the combined response always stays safely below Orca's host RPC limits.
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

  const output: Partial<Record<BlockId, BlockSnapshot>> = {}
  let totalBytes = 0
  let totalObjects = 1

  for (const [key, snap] of Object.entries(snapshots) as Array<[BlockId, BlockSnapshot | undefined]>) {
    if (!snap) {
      continue
    }
    const clean = sanitizeSnapshotForIpc(snap, perBlock)
    const cleanJson = JSON.stringify(clean)
    const cleanBytes = utf8ByteLength(cleanJson)
    const cleanShape = measureStructure(
      clean,
      perBlock.maxObjects ?? MAX_BLOCK_SNAPSHOT_OBJECTS,
      perBlock.maxDepth ?? MAX_BLOCK_SNAPSHOT_DEPTH
    )
    const cleanObjects = cleanShape.ok ? cleanShape.objects : 1

    if (totalBytes + cleanBytes > maxTotalBytes || totalObjects + cleanObjects > maxTotalObjects) {
      const compact = makeValidatedDegradedSnapshot(
        clean,
        'Aggregate snapshot response budget exceeded',
        perBlock.maxBytes ?? MAX_BLOCK_SNAPSHOT_BYTES,
        perBlock.maxMessageChars ?? MAX_BLOCK_ERROR_MESSAGE_CHARS
      )
      output[key] = compact
      totalBytes += utf8ByteLength(JSON.stringify(compact))
      totalObjects += 1
      continue
    }

    output[key] = clean
    totalBytes += cleanBytes
    totalObjects += cleanObjects
  }

  return output
}

function makeValidatedDegradedSnapshot<T>(
  snapshot: BlockSnapshot<T>,
  reason: string,
  maxBytes: number,
  maxMessageChars: number
): BlockSnapshot<null> {
  const safeReason = safeTruncateErrorMessage(reason, Math.min(maxMessageChars, 256))
  const candidate: BlockSnapshot<null> = {
    blockId: snapshot.blockId,
    status: 'degraded',
    scopeKey: safeTruncateErrorMessage(snapshot.scopeKey, 256),
    generation: snapshot.generation,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    data: null,
    degradedReason: safeReason,
    truncated: true
  }
  if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
    return candidate
  }
  return {
    blockId: snapshot.blockId,
    status: 'degraded',
    scopeKey: 'truncated',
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
