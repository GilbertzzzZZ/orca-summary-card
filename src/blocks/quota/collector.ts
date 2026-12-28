/**
 * Block 5 (Quota) collector with non-blocking single-flight caching,
 * stale-cache preservation, idle backoff, and remote-workspace isolation.
 */

import type {
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector,
  SharedReadBus
} from '../../core/block-contract.ts'
import { runOrcaJson } from '../../core/orca-cli.ts'
import {
  CANONICAL_PROVIDER_KEYS,
  getProviderDisplayName,
  parseAccountListRateLimits,
  resolveProviderKey
} from './rate-limits-parser.ts'
import type {
  ParsedQuotaCache,
  QuotaBlockData,
  QuotaProviderQuota,
  QuotaSummaryProviderRow
} from './types.ts'

export const DEFAULT_QUOTA_CACHE_TTL_MS = 105_000
export const DEFAULT_QUOTA_FETCH_TIMEOUT_MS = 10_000
export const DEFAULT_QUOTA_COLLECTOR_TIMEOUT_MS = 12_000
export const DEFAULT_QUOTA_IDLE_POLL_INTERVAL_MS = 5 * 60_000
export const DEFAULT_QUOTA_ERROR_BACKOFF_MS = 15_000
export const DEFAULT_QUOTA_MAX_ERROR_BACKOFF_MS = 120_000

const SCOPE_HONESTY_LOCAL = 'Local active account'
const SCOPE_HONESTY_REMOTE = 'Unavailable for remote account'

export interface WorkspaceAgentEntry {
  readonly agent: string | null
  readonly stateStartedAt: number
}

export interface QuotaCollectorOptions {
  readonly fetchAccountList?: (signal: AbortSignal) => Promise<unknown>
  readonly listWorkspaceAgents?: (workspaceId: string) => Promise<readonly WorkspaceAgentEntry[]>
  readonly onCacheUpdated?: () => void
  readonly cacheTtlMs?: number
  readonly fetchTimeoutMs?: number
  readonly idlePollIntervalMs?: number
  readonly errorBackoffMs?: number
  readonly maxErrorBackoffMs?: number
  readonly now?: () => number
}

interface QuotaCacheEntry {
  readonly parsed: ParsedQuotaCache
  readonly fetchedAt: number
  readonly refreshDueAt: number
}

interface FetchOutcome {
  readonly ok: boolean
  readonly errorMessage?: string
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim()
  }
  return typeof err === 'string' && err.trim().length > 0 ? err.trim() : 'Quota fetch failed'
}

function buildSummaryProviders(
  providers: Record<string, QuotaProviderQuota>
): QuotaSummaryProviderRow[] {
  const orderedKeys = [
    ...CANONICAL_PROVIDER_KEYS.filter((key) => key in providers),
    ...Object.keys(providers).filter(
      (key) => !(CANONICAL_PROVIDER_KEYS as readonly string[]).includes(key)
    )
  ]

  const rows: QuotaSummaryProviderRow[] = []
  for (const key of orderedKeys) {
    const provider = providers[key]
    if (!provider || provider.status !== 'ok') {
      continue
    }
    if (provider.bars.length === 0 && provider.summaryText === null) {
      continue
    }
    let tightestRemainingPercent: number | null = null
    let resetsAt: number | null = null
    for (const bar of provider.bars) {
      if (
        tightestRemainingPercent === null ||
        bar.remainingPercent < tightestRemainingPercent ||
        (bar.remainingPercent === tightestRemainingPercent &&
          bar.resetsAt !== null &&
          (resetsAt === null || bar.resetsAt < resetsAt))
      ) {
        tightestRemainingPercent = bar.remainingPercent
        resetsAt = bar.resetsAt
      }
    }
    rows.push({
      providerKey: provider.providerKey,
      displayName: provider.displayName,
      tightestRemainingPercent,
      resetsAt,
      summaryText: provider.summaryText
    })
  }

  rows.sort((a, b) => {
    if (a.tightestRemainingPercent !== null && b.tightestRemainingPercent !== null) {
      if (a.tightestRemainingPercent !== b.tightestRemainingPercent) {
        return a.tightestRemainingPercent - b.tightestRemainingPercent
      }
      return a.displayName.localeCompare(b.displayName)
    }
    if (a.tightestRemainingPercent !== null) {
      return -1
    }
    if (b.tightestRemainingPercent !== null) {
      return 1
    }
    return a.displayName.localeCompare(b.displayName)
  })

  return rows
}

function makeMissingProviderFallback(providerKey: string, fetchedAt: number): QuotaProviderQuota {
  return {
    providerKey,
    displayName: getProviderDisplayName(providerKey),
    planType: null,
    accountLabel: null,
    status: 'unavailable',
    errorMessage: 'No quota data returned by Orca',
    kind: 'empty',
    bars: [],
    summaryText: null,
    resetCredits: null,
    updatedAt: fetchedAt
  }
}

export function createQuotaCollector(
  options: QuotaCollectorOptions = {}
): BlockCollector<QuotaBlockData> {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS
  const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_QUOTA_FETCH_TIMEOUT_MS
  const idlePollIntervalMs = options.idlePollIntervalMs ?? DEFAULT_QUOTA_IDLE_POLL_INTERVAL_MS
  const errorBackoffMs = options.errorBackoffMs ?? DEFAULT_QUOTA_ERROR_BACKOFF_MS
  const maxErrorBackoffMs = options.maxErrorBackoffMs ?? DEFAULT_QUOTA_MAX_ERROR_BACKOFF_MS
  const now = options.now ?? (() => Date.now())
  const fetchAccountList =
    options.fetchAccountList ??
    ((signal: AbortSignal) =>
      runOrcaJson<unknown>(['account', 'list', '--json'], {
        timeoutMs: fetchTimeoutMs,
        signal
      }))

  const collectorAbort = new AbortController()
  let cache: QuotaCacheEntry | null = null
  let inFlightFetch: Promise<FetchOutcome> | null = null
  let lastError: string | null = null
  let consecutiveFetchErrors = 0
  let nextRetryAllowedAt = 0
  let disposed = false

  const startFetch = (bus: SharedReadBus): Promise<FetchOutcome> => {
    if (inFlightFetch) {
      return inFlightFetch
    }

    const fetchController = new AbortController()
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    const onCollectorAbort = (): void => {
      if (!fetchController.signal.aborted) {
        fetchController.abort(collectorAbort.signal.reason)
      }
    }

    if (collectorAbort.signal.aborted) {
      return Promise.resolve({ ok: false, errorMessage: 'Quota collector disposed' })
    }
    collectorAbort.signal.addEventListener('abort', onCollectorAbort, { once: true })

    if (fetchTimeoutMs > 0 && Number.isFinite(fetchTimeoutMs)) {
      timeoutTimer = setTimeout(() => {
        if (!fetchController.signal.aborted) {
          fetchController.abort(new Error(`Quota fetch timed out after ${fetchTimeoutMs}ms`))
        }
      }, fetchTimeoutMs)
      timeoutTimer.unref?.()
    }

    const run = async (): Promise<FetchOutcome> => {
      const fetchStartedAt = now()
      try {
        const raw = await fetchAccountList(fetchController.signal)
        if (disposed || collectorAbort.signal.aborted) {
          return { ok: false, errorMessage: 'Quota collector disposed' }
        }
        const fetchedAt = now()
        const parsed = parseAccountListRateLimits(raw, fetchedAt)
        cache = {
          parsed,
          fetchedAt,
          refreshDueAt: fetchStartedAt + cacheTtlMs
        }
        lastError = null
        consecutiveFetchErrors = 0
        nextRetryAllowedAt = 0
        bus.setQuotaSummary(parsed.tightestSummary)
        try {
          options.onCacheUpdated?.()
        } catch {
          // Never let notification errors break cache commits.
        }
        return { ok: true }
      } catch (err) {
        const message = formatErrorMessage(err)
        if (!disposed) {
          lastError = message
          consecutiveFetchErrors += 1
          const backoff = Math.min(
            maxErrorBackoffMs,
            errorBackoffMs * 2 ** (consecutiveFetchErrors - 1)
          )
          nextRetryAllowedAt = now() + backoff
          if (cache) {
            bus.setQuotaSummary({
              ...cache.parsed.tightestSummary,
              stale: true
            })
            try {
              options.onCacheUpdated?.()
            } catch {
              // Never let notification errors break error propagation.
            }
          }
        }
        return { ok: false, errorMessage: message }
      } finally {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
        }
        collectorAbort.signal.removeEventListener('abort', onCollectorAbort)
        inFlightFetch = null
      }
    }

    inFlightFetch = run()
    return inFlightFetch
  }

  const resolveFromCache = async (
    ctx: BlockCollectContext,
    entry: QuotaCacheEntry,
    stale: boolean,
    degradedReason: string | null
  ): Promise<BlockCollectResult<QuotaBlockData>> => {
    const withStatus = (data: QuotaBlockData): BlockCollectResult<QuotaBlockData> => {
      if (stale) {
        return {
          status: 'degraded',
          data,
          degradedReason: degradedReason ?? 'Quota cache is stale'
        }
      }
      if (data.state === 'provider' && data.activeProvider?.status === 'error') {
        return {
          status: 'degraded',
          data,
          degradedReason: data.activeProvider.errorMessage ?? 'Provider quota error'
        }
      }
      return {
        status: 'ready',
        data
      }
    }

    if (ctx.scope.agent) {
      const providerKey = resolveProviderKey(ctx.scope.agent)
      if (!providerKey) {
        return withStatus({
          state: 'unsupported',
          scopeHonestyNote: SCOPE_HONESTY_LOCAL,
          stale,
          fetchedAt: entry.fetchedAt,
          activeProvider: null,
          unsupportedAgent: ctx.scope.agent
        })
      }
      const provider =
        entry.parsed.providers[providerKey] ?? makeMissingProviderFallback(providerKey, entry.fetchedAt)
      return withStatus({
        state: 'provider',
        scopeHonestyNote: SCOPE_HONESTY_LOCAL,
        stale,
        fetchedAt: entry.fetchedAt,
        activeProvider: provider
      })
    }

    if (ctx.scope.workspaceId && options.listWorkspaceAgents) {
      try {
        const agents = await options.listWorkspaceAgents(ctx.scope.workspaceId)
        let bestAgent: WorkspaceAgentEntry | null = null
        let bestKey: string | null = null
        for (const item of agents) {
          if (!item.agent) {
            continue
          }
          const key = resolveProviderKey(item.agent)
          if (!key || !(key in entry.parsed.providers)) {
            continue
          }
          if (!bestAgent || item.stateStartedAt > bestAgent.stateStartedAt) {
            bestAgent = item
            bestKey = key
          }
        }
        if (bestKey) {
          const provider = entry.parsed.providers[bestKey] ?? null
          if (provider) {
            return withStatus({
              state: 'provider',
              scopeHonestyNote: SCOPE_HONESTY_LOCAL,
              stale,
              fetchedAt: entry.fetchedAt,
              activeProvider: provider
            })
          }
        }
      } catch {
        // Soft fallback to compact local provider summary.
      }
    }

    return withStatus({
      state: 'summary',
      scopeHonestyNote: SCOPE_HONESTY_LOCAL,
      stale,
      fetchedAt: entry.fetchedAt,
      activeProvider: null,
      summaryProviders: buildSummaryProviders(entry.parsed.providers)
    })
  }

  return {
    id: 'quota',
    pollIntervalMs: cacheTtlMs,
    keepAliveWhenPanelClosed: true,
    idlePollIntervalMs,
    refreshOnScopeChange: true,
    timeoutMs: Math.max(DEFAULT_QUOTA_COLLECTOR_TIMEOUT_MS, fetchTimeoutMs + 2_000),

    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<QuotaBlockData>> {
      const currentTime = now()
      const cacheExpired = cache === null || currentTime >= cache.refreshDueAt
      const canRetryNow = ctx.manual || currentTime >= nextRetryAllowedAt

      // Never expose local active account quota for a remote workspace; return in 0 ms.
      if (ctx.scope.isRemote) {
        if ((ctx.manual || cacheExpired) && canRetryNow) {
          void startFetch(ctx.bus)
        }
        return {
          status: 'degraded',
          data: {
            state: 'remote-unavailable',
            scopeHonestyNote: SCOPE_HONESTY_REMOTE,
            stale: false,
            fetchedAt: cache?.fetchedAt ?? null,
            activeProvider: null
          },
          degradedReason: SCOPE_HONESTY_REMOTE
        }
      }

      if (cache === null || ctx.manual) {
        if (ctx.manual) {
          nextRetryAllowedAt = 0
        } else if (!canRetryNow) {
          return {
            status: 'error',
            data: null,
            errorMessage: lastError ?? 'Failed to load quota'
          }
        }
        const outcome = await startFetch(ctx.bus)
        if (!cache) {
          return {
            status: 'error',
            data: null,
            errorMessage: outcome.errorMessage ?? 'Failed to load quota'
          }
        }
        const stale = !outcome.ok || lastError !== null
        const reason = outcome.ok ? lastError : (outcome.errorMessage ?? lastError ?? 'Quota refresh failed')
        return resolveFromCache(ctx, cache, stale, reason)
      }

      // Non-blocking return from in-memory cache (0 ms on scope switch).
      // Healthy periodic refreshes stay 'ready' without flashing a degraded warning banner;
      // degraded/stale is reserved for actual refresh failures.
      if (cacheExpired && canRetryNow) {
        void startFetch(ctx.bus)
      }
      const stale = lastError !== null
      return resolveFromCache(ctx, cache, stale, lastError)
    },

    dispose(): void {
      disposed = true
      if (!collectorAbort.signal.aborted) {
        collectorAbort.abort(new Error('Quota collector disposed'))
      }
    }
  }
}
