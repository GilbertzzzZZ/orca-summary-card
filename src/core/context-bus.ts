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
  readonly path: string
  readonly branch: string | null
  readonly hostId: string | null
}

export interface ContextBusHostAdapter {
  readContext(): Promise<WorkspaceContextInput | null>
  listWorkspaces(): Promise<readonly WorkspaceListEntryInput[]>
  onWorkspaceChanged(listener: (ctx: WorkspaceContextInput | null) => void): Unsubscribe
  onWorkspaceRemoved?(listener: (payload: { workspaceId?: string; workspaceListId?: string }) => void): Unsubscribe
}

export function isRemoteHostId(hostId: string | null): boolean {
  if (!hostId || hostId === 'local') {
    return false
  }
  return hostId.startsWith('runtime:') || hostId.startsWith('ssh:')
}

export function resolveHostLabel(hostId: string | null): string {
  if (hostId === 'local') {
    return 'local'
  }
  if (!hostId) {
    return 'unknown'
  }
  if (hostId.startsWith('runtime:')) {
    const label = hostId.slice('runtime:'.length).trim()
    return label ? `remote (${label})` : 'remote'
  }
  if (hostId.startsWith('ssh:')) {
    const label = hostId.slice('ssh:'.length).trim()
    return label || 'remote'
  }
  return hostId
}

export function extractLocalWorkspacePath(
  workspaceId: string | null,
  explicitPath: string | null,
  hostId: string | null
): string | null {
  if (isRemoteHostId(hostId)) {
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

function makeInitialScope(): ActiveScope {
  return {
    workspaceId: null,
    workspaceName: null,
    workspacePath: null,
    branch: null,
    hostId: null,
    hostLabel: 'unknown',
    isRemote: false,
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
export class ContextBus implements SharedReadBus {
  private scope: ActiveScope = makeInitialScope()
  private quotaSummary: QuotaSummarySnapshot | null = null
  private workspaceIndex = new Map<string, WorkspaceListEntryInput>()
  private readonly scopeListeners = new Set<(scope: ActiveScope) => void>()
  private readonly quotaListeners = new Set<(summary: QuotaSummarySnapshot | null) => void>()
  private readonly disposables: Unsubscribe[] = []
  private syncToken = 0

  getScope(): ActiveScope {
    return this.scope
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
    this.dispose()
    await this.refreshWorkspaceIndex(host)
    try {
      const initial = await host.readContext()
      this.applyWorkspaceContext(initial)
    } catch {
      // Soft fallback to initial empty scope; events will update later.
    }

    const unsubChanged = host.onWorkspaceChanged((ctx) => {
      const token = ++this.syncToken
      this.applyWorkspaceContext(ctx)
      const wsId = ctx?.workspaceId ?? null
      if (wsId && !this.workspaceIndex.has(wsId)) {
        void this.refreshWorkspaceIndex(host).then(() => {
          if (token === this.syncToken) {
            this.applyWorkspaceContext(ctx)
          }
        })
      }
    })
    this.disposables.push(unsubChanged)

    if (host.onWorkspaceRemoved) {
      const unsubRemoved = host.onWorkspaceRemoved((payload) => {
        const removedIds = [payload.workspaceId, payload.workspaceListId].filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
        for (const id of removedIds) {
          this.workspaceIndex.delete(id)
        }
        if (this.scope.workspaceId && removedIds.includes(this.scope.workspaceId)) {
          this.applyWorkspaceContext(null)
        }
      })
      this.disposables.push(unsubRemoved)
    }
  }

  applyWorkspaceContext(ctx: WorkspaceContextInput | null): boolean {
    const workspaceId = ctx?.workspaceId ?? null
    const entry = workspaceId ? this.workspaceIndex.get(workspaceId) ?? null : null
    const hostId = entry ? entry.hostId : null
    const isRemote = isRemoteHostId(hostId)
    const hostLabel = entry ? resolveHostLabel(hostId) : workspaceId ? 'unknown' : 'local'
    const workspaceName = ctx?.displayName ?? entry?.name ?? null
    const branch = ctx?.branch ?? entry?.branch ?? null
    const workspacePath = extractLocalWorkspacePath(workspaceId, entry?.path ?? null, hostId)

    const workspaceChanged =
      workspaceId !== this.scope.workspaceId || hostId !== this.scope.hostId
    const nextSessionId = workspaceChanged ? null : this.scope.sessionId
    const nextSessionTitle = workspaceChanged ? null : this.scope.sessionTitle
    const nextAgent = workspaceChanged ? null : this.scope.agent

    return this.commitScope({
      workspaceId,
      workspaceName,
      workspacePath,
      branch,
      hostId,
      hostLabel,
      isRemote,
      sessionId: nextSessionId,
      sessionTitle: nextSessionTitle,
      agent: nextAgent
    })
  }

  updateThreadIdentity(expectedWorkspaceId: string | null, patch: ThreadIdentityPatch): boolean {
    if (this.scope.workspaceId !== expectedWorkspaceId) {
      return false
    }
    if (this.scope.isRemote) {
      return false
    }
    return this.commitScope({
      workspaceId: this.scope.workspaceId,
      workspaceName: this.scope.workspaceName,
      workspacePath: this.scope.workspacePath,
      branch: this.scope.branch,
      hostId: this.scope.hostId,
      hostLabel: this.scope.hostLabel,
      isRemote: this.scope.isRemote,
      sessionId: patch.sessionId,
      sessionTitle: patch.sessionTitle,
      agent: patch.agent
    })
  }

  dispose(): void {
    while (this.disposables.length > 0) {
      const fn = this.disposables.pop()
      try {
        fn?.()
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  private async refreshWorkspaceIndex(host: ContextBusHostAdapter): Promise<void> {
    try {
      const list = await host.listWorkspaces()
      const next = new Map<string, WorkspaceListEntryInput>()
      for (const item of list) {
        next.set(item.id, item)
      }
      this.workspaceIndex = next
    } catch {
      // Keep previous index on transient errors.
    }
  }

  private commitScope(nextFields: Omit<ActiveScope, 'scopeKey' | 'generation'>): boolean {
    const scopeKey = buildScopeKey({
      hostId: nextFields.hostId,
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
