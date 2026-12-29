import type { BlockCollector, BlockId, BlockSnapshot, Unsubscribe } from './block-contract.ts'
import type { ContextBus } from './context-bus.ts'
import type { FaultIsolator } from './fault-isolator.ts'
import {
  PRESENCE_POLL_MS,
  PRESENCE_TTL_MS,
  type PresenceRequest,
  type PresenceResponse
} from './ipc.ts'

export const DEFAULT_IDLE_THRESHOLD_MS = 5 * 60_000

export interface BlockSchedulerOptions {
  readonly now?: () => number
  readonly presenceTtlMs?: number
  readonly defaultPollMs?: number
  readonly idleThresholdMs?: number
}

interface LeaseRecord {
  readonly clientId: string
  readonly leaseGeneration: number
  ttlTimer: ReturnType<typeof setTimeout>
  finishPending?: () => void
}

interface PendingPresence {
  readonly resolve: (res: PresenceResponse) => void
  readonly clientId: string
  readonly leaseGeneration: number
  readonly pollTimer: ReturnType<typeof setTimeout>
  readonly cleanup: () => void
}

/**
 * Coordinates block polling, ui.presence lease-based panel sleep, and
 * idle backoff for keep-alive blocks when no panel is open.
 */
export class BlockScheduler {
  private readonly bus: ContextBus
  private readonly isolator: FaultIsolator
  private readonly now: () => number
  private readonly presenceTtlMs: number
  private readonly defaultPollMs: number
  private readonly idleThresholdMs: number
  private readonly leases = new Map<string, LeaseRecord>()
  private readonly pendingPresences = new Set<PendingPresence>()
  private readonly blockTimers = new Map<BlockId, ReturnType<typeof setTimeout>>()
  private readonly blockIntervals = new Map<BlockId, number>()
  private readonly unsubscribes: Unsubscribe[] = []
  private idleCheckTimer: ReturnType<typeof setTimeout> | null = null
  private lastActivityAt: number
  private disposed = false

  constructor(
    bus: ContextBus,
    isolator: FaultIsolator,
    options: BlockSchedulerOptions = {}
  ) {
    this.bus = bus
    this.isolator = isolator
    this.now = options.now ?? (() => Date.now())
    this.presenceTtlMs = options.presenceTtlMs ?? PRESENCE_TTL_MS
    this.defaultPollMs = options.defaultPollMs ?? PRESENCE_POLL_MS
    this.idleThresholdMs = options.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS
    this.lastActivityAt = this.now()

    this.unsubscribes.push(
      this.bus.onScopeChange(() => {
        if (this.disposed) {
          return
        }
        this.recordActivity()
        if (!this.isPanelActive()) {
          return
        }
        for (const collector of this.isolator.getCollectors()) {
          if (this.blockIntervals.get(collector.id) !== this.resolvePollInterval(collector)) {
            this.syncBlockTimer(collector)
          }
          if (collector.refreshOnScopeChange !== false) {
            void this.isolator.collect(collector.id)
          }
        }
      })
    )
  }

  register<T>(collector: BlockCollector<T>): void {
    this.isolator.register(collector)
    if (!this.disposed) {
      this.syncBlockTimer(collector)
      this.syncIdleCheckTimer()
    }
  }

  start(): void {
    if (this.disposed) {
      return
    }
    const active = this.isPanelActive()
    for (const collector of this.isolator.getCollectors()) {
      if (active || collector.keepAliveWhenPanelClosed === true) {
        void this.isolator.collect(collector.id)
      }
      this.syncBlockTimer(collector)
    }
    this.syncIdleCheckTimer()
  }

  isPanelActive(): boolean {
    return this.leases.size > 0
  }

  getActivePanelCount(): number {
    return this.leases.size
  }

  getBlockPollInterval(blockId: BlockId): number | null {
    const collector = this.isolator.getCollector(blockId)
    return collector ? this.resolvePollInterval(collector) : null
  }

  recordActivity(): void {
    if (this.disposed) {
      return
    }
    this.lastActivityAt = this.now()
    if (!this.isPanelActive()) {
      for (const collector of this.isolator.getCollectors()) {
        if (collector.keepAliveWhenPanelClosed !== true) {
          continue
        }
        const prevInterval = this.blockIntervals.get(collector.id)
        const nextInterval = this.resolvePollInterval(collector)
        if (prevInterval === nextInterval) {
          continue
        }
        const steppedIntoIdle =
          nextInterval !== null &&
          collector.idlePollIntervalMs !== undefined &&
          nextInterval === collector.idlePollIntervalMs &&
          (prevInterval === undefined || nextInterval > prevInterval)
        if (steppedIntoIdle) {
          this.stepKeepAliveIntoIdle(collector, nextInterval)
        } else {
          this.syncBlockTimer(collector)
        }
      }
      this.syncIdleCheckTimer()
    }
  }

  handlePresence(
    req: PresenceRequest,
    callerId: string,
    signal: AbortSignal
  ): Promise<PresenceResponse> {
    const key = callerId.trim() || req.clientId

    if (this.disposed || signal.aborted) {
      return Promise.resolve({
        ok: true,
        runtimeId: this.bus.runtimeId,
        clientId: req.clientId,
        leaseGeneration: req.leaseGeneration,
        activePanels: this.leases.size
      })
    }

    const existing = this.leases.get(key)
    if (existing && req.leaseGeneration < existing.leaseGeneration) {
      // Ignore delayed request from an older generation so it cannot regress the lease.
      return Promise.resolve({
        ok: true,
        runtimeId: this.bus.runtimeId,
        clientId: req.clientId,
        leaseGeneration: req.leaseGeneration,
        activePanels: this.leases.size
      })
    }

    const wasEmpty = this.leases.size === 0
    if (existing) {
      clearTimeout(existing.ttlTimer)
      existing.finishPending?.()
    }

    const lease: LeaseRecord = {
      clientId: req.clientId,
      leaseGeneration: req.leaseGeneration,
      ttlTimer: undefined as unknown as ReturnType<typeof setTimeout>
    }
    lease.ttlTimer = setTimeout(() => {
      if (this.leases.get(key) === lease) {
        this.removeLease(key)
      }
    }, this.presenceTtlMs)
    this.leases.set(key, lease)

    if (wasEmpty) {
      this.onPanelWake()
    }

    const maxPollMs = Math.max(1, Math.min(20_000, Math.floor(this.presenceTtlMs * 0.8)))
    const requestedPollMs = req.pollMs !== undefined ? Math.floor(req.pollMs) : this.defaultPollMs
    const pollMs = Math.max(1, Math.min(maxPollMs, requestedPollMs))

    return new Promise<PresenceResponse>((resolve) => {
      let settled = false

      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(pending.pollTimer)
        signal.removeEventListener('abort', onAbort)
        this.pendingPresences.delete(pending)
        resolve({
          ok: true,
          runtimeId: this.bus.runtimeId,
          clientId: req.clientId,
          leaseGeneration: req.leaseGeneration,
          activePanels: this.leases.size
        })
      }

      lease.finishPending = finish

      const onAbort = () => {
        if (this.leases.get(key) === lease) {
          this.removeLease(key)
        }
        finish()
      }

      const pending: PendingPresence = {
        resolve,
        clientId: req.clientId,
        leaseGeneration: req.leaseGeneration,
        pollTimer: setTimeout(finish, pollMs),
        cleanup: () => {
          clearTimeout(pending.pollTimer)
          signal.removeEventListener('abort', onAbort)
        }
      }

      this.pendingPresences.add(pending)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true

    for (const timer of this.blockTimers.values()) {
      clearTimeout(timer)
    }
    this.blockTimers.clear()
    this.blockIntervals.clear()

    if (this.idleCheckTimer !== null) {
      clearTimeout(this.idleCheckTimer)
      this.idleCheckTimer = null
    }

    for (const lease of this.leases.values()) {
      clearTimeout(lease.ttlTimer)
    }
    this.leases.clear()

    for (const pending of this.pendingPresences) {
      pending.cleanup()
      pending.resolve({
        ok: true,
        runtimeId: this.bus.runtimeId,
        clientId: pending.clientId,
        leaseGeneration: pending.leaseGeneration,
        activePanels: 0
      })
    }
    this.pendingPresences.clear()

    while (this.unsubscribes.length > 0) {
      const unsub = this.unsubscribes.pop()
      try {
        unsub?.()
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  private removeLease(key: string): void {
    const existing = this.leases.get(key)
    if (!existing) {
      return
    }
    clearTimeout(existing.ttlTimer)
    this.leases.delete(key)
    if (this.leases.size === 0) {
      this.onPanelSleep()
    }
  }

  private getLastSampledAt(existing: BlockSnapshot): number {
    if (typeof existing.data === 'object' && existing.data !== null) {
      const sampledAt = (existing.data as { sampledAt?: unknown }).sampledAt
      if (typeof sampledAt === 'number' && Number.isFinite(sampledAt)) {
        return sampledAt
      }
    }
    return existing.updatedAt
  }

  private onPanelWake(): void {
    const now = this.now()
    this.lastActivityAt = now
    if (this.idleCheckTimer !== null) {
      clearTimeout(this.idleCheckTimer)
      this.idleCheckTimer = null
    }
    const scope = this.bus.getScope()
    const isRemoteScope = scope.isRemote || !scope.hostConfirmedLocal
    for (const collector of this.isolator.getCollectors()) {
      if (collector.keepAliveWhenPanelClosed === true) {
        const existing = this.isolator.getSnapshot(collector.id)
        const interval = this.resolvePollInterval(collector)
        const existingIsRemotePlaceholder =
          existing !== null &&
          typeof existing.data === 'object' &&
          existing.data !== null &&
          (existing.data as { isRemoteHost?: unknown }).isRemoteHost === true
        const elapsed =
          existing !== null ? now - this.getLastSampledAt(existing) : Number.POSITIVE_INFINITY
        const isFresh =
          !isRemoteScope &&
          !existingIsRemotePlaceholder &&
          existing !== null &&
          existing.status !== 'error' &&
          existing.status !== 'degraded' &&
          interval !== null &&
          interval > 0 &&
          elapsed < interval
        if (isFresh) {
          // Preserve the remaining cadence instead of resetting to a full pollIntervalMs.
          this.syncBlockTimer(collector, Math.max(1, interval - Math.max(0, elapsed)))
          continue
        }
        this.syncBlockTimer(collector)
        const hadInFlightBeforeWake = this.isolator.hasInFlight(collector.id)
        const wakePromise = this.isolator.collect(collector.id)
        if (hadInFlightBeforeWake && (isRemoteScope || existingIsRemotePlaceholder)) {
          // If a closed-panel local-only background sample was in flight right as the panel
          // opened on a remote scope, run one immediate post-settlement fetch so the panel
          // does not stay on a placeholder until the next poll tick.
          void wakePromise.finally(() => {
            if (!this.disposed && this.isPanelActive()) {
              void this.isolator.collect(collector.id)
            }
          })
        }
        void wakePromise.then((snap) => {
          if (this.disposed || !this.isPanelActive() || !snap || !interval || interval <= 0) {
            return
          }
          if (snap.status === 'error' || snap.status === 'degraded') {
            return
          }
          const settledAt = this.now()
          const snapSampledAt = this.getLastSampledAt(snap)
          const remaining = interval - Math.max(0, settledAt - snapSampledAt)
          if (remaining > 0 && remaining < interval) {
            this.syncBlockTimer(collector, Math.max(1, remaining))
          }
        })
        continue
      } else {
        void this.isolator.collect(collector.id)
      }
      this.syncBlockTimer(collector)
    }
  }

  private stepKeepAliveIntoIdle(collector: BlockCollector, nextInterval: number): void {
    // Update blockIntervals and reschedule timer BEFORE collecting so collectors reading
    // getBlockPollInterval() immediately observe the new idle cadence.
    this.syncBlockTimer(collector)
    const hadInFlight = this.isolator.hasInFlight(collector.id)
    const pending = this.isolator.collect(collector.id)
    if (hadInFlight) {
      void pending.finally(() => {
        if (
          !this.disposed &&
          !this.isPanelActive() &&
          this.resolvePollInterval(collector) === nextInterval
        ) {
          void this.isolator.collect(collector.id)
        }
      })
    }
  }

  private onPanelSleep(): void {
    const now = this.now()
    for (const collector of this.isolator.getCollectors()) {
      if (collector.keepAliveWhenPanelClosed === true) {
        const prevInterval = this.blockIntervals.get(collector.id)
        const intervalMs = this.resolvePollInterval(collector)
        const steppedIntoIdle =
          intervalMs !== null &&
          collector.idlePollIntervalMs !== undefined &&
          intervalMs === collector.idlePollIntervalMs &&
          (prevInterval === undefined || intervalMs > prevInterval)
        if (steppedIntoIdle) {
          this.stepKeepAliveIntoIdle(collector, intervalMs)
          continue
        }
        const existing = this.isolator.getSnapshot(collector.id)
        if (intervalMs !== null && existing !== null) {
          const elapsed = Math.max(0, now - this.getLastSampledAt(existing))
          this.syncBlockTimer(collector, Math.max(1, intervalMs - elapsed))
          continue
        }
      }
      this.syncBlockTimer(collector)
    }
    this.syncIdleCheckTimer()
  }

  private resolvePollInterval(collector: BlockCollector): number | null {
    const activeInterval = collector.pollIntervalMs
    if (activeInterval === undefined || activeInterval <= 0) {
      return null
    }
    if (this.isPanelActive()) {
      const scope = this.bus.getScope()
      const remoteInterval = collector.remotePollIntervalMs
      if (
        (scope.isRemote || !scope.hostConfirmedLocal) &&
        remoteInterval !== undefined &&
        remoteInterval > 0
      ) {
        return remoteInterval
      }
      return activeInterval
    }
    if (collector.keepAliveWhenPanelClosed !== true) {
      return null
    }
    const idleInterval = collector.idlePollIntervalMs
    if (idleInterval !== undefined && idleInterval > 0) {
      if (this.now() - this.lastActivityAt >= this.idleThresholdMs) {
        return idleInterval
      }
    }
    const closedInterval = collector.closedPollIntervalMs
    if (closedInterval !== undefined && closedInterval > 0) {
      return closedInterval
    }
    return activeInterval
  }

  private syncBlockTimer(collector: BlockCollector, overrideDelayMs?: number): void {
    const existing = this.blockTimers.get(collector.id)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.blockTimers.delete(collector.id)
      this.blockIntervals.delete(collector.id)
    }
    if (this.disposed) {
      return
    }
    const intervalMs = this.resolvePollInterval(collector)
    if (intervalMs === null) {
      return
    }
    const delayMs = overrideDelayMs !== undefined ? Math.max(1, Math.floor(overrideDelayMs)) : intervalMs
    const timer = setTimeout(() => {
      this.blockTimers.delete(collector.id)
      this.blockIntervals.delete(collector.id)
      if (this.disposed) {
        return
      }
      void this.isolator.collect(collector.id)
      this.syncBlockTimer(collector)
    }, delayMs)
    this.blockTimers.set(collector.id, timer)
    this.blockIntervals.set(collector.id, intervalMs)
  }

  private syncIdleCheckTimer(): void {
    if (this.idleCheckTimer !== null) {
      clearTimeout(this.idleCheckTimer)
      this.idleCheckTimer = null
    }
    if (this.disposed || this.isPanelActive()) {
      return
    }
    const hasIdleCapableKeepAlive = this.isolator
      .getCollectors()
      .some(
        (c) =>
          c.keepAliveWhenPanelClosed === true &&
          c.pollIntervalMs !== undefined &&
          c.pollIntervalMs > 0 &&
          c.idlePollIntervalMs !== undefined &&
          c.idlePollIntervalMs > 0
      )
    if (!hasIdleCapableKeepAlive) {
      return
    }
    const remaining = this.idleThresholdMs - (this.now() - this.lastActivityAt)
    if (remaining <= 0) {
      return
    }
    this.idleCheckTimer = setTimeout(() => {
      this.idleCheckTimer = null
      if (this.disposed || this.isPanelActive()) {
        return
      }
      for (const collector of this.isolator.getCollectors()) {
        if (collector.keepAliveWhenPanelClosed !== true) {
          continue
        }
        const prevInterval = this.blockIntervals.get(collector.id)
        const nextInterval = this.resolvePollInterval(collector)
        if (prevInterval === nextInterval) {
          continue
        }
        const steppedIntoIdle =
          nextInterval !== null &&
          collector.idlePollIntervalMs !== undefined &&
          nextInterval === collector.idlePollIntervalMs &&
          (prevInterval === undefined || nextInterval > prevInterval)
        if (steppedIntoIdle) {
          this.stepKeepAliveIntoIdle(collector, nextInterval)
        } else {
          this.syncBlockTimer(collector)
        }
      }
    }, remaining)
  }
}
