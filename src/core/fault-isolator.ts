import {
  DEFAULT_BLOCK_TIMEOUT_MS,
  MAX_BLOCK_SNAPSHOT_BYTES,
  type BlockCollector,
  type BlockCollectResult,
  type BlockId,
  type BlockSnapshot,
  type BlockStatus,
  type SharedReadBus,
  type Unsubscribe
} from './block-contract.ts'
import { sanitizeSnapshotForIpc } from './ipc.ts'

export const DEFAULT_MAX_FAILURES_BEFORE_TRIP = 3
export const DEFAULT_BASE_BACKOFF_MS = 5_000
export const DEFAULT_MAX_BACKOFF_MS = 60_000

const VALID_BLOCK_STATUSES: readonly BlockStatus[] = ['ready', 'hidden', 'degraded', 'error']

export interface FaultIsolatorOptions {
  readonly now?: () => number
  readonly maxFailuresBeforeTrip?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly maxBytes?: number
}

interface InFlightRun {
  readonly generation: number
  readonly controller: AbortController
  readonly promise: Promise<BlockSnapshot | null>
}

interface BlockEntry {
  collector: BlockCollector
  latestSnapshot: BlockSnapshot | null
  version: number
  consecutiveFailures: number
  circuitOpen: boolean
  nextAllowedAt: number
  readonly inFlight: Map<string, InFlightRun>
}

function isBlockStatus(value: unknown): value is BlockStatus {
  return typeof value === 'string' && (VALID_BLOCK_STATUSES as readonly string[]).includes(value)
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim() !== '') {
    return err.message
  }
  try {
    return String(err)
  } catch {
    return 'Unknown block error'
  }
}

/**
 * Per-block fault isolation boundary:
 * - Single-flight deduplication keyed by (blockId, scopeKey) per generation.
 * - Generation guard discarding stale out-of-order returns (e.g. A -> B -> A).
 * - Per-block timeout with AbortController cancellation.
 * - Sync throw / async reject containment.
 * - JSON serializability and byte ceiling enforcement via sanitizeSnapshotForIpc.
 * - Consecutive-failure exponential backoff circuit breaker with manual retry().
 */
export class FaultIsolator {
  private readonly bus: SharedReadBus
  private readonly now: () => number
  private readonly maxFailuresBeforeTrip: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly maxBytes: number
  private readonly entries = new Map<BlockId, BlockEntry>()
  private readonly snapshotListeners = new Set<(snapshot: BlockSnapshot) => void>()
  private disposed = false

  constructor(bus: SharedReadBus, options: FaultIsolatorOptions = {}) {
    this.bus = bus
    this.now = options.now ?? (() => Date.now())
    this.maxFailuresBeforeTrip = Math.max(
      1,
      Math.floor(options.maxFailuresBeforeTrip ?? DEFAULT_MAX_FAILURES_BEFORE_TRIP)
    )
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
    this.maxBytes = options.maxBytes ?? MAX_BLOCK_SNAPSHOT_BYTES
  }

  register<T>(collector: BlockCollector<T>): void {
    const existing = this.entries.get(collector.id)
    if (existing) {
      this.abortAllInFlight(existing)
      try {
        existing.collector.dispose?.()
      } catch {
        // Best-effort cleanup of replaced collector.
      }
      existing.collector = collector as BlockCollector
      existing.consecutiveFailures = 0
      existing.circuitOpen = false
      existing.nextAllowedAt = 0
      return
    }
    this.entries.set(collector.id, {
      collector: collector as BlockCollector,
      latestSnapshot: null,
      version: 0,
      consecutiveFailures: 0,
      circuitOpen: false,
      nextAllowedAt: 0,
      inFlight: new Map()
    })
  }

  getCollector(blockId: BlockId): BlockCollector | undefined {
    return this.entries.get(blockId)?.collector
  }

  getCollectors(): readonly BlockCollector[] {
    const list: BlockCollector[] = []
    for (const entry of this.entries.values()) {
      list.push(entry.collector)
    }
    return list
  }

  getSnapshot(blockId: BlockId): BlockSnapshot | null {
    return this.entries.get(blockId)?.latestSnapshot ?? null
  }

  getAllSnapshots(): Partial<Record<BlockId, BlockSnapshot>> {
    const result: Partial<Record<BlockId, BlockSnapshot>> = {}
    for (const [blockId, entry] of this.entries) {
      if (entry.latestSnapshot !== null) {
        result[blockId] = entry.latestSnapshot
      }
    }
    return result
  }

  onSnapshot(listener: (snapshot: BlockSnapshot) => void): Unsubscribe {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  collect(blockId: BlockId, options: { readonly manual?: boolean } = {}): Promise<BlockSnapshot | null> {
    const entry = this.entries.get(blockId)
    if (!entry) {
      return Promise.resolve(null)
    }
    if (this.disposed) {
      return Promise.resolve(entry.latestSnapshot)
    }

    const manual = options.manual === true
    if (!manual && entry.circuitOpen && this.now() < entry.nextAllowedAt) {
      return Promise.resolve(entry.latestSnapshot)
    }

    const startScope = this.bus.getScope()
    const startGeneration = startScope.generation
    const scopeKey = startScope.scopeKey

    const existingRun = entry.inFlight.get(scopeKey)
    if (existingRun) {
      if (existingRun.generation === startGeneration) {
        return existingRun.promise
      }
      // Same scopeKey re-entered under a newer generation (e.g. A -> B -> A):
      // cancel the superseded run and allow the new generation to proceed immediately.
      existingRun.controller.abort(new Error(`Superseded by generation ${startGeneration}`))
    }

    const controller = new AbortController()
    const timeoutMs = entry.collector.timeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS
    let timedOut = false
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Block "${blockId}" timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const runPromise = (async (): Promise<BlockSnapshot | null> => {
      try {
        const rawResult = await this.invokeCollectorWithAbort(
          entry.collector,
          startScope,
          controller.signal,
          manual,
          () => timedOut,
          timeoutMs
        )

        if (this.disposed || this.bus.getScope().generation !== startGeneration) {
          return entry.latestSnapshot
        }

        if (!rawResult || typeof rawResult !== 'object' || !isBlockStatus(rawResult.status)) {
          return this.commitFailure(
            entry,
            scopeKey,
            startGeneration,
            `Block "${blockId}" returned an invalid collect result`
          )
        }

        if (rawResult.status === 'error') {
          return this.commitFailure(
            entry,
            scopeKey,
            startGeneration,
            rawResult.errorMessage ?? `Block "${blockId}" reported an error`
          )
        }

        this.resetCircuit(entry)
        return this.commitSnapshot(entry, {
          blockId,
          status: rawResult.status,
          scopeKey,
          generation: startGeneration,
          version: entry.version + 1,
          updatedAt: this.now(),
          data: rawResult.data ?? null,
          ...(rawResult.errorMessage !== undefined ? { errorMessage: rawResult.errorMessage } : {}),
          ...(rawResult.degradedReason !== undefined ? { degradedReason: rawResult.degradedReason } : {}),
          ...(rawResult.truncated !== undefined ? { truncated: rawResult.truncated } : {})
        })
      } catch (err) {
        if (this.disposed || this.bus.getScope().generation !== startGeneration) {
          return entry.latestSnapshot
        }
        const message = timedOut
          ? `Block "${blockId}" timed out after ${timeoutMs}ms`
          : toErrorMessage(err)
        return this.commitFailure(entry, scopeKey, startGeneration, message)
      } finally {
        clearTimeout(timeoutTimer)
        if (entry.inFlight.get(scopeKey)?.controller === controller) {
          entry.inFlight.delete(scopeKey)
        }
      }
    })()

    const run: InFlightRun = {
      generation: startGeneration,
      controller,
      promise: runPromise
    }
    entry.inFlight.set(scopeKey, run)
    return runPromise
  }

  retry(blockId: BlockId): Promise<BlockSnapshot | null> {
    const entry = this.entries.get(blockId)
    if (!entry) {
      return Promise.resolve(null)
    }
    this.resetCircuit(entry)
    return this.collect(blockId, { manual: true })
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    for (const entry of this.entries.values()) {
      this.abortAllInFlight(entry)
      try {
        entry.collector.dispose?.()
      } catch {
        // Best-effort cleanup.
      }
    }
    this.snapshotListeners.clear()
  }

  private invokeCollectorWithAbort(
    collector: BlockCollector,
    scope: ReturnType<SharedReadBus['getScope']>,
    signal: AbortSignal,
    manual: boolean,
    didTimeout: () => boolean,
    timeoutMs: number
  ): Promise<BlockCollectResult> {
    return new Promise<BlockCollectResult>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) {
          return
        }
        settled = true
        const reason = signal.reason
        if (reason instanceof Error) {
          reject(reason)
        } else if (didTimeout()) {
          reject(new Error(`Block "${collector.id}" timed out after ${timeoutMs}ms`))
        } else {
          reject(new Error(`Block "${collector.id}" aborted`))
        }
      }

      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        Promise.resolve(
          collector.collect({
            scope,
            signal,
            bus: this.bus,
            manual
          })
        ).then(
          (result) => {
            if (settled) {
              return
            }
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve(result)
          },
          (err) => {
            if (settled) {
              return
            }
            settled = true
            signal.removeEventListener('abort', onAbort)
            reject(err)
          }
        )
      } catch (syncErr) {
        if (settled) {
          return
        }
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(syncErr)
      }
    })
  }

  private commitFailure(
    entry: BlockEntry,
    scopeKey: string,
    generation: number,
    errorMessage: string
  ): BlockSnapshot {
    entry.consecutiveFailures += 1
    if (entry.consecutiveFailures >= this.maxFailuresBeforeTrip) {
      entry.circuitOpen = true
      const exponent = entry.consecutiveFailures - this.maxFailuresBeforeTrip
      const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent)
      entry.nextAllowedAt = this.now() + delay
    }
    return this.commitSnapshot(entry, {
      blockId: entry.collector.id,
      status: 'error',
      scopeKey,
      generation,
      version: entry.version + 1,
      updatedAt: this.now(),
      data: null,
      errorMessage
    })
  }

  private commitSnapshot(entry: BlockEntry, candidate: BlockSnapshot): BlockSnapshot {
    const safeSnapshot = sanitizeSnapshotForIpc(candidate, this.maxBytes)
    entry.version = safeSnapshot.version
    entry.latestSnapshot = safeSnapshot
    for (const listener of this.snapshotListeners) {
      try {
        listener(safeSnapshot)
      } catch {
        // Isolate subscriber failures so one listener never affects others.
      }
    }
    return safeSnapshot
  }

  private resetCircuit(entry: BlockEntry): void {
    entry.consecutiveFailures = 0
    entry.circuitOpen = false
    entry.nextAllowedAt = 0
  }

  private abortAllInFlight(entry: BlockEntry): void {
    for (const run of entry.inFlight.values()) {
      run.controller.abort(new Error(`Block "${entry.collector.id}" disposed`))
    }
    entry.inFlight.clear()
  }
}
