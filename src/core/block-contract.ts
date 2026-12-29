/**
 * Core contracts shared by the worker scheduler, fault isolator, panel shell,
 * and all 7 modular summary-card blocks.
 */

import type { HostTrendRange } from '../blocks/machine/types.ts'
import type { HostHistoryIpcResponse } from './ipc.ts'

export const BLOCK_IDS = [
  'context',
  'workspace-repos',
  'issues-and-prs',
  'tasks-and-threads',
  'quota',
  'machine',
  'status-bar'
] as const

export type BlockId = (typeof BLOCK_IDS)[number]

export const PANEL_BLOCK_IDS: readonly BlockId[] = [
  'workspace-repos',
  'tasks-and-threads',
  'issues-and-prs',
  'context',
  'quota',
  'machine'
] as const

export type BlockStatus = 'ready' | 'hidden' | 'degraded' | 'error'

/** Hard per-block serialized payload limits (well under Orca's 256 KiB / 10,000 objects / 100 depth caps). */
export const MAX_BLOCK_SNAPSHOT_BYTES = 32 * 1024
export const MAX_BLOCK_SNAPSHOT_OBJECTS = 1_000
export const MAX_BLOCK_SNAPSHOT_DEPTH = 32
export const MAX_BLOCK_ERROR_MESSAGE_CHARS = 512
export const MAX_AGGREGATE_SNAPSHOT_BYTES = 220 * 1024
export const MAX_AGGREGATE_SNAPSHOT_OBJECTS = 8_000

/** Special scopeKey used by global (scope-independent) blocks such as Quota. */
export const GLOBAL_SCOPE_KEY = 'global'

/** Default per-block execution timeout before the fault isolator aborts the run. */
export const DEFAULT_BLOCK_TIMEOUT_MS = 3_000

/** Authoritative workspace, host, and thread identity owned by core context-bus. */
export interface ActiveScope {
  /** Unique identifier of the active worker process instance (changes on worker restart). */
  readonly runtimeId: string
  readonly workspaceId: string | null
  readonly workspaceName: string | null
  readonly workspacePath: string | null
  readonly branch: string | null
  readonly hostId: string | null
  readonly hostLabel: string
  readonly isRemote: boolean
  /** True only when the workspace host is confirmed local via workspaceIndex (or no workspace). */
  readonly hostConfirmedLocal: boolean
  /** Resolved paired Orca server environment ID (`env.id`) for `--environment` CLI calls; null on local or unresolvable hosts. */
  readonly environmentId?: string | null
  /** Execution-host worktree selector ready for `orca ... --worktree <selector>` (normalizes remote runtime identity to local). */
  readonly worktreeSelector?: string | null
  readonly sessionId: string | null
  readonly sessionTitle: string | null
  readonly agent: string | null
  /** Stable composite key for per-scope deduplication and cache isolation. */
  readonly scopeKey: string
  /** Monotonically increasing generation incremented on every scope change. */
  readonly generation: number
}

/** Uniform state envelope every block emits to the panel shell. */
export interface BlockSnapshot<T = unknown> {
  readonly blockId: BlockId
  readonly status: BlockStatus
  readonly scopeKey: string
  readonly generation: number
  readonly version: number
  readonly updatedAt: number
  readonly data: T | null
  readonly errorMessage?: string
  readonly degradedReason?: string
  readonly truncated?: boolean
}

/** Read-only summary published by the Quota block for the Status Bar block. */
export interface QuotaSummarySnapshot {
  readonly available: boolean
  readonly provider: string | null
  readonly windowLabel: string | null
  readonly remainingPercent: number | null
  readonly resetsAt: number | null
  readonly stale: boolean
  readonly updatedAt: number
}

export interface ThreadIdentityPatch {
  readonly sessionId: string | null
  readonly sessionTitle: string | null
  readonly agent: string | null
}

export type Unsubscribe = () => void

/**
 * Cross-block read-only bus owned by core.
 * Blocks must never import each other's internal state directly.
 */
export interface SharedReadBus {
  getScope(): ActiveScope
  onScopeChange(listener: (scope: ActiveScope) => void): Unsubscribe
  /**
   * Enriches the active scope's thread identity only if workspaceId AND generation still match
   * the authoritative confirmed-local workspace, preventing stale cross-generation overwrites.
   */
  updateThreadIdentity(
    expectedWorkspaceId: string | null,
    expectedGeneration: number,
    patch: ThreadIdentityPatch
  ): boolean
  getQuotaSummary(): QuotaSummarySnapshot | null
  setQuotaSummary(summary: QuotaSummarySnapshot | null): void
  onQuotaSummaryChange(listener: (summary: QuotaSummarySnapshot | null) => void): Unsubscribe
  /** Matches an event workspace identifier (exact ID, selector, or local normalized ::path) against the active scope. */
  matchesActiveWorkspace?(candidate: {
    readonly workspaceId?: string | null
    readonly workspaceListId?: string | null
  }): boolean
}

export interface BlockCollectContext {
  readonly scope: ActiveScope
  readonly signal: AbortSignal
  readonly bus: SharedReadBus
  readonly manual: boolean
}

export interface BlockCollectResult<T = unknown> {
  readonly status: BlockStatus
  readonly data: T | null
  readonly errorMessage?: string
  readonly degradedReason?: string
  readonly truncated?: boolean
}

export interface BlockCollector<T = unknown> {
  readonly id: BlockId
  /** Timeout override in ms; defaults to DEFAULT_BLOCK_TIMEOUT_MS. */
  readonly timeoutMs?: number
  /** Active polling interval when panel is open; omit for event-only blocks. */
  readonly pollIntervalMs?: number
  /** Optional active polling interval when panel is open on a remote/unindexed workspace. */
  readonly remotePollIntervalMs?: number
  /** Whether this block continues running on a slow/idle schedule when panel is closed. */
  readonly keepAliveWhenPanelClosed?: boolean
  /** Optional polling interval used immediately when panel is closed (before idle backoff). */
  readonly closedPollIntervalMs?: number
  /** Optional idle polling interval when panel is closed and no recent events fired. */
  readonly idlePollIntervalMs?: number
  /** Whether a scope change should trigger immediate collection. */
  readonly refreshOnScopeChange?: boolean
  /** Collect latest state for the given scope; never throws intentionally, isolated by core regardless. */
  collect(ctx: BlockCollectContext): Promise<BlockCollectResult<T>>
  /** Optional cleanup hook called when the worker shuts down. */
  dispose?(): void
}

export type AllowedHostCommandAction =
  | 'view.tasks'
  | 'sidebar.sourceControl.toggle'
  | 'sidebar.checks.toggle'

export interface ActionFocusTerminalResult {
  readonly ok: boolean
  readonly focused?: boolean
  readonly error?: string
}

export interface ActionResumeSessionResult {
  readonly ok: boolean
  readonly terminalId?: string
  readonly started?: boolean
  readonly focused?: boolean
  readonly error?: string
}

export interface ActionResumeInWorktreeResult {
  readonly ok: boolean
  readonly status: 'resumed' | 'already-running' | 'partial-workspace-created' | 'failed'
  readonly workspaceId?: string
  readonly terminalId?: string
  readonly started?: boolean
  readonly focused?: boolean
  readonly error?: string
}

export interface ActionRunCommandResult {
  readonly ok: boolean
  readonly ran?: boolean
  readonly error?: string
}

export interface BlockViewHelpers {
  readonly openExternal: (url: string) => Promise<{ opened: boolean; reason?: string }>
  readonly requestRefresh: (blockId: BlockId) => Promise<void>
  readonly getStorage: <T = unknown>(key: string) => Promise<T | null>
  readonly setStorage: (key: string, value: unknown) => Promise<void>
  readonly focusTerminal?: (terminalId: string) => Promise<ActionFocusTerminalResult>
  readonly resumeSession?: (params: {
    readonly agent: string
    readonly resumeSessionId: string
  }) => Promise<ActionResumeSessionResult>
  readonly resumeInNewWorktree?: (params: {
    readonly agent: string
    readonly resumeSessionId: string
    readonly title?: string | null
  }) => Promise<ActionResumeInWorktreeResult>
  readonly runHostCommand?: (action: AllowedHostCommandAction) => Promise<ActionRunCommandResult>
  readonly copyText?: (text: string) => Promise<boolean>
  readonly getHostHistory?: (range: HostTrendRange) => Promise<HostHistoryIpcResponse | null>
}

export interface BlockView<T = unknown> {
  readonly id: BlockId
  readonly title: string
  render(container: HTMLElement, snapshot: BlockSnapshot<T>, helpers: BlockViewHelpers): void
  /**
   * Optional in-place DOM update hook invoked by PanelShell only when the previous
   * and incoming snapshots are both `ready` on the same `scopeKey`. Returning `true`
   * preserves existing DOM nodes and avoids rebuild flicker.
   */
  patch?(container: HTMLElement, snapshot: BlockSnapshot<T>, helpers: BlockViewHelpers): boolean
  /**
   * Optional lightweight tick hook invoked by PanelShell when an incoming snapshot
   * is deduplicated as visually identical so views with active async sub-queries
   * (such as expanded trend charts) can refresh without forcing a full DOM rebuild.
   */
  onTick?(snapshot: BlockSnapshot<T>, helpers: BlockViewHelpers): void
}

export function isBlockId(value: unknown): value is BlockId {
  return typeof value === 'string' && (BLOCK_IDS as readonly string[]).includes(value)
}

export function buildScopeKey(parts: {
  hostId: string | null
  workspaceId: string | null
  sessionId: string | null
}): string {
  return `${parts.hostId ?? 'local'}::${parts.workspaceId ?? 'none'}::${parts.sessionId ?? 'workspace'}`
}
