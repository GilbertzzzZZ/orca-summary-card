import type { JsonValue } from 'orca/host'
import { createContextView } from '../blocks/context/view.ts'
import { createIssuesAndPrsView } from '../blocks/issues-and-prs/view.ts'
import type { HostTrendRange } from '../blocks/machine/types.ts'
import { createMachineView } from '../blocks/machine/view.ts'
import { createQuotaView } from '../blocks/quota/view.ts'
import { createTasksAndThreadsView } from '../blocks/tasks-and-threads/view.ts'
import { createWorkspaceReposView } from '../blocks/workspace-repos/view.ts'
import {
  GLOBAL_SCOPE_KEY,
  PANEL_BLOCK_IDS,
  isBlockId,
  type ActionFocusTerminalResult,
  type ActionResumeInWorktreeResult,
  type ActionResumeSessionResult,
  type ActionRunCommandResult,
  type ActiveScope,
  type AllowedHostCommandAction,
  type BlockId,
  type BlockSnapshot,
  type BlockStatus,
  type BlockView,
  type BlockViewHelpers
} from '../core/block-contract.ts'
import {
  IPC_EVENTS,
  IPC_METHODS,
  PRESENCE_POLL_MS,
  PRESENCE_REQUEST_TIMEOUT_MS,
  safeTruncateErrorMessage,
  type BlockRefreshResponse,
  type BlockUpdatedEvent,
  type HostHistoryIpcResponse,
  type PresenceResponse,
  type ScopeChangedEvent,
  type SnapshotGetAllResponse
} from '../core/ipc.ts'

const DEFAULT_RETRY_BACKOFF_MS = 1_000
const DEFAULT_MAX_RETRY_BACKOFF_MS = 10_000
const DEFAULT_STALE_CLEAR_MS = 4_000
const MAX_PLACEHOLDER_JSON_CHARS = 600
const STYLESHEET_ATTR = 'data-summary-card-styles'

const BLOCK_TITLES: Readonly<Record<BlockId, string>> = {
  context: 'Context',
  'workspace-repos': 'Workspace Repos',
  'issues-and-prs': 'Issues & PRs',
  'tasks-and-threads': 'Tasks & Threads',
  quota: 'AI Provider',
  machine: 'Host',
  'status-bar': 'Status Bar'
}

const VOLATILE_SIGNATURE_KEYS = new Set(['sampledAt', 'fetchedAt', 'capturedAt', 'updatedAt'])
const RENDER_ERROR_SIGNATURE = '__render_error__'

function computeStableDataSignature(snapshot: BlockSnapshot): string {
  try {
    return JSON.stringify(
      {
        status: snapshot.status,
        errorMessage: snapshot.errorMessage ?? null,
        degradedReason: snapshot.degradedReason ?? null,
        truncated: snapshot.truncated ?? false,
        // Quota countdown labels and pace markers depend on wall-clock minutes even when percentages stay flat.
        ...(snapshot.blockId === 'quota'
          ? { quotaMinuteBucket: Math.floor(snapshot.updatedAt / 60_000) }
          : {}),
        data: snapshot.data
      },
      (key, value) => (VOLATILE_SIGNATURE_KEYS.has(key) ? undefined : value)
    )
  } catch {
    return `v:${snapshot.version}`
  }
}

function setSectionInert(section: HTMLElement, inert: boolean): void {
  const anyEl = section as unknown as { inert?: boolean }
  anyEl.inert = inert
  if (inert) {
    section.setAttribute('inert', '')
    section.setAttribute('aria-busy', 'true')
  } else {
    if (typeof section.removeAttribute === 'function') {
      section.removeAttribute('inert')
      section.removeAttribute('aria-busy')
    }
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    const nav = (
      globalThis as {
        navigator?: {
          clipboard?: { writeText?: (value: string) => Promise<void> | void }
        }
      }
    ).navigator
    const writeText = nav?.clipboard?.writeText
    if (typeof writeText === 'function') {
      await Promise.resolve(writeText.call(nav!.clipboard, text))
      return true
    }
  } catch {
    // Clipboard access may be unavailable or denied.
  }
  return false
}

export interface PanelDisposable {
  dispose(): void
}

export interface PanelBridge {
  request(
    name: string,
    input?: JsonValue,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<unknown>
  on(event: string, handler: (payload: unknown) => void): PanelDisposable
}

export interface PanelStorage {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
}

export type OpenExternalFn = (
  url: string
) => Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>

export interface PanelShellOptions {
  readonly rootElement: HTMLElement
  readonly bridge: PanelBridge
  readonly views?: Readonly<Partial<Record<BlockId, BlockView<any>>>>
  readonly documentRef?: Document
  readonly storage?: PanelStorage
  readonly openExternal?: OpenExternalFn
  readonly blockIds?: readonly BlockId[]
  readonly clientId?: string
  readonly pollMs?: number
  readonly presenceTimeoutMs?: number
  readonly retryBackoffMs?: number
  readonly maxRetryBackoffMs?: number
  readonly staleClearMs?: number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

interface ScopeBinding {
  generation: number
  readonly scopeKey: string
  workspaceId: string | null
}

interface RenderedStamp {
  readonly generation: number
  readonly version: number
  readonly scopeKey: string
  readonly status: BlockStatus
  readonly dataSignature: string
  readonly binding: ScopeBinding
}

interface BlockElements {
  readonly section: HTMLElement
  readonly title: HTMLElement
  readonly body: HTMLElement
}

/**
 * Thin native-DOM panel shell hosting independent per-block error boundaries,
 * generation/version staleness protection, and the `ui.presence` lease loop.
 */
export class PanelShell {
  private readonly rootElement: HTMLElement
  private readonly bridge: PanelBridge
  private readonly views: Readonly<Partial<Record<BlockId, BlockView<any>>>>
  private readonly doc: Document
  private readonly storage?: PanelStorage
  private readonly openExternalFn?: OpenExternalFn
  private readonly blockIds: readonly BlockId[]
  private readonly clientId: string
  private readonly pollMs: number
  private readonly presenceTimeoutMs: number
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly staleClearMs: number
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>

  private readonly blockElements = new Map<BlockId, BlockElements>()
  private readonly lastRendered = new Map<BlockId, RenderedStamp>()
  private readonly staleTimers = new Map<BlockId, ReturnType<typeof setTimeout>>()
  private readonly subscriptions: PanelDisposable[] = []
  private readonly helpers: BlockViewHelpers

  private noticeEl: HTMLElement | null = null
  private currentScope: ActiveScope | null = null
  private workerRuntimeId: string | null = null
  private readonly retiredRuntimeIds = new Set<string>()
  private restartEpoch = 0
  private loadSeq = 0
  private started = false
  private disposed = false
  private leaseGeneration = 0
  private presenceAbort: AbortController | null = null
  private presenceLoopPromise: Promise<void> | null = null

  constructor(options: PanelShellOptions) {
    this.rootElement = options.rootElement
    this.bridge = options.bridge
    this.views = options.views ?? {}
    this.doc = options.documentRef ?? globalThis.document
    this.storage = options.storage
    this.openExternalFn = options.openExternal
    this.blockIds = options.blockIds ?? PANEL_BLOCK_IDS
    this.clientId = options.clientId ?? createClientId()
    this.pollMs = options.pollMs ?? PRESENCE_POLL_MS
    this.presenceTimeoutMs = options.presenceTimeoutMs ?? PRESENCE_REQUEST_TIMEOUT_MS
    this.initialBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
    this.maxBackoffMs = options.maxRetryBackoffMs ?? DEFAULT_MAX_RETRY_BACKOFF_MS
    this.staleClearMs = options.staleClearMs ?? DEFAULT_STALE_CLEAR_MS
    this.sleepFn = options.sleep ?? defaultSleep

    this.helpers = this.createBoundHelpers(null)

    this.rootElement.className = 'sc-root'
    for (const blockId of this.blockIds) {
      this.ensureBlockSection(blockId)
    }
  }

  getHelpers(): BlockViewHelpers {
    return this.helpers
  }

  getClientId(): string {
    return this.clientId
  }

  getCurrentScope(): ActiveScope | null {
    return this.currentScope
  }

  getLastRendered(blockId: BlockId): RenderedStamp | null {
    return this.lastRendered.get(blockId) ?? null
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) {
      return
    }
    this.started = true

    // Subscribe before reading initial snapshots so concurrent pushes are not missed.
    this.subscriptions.push(
      this.bridge.on(IPC_EVENTS.BLOCK_UPDATED, (payload) => {
        const parsed = extractBlockUpdatedEvent(payload)
        if (!parsed) {
          return
        }
        const rtStatus = this.observeWorkerRuntimeId(parsed.runtimeId)
        if (rtStatus === 'stale') {
          return
        }
        if (rtStatus === 'restarted') {
          void this.loadInitialSnapshots()
        }
        this.renderBlock(parsed.snapshot.blockId, parsed.snapshot)
      })
    )
    this.subscriptions.push(
      this.bridge.on(IPC_EVENTS.SCOPE_CHANGED, (payload) => {
        const parsed = extractScopeChangedEvent(payload)
        if (!parsed) {
          return
        }
        const rtStatus = this.observeWorkerRuntimeId(parsed.runtimeId ?? parsed.scope.runtimeId)
        if (rtStatus === 'stale') {
          return
        }
        this.applyScopeChange(parsed.scope)
        if (rtStatus === 'restarted') {
          void this.loadInitialSnapshots()
        }
      })
    )

    // Load initial scope & snapshots BEFORE starting presence long-poll so
    // early BLOCK_UPDATED events do not race ahead of currentScope hydration.
    await this.loadInitialSnapshots()
    if (!this.disposed) {
      this.presenceLoopPromise = this.runPresenceLoop()
    }
  }

  async loadInitialSnapshots(): Promise<void> {
    if (this.disposed) {
      return
    }
    const seq = ++this.loadSeq
    const reqEpoch = this.restartEpoch
    try {
      const raw = await this.bridge.request(IPC_METHODS.SNAPSHOT_GET_ALL)
      if (this.disposed || seq !== this.loadSeq) {
        return
      }
      const response = extractSnapshotGetAllResponse(raw)
      if (!response) {
        this.showNotice('Invalid snapshot response from worker.')
        return
      }
      const incomingRuntimeId = response.runtimeId ?? response.scope?.runtimeId
      const rtStatus = this.observeWorkerRuntimeId(incomingRuntimeId)
      if (rtStatus === 'stale') {
        return
      }
      if (!incomingRuntimeId && reqEpoch !== this.restartEpoch) {
        return
      }
      this.clearNotice()
      if (response.scope) {
        this.applyScopeChange(response.scope)
      }
      for (const blockId of this.blockIds) {
        const snapshot = response.snapshots[blockId]
        if (snapshot) {
          this.renderBlock(blockId, snapshot)
        } else if (this.currentScope) {
          const prev = this.lastRendered.get(blockId)
          if (
            prev &&
            prev.scopeKey !== GLOBAL_SCOPE_KEY &&
            prev.scopeKey !== this.currentScope.scopeKey
          ) {
            this.clearBlock(blockId)
          }
        }
      }
    } catch (err) {
      if (this.disposed || seq !== this.loadSeq || reqEpoch !== this.restartEpoch) {
        return
      }
      this.showNotice(`Failed to load summary card: ${safeTruncateErrorMessage(err)}`)
    }
  }

  async requestBlockRefresh(blockId: BlockId): Promise<void> {
    if (this.disposed) {
      return
    }
    const reqEpoch = this.restartEpoch
    try {
      const raw = await this.bridge.request(IPC_METHODS.BLOCK_REFRESH, { blockId })
      if (this.disposed) {
        return
      }
      const response = extractBlockRefreshResponse(raw)
      if (response) {
        const rtStatus = this.observeWorkerRuntimeId(response.runtimeId)
        if (rtStatus === 'stale') {
          return
        }
        if (rtStatus === 'restarted') {
          void this.loadInitialSnapshots()
        } else if (!response.runtimeId && reqEpoch !== this.restartEpoch) {
          return
        }
      } else if (reqEpoch !== this.restartEpoch) {
        return
      }
      if (response?.snapshot) {
        this.renderBlock(response.snapshot.blockId, response.snapshot, { allowSameVersion: true })
        return
      }
      if (response && !response.ok) {
        const section = this.blockElements.get(blockId)
        if (section) {
          this.renderStatusCard(
            blockId,
            section.body,
            'error',
            response.error ?? 'Block refresh failed'
          )
          section.section.setAttribute('data-status', 'error')
        }
      }
    } catch (err) {
      if (this.disposed || reqEpoch !== this.restartEpoch) {
        return
      }
      const section = this.blockElements.get(blockId)
      if (section) {
        this.renderStatusCard(blockId, section.body, 'error', safeTruncateErrorMessage(err))
        section.section.setAttribute('data-status', 'error')
      }
    }
  }

  /**
   * Renders one block inside its own DOM error boundary while rejecting stale
   * generation/version snapshots so out-of-order pushes never overwrite newer state.
   */
  renderBlock(
    blockId: BlockId,
    snapshot: BlockSnapshot,
    options?: { allowSameVersion?: boolean }
  ): boolean {
    if (this.disposed || !this.blockIds.includes(blockId)) {
      return false
    }
    if (!this.shouldAcceptSnapshot(blockId, snapshot, options?.allowSameVersion === true)) {
      return false
    }

    const elements = this.ensureBlockSection(blockId)
    this.clearBlockStale(blockId, elements.section)

    const prev = this.lastRendered.get(blockId)
    const dataSignature = computeStableDataSignature(snapshot)
    const sameScope = prev !== undefined && prev.scopeKey === snapshot.scopeKey
    const boundWorkspaceId = this.resolveBoundWorkspaceId(snapshot.scopeKey)
    const canSkipIdentical =
      sameScope &&
      prev.status === snapshot.status &&
      prev.dataSignature === dataSignature &&
      options?.allowSameVersion !== true

    if (canSkipIdentical && prev) {
      // Refresh generation/workspaceId on the existing same-scope binding so
      // retained DOM listeners stay valid after title/branch updates or A->B->A return,
      // while cross-scope bindings remain isolated because their scopeKey differs.
      prev.binding.generation = snapshot.generation
      if (boundWorkspaceId !== null || snapshot.scopeKey === GLOBAL_SCOPE_KEY) {
        prev.binding.workspaceId = boundWorkspaceId
      }
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: snapshot.status,
        dataSignature,
        binding: prev.binding
      })
      const view = this.views[blockId]
      if (view && typeof view.onTick === 'function') {
        try {
          view.onTick(snapshot, this.createBoundHelpers(prev.binding))
        } catch {
          // Isolate view tick errors so the panel shell remains healthy.
        }
      }
      return true
    }

    const view = this.views[blockId]
    elements.title.textContent = view?.title ?? BLOCK_TITLES[blockId]

    if (snapshot.status === 'hidden') {
      clearChildren(elements.body)
      setSectionHidden(elements.section, true)
      elements.section.setAttribute('data-status', 'hidden')
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: snapshot.status,
        dataSignature,
        binding: {
          generation: snapshot.generation,
          scopeKey: snapshot.scopeKey,
          workspaceId: boundWorkspaceId
        }
      })
      return true
    }

    setSectionHidden(elements.section, false)
    elements.section.setAttribute('data-status', snapshot.status)

    // In-place DOM patch ONLY when both previous and incoming snapshots are `ready`
    // on the same scopeKey (never reusing closures across scope switches or stale banners).
    if (
      view &&
      typeof view.patch === 'function' &&
      sameScope &&
      prev &&
      prev.status === 'ready' &&
      snapshot.status === 'ready'
    ) {
      const prevGen = prev.binding.generation
      const prevWsId = prev.binding.workspaceId
      prev.binding.generation = snapshot.generation
      prev.binding.workspaceId = boundWorkspaceId
      const patchHelpers = this.createBoundHelpers(prev.binding)
      try {
        const patched = view.patch(elements.body, snapshot, patchHelpers)
        if (patched) {
          this.lastRendered.set(blockId, {
            generation: snapshot.generation,
            version: snapshot.version,
            scopeKey: snapshot.scopeKey,
            status: snapshot.status,
            dataSignature,
            binding: prev.binding
          })
          return true
        }
        // patch() declined in-place update; restore old binding before full render creates a fresh one.
        prev.binding.generation = prevGen
        prev.binding.workspaceId = prevWsId
      } catch (err) {
        prev.binding.generation = prevGen
        prev.binding.workspaceId = prevWsId
        clearChildren(elements.body)
        elements.section.setAttribute('data-status', 'error')
        this.renderStatusCard(
          blockId,
          elements.body,
          'error',
          `Render failed: ${safeTruncateErrorMessage(err)}`
        )
        this.lastRendered.set(blockId, {
          generation: snapshot.generation,
          version: snapshot.version,
          scopeKey: snapshot.scopeKey,
          status: 'error',
          dataSignature: RENDER_ERROR_SIGNATURE,
          binding: {
            generation: snapshot.generation,
            scopeKey: snapshot.scopeKey,
            workspaceId: boundWorkspaceId
          }
        })
        return false
      }
    }

    clearChildren(elements.body)

    const freshBinding: ScopeBinding = {
      generation: snapshot.generation,
      scopeKey: snapshot.scopeKey,
      workspaceId: boundWorkspaceId
    }
    const boundHelpers = this.createBoundHelpers(freshBinding)

    if (snapshot.status === 'error') {
      this.renderStatusCard(
        blockId,
        elements.body,
        'error',
        snapshot.errorMessage ?? 'Block unavailable'
      )
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: snapshot.status,
        dataSignature,
        binding: freshBinding
      })
      return true
    }

    if (snapshot.status === 'degraded' && snapshot.data === null) {
      this.renderStatusCard(
        blockId,
        elements.body,
        'degraded',
        snapshot.degradedReason ?? snapshot.errorMessage ?? 'Block degraded'
      )
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: snapshot.status,
        dataSignature,
        binding: freshBinding
      })
      return true
    }

    if (snapshot.status === 'degraded' && snapshot.degradedReason) {
      this.appendStatusCard(blockId, elements.body, 'degraded', snapshot.degradedReason)
    }

    if (!view) {
      this.renderPlaceholder(elements.body, snapshot)
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: snapshot.status,
        dataSignature,
        binding: freshBinding
      })
      return true
    }

    try {
      view.render(elements.body, snapshot, boundHelpers)
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: snapshot.status,
        dataSignature,
        binding: freshBinding
      })
      return true
    } catch (err) {
      clearChildren(elements.body)
      elements.section.setAttribute('data-status', 'error')
      this.renderStatusCard(
        blockId,
        elements.body,
        'error',
        `Render failed: ${safeTruncateErrorMessage(err)}`
      )
      this.lastRendered.set(blockId, {
        generation: snapshot.generation,
        version: snapshot.version,
        scopeKey: snapshot.scopeKey,
        status: 'error',
        dataSignature: RENDER_ERROR_SIGNATURE,
        binding: freshBinding
      })
      return false
    }
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true

    if (this.presenceAbort) {
      this.presenceAbort.abort()
      this.presenceAbort = null
    }

    for (const timer of this.staleTimers.values()) {
      clearTimeout(timer)
    }
    this.staleTimers.clear()

    while (this.subscriptions.length > 0) {
      const sub = this.subscriptions.pop()
      try {
        sub?.dispose()
      } catch {
        // Ignore listener teardown failures so remaining disposables still run.
      }
    }
  }

  getPresenceLoopPromise(): Promise<void> | null {
    return this.presenceLoopPromise
  }

  private observeWorkerRuntimeId(
    runtimeId: string | undefined
  ): 'same' | 'restarted' | 'stale' {
    if (!runtimeId) {
      return 'same'
    }
    if (this.retiredRuntimeIds.has(runtimeId)) {
      return 'stale'
    }
    if (this.workerRuntimeId === null) {
      this.workerRuntimeId = runtimeId
      return 'same'
    }
    if (this.workerRuntimeId === runtimeId) {
      return 'same'
    }
    // Worker restarted with a fresh runtimeId: retire the old ID and reset monotonic stamps.
    this.retiredRuntimeIds.add(this.workerRuntimeId)
    this.workerRuntimeId = runtimeId
    this.restartEpoch += 1
    this.currentScope = null
    this.clearAllBlocks()
    return 'restarted'
  }

  private resolveBoundWorkspaceId(scopeKey: string): string | null {
    if (scopeKey === GLOBAL_SCOPE_KEY) {
      return this.currentScope?.workspaceId ?? null
    }
    return this.currentScope?.scopeKey === scopeKey ? this.currentScope.workspaceId : null
  }

  private createBoundHelpers(binding: ScopeBinding | null): BlockViewHelpers {
    const isScopeStillActive = (): { ok: true; generation: number; workspaceId: string | null } | { ok: false } => {
      if (this.disposed) {
        return { ok: false }
      }
      const live = this.currentScope
      if (binding !== null) {
        if (!live || live.generation !== binding.generation) {
          return { ok: false }
        }
        if (binding.scopeKey !== GLOBAL_SCOPE_KEY && live.scopeKey !== binding.scopeKey) {
          return { ok: false }
        }
        return { ok: true, generation: binding.generation, workspaceId: binding.workspaceId }
      }
      if (!live) {
        return { ok: false }
      }
      return { ok: true, generation: live.generation, workspaceId: live.workspaceId }
    }

    return {
      // Must call openExternal synchronously inside the user-gesture stack (never via Worker).
      openExternal: (url: string) => {
        if (!this.openExternalFn) {
          return Promise.resolve({ opened: false, reason: 'consent-unavailable' })
        }
        return this.openExternalFn(url)
      },
      requestRefresh: (blockId: BlockId) => this.requestBlockRefresh(blockId),
      getStorage: async <T = unknown>(key: string): Promise<T | null> => {
        if (!this.storage) {
          return null
        }
        const value = await this.storage.get(key)
        return value as T | null
      },
      setStorage: async (key: string, value: unknown): Promise<void> => {
        if (!this.storage) {
          return
        }
        await this.storage.set(key, value as JsonValue)
      },
      focusTerminal: async (terminalId: string): Promise<ActionFocusTerminalResult> => {
        const active = isScopeStillActive()
        if (!active.ok || !active.workspaceId) {
          return { ok: false, error: 'Scope changed' }
        }
        try {
          const res = (await this.bridge.request(IPC_METHODS.ACTION_FOCUS_TERMINAL, {
            expectedGeneration: active.generation,
            targetWorkspaceId: active.workspaceId,
            terminalId
          })) as ActionFocusTerminalResult | null
          return res ?? { ok: false, error: 'Empty response' }
        } catch (err) {
          return { ok: false, error: safeTruncateErrorMessage(err) }
        }
      },
      resumeSession: async (params): Promise<ActionResumeSessionResult> => {
        const active = isScopeStillActive()
        if (!active.ok || !active.workspaceId) {
          return { ok: false, error: 'Scope changed' }
        }
        try {
          const res = (await this.bridge.request(IPC_METHODS.ACTION_RESUME_SESSION, {
            expectedGeneration: active.generation,
            targetWorkspaceId: active.workspaceId,
            agent: params.agent,
            resumeSessionId: params.resumeSessionId
          })) as ActionResumeSessionResult | null
          return res ?? { ok: false, error: 'Empty response' }
        } catch (err) {
          return { ok: false, error: safeTruncateErrorMessage(err) }
        }
      },
      resumeInNewWorktree: async (params): Promise<ActionResumeInWorktreeResult> => {
        const active = isScopeStillActive()
        if (!active.ok || !active.workspaceId) {
          return { ok: false, status: 'failed', error: 'Scope changed' }
        }
        try {
          const res = (await this.bridge.request(IPC_METHODS.ACTION_RESUME_IN_WORKTREE, {
            expectedGeneration: active.generation,
            targetWorkspaceId: active.workspaceId,
            agent: params.agent,
            resumeSessionId: params.resumeSessionId,
            ...(params.title ? { title: params.title } : {})
          })) as ActionResumeInWorktreeResult | null
          return res ?? { ok: false, status: 'failed', error: 'Empty response' }
        } catch (err) {
          return { ok: false, status: 'failed', error: safeTruncateErrorMessage(err) }
        }
      },
      runHostCommand: async (action: AllowedHostCommandAction): Promise<ActionRunCommandResult> => {
        const active = isScopeStillActive()
        if (!active.ok) {
          return { ok: false, error: 'Scope changed' }
        }
        try {
          const res = (await this.bridge.request(IPC_METHODS.ACTION_RUN_COMMAND, {
            expectedGeneration: active.generation,
            targetWorkspaceId: active.workspaceId,
            action
          })) as ActionRunCommandResult | null
          return res ?? { ok: false, error: 'Empty response' }
        } catch (err) {
          return { ok: false, error: safeTruncateErrorMessage(err) }
        }
      },
      copyText: (text: string) => copyTextToClipboard(text),
      getHostHistory: async (range: HostTrendRange): Promise<HostHistoryIpcResponse | null> => {
        if (this.disposed) {
          return null
        }
        const activeBefore = isScopeStillActive()
        if (!activeBefore.ok) {
          return null
        }
        try {
          const raw = await this.bridge.request(IPC_METHODS.HOST_GET_HISTORY, { range })
          if (this.disposed) {
            return null
          }
          const parsed = extractHostHistoryResponse(raw)
          if (!parsed) {
            return null
          }
          if (this.workerRuntimeId !== null && parsed.runtimeId !== this.workerRuntimeId) {
            return null
          }
          const activeAfter = isScopeStillActive()
          if (!activeAfter.ok) {
            return null
          }
          const liveScope = this.currentScope
          if (liveScope !== null) {
            if (parsed.generation !== liveScope.generation || parsed.scopeKey !== liveScope.scopeKey) {
              return null
            }
          }
          if (
            binding !== null &&
            binding.scopeKey !== GLOBAL_SCOPE_KEY &&
            (parsed.scopeKey !== binding.scopeKey || parsed.generation !== binding.generation)
          ) {
            return null
          }
          return parsed
        } catch {
          return null
        }
      }
    }
  }

  private clearBlockStale(blockId: BlockId, section?: HTMLElement): void {
    const timer = this.staleTimers.get(blockId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.staleTimers.delete(blockId)
    }
    const target = section ?? this.blockElements.get(blockId)?.section
    if (target) {
      if (typeof target.removeAttribute === 'function') {
        target.removeAttribute('data-stale')
      }
      setSectionInert(target, false)
    }
  }

  private markBlockStale(blockId: BlockId, expectedGeneration: number): void {
    const elements = this.blockElements.get(blockId)
    if (!elements) {
      return
    }
    elements.section.setAttribute('data-stale', 'true')
    setSectionInert(elements.section, true)

    const existing = this.staleTimers.get(blockId)
    if (existing !== undefined) {
      clearTimeout(existing)
    }
    const timer = setTimeout(() => {
      this.staleTimers.delete(blockId)
      if (this.disposed) {
        return
      }
      const rendered = this.lastRendered.get(blockId)
      if (rendered && rendered.generation < expectedGeneration) {
        this.clearBlock(blockId)
      }
    }, this.staleClearMs)
    this.staleTimers.set(blockId, timer)
  }

  private applyScopeChange(scope: ActiveScope): void {
    if (this.currentScope && scope.generation < this.currentScope.generation) {
      return
    }
    const prevScopeKey = this.currentScope?.scopeKey ?? null
    this.currentScope = scope

    // Hydrate workspaceId on any matching rendered block that arrived before this scope was hydrated.
    for (const rendered of this.lastRendered.values()) {
      if (
        rendered.binding.workspaceId === null &&
        rendered.generation === scope.generation &&
        (rendered.scopeKey === GLOBAL_SCOPE_KEY || rendered.scopeKey === scope.scopeKey)
      ) {
        rendered.binding.workspaceId = scope.workspaceId
      }
    }

    if (prevScopeKey !== null && prevScopeKey !== scope.scopeKey) {
      for (const blockId of this.blockIds) {
        const rendered = this.lastRendered.get(blockId)
        if (
          rendered &&
          rendered.scopeKey !== GLOBAL_SCOPE_KEY &&
          rendered.scopeKey !== scope.scopeKey
        ) {
          if (scope.workspaceId === null) {
            this.clearBlock(blockId)
          } else {
            this.markBlockStale(blockId, scope.generation)
          }
        }
      }
    }
  }

  private clearBlock(blockId: BlockId): void {
    this.clearBlockStale(blockId)
    this.lastRendered.delete(blockId)
    const elements = this.blockElements.get(blockId)
    if (elements) {
      clearChildren(elements.body)
      setSectionHidden(elements.section, true)
      elements.section.setAttribute('data-status', 'hidden')
    }
  }

  private clearAllBlocks(): void {
    for (const blockId of this.blockIds) {
      this.clearBlock(blockId)
    }
    this.lastRendered.clear()
  }

  private shouldAcceptSnapshot(
    blockId: BlockId,
    snapshot: BlockSnapshot,
    allowSameVersion: boolean
  ): boolean {
    if (snapshot.scopeKey !== GLOBAL_SCOPE_KEY && this.currentScope !== null) {
      if (snapshot.generation < this.currentScope.generation) {
        return false
      }
      if (
        snapshot.generation === this.currentScope.generation &&
        snapshot.scopeKey !== this.currentScope.scopeKey
      ) {
        return false
      }
    }

    const prev = this.lastRendered.get(blockId)
    if (!prev) {
      return true
    }
    if (snapshot.generation < prev.generation) {
      return false
    }
    if (snapshot.generation === prev.generation) {
      if (snapshot.version < prev.version) {
        return false
      }
      if (!allowSameVersion && snapshot.version === prev.version) {
        return false
      }
    }
    return true
  }

  private ensureBlockSection(blockId: BlockId): BlockElements {
    const existing = this.blockElements.get(blockId)
    if (existing) {
      return existing
    }

    const section = this.doc.createElement('section')
    section.className = 'sc-block'
    section.setAttribute('data-block-id', blockId)
    section.setAttribute('data-status', 'hidden')
    setSectionHidden(section, true)

    const header = this.doc.createElement('header')
    header.className = 'sc-block-header'

    const title = this.doc.createElement('h3')
    title.className = 'sc-block-title'
    title.textContent = this.views[blockId]?.title ?? BLOCK_TITLES[blockId]
    header.appendChild(title)

    const body = this.doc.createElement('div')
    body.className = 'sc-block-body'

    section.appendChild(header)
    section.appendChild(body)
    this.rootElement.appendChild(section)

    const entry: BlockElements = { section, title, body }
    this.blockElements.set(blockId, entry)
    return entry
  }

  private renderStatusCard(
    blockId: BlockId,
    container: HTMLElement,
    kind: 'error' | 'degraded',
    message: string
  ): void {
    clearChildren(container)
    this.appendStatusCard(blockId, container, kind, message)
  }

  private appendStatusCard(
    blockId: BlockId,
    container: HTMLElement,
    kind: 'error' | 'degraded',
    message: string
  ): void {
    const box = this.doc.createElement('div')
    box.className = kind === 'error' ? 'sc-block-error' : 'sc-block-degraded'
    box.setAttribute('role', kind === 'error' ? 'alert' : 'status')

    const textEl = this.doc.createElement('span')
    textEl.className = 'sc-status-message'
    textEl.textContent = message

    const retryBtn = this.doc.createElement('button')
    retryBtn.className = 'sc-retry-btn'
    retryBtn.setAttribute('type', 'button')
    retryBtn.setAttribute('data-action', 'retry')
    retryBtn.setAttribute('data-block-id', blockId)
    retryBtn.textContent = 'Retry'
    retryBtn.addEventListener('click', () => {
      void this.helpers.requestRefresh(blockId)
    })

    box.appendChild(textEl)
    box.appendChild(retryBtn)
    container.appendChild(box)
  }

  private renderPlaceholder(container: HTMLElement, snapshot: BlockSnapshot): void {
    const wrap = this.doc.createElement('div')
    wrap.className = 'sc-placeholder'

    const meta = this.doc.createElement('div')
    meta.className = 'sc-placeholder-meta'
    meta.textContent = `scope ${snapshot.scopeKey} · gen ${snapshot.generation} · v${snapshot.version}`
    wrap.appendChild(meta)

    if (snapshot.data !== null && snapshot.data !== undefined) {
      const pre = this.doc.createElement('pre')
      pre.className = 'sc-placeholder-pre'
      pre.textContent = safePreviewText(snapshot.data)
      wrap.appendChild(pre)
    }

    container.appendChild(wrap)
  }

  private showNotice(message: string): void {
    if (!this.noticeEl) {
      const el = this.doc.createElement('div')
      el.className = 'sc-panel-notice'
      el.setAttribute('role', 'status')
      this.noticeEl = el
      if (this.rootElement.firstChild) {
        this.rootElement.insertBefore(el, this.rootElement.firstChild)
      } else {
        this.rootElement.appendChild(el)
      }
    }
    this.noticeEl.textContent = message
  }

  private clearNotice(): void {
    if (this.noticeEl && this.noticeEl.parentNode) {
      this.noticeEl.parentNode.removeChild(this.noticeEl)
    }
    this.noticeEl = null
  }

  private async runPresenceLoop(): Promise<void> {
    let backoffMs = this.initialBackoffMs
    let hadFailure = false

    while (!this.disposed) {
      const currentLease = this.leaseGeneration
      const controller = new AbortController()
      this.presenceAbort = controller

      try {
        const raw = await this.bridge.request(
          IPC_METHODS.PRESENCE,
          {
            clientId: this.clientId,
            leaseGeneration: currentLease,
            pollMs: this.pollMs
          },
          {
            signal: controller.signal,
            timeoutMs: this.presenceTimeoutMs
          }
        )
        if (this.disposed) {
          break
        }
        this.leaseGeneration = currentLease + 1
        backoffMs = this.initialBackoffMs
        const rtStatus = this.observeWorkerRuntimeId(extractPresenceRuntimeId(raw))
        if (rtStatus === 'restarted' || hadFailure) {
          hadFailure = false
          void this.loadInitialSnapshots()
        }
        // Renew immediately after a normal long-poll return.
      } catch {
        if (this.disposed) {
          break
        }
        hadFailure = true
        this.leaseGeneration = currentLease + 1
        try {
          await this.sleepFn(backoffMs, controller.signal)
        } catch {
          break
        }
        backoffMs = Math.min(backoffMs * 2, this.maxBackoffMs)
      } finally {
        if (this.presenceAbort === controller) {
          this.presenceAbort = null
        }
      }
    }
  }
}

export function ensureStylesheet(doc: Document, href?: string): HTMLLinkElement | null {
  const head = doc.head
  if (!head) {
    return null
  }
  const existing = doc.querySelector?.(`link[${STYLESHEET_ATTR}="true"]`)
  if (existing) {
    return existing as HTMLLinkElement
  }

  const link = doc.createElement('link') as HTMLLinkElement
  link.setAttribute('rel', 'stylesheet')
  link.setAttribute('href', href ?? resolveStylesheetHref())
  link.setAttribute(STYLESHEET_ATTR, 'true')
  head.appendChild(link)
  return link
}

export function mountPanel(views?: Readonly<Partial<Record<BlockId, BlockView<any>>>>): PanelShell | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null
  }
  const orcaApi = (window as unknown as { orca?: typeof orca }).orca
  if (!orcaApi?.plugin) {
    return null
  }

  ensureStylesheet(document)

  const root = document.getElementById('summary-card-root') ?? createRootElement(document)
  const openExternal: OpenExternalFn | undefined = orcaApi.shell
    ? (url: string) => orcaApi.shell!.openExternal(url)
    : undefined

  const defaultViews: Partial<Record<BlockId, BlockView<any>>> = {
    context: createContextView(document),
    'workspace-repos': createWorkspaceReposView({
      documentRef: document,
      onToggleAdditional: async (workspaceId, expanded) => {
        await orcaApi.plugin.request(IPC_METHODS.WORKSPACE_REPOS_SET_EXPANDED, {
          workspaceId,
          expanded
        })
      }
    }),
    'issues-and-prs': createIssuesAndPrsView({
      documentRef: document,
      onIssueRead: async (readKey, commentCount) => {
        await orcaApi.plugin.request(IPC_METHODS.ISSUES_MARK_READ, {
          readKey,
          commentCount
        })
      }
    }),
    'tasks-and-threads': createTasksAndThreadsView(document),
    quota: createQuotaView({ documentRef: document }),
    machine: createMachineView({ documentRef: document })
  }

  const shell = new PanelShell({
    rootElement: root,
    bridge: orcaApi.plugin,
    views: { ...defaultViews, ...(views ?? {}) },
    documentRef: document,
    storage: orcaApi.storage,
    openExternal
  })

  const teardown = (): void => {
    shell.dispose()
  }
  window.addEventListener('pagehide', teardown, { once: true })

  void shell.start()
  return shell
}

function createRootElement(doc: Document): HTMLElement {
  const root = doc.createElement('main')
  root.setAttribute('id', 'summary-card-root')
  root.className = 'sc-root'
  doc.body.appendChild(root)
  return root
}

function resolveStylesheetHref(): string {
  try {
    return new URL('./styles.css', import.meta.url).href
  } catch {
    return './styles.css'
  }
}

function setSectionHidden(section: HTMLElement, hidden: boolean): void {
  section.hidden = hidden
  if (hidden) {
    section.setAttribute('hidden', '')
  } else {
    section.removeAttribute('hidden')
  }
}

function clearChildren(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function safePreviewText(data: unknown): string {
  try {
    const raw = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
    if (typeof raw !== 'string') {
      return ''
    }
    return raw.length > MAX_PLACEHOLDER_JSON_CHARS
      ? `${raw.slice(0, MAX_PLACEHOLDER_JSON_CHARS)}…`
      : raw
  } catch {
    return '[unserializable data]'
  }
}

function createClientId(): string {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `panel-${randomPart}`
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error('aborted'))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isBlockSnapshot(value: unknown): value is BlockSnapshot {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const rec = value as Record<string, unknown>
  return (
    isBlockId(rec.blockId) &&
    (rec.status === 'ready' ||
      rec.status === 'hidden' ||
      rec.status === 'degraded' ||
      rec.status === 'error') &&
    typeof rec.scopeKey === 'string' &&
    typeof rec.generation === 'number' &&
    typeof rec.version === 'number' &&
    typeof rec.updatedAt === 'number'
  )
}

function extractBlockUpdatedEvent(
  payload: unknown
): { readonly runtimeId?: string; readonly snapshot: BlockSnapshot } | null {
  if (typeof payload !== 'object' || payload === null) {
    return null
  }
  const rec = payload as Partial<BlockUpdatedEvent>
  if (!isBlockSnapshot(rec.snapshot)) {
    return null
  }
  return {
    ...(typeof rec.runtimeId === 'string' && rec.runtimeId ? { runtimeId: rec.runtimeId } : {}),
    snapshot: rec.snapshot
  }
}

function extractScopeChangedEvent(
  payload: unknown
): { readonly runtimeId?: string; readonly scope: ActiveScope } | null {
  if (typeof payload !== 'object' || payload === null) {
    return null
  }
  const rec = payload as Partial<ScopeChangedEvent>
  const scope = rec.scope
  if (
    typeof scope === 'object' &&
    scope !== null &&
    typeof scope.scopeKey === 'string' &&
    typeof scope.generation === 'number'
  ) {
    return {
      ...(typeof rec.runtimeId === 'string' && rec.runtimeId ? { runtimeId: rec.runtimeId } : {}),
      scope
    }
  }
  return null
}

function extractPresenceRuntimeId(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined
  }
  const id = (raw as Partial<PresenceResponse>).runtimeId
  return typeof id === 'string' && id ? id : undefined
}

function extractSnapshotGetAllResponse(raw: unknown): SnapshotGetAllResponse | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.snapshots !== 'object' || rec.snapshots === null) {
    return null
  }
  return raw as SnapshotGetAllResponse
}

function extractBlockRefreshResponse(raw: unknown): BlockRefreshResponse | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.ok !== 'boolean') {
    return null
  }
  return {
    ok: rec.ok,
    ...(typeof rec.runtimeId === 'string' && rec.runtimeId ? { runtimeId: rec.runtimeId } : {}),
    snapshot: isBlockSnapshot(rec.snapshot) ? rec.snapshot : null,
    ...(typeof rec.error === 'string' ? { error: rec.error } : {})
  }
}

function isValidHistorySeries(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const rec = value as Record<string, unknown>
  return Array.isArray(rec.avg) && Array.isArray(rec.max)
}

function extractHostHistoryResponse(raw: unknown): HostHistoryIpcResponse | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.ok !== 'boolean' ||
    typeof rec.runtimeId !== 'string' ||
    !rec.runtimeId ||
    typeof rec.scopeKey !== 'string' ||
    typeof rec.generation !== 'number' ||
    !Number.isFinite(rec.generation) ||
    typeof rec.hostLabel !== 'string'
  ) {
    return null
  }
  if (rec.diskVolumeKey !== null && typeof rec.diskVolumeKey !== 'string') {
    return null
  }
  if (rec.history !== null) {
    if (typeof rec.history !== 'object' || Array.isArray(rec.history)) {
      return null
    }
    const h = rec.history as Record<string, unknown>
    if (
      typeof h.range !== 'string' ||
      typeof h.stepSec !== 'number' ||
      typeof h.windowSec !== 'number' ||
      typeof h.startMs !== 'number' ||
      typeof h.endMs !== 'number' ||
      typeof h.recordedSec !== 'number' ||
      !Array.isArray(h.timestamps) ||
      !isValidHistorySeries(h.cpu) ||
      !isValidHistorySeries(h.gpu) ||
      !isValidHistorySeries(h.memory) ||
      !isValidHistorySeries(h.disk)
    ) {
      return null
    }
  }
  return {
    ok: rec.ok,
    runtimeId: rec.runtimeId,
    scopeKey: rec.scopeKey,
    generation: rec.generation,
    hostLabel: rec.hostLabel,
    diskVolumeKey: rec.diskVolumeKey as string | null,
    history: rec.history as HostHistoryIpcResponse['history']
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      mountPanel()
    }, { once: true })
  } else {
    mountPanel()
  }
}
