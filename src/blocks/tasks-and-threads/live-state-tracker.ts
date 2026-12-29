/**
 * Bounded alias-linked live state and unread-done tracker for Block 4 (Tasks & Threads).
 *
 * Bridges Orca's dual ID spaces (`agent.status.changed` carries provider native `sessionId`,
 * while `ContextBus` / `ThreadTreeNode` carry Orca internal `orcaSessionId`, `resumeSessionId`,
 * `terminalId`, and `paneKey`) so that:
 * - Focused threads never flash green (`Done · Unread`).
 * - Real-time `working | waiting -> done` transitions mark unfocused threads unread.
 * - `outcome === 'failure'` maps to `'failed'` and resists `agents.list` reporting `'done'`.
 * - Stale in-flight polls (`pollStartedAt < lastEventAt`) cannot overwrite newer events.
 * - Historical first-seen `'done'` threads default to read (`unread: false`).
 */

import type {
  SideChatState,
  TasksAndThreadsData,
  ThreadTreeNode
} from './types.ts'

export const MAX_LIVE_STATE_GROUPS = 256

export interface LiveStatusEvent {
  readonly sessionId?: string | null
  readonly terminalId?: string | null
  readonly paneKey?: string | null
  readonly state?: string | null
  readonly outcome?: string | null
  readonly receivedAt?: number
}

export interface CurrentFocusIds {
  readonly sessionId?: string | null
  readonly terminalId?: string | null
}

export interface PolledThreadState {
  readonly orcaSessionId?: string | null
  readonly nativeSessionId?: string | null
  readonly terminalId?: string | null
  readonly state: SideChatState
}

export interface MarkReadIds {
  readonly sessionId?: string | null
  readonly nativeSessionId?: string | null
  readonly terminalId?: string | null
}

export interface LiveStateTrackerOptions {
  readonly maxGroups?: number
  readonly now?: () => number
}

interface LiveStateGroup {
  readonly id: number
  readonly aliases: Set<string>
  state: SideChatState | null
  failed: boolean
  unreadDone: boolean
  lastEventAt: number
  lastPolledAt: number
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function sessKey(id: string): string {
  return `s:${id}`
}

function termKey(id: string): string {
  return `t:${id}`
}

function paneKeyOf(id: string): string {
  return `p:${id}`
}

function buildAliases(parts: {
  readonly orcaSessionId?: string | null
  readonly nativeSessionId?: string | null
  readonly sessionId?: string | null
  readonly terminalId?: string | null
  readonly paneKey?: string | null
}): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (key: string | null): void => {
    if (key && !seen.has(key)) {
      seen.add(key)
      out.push(key)
    }
  }
  const orca = nonEmpty(parts.orcaSessionId)
  const native = nonEmpty(parts.nativeSessionId)
  const sid = nonEmpty(parts.sessionId)
  const tid = nonEmpty(parts.terminalId)
  const pk = nonEmpty(parts.paneKey)
  if (orca) add(sessKey(orca))
  if (native) add(sessKey(native))
  if (sid) add(sessKey(sid))
  if (tid) add(termKey(tid))
  if (pk) add(paneKeyOf(pk))
  return out
}

function normalizeEventState(
  state: string | null | undefined,
  outcome: string | null | undefined
): SideChatState | null {
  const raw = nonEmpty(state)?.toLowerCase() ?? null
  if (raw === 'working' || raw === 'running' || raw === 'in_progress') {
    return 'working'
  }
  if (raw === 'waiting' || raw === 'blocked' || raw === 'needs_input') {
    return 'waiting'
  }
  const normalizedOutcome = nonEmpty(outcome)?.toLowerCase() ?? null
  if (normalizedOutcome === 'failure') {
    return 'failed'
  }
  if (!raw) {
    return null
  }
  if (raw === 'failed' || raw === 'error') {
    return 'failed'
  }
  if (raw === 'done' || raw === 'completed' || raw === 'succeeded' || raw === 'finished') {
    return 'done'
  }
  return null
}

function pickWinningGroupState(
  a: LiveStateGroup,
  b: LiveStateGroup
): Pick<LiveStateGroup, 'state' | 'failed' | 'unreadDone' | 'lastEventAt' | 'lastPolledAt'> {
  if (b.lastEventAt > a.lastEventAt) {
    return {
      state: b.state,
      failed: b.failed,
      unreadDone: b.unreadDone,
      lastEventAt: b.lastEventAt,
      lastPolledAt: Math.max(a.lastPolledAt, b.lastPolledAt)
    }
  }
  if (a.lastEventAt > b.lastEventAt) {
    return {
      state: a.state,
      failed: a.failed,
      unreadDone: a.unreadDone,
      lastEventAt: a.lastEventAt,
      lastPolledAt: Math.max(a.lastPolledAt, b.lastPolledAt)
    }
  }
  // Equal lastEventAt: prefer the group with real state and fresher poll timestamp.
  if (a.state === null && b.state !== null) {
    return {
      state: b.state,
      failed: b.failed,
      unreadDone: b.unreadDone,
      lastEventAt: a.lastEventAt,
      lastPolledAt: Math.max(a.lastPolledAt, b.lastPolledAt)
    }
  }
  if (b.state === null && a.state !== null) {
    return {
      state: a.state,
      failed: a.failed,
      unreadDone: a.unreadDone,
      lastEventAt: a.lastEventAt,
      lastPolledAt: Math.max(a.lastPolledAt, b.lastPolledAt)
    }
  }
  if (b.lastPolledAt > a.lastPolledAt) {
    // Keep failed state if newer poll only saw generic `done`.
    if (a.failed && b.state === 'done') {
      return {
        state: 'failed',
        failed: true,
        unreadDone: false,
        lastEventAt: a.lastEventAt,
        lastPolledAt: b.lastPolledAt
      }
    }
    return {
      state: b.state,
      failed: b.failed,
      unreadDone: b.unreadDone,
      lastEventAt: b.lastEventAt,
      lastPolledAt: b.lastPolledAt
    }
  }
  if (b.failed && a.state === 'done' && a.lastPolledAt >= b.lastPolledAt) {
    return {
      state: 'failed',
      failed: true,
      unreadDone: false,
      lastEventAt: a.lastEventAt,
      lastPolledAt: Math.max(a.lastPolledAt, b.lastPolledAt)
    }
  }
  return {
    state: a.state,
    failed: a.failed,
    unreadDone: a.unreadDone,
    lastEventAt: a.lastEventAt,
    lastPolledAt: Math.max(a.lastPolledAt, b.lastPolledAt)
  }
}

export class LiveStateTracker {
  private readonly maxGroups: number
  private readonly nowFn: () => number
  private readonly groups = new Map<number, LiveStateGroup>()
  private readonly aliasToGroupId = new Map<string, number>()
  private nextGroupId = 1

  constructor(options: LiveStateTrackerOptions = {}) {
    this.maxGroups = Math.max(1, Math.floor(options.maxGroups ?? MAX_LIVE_STATE_GROUPS))
    this.nowFn = options.now ?? Date.now
  }

  get groupCount(): number {
    return this.groups.size
  }

  recordEvent(event: LiveStatusEvent, currentIds: CurrentFocusIds): void {
    const aliases = buildAliases({
      sessionId: event.sessionId,
      terminalId: event.terminalId,
      paneKey: event.paneKey
    })
    if (aliases.length === 0) {
      return
    }
    const incomingState = normalizeEventState(event.state, event.outcome)
    if (incomingState === null) {
      return
    }

    const receivedAt =
      typeof event.receivedAt === 'number' && Number.isFinite(event.receivedAt)
        ? event.receivedAt
        : this.nowFn()

    const group = this.resolveOrCreateGroup(aliases)
    const isFocused = this.isGroupFocused(group, currentIds)

    // Ignore out-of-order older events while keeping aliases linked.
    if (group.lastEventAt > 0 && receivedAt < group.lastEventAt) {
      if (isFocused) {
        group.unreadDone = false
      }
      return
    }

    const prevState = group.state
    if (incomingState === 'failed') {
      group.state = 'failed'
      group.failed = true
      group.unreadDone = false
    } else if (incomingState === 'working' || incomingState === 'waiting') {
      group.state = incomingState
      group.failed = false
      group.unreadDone = false
    } else {
      // incomingState === 'done'
      group.state = 'done'
      group.failed = false
      if (isFocused) {
        group.unreadDone = false
      } else if (prevState === 'working' || prevState === 'waiting') {
        group.unreadDone = true
      } else if (prevState === null || prevState === 'failed') {
        group.unreadDone = false
      }
      // When prevState === 'done' and unfocused, keep existing unreadDone so duplicate done events
      // do not silently clear an unread indicator before the user opens the thread.
    }

    group.lastEventAt = Math.max(group.lastEventAt, receivedAt)
  }

  reconcilePolledStates(
    entries: readonly PolledThreadState[],
    pollStartedAt: number,
    currentSessionId: string | null
  ): void {
    const safePollStartedAt = Number.isFinite(pollStartedAt) ? pollStartedAt : 0
    for (const entry of entries) {
      const aliases = buildAliases({
        orcaSessionId: entry.orcaSessionId,
        nativeSessionId: entry.nativeSessionId,
        terminalId: entry.terminalId
      })
      if (aliases.length === 0) {
        continue
      }
      const group = this.resolveOrCreateGroup(aliases)
      const isFocused = this.isGroupFocused(group, { sessionId: currentSessionId })
      if (isFocused) {
        group.unreadDone = false
      }

      // Stale-poll guard: never let an in-flight poll started before the latest event OR
      // a fresher completed poll clobber newer state or manufacture false unread transitions.
      if (
        (group.lastEventAt > 0 && safePollStartedAt < group.lastEventAt) ||
        (group.lastPolledAt > 0 && safePollStartedAt < group.lastPolledAt)
      ) {
        continue
      }

      group.lastPolledAt = Math.max(group.lastPolledAt, safePollStartedAt)

      // `agents.list` has no `failed` state and reports `done`; keep `failed` until work resumes.
      if (group.failed && entry.state === 'done') {
        continue
      }

      const prevState = group.state
      if (entry.state === 'failed') {
        group.state = 'failed'
        group.failed = true
        group.unreadDone = false
      } else if (entry.state === 'working' || entry.state === 'waiting') {
        group.state = entry.state
        group.failed = false
        group.unreadDone = false
      } else {
        // entry.state === 'done'
        group.state = 'done'
        group.failed = false
        if (isFocused) {
          group.unreadDone = false
        } else if (prevState === 'working' || prevState === 'waiting') {
          group.unreadDone = true
        } else if (prevState === null) {
          // First-seen historical `done` threads default to read.
          group.unreadDone = false
        }
      }
    }
  }

  markRead(ids: MarkReadIds): boolean {
    const aliases = buildAliases({
      sessionId: ids.sessionId,
      nativeSessionId: ids.nativeSessionId,
      terminalId: ids.terminalId
    })
    if (aliases.length === 0) {
      return false
    }
    const group = this.resolveExistingGroup(aliases)
    if (!group) {
      return false
    }
    this.touchGroup(group)
    if (!group.unreadDone) {
      return false
    }
    group.unreadDone = false
    return true
  }

  applyToData(
    data: TasksAndThreadsData,
    currentSessionId: string | null
  ): TasksAndThreadsData | null {
    const tree = data.threadTree
    if (!tree) {
      return null
    }

    const updatedByRef = new Map<ThreadTreeNode, ThreadTreeNode>()
    let anyChanged = false

    const applyNode = (node: ThreadTreeNode): ThreadTreeNode => {
      const cached = updatedByRef.get(node)
      if (cached) {
        return cached
      }

      let childrenChanged = false
      const nextChildren = node.children.map((child) => {
        const updatedChild = applyNode(child)
        if (updatedChild !== child) {
          childrenChanged = true
        }
        return updatedChild
      })

      if (node.kind === 'subagent') {
        if (!childrenChanged) {
          updatedByRef.set(node, node)
          return node
        }
        anyChanged = true
        const nextSub: ThreadTreeNode = { ...node, children: nextChildren }
        updatedByRef.set(node, nextSub)
        return nextSub
      }

      const aliases = buildAliases({
        orcaSessionId: node.sessionId,
        nativeSessionId: node.resumeSessionId,
        terminalId: node.terminalId
      })
      const group = aliases.length > 0 ? this.resolveOrCreateGroup(aliases) : null

      const isFocused =
        node.isCurrent === true ||
        (group !== null && this.isGroupFocused(group, { sessionId: currentSessionId }))
      if (group && isFocused && group.unreadDone) {
        group.unreadDone = false
      }

      const trackedState =
        group && group.state !== null
          ? group.failed
            ? 'failed'
            : group.state
          : null
      const nextState: SideChatState | 'unknown' = trackedState ?? node.state
      const nextUnread =
        nextState === 'done'
          ? isFocused
            ? false
            : trackedState !== null
              ? group!.unreadDone
              : node.unread === true
          : undefined

      const stateChanged = nextState !== node.state
      const unreadChanged =
        nextState === 'done'
          ? node.unread !== nextUnread
          : node.unread !== undefined

      if (!stateChanged && !unreadChanged && !childrenChanged) {
        updatedByRef.set(node, node)
        return node
      }

      anyChanged = true
      const base: ThreadTreeNode = {
        ...node,
        state: nextState,
        children: nextChildren
      }
      if (nextState === 'done') {
        const withUnread: ThreadTreeNode = {
          ...base,
          unread: nextUnread
        }
        updatedByRef.set(node, withUnread)
        return withUnread
      }
      if ('unread' in base) {
        const { unread: _dropped, ...withoutUnread } = base
        updatedByRef.set(node, withoutUnread)
        return withoutUnread
      }
      updatedByRef.set(node, base)
      return base
    }

    const nextCurrent = applyNode(tree.current)
    const nextRoots =
      tree.roots && tree.roots.length > 0
        ? tree.roots.map((root) => applyNode(root))
        : undefined

    if (!anyChanged) {
      return null
    }

    return {
      ...data,
      threadTree: {
        ...tree,
        current: nextCurrent,
        ...(nextRoots !== undefined ? { roots: nextRoots } : {})
      }
    }
  }

  clear(): void {
    this.groups.clear()
    this.aliasToGroupId.clear()
    this.nextGroupId = 1
  }

  private isGroupFocused(group: LiveStateGroup, currentIds: CurrentFocusIds): boolean {
    const sid = nonEmpty(currentIds.sessionId)
    if (sid && group.aliases.has(sessKey(sid))) {
      return true
    }
    const tid = nonEmpty(currentIds.terminalId)
    if (tid && group.aliases.has(termKey(tid))) {
      return true
    }
    return false
  }

  private findMatchingGroups(aliases: readonly string[]): LiveStateGroup[] {
    const found: LiveStateGroup[] = []
    const seenIds = new Set<number>()
    for (const alias of aliases) {
      const gid = this.aliasToGroupId.get(alias)
      if (gid === undefined || seenIds.has(gid)) {
        continue
      }
      const group = this.groups.get(gid)
      if (group) {
        seenIds.add(gid)
        found.push(group)
      } else {
        this.aliasToGroupId.delete(alias)
      }
    }
    return found
  }

  private mergeGroups(target: LiveStateGroup, other: LiveStateGroup): LiveStateGroup {
    if (target.id === other.id) {
      return target
    }
    const winner = pickWinningGroupState(target, other)
    target.state = winner.state
    target.failed = winner.failed
    target.unreadDone = winner.unreadDone
    target.lastEventAt = winner.lastEventAt
    target.lastPolledAt = winner.lastPolledAt
    for (const alias of other.aliases) {
      target.aliases.add(alias)
      this.aliasToGroupId.set(alias, target.id)
    }
    this.groups.delete(other.id)
    return target
  }

  private resolveExistingGroup(aliases: readonly string[]): LiveStateGroup | null {
    const matches = this.findMatchingGroups(aliases)
    if (matches.length === 0) {
      return null
    }
    let primary = matches[0]!
    for (let i = 1; i < matches.length; i += 1) {
      primary = this.mergeGroups(primary, matches[i]!)
    }
    for (const alias of aliases) {
      primary.aliases.add(alias)
      this.aliasToGroupId.set(alias, primary.id)
    }
    return primary
  }

  private resolveOrCreateGroup(aliases: readonly string[]): LiveStateGroup {
    const existing = this.resolveExistingGroup(aliases)
    if (existing) {
      this.touchGroup(existing)
      return existing
    }
    const group: LiveStateGroup = {
      id: this.nextGroupId++,
      aliases: new Set(aliases),
      state: null,
      failed: false,
      unreadDone: false,
      lastEventAt: 0,
      lastPolledAt: 0
    }
    this.groups.set(group.id, group)
    for (const alias of aliases) {
      this.aliasToGroupId.set(alias, group.id)
    }
    this.evictIfNeeded()
    return group
  }

  private touchGroup(group: LiveStateGroup): void {
    this.groups.delete(group.id)
    this.groups.set(group.id, group)
  }

  private evictIfNeeded(): void {
    while (this.groups.size > this.maxGroups) {
      const oldestKey = this.groups.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      const oldest = this.groups.get(oldestKey)
      this.groups.delete(oldestKey)
      if (oldest) {
        for (const alias of oldest.aliases) {
          if (this.aliasToGroupId.get(alias) === oldestKey) {
            this.aliasToGroupId.delete(alias)
          }
        }
      }
    }
  }
}
