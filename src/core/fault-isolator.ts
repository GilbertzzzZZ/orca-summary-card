import {
  DEFAULT_BLOCK_TIMEOUT_MS,
  GLOBAL_SCOPE_KEY,
  MAX_BLOCK_SNAPSHOT_BYTES,
  type BlockCollector,
  type BlockCollectResult,
  type BlockId,
  type BlockSnapshot,
  type BlockStatus,
  type SharedReadBus,
  type Unsubscribe
} from './block-contract.ts'
import {
  safeTruncateErrorMessage,
  sanitizeSnapshotForIpc,
  type SnapshotBudgetOptions
} from './ipc.ts'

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
  readonly budget?: SnapshotBudgetOptions
}

interface InFlightRun {
  readonly generation: number
  readonly runSeq: number
  readonly controller: AbortController
  readonly promise: Promise<BlockSnapshot | null>
}

interface BlockEntry {
  collector: BlockCollector
  latestSnapshot: BlockSnapshot | null
  version: number
  runSeq: number
  lastCompletedRunSeq: number
  consecutiveFailures: number
  circuitOpen: boolean
  nextAllowedAt: number
  readonly inFlight: Map<string, InFlightRun>
}

function isBlockStatus(value: unknown): value is BlockStatus {
  return typeof value === 'string' && (VALID_BLOCK_STATUSES as readonly string[]).includes(value)
}

function isGlobalBlock(collector: BlockCollector): boolean {
  return collector.refreshOnScopeChange === false
}

/**
 * Per-block fault isolation boundary:
 * - Distinguishes scope-sensitive blocks (aborted and filtered across scope changes)
 *   from global blocks (`refreshOnScopeChange: false`, deduplicated under `'global'` and
 *   protected by per-block monotonic `runSeq` so workspace switches never drop slow global fetches).
 * - Aborts stale in-flight scope-sensitive runs across different scopes (A -> B -> C -> D)
 *   so obsolete commands do not saturate the global SubprocessPool.
 * - Per-block timeout with AbortController cancellation, sync/async error containment,
 *   safe error formatting, JSON/byte/object/depth limits, and circuit breaker with `retry()`.
 */
export class FaultIsolator {
  private readonly bus: SharedReadBus
  private readonly now: () => number
  private readonly maxFailuresBeforeTrip: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly budget: SnapshotBudgetOptions
  private readonly entries = new Map<BlockId, BlockEntry>()
  private readonly snapshotListeners = new Set<(snapshot: BlockSnapshot) => void>()
  private readonly unsubScope: Unsubscribe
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
    this.budget = {
      ...(options.budget ?? {}),
      maxBytes: options.maxBytes ?? options.budget?.maxBytes ?? MAX_BLOCK_SNAPSHOT_BYTES
    }

    this.unsubScope = this.bus.onScopeChange((nextScope) => {
      if (this.disposed) {
        return
      }
      for (const entry of this.entries.values()) {
        if (isGlobalBlock(entry.collector)) {
          continue
        }
        // Abort all older-generation in-flight runs across every scopeKey so stale subprocesses release pool slots.
        for (const [key, run] of entry.inFlight) {
          if (run.generation !== nextScope.generation) {
            run.controller.abort(new Error(`Superseded by generation ${nextScope.generation}`))
            entry.inFlight.delete(key)
          }
        }
      }
    })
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
      runSeq: 0,
      lastCompletedRunSeq: 0,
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

  hasInFlight(blockId: BlockId): boolean {
    const entry = this.entries.get(blockId)
    return entry !== undefined && entry.inFlight.size > 0
  }

  patchLatestSnapshot<T>(
    blockId: BlockId,
    expectedScopeKey: string,
    expectedGeneration: number,
    updater: (prev: T) => T | null
  ): BlockSnapshot<T> | null {
    if (this.disposed) {
      return null
    }
    const entry = this.entries.get(blockId)
    if (!entry || entry.latestSnapshot === null) {
      return null
    }
    const prev = entry.latestSnapshot
    if (
      (prev.status !== 'ready' && prev.status !== 'degraded') ||
      prev.data === null ||
      prev.scopeKey !== expectedScopeKey ||
      prev.generation !== expectedGeneration
    ) {
      return null
    }
    let nextData: T | null = null
    try {
      nextData = updater(prev.data as T)
    } catch {
      return null
    }
    if (nextData === null) {
      return null
    }
    return this.commitSnapshot(entry, {
      ...prev,
      version: entry.version + 1,
      updatedAt: this.now(),
      data: nextData
    }) as BlockSnapshot<T>
  }

  /** Returns cached snapshot if it belongs to the current scope (or is a global block). */
  getSnapshot(blockId: BlockId): BlockSnapshot | null {
    const entry = this.entries.get(blockId)
    if (!entry || entry.latestSnapshot === null) {
      return null
    }
    if (isGlobalBlock(entry.collector)) {
      return entry.latestSnapshot
    }
    const currentScopeKey = this.bus.getScope().scopeKey
    return entry.latestSnapshot.scopeKey === currentScopeKey ? entry.latestSnapshot : null
  }

  /** Returns strictly current-scope (plus global) snapshots so B never displays A's cached data. */
  getAllSnapshots(): Partial<Record<BlockId, BlockSnapshot>> {
    const result: Partial<Record<BlockId, BlockSnapshot>> = {}
    const currentScopeKey = this.bus.getScope().scopeKey
    for (const [blockId, entry] of this.entries) {
      const snap = entry.latestSnapshot
      if (snap === null) {
        continue
      }
      if (isGlobalBlock(entry.collector) || snap.scopeKey === currentScopeKey) {
        result[blockId] = snap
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
      return Promise.resolve(this.getSnapshot(blockId))
    }

    const manual = options.manual === true
    if (!manual && entry.circuitOpen && this.now() < entry.nextAllowedAt) {
      return Promise.resolve(this.getSnapshot(blockId))
    }

    const globalBlock = isGlobalBlock(entry.collector)
    const startScope = this.bus.getScope()
    const startGeneration = startScope.generation
    const flightKey = globalBlock ? GLOBAL_SCOPE_KEY : startScope.scopeKey

    if (!globalBlock) {
      // Abort any obsolete-generation runs across different scopes before launching.
      for (const [key, run] of entry.inFlight) {
        if (run.generation !== startGeneration) {
          run.controller.abort(new Error(`Superseded by generation ${startGeneration}`))
          entry.inFlight.delete(key)
        }
      }
    }

    const existingRun = entry.inFlight.get(flightKey)
    if (existingRun) {
      if (globalBlock || existingRun.generation === startGeneration) {
        return existingRun.promise
      }
      existingRun.controller.abort(new Error(`Superseded by generation ${startGeneration}`))
    }

    const runSeq = ++entry.runSeq
    const controller = new AbortController()
    const timeoutMs = entry.collector.timeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS
    let timedOut = false
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Block "${blockId}" timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const isStillValid = (): boolean => {
      if (this.disposed) {
        return false
      }
      if (globalBlock) {
        return runSeq >= entry.lastCompletedRunSeq
      }
      return this.bus.getScope().generation === startGeneration
    }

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

        if (!isStillValid()) {
          return this.getSnapshot(blockId)
        }

        const commitScopeKey = globalBlock ? GLOBAL_SCOPE_KEY : startScope.scopeKey
        const commitGeneration = globalBlock ? this.bus.getScope().generation : startGeneration

        if (!rawResult || typeof rawResult !== 'object' || !isBlockStatus(rawResult.status)) {
          entry.lastCompletedRunSeq = runSeq
          return this.commitFailure(
            entry,
            commitScopeKey,
            commitGeneration,
            `Block "${blockId}" returned an invalid collect result`
          )
        }

        if (rawResult.status === 'error') {
          entry.lastCompletedRunSeq = runSeq
          return this.commitFailure(
            entry,
            commitScopeKey,
            commitGeneration,
            safeTruncateErrorMessage(rawResult.errorMessage ?? `Block "${blockId}" reported an error`)
          )
        }

        entry.lastCompletedRunSeq = runSeq
        this.resetCircuit(entry)
        return this.commitSnapshot(entry, {
          blockId,
          status: rawResult.status,
          scopeKey: commitScopeKey,
          generation: commitGeneration,
          version: entry.version + 1,
          updatedAt: this.now(),
          data: rawResult.data ?? null,
          ...(rawResult.errorMessage !== undefined
            ? { errorMessage: safeTruncateErrorMessage(rawResult.errorMessage) }
            : {}),
          ...(rawResult.degradedReason !== undefined
            ? { degradedReason: safeTruncateErrorMessage(rawResult.degradedReason) }
            : {}),
          ...(rawResult.truncated !== undefined ? { truncated: rawResult.truncated } : {})
        })
      } catch (err) {
        if (!isStillValid()) {
          return this.getSnapshot(blockId)
        }
        entry.lastCompletedRunSeq = runSeq
        const commitScopeKey = globalBlock ? GLOBAL_SCOPE_KEY : startScope.scopeKey
        const commitGeneration = globalBlock ? this.bus.getScope().generation : startGeneration
        const message = timedOut
          ? `Block "${blockId}" timed out after ${timeoutMs}ms`
          : safeTruncateErrorMessage(err)
        return this.commitFailure(entry, commitScopeKey, commitGeneration, message)
      } finally {
        clearTimeout(timeoutTimer)
        if (entry.inFlight.get(flightKey)?.controller === controller) {
          entry.inFlight.delete(flightKey)
        }
      }
    })()

    const run: InFlightRun = {
      generation: startGeneration,
      runSeq,
      controller,
      promise: runPromise
    }
    entry.inFlight.set(flightKey, run)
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
    try {
      this.unsubScope()
    } catch {
      // Best-effort cleanup.
    }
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
    isTimedOut: () => boolean,
    timeoutMs: number
  ): Promise<BlockCollectResult> {
    return new Promise<BlockCollectResult>((resolve, reject) => {
      let settled = false
      const settleResolve = (val: BlockCollectResult) => {
        if (settled) {
          return
        }
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      }
      const settleReject = (err: unknown) => {
        if (settled) {
          return
        }
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
      const onAbort = () => {
        if (isTimedOut()) {
          settleReject(new Error(`Block "${collector.id}" timed out after ${timeoutMs}ms`))
        } else {
          settleReject(signal.reason ?? new Error(`Block "${collector.id}" aborted`))
        }
      }

      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        const resultPromise = collector.collect({
          scope,
          signal,
          bus: this.bus,
          manual
        })
        Promise.resolve(resultPromise).then(settleResolve, settleReject)
      } catch (syncErr) {
        settleReject(syncErr)
      }
    })
  }

  private commitFailure(
    entry: BlockEntry,
    scopeKey: string,
    generation: number,
    message: string
  ): BlockSnapshot {
    entry.consecutiveFailures += 1
    if (entry.consecutiveFailures >= this.maxFailuresBeforeTrip) {
      entry.circuitOpen = true
      const exponent = entry.consecutiveFailures - this.maxFailuresBeforeTrip
      const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent)
      entry.nextAllowedAt = this.now() + backoff
    }

    return this.commitSnapshot(entry, {
      blockId: entry.collector.id,
      status: 'error',
      scopeKey,
      generation,
      version: entry.version + 1,
      updatedAt: this.now(),
      data: null,
      errorMessage: safeTruncateErrorMessage(message)
    })
  }

  private commitSnapshot(entry: BlockEntry, raw: BlockSnapshot): BlockSnapshot {
    const clean = sanitizeSnapshotForIpc(raw, this.budget)
    entry.version = clean.version
    entry.latestSnapshot = clean
    for (const listener of this.snapshotListeners) {
      try {
        listener(clean)
      } catch {
        // Isolate subscriber failures.
      }
    }
    return clean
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
