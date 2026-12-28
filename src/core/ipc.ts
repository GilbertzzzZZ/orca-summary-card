import {
  MAX_BLOCK_SNAPSHOT_BYTES,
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
  readonly clientId: string
  readonly leaseGeneration: number
  readonly activePanels: number
}

export interface SnapshotGetAllResponse {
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
  readonly snapshot: BlockSnapshot
}

export interface ScopeChangedEvent {
  readonly scope: ActiveScope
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

/**
 * Validates JSON serializability and enforces the per-block byte ceiling so an
 * oversized or circular block payload can never break `snapshot.getAll` or `panels.post`.
 */
export function sanitizeSnapshotForIpc<T>(
  snapshot: BlockSnapshot<T>,
  maxBytes: number = MAX_BLOCK_SNAPSHOT_BYTES
): BlockSnapshot<T | null> {
  try {
    const serialized = JSON.stringify(snapshot)
    if (typeof serialized !== 'string') {
      return makeIpcDegradedSnapshot(snapshot, 'Block payload is not JSON-serializable')
    }
    const byteLength = utf8ByteLength(serialized)
    if (byteLength > maxBytes) {
      return makeIpcDegradedSnapshot(
        snapshot,
        `Block payload exceeded ${maxBytes} byte limit (${byteLength} bytes)`
      )
    }
    return JSON.parse(serialized) as BlockSnapshot<T>
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return makeIpcDegradedSnapshot(snapshot, `Block payload serialization failed: ${msg}`)
  }
}

function makeIpcDegradedSnapshot<T>(
  snapshot: BlockSnapshot<T>,
  reason: string
): BlockSnapshot<null> {
  return {
    blockId: snapshot.blockId,
    status: 'degraded',
    scopeKey: snapshot.scopeKey,
    generation: snapshot.generation,
    version: snapshot.version,
    updatedAt: snapshot.updatedAt,
    data: null,
    degradedReason: reason,
    truncated: true
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}
