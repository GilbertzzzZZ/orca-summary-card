import {
  buildScopeKey,
  type ActiveScope,
  type QuotaSummarySnapshot,
  type SharedReadBus,
  type ThreadIdentityPatch,
  type Unsubscribe
} from './block-contract.ts'

export interface WorkspaceContextInput {
  readonly workspaceId?: string | null
  readonly branch?: string | null
  readonly displayName?: string | null
}

export interface WorkspaceListEntryInput {
  readonly id: string
  readonly name: string
  readonly kind?: 'worktree' | 'folder'
  readonly projectId?: string | null
  readonly path: string
  readonly branch: string | null
  readonly hostId: string | null
}

export interface ResolvedRemoteEnvironment {
  readonly envId: string
  readonly name: string
}

export interface ContextBusOptions {
  readonly runtimeId?: string
  readonly localHostname?: string | (() => string)
  readonly resolveRemoteEnvironmentName?: (
    envId: string
  ) => Promise<string | ResolvedRemoteEnvironment | null>
  readonly resolveUnindexedWorkspaceHost?: (workspaceId: string) => Promise<string | null>
}

export interface ContextBusHostAdapter {
  readContext(): Promise<WorkspaceContextInput | null>
  listWorkspaces(): Promise<readonly WorkspaceListEntryInput[]>
  onWorkspaceChanged(listener: (ctx: WorkspaceContextInput | null) => void): Unsubscribe
  onWorkspaceRemoved?(listener: (payload: { workspaceId?: string; workspaceListId?: string }) => void): Unsubscribe
}

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function isRemoteHostId(hostId: string | null): boolean {
  if (!hostId || hostId === 'local') {
    return false
  }
  return hostId.startsWith('runtime:') || hostId.startsWith('ssh:')
}

export function extractRuntimeEnvironmentId(hostId: string | null): string | null {
  if (!hostId || !hostId.startsWith('runtime:')) {
    return null
  }
  const decoded = safeDecodeComponent(hostId.slice('runtime:'.length).trim())
  return decoded.length > 0 ? decoded : null
}

export function extractRuntimeHostIdFromWorkspaceId(workspaceId: string | null): string | null {
  if (!workspaceId) {
    return null
  }
  const match = /^(?:identity:)?wt2:runtime:([^:]+):.+$/.exec(workspaceId.trim())
  if (!match || !match[1]) {
    return null
  }
  const envId = match[1].trim()
  return envId.length > 0 ? `runtime:${envId}` : null
}

function resolveLocalHostDisplay(source?: string | (() => string)): string {
  let raw = ''
  try {
    if (typeof source === 'function') {
      raw = source()
    } else if (typeof source === 'string') {
      raw = source
    }
  } catch {
    raw = ''
  }
  const cleaned = raw.trim().replace(/\.local$/i, '')
  return cleaned.length > 0 ? cleaned : 'local'
}

/**
 * Resolves a human-readable host label.
 * Per Orca workspace.list contract, `hostId: null` on a known indexed workspace entry
 * denotes a local machine workspace; an unindexed workspace safely falls back to `remote`
 * (never guessing across multiple paired environments or displaying `unknown`).
 */
export function resolveHostLabel(
  hostId: string | null,
  indexedEntry: boolean = true,
  localHostDisplay: string = 'local',
  resolvedEnvName?: string | null
): string {
  if (hostId === 'local') {
    return localHostDisplay
  }
  if (!hostId) {
    return indexedEntry ? localHostDisplay : 'remote'
  }
  if (hostId.startsWith('runtime:')) {
    if (resolvedEnvName && resolvedEnvName.trim().length > 0) {
      return resolvedEnvName.trim()
    }
    const label = safeDecodeComponent(hostId.slice('runtime:'.length).trim())
    return label ? `remote (${label})` : 'remote'
  }
  if (hostId.startsWith('ssh:')) {
    const label = safeDecodeComponent(hostId.slice('ssh:'.length).trim())
    return label || 'remote'
  }
  return hostId
}

function normalizeFsPathForMatch(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  const slashed = trimmed.replace(/\\/g, '/')
  if (/^[A-Za-z]:\/?$/.test(slashed)) {
    return `${slashed[0]!.toLowerCase()}:/`
  }
  const withoutTrailing = slashed === '/' ? '/' : slashed.replace(/\/+$/, '')
  if (/^[A-Za-z]:\//.test(withoutTrailing)) {
    return `${withoutTrailing[0]!.toLowerCase()}${withoutTrailing.slice(1)}`
  }
  return withoutTrailing
}

function extractPathFromLegacyWorkspaceId(rawId: string): string | null {
  let candidate = rawId.trim()
  if (!candidate) {
    return null
  }
  if (candidate.startsWith('id:')) {
    candidate = candidate.slice(3).trim()
  }
  const sepIdx = candidate.indexOf('::')
  if (sepIdx === -1) {
    return null
  }
  const extracted = candidate.slice(sepIdx + 2).trim()
  const isRooted = /^(?:[A-Za-z]:[\\/]|\/)/.test(extracted) && !/^[\\/]{2}/.test(extracted)
  return isRooted ? normalizeFsPathForMatch(extracted) : null
}

export function extractLocalWorkspacePath(
  workspaceId: string | null,
  explicitPath: string | null,
  hostId: string | null,
  hostConfirmedLocal: boolean = true
): string | null {
  if (!hostConfirmedLocal || isRemoteHostId(hostId)) {
    return null
  }
  const candidate =
    explicitPath && explicitPath.trim() !== ''
      ? explicitPath.trim()
      : workspaceId && workspaceId.includes('::')
        ? workspaceId.slice(workspaceId.indexOf('::') + 2).trim()
        : ''
  if (!candidate) {
    return null
  }
  const isRooted = /^(?:[A-Za-z]:[\\/]|\/)/.test(candidate) && !/^[\\/]{2}/.test(candidate)
  return isRooted ? candidate : null
}

export function buildExecutionWorktreeSelector(
  workspaceId: string | null,
  remotePath: string | null,
  workspaceName: string | null,
  isRemote: boolean
): string | null {
  const rawId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  if (!isRemote) {
    if (!rawId) {
      return null
    }
    if (
      rawId.startsWith('identity:') ||
      rawId.startsWith('folder:') ||
      rawId.startsWith('id:') ||
      rawId.startsWith('path:') ||
      rawId.startsWith('name:')
    ) {
      return rawId
    }
    return `id:${rawId}`
  }

  // On a paired remote Orca server targeted via `--environment <envId>`, that server
  // knows its own workspaces under `identity:wt2:local:<instanceId>`, not `runtime:<envId>`.
  const runtimeIdentityMatch = /^identity:wt2:runtime:[^:]+:(.+)$/.exec(rawId)
  if (runtimeIdentityMatch && runtimeIdentityMatch[1]) {
    return `identity:wt2:local:${runtimeIdentityMatch[1]}`
  }
  if (
    rawId.startsWith('identity:') ||
    rawId.startsWith('folder:') ||
    rawId.startsWith('id:') ||
    rawId.startsWith('path:') ||
    rawId.startsWith('name:')
  ) {
    return rawId
  }
  const cleanRemotePath = typeof remotePath === 'string' ? remotePath.trim() : ''
  if (cleanRemotePath) {
    return `path:${cleanRemotePath}`
  }
  if (rawId) {
    return `id:${rawId}`
  }
  const cleanName = typeof workspaceName === 'string' ? workspaceName.trim() : ''
  return cleanName ? `name:${cleanName}` : null
}

function createRuntimeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function makeInitialScope(runtimeId: string, localHostDisplay: string): ActiveScope {
  return {
    runtimeId,
    workspaceId: null,
    workspaceName: null,
    workspacePath: null,
    branch: null,
    hostId: null,
    hostLabel: localHostDisplay,
    isRemote: false,
    hostConfirmedLocal: true,
    environmentId: null,
    worktreeSelector: null,
    sessionId: null,
    sessionTitle: null,
    agent: null,
    scopeKey: buildScopeKey({ hostId: null, workspaceId: null, sessionId: null }),
    generation: 0
  }
}

/**
 * Authoritative workspace/host/thread scope state and cross-block read-only bus.
 * Owned by core so no block depends on another block's collector health.
 */
const MAX_UNINDEXED_HOST_CACHE_ENTRIES = 64

export class ContextBus implements SharedReadBus {
  readonly runtimeId: string
  private readonly localHostDisplay: string
  private readonly resolveRemoteEnvironmentName?: (
    envId: string
  ) => Promise<string | ResolvedRemoteEnvironment | null>
  private readonly resolveUnindexedWorkspaceHost?: (workspaceId: string) => Promise<string | null>
  private readonly envInfoCache = new Map<string, ResolvedRemoteEnvironment>()
  private readonly unindexedHostCache = new Map<string, string>()
  private scope: ActiveScope
  private quotaSummary: QuotaSummarySnapshot | null = null
  private workspaceIndex = new Map<string, WorkspaceListEntryInput>()
  private readonly scopeListeners = new Set<(scope: ActiveScope) => void>()
  private readonly quotaListeners = new Set<(summary: QuotaSummarySnapshot | null) => void>()
  private readonly disposables: Unsubscribe[] = []
  private readonly removedDuringRefresh = new Set<string>()
  private syncToken = 0
  private disposed = false

  constructor(optionsOrRuntimeId?: string | ContextBusOptions) {
    const opts: ContextBusOptions =
      typeof optionsOrRuntimeId === 'string'
        ? { runtimeId: optionsOrRuntimeId }
        : (optionsOrRuntimeId ?? {})
    this.runtimeId = opts.runtimeId ?? createRuntimeId()
    this.localHostDisplay = resolveLocalHostDisplay(opts.localHostname)
    this.resolveRemoteEnvironmentName = opts.resolveRemoteEnvironmentName
    this.resolveUnindexedWorkspaceHost = opts.resolveUnindexedWorkspaceHost
    this.scope = makeInitialScope(this.runtimeId, this.localHostDisplay)
  }

  getScope(): ActiveScope {
    return this.scope
  }

  matchesActiveWorkspace(candidate: {
    readonly workspaceId?: string | null
    readonly workspaceListId?: string | null
  }): boolean {
    const activeWsId = this.scope.workspaceId?.trim() || null
    if (!activeWsId) {
      return false
    }
    const candidates = [candidate.workspaceListId, candidate.workspaceId]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0)
    if (candidates.length === 0) {
      return false
    }
    const activeSelector = this.scope.worktreeSelector?.trim() || null
    for (const id of candidates) {
      if (id === activeWsId || (activeSelector && id === activeSelector)) {
        return true
      }
      if (id.startsWith('id:') && id.slice(3) === activeWsId) {
        return true
      }
    }
    if (this.scope.hostConfirmedLocal && !this.scope.isRemote && this.scope.workspacePath) {
      const activePath = normalizeFsPathForMatch(this.scope.workspacePath)
      if (activePath) {
        for (const id of candidates) {
          const candidatePath = extractPathFromLegacyWorkspaceId(id)
          if (candidatePath && candidatePath === activePath) {
            return true
          }
        }
      }
    }
    return false
  }

  onScopeChange(listener: (scope: ActiveScope) => void): Unsubscribe {
    this.scopeListeners.add(listener)
    return () => {
      this.scopeListeners.delete(listener)
    }
  }

  getQuotaSummary(): QuotaSummarySnapshot | null {
    return this.quotaSummary
  }

  setQuotaSummary(summary: QuotaSummarySnapshot | null): void {
    if (this.disposed) {
      return
    }
    this.quotaSummary = summary
    for (const listener of this.quotaListeners) {
      try {
        listener(summary)
      } catch {
        // Isolate subscriber failures so one block never breaks others.
      }
    }
  }

  onQuotaSummaryChange(listener: (summary: QuotaSummarySnapshot | null) => void): Unsubscribe {
    this.quotaListeners.add(listener)
    return () => {
      this.quotaListeners.delete(listener)
    }
  }

  async start(host: ContextBusHostAdapter): Promise<void> {
    this.cleanupSubscriptions()
    this.disposed = false
    const startToken = ++this.syncToken
    await this.refreshWorkspaceIndex(host, startToken)
    if (this.disposed || startToken !== this.syncToken) {
      return
    }
    try {
      const initial = await host.readContext()
      if (this.disposed || startToken !== this.syncToken) {
        return
      }
      this.applyWorkspaceContext(initial)
    } catch {
      // Soft fallback to initial empty scope; events will update later.
    }

    const unsubChanged = host.onWorkspaceChanged((ctx) => {
      if (this.disposed) {
        return
      }
      const token = ++this.syncToken
      this.applyWorkspaceContext(ctx)
      const wsId = ctx?.workspaceId ?? null
      if (wsId && !this.workspaceIndex.has(wsId)) {
        void this.refreshWorkspaceIndex(host, token).then((updated) => {
          if (updated && !this.disposed && token === this.syncToken) {
            this.applyWorkspaceContext(ctx)
          }
        })
      }
    })
    this.disposables.push(unsubChanged)

    if (host.onWorkspaceRemoved) {
      const unsubRemoved = host.onWorkspaceRemoved((payload) => {
        if (this.disposed) {
          return
        }
        const removedIds = [payload.workspaceId, payload.workspaceListId].filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
        for (const id of removedIds) {
          this.workspaceIndex.delete(id)
          this.unindexedHostCache.delete(id)
          this.removedDuringRefresh.add(id)
        }
        // Only invalidate in-flight refresh when the active workspace itself is removed,
        // so removing an unrelated workspace A never cancels B's pending index refresh.
        if (this.scope.workspaceId && removedIds.includes(this.scope.workspaceId)) {
          this.syncToken += 1
          this.applyWorkspaceContext(null)
        }
      })
      this.disposables.push(unsubRemoved)
    }
  }

  applyWorkspaceContext(ctx: WorkspaceContextInput | null): boolean {
    if (this.disposed) {
      return false
    }
    const workspaceId = ctx?.workspaceId ?? null
    const entry = workspaceId ? this.workspaceIndex.get(workspaceId) ?? null : null
    const hasWorkspace = workspaceId !== null
    const indexed = entry !== null
    const unindexedRemoteHostId =
      !indexed && workspaceId
        ? extractRuntimeHostIdFromWorkspaceId(workspaceId) ??
          this.unindexedHostCache.get(workspaceId) ??
          null
        : null
    const hostId = indexed ? (entry.hostId ?? 'local') : unindexedRemoteHostId
    const isRemote = hasWorkspace ? (!indexed || isRemoteHostId(hostId)) : false
    // Fail-closed: an unindexed workspace's host is unknown, never assume local filesystem access.
    const hostConfirmedLocal = !hasWorkspace || (indexed && !isRemote)
    const runtimeEnvId = extractRuntimeEnvironmentId(hostId)
    const cachedEnvInfo = runtimeEnvId ? this.envInfoCache.get(runtimeEnvId) ?? null : null
    const hostLabel = !hasWorkspace
      ? this.localHostDisplay
      : resolveHostLabel(hostId, indexed, this.localHostDisplay, cachedEnvInfo?.name ?? null)
    const workspaceName = ctx?.displayName ?? entry?.name ?? null
    const branch = ctx?.branch ?? entry?.branch ?? null
    const workspacePath = extractLocalWorkspacePath(
      workspaceId,
      entry?.path ?? null,
      hostId,
      hostConfirmedLocal
    )
    const environmentId = isRemote ? (cachedEnvInfo?.envId ?? null) : null
    const worktreeSelector = buildExecutionWorktreeSelector(
      workspaceId,
      entry?.path ?? null,
      workspaceName,
      isRemote
    )

    const workspaceChanged =
      workspaceId !== this.scope.workspaceId ||
      hostId !== this.scope.hostId ||
      hostConfirmedLocal !== this.scope.hostConfirmedLocal
    const nextSessionId = workspaceChanged ? null : this.scope.sessionId
    const nextSessionTitle = workspaceChanged ? null : this.scope.sessionTitle
    const nextAgent = workspaceChanged ? null : this.scope.agent

    const committed = this.commitScope({
      runtimeId: this.runtimeId,
      workspaceId,
      workspaceName,
      workspacePath,
      branch,
      hostId,
      hostLabel,
      isRemote,
      hostConfirmedLocal,
      environmentId,
      worktreeSelector,
      sessionId: nextSessionId,
      sessionTitle: nextSessionTitle,
      agent: nextAgent
    })

    if (!indexed && workspaceId && !hostId && this.resolveUnindexedWorkspaceHost) {
      const expectedToken = this.syncToken
      const expectedWorkspaceId = workspaceId
      void this.resolveUnindexedWorkspaceHost(workspaceId)
        .then((resolvedHostId) => {
          if (
            this.disposed ||
            expectedToken !== this.syncToken ||
            this.scope.workspaceId !== expectedWorkspaceId ||
            this.workspaceIndex.has(expectedWorkspaceId)
          ) {
            return
          }
          const cleanHostId = typeof resolvedHostId === 'string' ? resolvedHostId.trim() : ''
          if (!cleanHostId || !isRemoteHostId(cleanHostId)) {
            return
          }
          this.cacheUnindexedHost(expectedWorkspaceId, cleanHostId)
          this.applyWorkspaceContext(ctx)
        })
        .catch(() => {
          // Best-effort remote host lookup for workspaces absent from workspace.list().
        })
    }

    if (runtimeEnvId && !cachedEnvInfo && this.resolveRemoteEnvironmentName) {
      const expectedToken = this.syncToken
      const expectedHostId = hostId
      const expectedWorkspaceId = workspaceId
      void this.resolveRemoteEnvironmentName(runtimeEnvId)
        .then((resolved) => {
          if (
            this.disposed ||
            expectedToken !== this.syncToken ||
            this.scope.hostId !== expectedHostId ||
            this.scope.workspaceId !== expectedWorkspaceId
          ) {
            return
          }
          let info: ResolvedRemoteEnvironment | null = null
          if (typeof resolved === 'string') {
            const cleaned = resolved.trim()
            if (cleaned) {
              info = { envId: runtimeEnvId, name: cleaned }
            }
          } else if (resolved && typeof resolved === 'object') {
            const envId = typeof resolved.envId === 'string' ? resolved.envId.trim() : ''
            const name = typeof resolved.name === 'string' ? resolved.name.trim() : ''
            if (envId && name) {
              info = { envId, name }
            }
          }
          if (!info) {
            return
          }
          this.envInfoCache.set(runtimeEnvId, info)
          this.commitScope({
            runtimeId: this.runtimeId,
            workspaceId: this.scope.workspaceId,
            workspaceName: this.scope.workspaceName,
            workspacePath: this.scope.workspacePath,
            branch: this.scope.branch,
            hostId: this.scope.hostId,
            hostLabel: resolveHostLabel(hostId, indexed, this.localHostDisplay, info.name),
            isRemote: this.scope.isRemote,
            hostConfirmedLocal: this.scope.hostConfirmedLocal,
            environmentId: info.envId,
            worktreeSelector: this.scope.worktreeSelector,
            sessionId: this.scope.sessionId,
            sessionTitle: this.scope.sessionTitle,
            agent: this.scope.agent
          })
        })
        .catch(() => {
          // Best-effort remote environment display name & ID lookup.
        })
    }

    return committed
  }

  updateThreadIdentity(
    expectedWorkspaceId: string | null,
    expectedGeneration: number,
    patch: ThreadIdentityPatch
  ): boolean {
    if (this.disposed) {
      return false
    }
    const canAcceptThreadIdentity =
      (this.scope.hostConfirmedLocal && !this.scope.isRemote) ||
      (this.scope.isRemote && Boolean(this.scope.environmentId))
    if (
      this.scope.workspaceId !== expectedWorkspaceId ||
      this.scope.generation !== expectedGeneration ||
      !canAcceptThreadIdentity
    ) {
      return false
    }
    return this.commitScope({
      runtimeId: this.runtimeId,
      workspaceId: this.scope.workspaceId,
      workspaceName: this.scope.workspaceName,
      workspacePath: this.scope.workspacePath,
      branch: this.scope.branch,
      hostId: this.scope.hostId,
      hostLabel: this.scope.hostLabel,
      isRemote: this.scope.isRemote,
      hostConfirmedLocal: this.scope.hostConfirmedLocal,
      environmentId: this.scope.environmentId ?? null,
      worktreeSelector: this.scope.worktreeSelector ?? null,
      sessionId: patch.sessionId,
      sessionTitle: patch.sessionTitle,
      agent: patch.agent
    })
  }

  dispose(): void {
    this.disposed = true
    this.syncToken += 1
    this.cleanupSubscriptions()
  }

  private cleanupSubscriptions(): void {
    while (this.disposables.length > 0) {
      const fn = this.disposables.pop()
      try {
        fn?.()
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  private async refreshWorkspaceIndex(
    host: ContextBusHostAdapter,
    expectedToken: number
  ): Promise<boolean> {
    this.removedDuringRefresh.clear()
    try {
      const list = await host.listWorkspaces()
      if (this.disposed || expectedToken !== this.syncToken) {
        return false
      }
      const next = new Map<string, WorkspaceListEntryInput>()
      for (const item of list) {
        if (!this.removedDuringRefresh.has(item.id)) {
          next.set(item.id, item)
          this.unindexedHostCache.delete(item.id)
        }
      }
      this.removedDuringRefresh.clear()
      this.workspaceIndex = next
      return true
    } catch {
      return false
    }
  }

  private cacheUnindexedHost(workspaceId: string, hostId: string): void {
    if (this.unindexedHostCache.has(workspaceId)) {
      this.unindexedHostCache.delete(workspaceId)
    }
    this.unindexedHostCache.set(workspaceId, hostId)
    while (this.unindexedHostCache.size > MAX_UNINDEXED_HOST_CACHE_ENTRIES) {
      const oldest = this.unindexedHostCache.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.unindexedHostCache.delete(oldest)
    }
  }

  private commitScope(nextFields: Omit<ActiveScope, 'scopeKey' | 'generation'>): boolean {
    const scopeKey = buildScopeKey({
      hostId: nextFields.hostId ?? (nextFields.hostConfirmedLocal ? 'local' : 'unindexed'),
      workspaceId: nextFields.workspaceId,
      sessionId: nextFields.sessionId
    })
    const prev = this.scope
    const unchanged =
      prev.workspaceId === nextFields.workspaceId &&
      prev.workspaceName === nextFields.workspaceName &&
      prev.workspacePath === nextFields.workspacePath &&
      prev.branch === nextFields.branch &&
      prev.hostId === nextFields.hostId &&
      prev.hostLabel === nextFields.hostLabel &&
      prev.isRemote === nextFields.isRemote &&
      prev.hostConfirmedLocal === nextFields.hostConfirmedLocal &&
      (prev.environmentId ?? null) === (nextFields.environmentId ?? null) &&
      (prev.worktreeSelector ?? null) === (nextFields.worktreeSelector ?? null) &&
      prev.sessionId === nextFields.sessionId &&
      prev.sessionTitle === nextFields.sessionTitle &&
      prev.agent === nextFields.agent &&
      prev.scopeKey === scopeKey

    if (unchanged) {
      return false
    }

    this.scope = {
      ...nextFields,
      scopeKey,
      generation: prev.generation + 1
    }
    for (const listener of this.scopeListeners) {
      try {
        listener(this.scope)
      } catch {
        // Isolate subscriber failures.
      }
    }
    return true
  }
}
