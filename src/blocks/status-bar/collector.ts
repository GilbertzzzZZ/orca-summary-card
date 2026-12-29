import type {
  BlockCollector,
  BlockCollectResult,
  QuotaSummarySnapshot,
  SharedReadBus,
  Unsubscribe
} from '../../core/block-contract.ts'
import type {
  StatusBarBlockData,
  StatusBarPayload,
  StatusBarTone,
  WaitingWorkspaceEntry
} from './types.ts'

export const STATUS_BAR_ITEM_ID = 'summary-card-status'
export const MAX_STATUS_TEXT_CHARS = 64
export const MAX_STATUS_TOOLTIP_CHARS = 256

const AGENT_LIST_CAP = 50
export const DEFAULT_DEBOUNCE_MS = 100
const STATUS_BAR_TIMEOUT_MS = 3_000
const MAX_TOOLTIP_WORKSPACES = 3

export interface StatusBarWorkspaceEntry {
  readonly id: string
  readonly name: string
  readonly status?: { readonly state?: string }
}

export interface StatusBarWorkspaceListResult {
  readonly workspaces: readonly StatusBarWorkspaceEntry[]
  readonly truncated: boolean
  readonly statusTruncated?: boolean
}

export interface StatusBarAgentEntry {
  readonly state: string
}

export interface StatusBarAgentStatusChangedEvent {
  readonly workspaceId?: string | null
  readonly workspaceListId?: string
  readonly state?: string
}

export interface StatusBarWorkspaceRemovedEvent {
  readonly workspaceId?: string
  readonly workspaceListId?: string
}

export interface StatusBarHostAdapter {
  listWorkspacesWithStatus(): Promise<StatusBarWorkspaceListResult>
  listAgents(workspaceId: string): Promise<readonly StatusBarAgentEntry[]>
  updateStatusBar(payload: StatusBarPayload): Promise<void>
  onAgentStatusChanged(listener: (event: StatusBarAgentStatusChangedEvent) => void): Unsubscribe
  onWorkspaceRemoved(listener: (event: StatusBarWorkspaceRemovedEvent) => void): Unsubscribe
}

export interface StatusBarControllerOptions {
  readonly bus: SharedReadBus
  readonly host: StatusBarHostAdapter
  readonly debounceMs?: number
  readonly itemId?: string
  readonly now?: () => number
}

export interface StatusBarController {
  readonly collector: BlockCollector<StatusBarBlockData>
  attachListeners(): void
  start(): Promise<void>
  dispose(): void
  getLastPayload(): StatusBarPayload | null
}

function isWaitingAgentState(state: string): boolean {
  return state === 'waiting' || state === 'blocked'
}

function truncateChars(value: string, maxChars: number): string {
  if (maxChars <= 0) {
    return ''
  }
  if (value.length <= maxChars) {
    return value
  }
  if (maxChars === 1) {
    return value.slice(0, 1)
  }
  let end = maxChars - 1
  const lastCode = value.charCodeAt(end - 1)
  // Avoid leaving an unpaired UTF-16 high surrogate before the ellipsis.
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return `${value.slice(0, end)}…`
}

function resolveEventWorkspaceId(event: StatusBarAgentStatusChangedEvent): string | null {
  if (typeof event.workspaceListId === 'string' && event.workspaceListId.length > 0) {
    return event.workspaceListId
  }
  if (typeof event.workspaceId === 'string' && event.workspaceId.length > 0) {
    return event.workspaceId
  }
  return null
}

function formatResetCountdown(resetsAt: number | null, nowMs: number): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) {
    return null
  }
  const diffMs = resetsAt - nowMs
  if (diffMs <= 0) {
    return null
  }
  const totalMinutes = Math.ceil(diffMs / 60_000)
  if (totalMinutes < 60) {
    return `resets in ${totalMinutes}m`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) {
    return minutes > 0 ? `resets in ${hours}h ${minutes}m` : `resets in ${hours}h`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `resets in ${days}d ${remHours}h` : `resets in ${days}d`
}

function hasUsableQuota(
  summary: QuotaSummarySnapshot | null
): summary is QuotaSummarySnapshot & { readonly remainingPercent: number } {
  return (
    summary !== null &&
    summary.available &&
    typeof summary.remainingPercent === 'number' &&
    Number.isFinite(summary.remainingPercent)
  )
}

function computeTone(quotaPercent: number | null, waitingCount: number): StatusBarTone {
  if (quotaPercent !== null && quotaPercent <= 10) {
    return 'danger'
  }
  if ((quotaPercent !== null && quotaPercent <= 20) || waitingCount > 0) {
    return 'warning'
  }
  return 'neutral'
}

function payloadsEqual(a: StatusBarPayload | null, b: StatusBarPayload): boolean {
  if (!a) {
    return false
  }
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.tooltip === b.tooltip &&
    a.tone === b.tone &&
    a.visible === b.visible
  )
}

function normalizePercent(raw: number): number {
  return Math.max(0, Math.min(100, Math.round(raw)))
}

function sortWaitingWorkspaces(
  entries: Iterable<WaitingWorkspaceEntry>
): readonly WaitingWorkspaceEntry[] {
  return Array.from(entries).sort((a, b) => {
    if (b.count !== a.count) {
      return b.count - a.count
    }
    return a.workspaceId.localeCompare(b.workspaceId)
  })
}

export function createStatusBarController(
  options: StatusBarControllerOptions
): StatusBarController {
  const { bus, host } = options
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const itemId = options.itemId ?? STATUS_BAR_ITEM_ID
  const now = options.now ?? (() => Date.now())

  const waitingByWorkspace = new Map<string, WaitingWorkspaceEntry>()
  const workspaceNames = new Map<string, string>()
  const workspaceRevisions = new Map<string, number>()
  const workspaceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const failedWorkspaces = new Set<string>()
  const unsubscribes: Unsubscribe[] = []

  let missingWsTimer: ReturnType<typeof setTimeout> | null = null
  let listTruncated = false
  let statusTruncated = false
  let missingWorkspaceIdEvent = false
  let missingWorkspaceIdSeq = 0
  let baselineFailed = false
  let baselineInitialized = false
  let inFlightBaseline: Promise<void> | null = null
  let baselineSeq = 0

  let hostUpdateDisabled = false
  let lastPayload: StatusBarPayload | null = null
  let inFlightPayload: StatusBarPayload | null = null
  let pendingPayload: StatusBarPayload | null = null
  let publishDrainPromise: Promise<void> | null = null
  let disposed = false

  const bumpWorkspaceRevision = (workspaceId: string): number => {
    const next = (workspaceRevisions.get(workspaceId) ?? 0) + 1
    workspaceRevisions.set(workspaceId, next)
    return next
  }

  const resolveWorkspaceName = (workspaceId: string): string => {
    const known = workspaceNames.get(workspaceId)
    if (known) {
      return known
    }
    const scope = bus.getScope()
    if (scope.workspaceId === workspaceId && scope.workspaceName) {
      return scope.workspaceName
    }
    return workspaceId
  }

  const getUncertaintyReasons = (
    waitingWorkspaces: readonly WaitingWorkspaceEntry[]
  ): readonly string[] => {
    const reasons: string[] = []
    if (listTruncated) {
      reasons.push('workspace list truncated')
    }
    if (statusTruncated) {
      reasons.push('workspace status truncated')
    }
    if (waitingWorkspaces.some((entry) => entry.truncated)) {
      reasons.push('agent list capped at 50')
    }
    if (missingWorkspaceIdEvent) {
      reasons.push('event missing workspaceId')
    }
    if (failedWorkspaces.size > 0 || baselineFailed) {
      reasons.push('status read incomplete')
    }
    if (!baselineInitialized) {
      reasons.push('baseline sync pending')
    }
    return reasons
  }

  const buildData = (): StatusBarBlockData => {
    const waitingWorkspaces = sortWaitingWorkspaces(waitingByWorkspace.values())
    let waitingCount = 0
    for (const entry of waitingWorkspaces) {
      waitingCount += entry.count
    }

    const uncertaintyReasons = getUncertaintyReasons(waitingWorkspaces)
    const waitingCountUncertain = uncertaintyReasons.length > 0
    const countStr = `${waitingCount}${waitingCountUncertain ? '+' : ''}`

    const quotaSummary = bus.getQuotaSummary()
    const quotaUsable = hasUsableQuota(quotaSummary)
    const quotaPercent = quotaUsable ? quotaSummary.remainingPercent : null
    const quotaProvider = quotaUsable ? quotaSummary.provider : null
    const quotaStale = quotaUsable ? quotaSummary.stale : false

    const rawText = quotaUsable
      ? `Quota ${quotaStale ? '~' : ''}${normalizePercent(quotaPercent!)}% · Waiting ${countStr}`
      : `Waiting ${countStr}`
    const text = truncateChars(rawText, MAX_STATUS_TEXT_CHARS)

    const tooltipParts: string[] = []
    if (quotaUsable) {
      const providerLabel = quotaSummary.provider ?? 'Quota'
      const windowLabel = quotaSummary.windowLabel ? ` (${quotaSummary.windowLabel})` : ''
      const pctLabel = `${quotaStale ? '~' : ''}${normalizePercent(quotaPercent!)}%`
      const staleLabel = quotaStale ? ' (stale)' : ''
      const resetLabel = formatResetCountdown(quotaSummary.resetsAt, now())
      const resetSuffix = resetLabel ? `, ${resetLabel}` : ''
      tooltipParts.push(`Quota: ${providerLabel}${windowLabel} ${pctLabel}${staleLabel}${resetSuffix}`)
    }

    if (waitingWorkspaces.length > 0) {
      const shown = waitingWorkspaces.slice(0, MAX_TOOLTIP_WORKSPACES)
      const names = shown.map((entry) => `${entry.name} (${entry.count}${entry.truncated ? '+' : ''})`)
      const extra = waitingWorkspaces.length - shown.length
      const suffix = extra > 0 ? `, +${extra} more` : ''
      tooltipParts.push(`Waiting ${countStr}: ${names.join(', ')}${suffix}`)
    } else {
      tooltipParts.push(`Waiting ${countStr}`)
    }

    if (uncertaintyReasons.length > 0) {
      tooltipParts.push(`Uncertain: ${uncertaintyReasons.join('; ')}`)
    }

    const tooltip = truncateChars(tooltipParts.join('\n'), MAX_STATUS_TOOLTIP_CHARS)
    const tone = computeTone(quotaPercent, waitingCount)

    return {
      text,
      tooltip,
      tone,
      waitingCount,
      waitingCountUncertain,
      waitingWorkspaces,
      quotaPercent,
      quotaProvider,
      quotaStale,
      hostUpdateDisabled
    }
  }

  const drainPublishQueue = async (): Promise<void> => {
    try {
      while (!disposed && !hostUpdateDisabled && pendingPayload !== null) {
        const next = pendingPayload
        pendingPayload = null
        if (payloadsEqual(lastPayload, next)) {
          continue
        }
        inFlightPayload = next
        try {
          await host.updateStatusBar(next)
          if (!disposed) {
            lastPayload = next
          }
        } catch {
          hostUpdateDisabled = true
          pendingPayload = null
        } finally {
          inFlightPayload = null
        }
      }
    } finally {
      // Clear synchronously inside finally before returning so no concurrent publish()
      // can ever await an already-exiting drain promise and drop pendingPayload.
      publishDrainPromise = null
    }
  }

  const publish = async (data: StatusBarBlockData = buildData()): Promise<void> => {
    if (disposed || hostUpdateDisabled) {
      return
    }
    const payload: StatusBarPayload = {
      id: itemId,
      text: data.text,
      tooltip: data.tooltip,
      tone: data.tone,
      visible: true
    }
    const effectiveTarget = pendingPayload ?? inFlightPayload ?? lastPayload
    if (payloadsEqual(effectiveTarget, payload)) {
      if (publishDrainPromise) {
        await publishDrainPromise
      }
      return
    }
    pendingPayload = payload
    if (!publishDrainPromise) {
      publishDrainPromise = drainPublishQueue()
    }
    await publishDrainPromise
  }

  const applyWorkspaceAgents = (
    workspaceId: string,
    agents: readonly StatusBarAgentEntry[]
  ): void => {
    let count = 0
    for (const agent of agents) {
      if (isWaitingAgentState(agent.state)) {
        count += 1
      }
    }
    const truncated = agents.length >= AGENT_LIST_CAP
    failedWorkspaces.delete(workspaceId)
    if (count > 0 || truncated) {
      waitingByWorkspace.set(workspaceId, {
        workspaceId,
        name: resolveWorkspaceName(workspaceId),
        count,
        truncated
      })
    } else {
      waitingByWorkspace.delete(workspaceId)
    }
  }

  const refreshWorkspace = async (workspaceId: string): Promise<void> => {
    if (disposed) {
      return
    }
    const rev = bumpWorkspaceRevision(workspaceId)
    try {
      const agents = await host.listAgents(workspaceId)
      if (disposed || workspaceRevisions.get(workspaceId) !== rev) {
        return
      }
      applyWorkspaceAgents(workspaceId, agents)
    } catch {
      if (disposed || workspaceRevisions.get(workspaceId) !== rev) {
        return
      }
      failedWorkspaces.add(workspaceId)
    }
    await publish()
  }

  const scheduleWorkspaceRefresh = (workspaceId: string): void => {
    const existing = workspaceTimers.get(workspaceId)
    if (existing !== undefined) {
      clearTimeout(existing)
    }
    const timer = setTimeout(() => {
      workspaceTimers.delete(workspaceId)
      void refreshWorkspace(workspaceId)
    }, debounceMs)
    workspaceTimers.set(workspaceId, timer)
  }

  const runBaselineSync = async (): Promise<void> => {
    if (disposed) {
      return
    }
    const mySeq = ++baselineSeq
    const missingSeqAtStart = missingWorkspaceIdSeq
    const preRevisions = new Map<string, number>(workspaceRevisions)
    const getPreRev = (id: string) => preRevisions.get(id) ?? 0

    let result: StatusBarWorkspaceListResult
    try {
      result = await host.listWorkspacesWithStatus()
    } catch {
      if (disposed || mySeq !== baselineSeq) {
        return
      }
      baselineFailed = true
      await publish()
      return
    }

    if (disposed || mySeq !== baselineSeq) {
      return
    }

    baselineFailed = false
    baselineInitialized = true
    listTruncated = Boolean(result.truncated)
    statusTruncated = Boolean(result.statusTruncated)

    const permissionIds = new Set<string>()
    for (const ws of result.workspaces) {
      if (ws.id) {
        workspaceNames.set(ws.id, ws.name || ws.id)
      }
      if (ws.status?.state === 'permission') {
        permissionIds.add(ws.id)
      }
    }

    // Drop previously waiting workspaces that are no longer in permission state
    // when the workspace status list is complete and no concurrent event touched them.
    if (!listTruncated && !statusTruncated) {
      for (const existingId of Array.from(waitingByWorkspace.keys())) {
        if (!permissionIds.has(existingId) && (workspaceRevisions.get(existingId) ?? 0) === getPreRev(existingId)) {
          waitingByWorkspace.delete(existingId)
          failedWorkspaces.delete(existingId)
        }
      }
    }

    const targets = Array.from(permissionIds)
    await Promise.all(
      targets.map(async (workspaceId) => {
        const preRev = getPreRev(workspaceId)
        if ((workspaceRevisions.get(workspaceId) ?? 0) !== preRev) {
          return
        }
        try {
          const agents = await host.listAgents(workspaceId)
          if (disposed || mySeq !== baselineSeq || (workspaceRevisions.get(workspaceId) ?? 0) !== preRev) {
            return
          }
          applyWorkspaceAgents(workspaceId, agents)
        } catch {
          if (disposed || mySeq !== baselineSeq || (workspaceRevisions.get(workspaceId) ?? 0) !== preRev) {
            return
          }
          failedWorkspaces.add(workspaceId)
        }
      })
    )

    if (disposed || mySeq !== baselineSeq) {
      return
    }
    // Clear sticky missing-workspaceId uncertainty once a complete non-truncated baseline succeeds
    // without any new missing-ID events arriving during the sync.
    if (!listTruncated && !statusTruncated && missingWorkspaceIdSeq === missingSeqAtStart) {
      missingWorkspaceIdEvent = false
    }
    await publish()
  }

  const syncBaseline = (): Promise<void> => {
    if (inFlightBaseline) {
      return inFlightBaseline
    }
    const task = runBaselineSync().finally(() => {
      if (inFlightBaseline === task) {
        inFlightBaseline = null
      }
    })
    inFlightBaseline = task
    return task
  }

  const scheduleMissingWorkspaceResync = (): void => {
    if (missingWsTimer !== null) {
      clearTimeout(missingWsTimer)
    }
    missingWsTimer = setTimeout(() => {
      missingWsTimer = null
      if (disposed) {
        return
      }
      const focusedWsId = bus.getScope().workspaceId
      if (focusedWsId) {
        void refreshWorkspace(focusedWsId)
      } else {
        void syncBaseline()
      }
    }, debounceMs)
  }

  const cleanupSubscriptions = (): void => {
    while (unsubscribes.length > 0) {
      try {
        unsubscribes.pop()?.()
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  const clearTimers = (): void => {
    for (const timer of workspaceTimers.values()) {
      clearTimeout(timer)
    }
    workspaceTimers.clear()
    if (missingWsTimer !== null) {
      clearTimeout(missingWsTimer)
      missingWsTimer = null
    }
  }

  const toCollectResult = (data: StatusBarBlockData): BlockCollectResult<StatusBarBlockData> => {
    const quotaSummary = bus.getQuotaSummary()
    const reasons: string[] = [...getUncertaintyReasons(data.waitingWorkspaces)]
    if (data.hostUpdateDisabled) {
      reasons.push('status bar updates disabled')
    }
    if (quotaSummary !== null && !quotaSummary.available) {
      reasons.push('quota unavailable')
    } else if (data.quotaStale) {
      reasons.push('quota stale')
    }
    const degraded =
      data.waitingCountUncertain ||
      data.hostUpdateDisabled ||
      (quotaSummary !== null && !quotaSummary.available) ||
      data.quotaStale
    return {
      status: degraded ? 'degraded' : 'ready',
      data: {
        ...data,
        hostUpdateDisabled
      },
      ...(reasons.length > 0 ? { degradedReason: reasons.join('; ') } : {}),
      ...(data.waitingCountUncertain ? { truncated: true } : {})
    }
  }

  const attachListeners = (): void => {
    cleanupSubscriptions()
    clearTimers()
    disposed = false

    unsubscribes.push(
      bus.onQuotaSummaryChange(() => {
        if (!disposed) {
          void publish()
        }
      })
    )

    unsubscribes.push(
      host.onAgentStatusChanged((event) => {
        if (disposed) {
          return
        }
        const wsId = resolveEventWorkspaceId(event)
        if (wsId) {
          scheduleWorkspaceRefresh(wsId)
        } else {
          missingWorkspaceIdEvent = true
          missingWorkspaceIdSeq += 1
          scheduleMissingWorkspaceResync()
        }
      })
    )

    unsubscribes.push(
      host.onWorkspaceRemoved((event) => {
        if (disposed) {
          return
        }
        const removedIds = [event.workspaceId, event.workspaceListId].filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
        if (removedIds.length === 0) {
          return
        }
        for (const id of removedIds) {
          const timer = workspaceTimers.get(id)
          if (timer !== undefined) {
            clearTimeout(timer)
            workspaceTimers.delete(id)
          }
          bumpWorkspaceRevision(id)
          waitingByWorkspace.delete(id)
          workspaceNames.delete(id)
          failedWorkspaces.delete(id)
        }
        void publish()
      })
    )
  }

  const start = async (): Promise<void> => {
    missingWorkspaceIdEvent = false
    attachListeners()
    await syncBaseline()
  }

  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    baselineSeq += 1
    pendingPayload = null
    clearTimers()
    cleanupSubscriptions()
  }

  const collector: BlockCollector<StatusBarBlockData> = {
    id: 'status-bar',
    keepAliveWhenPanelClosed: true,
    refreshOnScopeChange: false,
    timeoutMs: STATUS_BAR_TIMEOUT_MS,
    async collect(ctx) {
      if (!baselineInitialized || ctx.manual) {
        await syncBaseline()
      }
      const data = buildData()
      await publish(data)
      return toCollectResult({ ...data, hostUpdateDisabled })
    },
    dispose
  }

  return {
    collector,
    attachListeners,
    start,
    dispose,
    getLastPayload: () => lastPayload
  }
}
