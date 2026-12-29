import type { ActiveScope } from '../../core/block-contract.ts'
import {
  runOrcaJson as defaultRunOrcaJson,
  withEnvironmentArgs
} from '../../core/orca-cli.ts'
import {
  isResumeSupportedAgent,
  type AgentListEntry,
  type AgentRawState,
  type SideChatItem,
  type SideChatsData,
  type SideChatState
} from './types.ts'

/** Host `agents.list` returns at most 50 entries per workspace. */
export const AGENTS_LIST_HOST_CAP = 50
/** Per-block IPC storage ceiling for side-chat items. */
export const MAX_STORED_SIDE_CHATS = 20
/** Defensive cap on stored chat titles so snapshots stay well under the 32 KiB block limit. */
const MAX_STORED_TITLE_CHARS = 256

const STATE_PRIORITY: Record<SideChatState, number> = {
  waiting: 0,
  working: 1,
  failed: 2,
  done: 3
}

export interface SideChatsHostAdapter {
  listAgents(workspaceId?: string): Promise<readonly AgentListEntry[]>
}

export function normalizeSideChatState(state: AgentRawState | 'error'): SideChatState {
  if (state === 'failed' || state === 'error') {
    return 'failed'
  }
  if (state === 'blocked' || state === 'waiting') {
    return 'waiting'
  }
  if (state === 'done') {
    return 'done'
  }
  return 'working'
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function clampTitle(value: string): string {
  if (value.length <= MAX_STORED_TITLE_CHARS) {
    return value
  }
  return `${value.slice(0, MAX_STORED_TITLE_CHARS - 1)}…`
}

function isIdentifiableEntry(entry: AgentListEntry): boolean {
  return (
    nonEmptyTrimmed(entry.title) !== null ||
    nonEmptyTrimmed(entry.sessionId) !== null ||
    nonEmptyTrimmed(entry.terminalId) !== null
  )
}

function resolveItemTitle(entry: AgentListEntry): string {
  const title =
    nonEmptyTrimmed(entry.title) ??
    nonEmptyTrimmed(entry.task?.title) ??
    nonEmptyTrimmed(entry.agent) ??
    nonEmptyTrimmed(entry.sessionId) ??
    nonEmptyTrimmed(entry.terminalId) ??
    'Untitled chat'
  return clampTitle(title)
}

function compareSideChatItems(a: SideChatItem, b: SideChatItem): number {
  const priorityDiff = STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state]
  if (priorityDiff !== 0) {
    return priorityDiff
  }
  const timeDiff = b.stateStartedAt - a.stateStartedAt
  if (timeDiff !== 0) {
    return timeDiff
  }
  return a.title.localeCompare(b.title)
}

export interface SideChatItemMetadata {
  readonly isFork?: boolean
  readonly forkedFromTitle?: string | null
  readonly resumeSessionId?: string | null
  readonly agent?: string | null
  readonly model?: string | null
  readonly switchedFromAgent?: string | null
  readonly switchedFromModel?: string | null
  readonly title?: string | null
}

export interface CollectSideChatsOptions {
  readonly excludeSessionIds?: ReadonlySet<string>
  readonly rawAgents?: readonly AgentListEntry[]
  readonly metadataBySessionId?: ReadonlyMap<string, SideChatItemMetadata>
}

export function isSelectorNotFoundError(err: unknown): boolean {
  if (typeof err === 'string') {
    return err.toLowerCase().includes('selector_not_found')
  }
  if (!err || typeof err !== 'object') {
    return false
  }
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string' && code.toLowerCase() === 'selector_not_found') {
    return true
  }
  const message = (err as { message?: unknown }).message
  return typeof message === 'string' && message.toLowerCase().includes('selector_not_found')
}

function filterFallbackAgentsForWorkspace(
  entries: readonly AgentListEntry[],
  workspaceId: string
): readonly AgentListEntry[] {
  return entries.filter((entry) => {
    const entryWs =
      nonEmptyTrimmed((entry as { workspaceId?: string | null }).workspaceId) ??
      nonEmptyTrimmed((entry as { workspaceListId?: string | null }).workspaceListId)
    return entryWs === null || entryWs === workspaceId
  })
}

interface RemoteAgentListResponse {
  readonly ok?: unknown
  readonly result?: {
    readonly agents?: ReadonlyArray<{
      readonly orcaSessionId?: unknown
      readonly title?: unknown
      readonly agent?: unknown
      readonly state?: unknown
      readonly mainAgentState?: unknown
      readonly updatedAt?: unknown
      readonly stateStartedAt?: unknown
    }>
  }
}

function normalizeRemoteRawState(raw: unknown): AgentRawState {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'working' || s === 'running' || s === 'in_progress') {
    return 'working'
  }
  if (s === 'blocked' || s === 'waiting' || s === 'needs_input') {
    return 'waiting'
  }
  if (s === 'failed' || s === 'error') {
    return 'failed'
  }
  return 'done'
}

/**
 * Fetches workspace agents via Host API `agents.list(workspaceId)` locally, or via
 * Orca's paired remote CLI `orca agent list --worktree <selector> --environment <envId> --json`
 * on paired remote hosts (avoiding `selector_not_found` noise on remote workspaces).
 * Unpaired / unindexed remote scopes gracefully fall back to parameterless `agents.list()`
 * or `null` so no red error box ever appears.
 */
export async function listWorkspaceAgentsWithFallback(
  adapter: SideChatsHostAdapter,
  scope: ActiveScope,
  options: {
    readonly runOrcaJson?: <T>(
      args: readonly string[],
      opts?: {
        readonly timeoutMs?: number
        readonly signal?: AbortSignal
        readonly priority?: 'high' | 'normal'
      }
    ) => Promise<T>
    readonly signal?: AbortSignal
  } = {}
): Promise<readonly AgentListEntry[] | null> {
  if (!scope.workspaceId) {
    return null
  }
  const isRemoteScope = scope.isRemote || !scope.hostConfirmedLocal
  if (isRemoteScope && scope.environmentId && scope.worktreeSelector) {
    const runJson = options.runOrcaJson ?? defaultRunOrcaJson
    try {
      const response = await runJson<RemoteAgentListResponse>(
        withEnvironmentArgs(
          ['agent', 'list', '--worktree', scope.worktreeSelector, '--json'],
          scope.environmentId
        ),
        { timeoutMs: 2_500, signal: options.signal, priority: 'high' }
      )
      const list = response?.result?.agents
      if (!Array.isArray(list)) {
        return []
      }
      const entries: AgentListEntry[] = []
      for (const item of list) {
        if (!item || typeof item !== 'object') {
          continue
        }
        const sid = nonEmptyTrimmed(typeof item.orcaSessionId === 'string' ? item.orcaSessionId : null)
        const title = nonEmptyTrimmed(typeof item.title === 'string' ? item.title : null)
        const agent = nonEmptyTrimmed(typeof item.agent === 'string' ? item.agent : null)
        if (!sid && !title) {
          continue
        }
        const rawTs =
          typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
            ? item.updatedAt
            : typeof item.stateStartedAt === 'number' && Number.isFinite(item.stateStartedAt)
              ? item.stateStartedAt
              : 0
        entries.push({
          terminalId: null,
          title,
          agent,
          state: normalizeRemoteRawState(item.state ?? item.mainAgentState),
          stateStartedAt: rawTs,
          sessionId: sid
        })
      }
      return entries
    } catch {
      return null
    }
  }

  try {
    return await adapter.listAgents(scope.workspaceId)
  } catch (err) {
    if (!isRemoteScope && !isSelectorNotFoundError(err)) {
      throw err
    }
    try {
      const fallback = await adapter.listAgents()
      return filterFallbackAgentsForWorkspace(fallback, scope.workspaceId)
    } catch {
      return null
    }
  }
}

/**
 * Collects other identifiable chats in the active workspace via `agents.list`.
 * When `excludeSessionIds` is provided (from orchestration lineage),
 * strictly excludes ancestor/current/descendant dispatched sessions so sibling and
 * forked chats remain.
 * Returns `null` when no workspace is active or no other chats remain after filtering.
 */
export async function collectSideChats(
  adapter: SideChatsHostAdapter,
  scope: ActiveScope,
  options: CollectSideChatsOptions = {}
): Promise<SideChatsData | null> {
  if (!scope.workspaceId) {
    return null
  }

  const rawAgents = options.rawAgents ?? (await listWorkspaceAgentsWithFallback(adapter, scope))
  if (rawAgents === null) {
    return null
  }
  const activeSessionId = nonEmptyTrimmed(scope.sessionId)
  const excludeSessionIds = options.excludeSessionIds
  const metadataBySessionId = options.metadataBySessionId

  const filtered: SideChatItem[] = []
  for (let i = 0; i < rawAgents.length; i += 1) {
    const entry = rawAgents[i]
    if (!entry) {
      continue
    }

    if (!isIdentifiableEntry(entry)) {
      continue
    }

    const entrySessionId = nonEmptyTrimmed(entry.sessionId)
    if (activeSessionId !== null && entrySessionId === activeSessionId) {
      continue
    }
    if (
      entrySessionId !== null &&
      excludeSessionIds !== undefined &&
      excludeSessionIds.has(entrySessionId)
    ) {
      continue
    }

    const meta = entrySessionId !== null ? metadataBySessionId?.get(entrySessionId) : undefined
    const entryTerminalId = nonEmptyTrimmed(entry.terminalId)
    const stateStartedAt =
      typeof entry.stateStartedAt === 'number' && Number.isFinite(entry.stateStartedAt)
        ? entry.stateStartedAt
        : 0
    const agent = nonEmptyTrimmed(entry.agent) ?? nonEmptyTrimmed(meta?.agent)
    const resumeSessionId =
      meta !== undefined && 'resumeSessionId' in meta
        ? nonEmptyTrimmed(meta.resumeSessionId)
        : entrySessionId
    const canResume = Boolean(resumeSessionId && isResumeSupportedAgent(agent))
    const resolvedTitle = nonEmptyTrimmed(entry.title)
      ? clampTitle(nonEmptyTrimmed(entry.title)!)
      : nonEmptyTrimmed(meta?.title)
        ? clampTitle(nonEmptyTrimmed(meta!.title)!)
        : resolveItemTitle(entry)

    filtered.push({
      id: entrySessionId ?? entryTerminalId ?? `chat-${i}`,
      title: resolvedTitle,
      agent,
      state: normalizeSideChatState(entry.state),
      stateStartedAt,
      sessionId: entrySessionId,
      terminalId: entryTerminalId,
      ...(meta?.isFork
        ? {
            isFork: true,
            forkedFromTitle: nonEmptyTrimmed(meta.forkedFromTitle)
          }
        : {}),
      resumeSessionId,
      canResume
    })
  }

  if (filtered.length === 0) {
    return null
  }

  filtered.sort(compareSideChatItems)

  const totalCount = filtered.length
  const items = filtered.slice(0, MAX_STORED_SIDE_CHATS)
  const truncated = rawAgents.length >= AGENTS_LIST_HOST_CAP || totalCount > MAX_STORED_SIDE_CHATS

  if (activeSessionId === null) {
    return {
      items,
      totalCount,
      truncated,
      scopeNote: 'All identifiable chats in this workspace'
    }
  }

  return {
    items,
    totalCount,
    truncated
  }
}
