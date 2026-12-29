import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildScopeKey,
  type ActiveScope,
  type BlockCollectContext,
  type QuotaSummarySnapshot,
  type SharedReadBus,
  type ThreadIdentityPatch,
  type Unsubscribe
} from '../../src/core/block-contract.ts'
import {
  createStatusBarController,
  DEFAULT_DEBOUNCE_MS,
  MAX_STATUS_TEXT_CHARS,
  MAX_STATUS_TOOLTIP_CHARS,
  STATUS_BAR_ITEM_ID,
  type StatusBarAgentEntry,
  type StatusBarAgentStatusChangedEvent,
  type StatusBarHostAdapter,
  type StatusBarWorkspaceListResult,
  type StatusBarWorkspaceRemovedEvent
} from '../../src/blocks/status-bar/collector.ts'
import type { StatusBarPayload } from '../../src/blocks/status-bar/types.ts'

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeScope(overrides: Partial<ActiveScope> = {}): ActiveScope {
  const workspaceId = overrides.workspaceId ?? 'ws-1'
  const hostId = overrides.hostId ?? 'local'
  return {
    runtimeId: 'rt-test',
    workspaceId,
    workspaceName: overrides.workspaceName ?? 'alpha',
    workspacePath: '/tmp/alpha',
    branch: 'main',
    hostId,
    hostLabel: 'local',
    isRemote: false,
    hostConfirmedLocal: true,
    sessionId: null,
    sessionTitle: null,
    agent: null,
    scopeKey: buildScopeKey({ hostId, workspaceId, sessionId: null }),
    generation: 1,
    ...overrides
  }
}

function createFakeBus(initialScope: ActiveScope = makeScope()) {
  let scope = initialScope
  let quotaSummary: QuotaSummarySnapshot | null = null
  const scopeListeners = new Set<(s: ActiveScope) => void>()
  const quotaListeners = new Set<(q: QuotaSummarySnapshot | null) => void>()

  const bus: SharedReadBus = {
    getScope: () => scope,
    onScopeChange(listener): Unsubscribe {
      scopeListeners.add(listener)
      return () => scopeListeners.delete(listener)
    },
    updateThreadIdentity(_expectedWs, _expectedGen, _patch: ThreadIdentityPatch) {
      return false
    },
    getQuotaSummary: () => quotaSummary,
    setQuotaSummary(summary) {
      quotaSummary = summary
      for (const listener of quotaListeners) {
        listener(summary)
      }
    },
    onQuotaSummaryChange(listener): Unsubscribe {
      quotaListeners.add(listener)
      return () => quotaListeners.delete(listener)
    }
  }

  return {
    bus,
    setScope(next: ActiveScope) {
      scope = next
      for (const listener of scopeListeners) {
        listener(next)
      }
    }
  }
}

function createFakeHost(options: {
  workspaces?: StatusBarWorkspaceListResult
  agentsByWs?: Record<string, readonly StatusBarAgentEntry[]>
  onUpdate?: (payload: StatusBarPayload) => Promise<void> | void
} = {}) {
  let workspaces: StatusBarWorkspaceListResult = options.workspaces ?? {
    workspaces: [],
    truncated: false
  }
  const agentsByWs = new Map<string, readonly StatusBarAgentEntry[]>(
    Object.entries(options.agentsByWs ?? {})
  )
  const listAgentsCalls: string[] = []
  let listWorkspacesCalls = 0
  const updates: StatusBarPayload[] = []
  const statusListeners = new Set<(event: StatusBarAgentStatusChangedEvent) => void>()
  const removedListeners = new Set<(event: StatusBarWorkspaceRemovedEvent) => void>()

  const host: StatusBarHostAdapter = {
    async listWorkspacesWithStatus() {
      listWorkspacesCalls += 1
      return workspaces
    },
    async listAgents(workspaceId) {
      listAgentsCalls.push(workspaceId)
      return agentsByWs.get(workspaceId) ?? []
    },
    async updateStatusBar(payload) {
      updates.push(payload)
      if (options.onUpdate) {
        await options.onUpdate(payload)
      }
    },
    onAgentStatusChanged(listener) {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    onWorkspaceRemoved(listener) {
      removedListeners.add(listener)
      return () => removedListeners.delete(listener)
    }
  }

  return {
    host,
    updates,
    listAgentsCalls,
    getListWorkspacesCalls: () => listWorkspacesCalls,
    setWorkspaces(next: StatusBarWorkspaceListResult) {
      workspaces = next
    },
    setAgents(workspaceId: string, agents: readonly StatusBarAgentEntry[]) {
      agentsByWs.set(workspaceId, agents)
    },
    emitAgentStatusChanged(event: StatusBarAgentStatusChangedEvent) {
      for (const listener of statusListeners) {
        listener(event)
      }
    },
    emitWorkspaceRemoved(event: StatusBarWorkspaceRemovedEvent) {
      for (const listener of removedListeners) {
        listener(event)
      }
    }
  }
}

function makeCollectContext(bus: SharedReadBus, manual = false): BlockCollectContext {
  return {
    scope: bus.getScope(),
    signal: new AbortController().signal,
    bus,
    manual
  }
}

describe('Status Bar block', () => {
  it('uses 100ms default debounce interval', () => {
    assert.equal(DEFAULT_DEBOUNCE_MS, 100)
  })

  it('filters permission workspaces on startup and counts waiting and blocked agents only', async () => {
    const { bus } = createFakeBus()
    bus.setQuotaSummary({
      available: true,
      provider: 'claude',
      windowLabel: '5h',
      remainingPercent: 78,
      resetsAt: null,
      stale: false,
      updatedAt: 1_000
    })

    const fakeHost = createFakeHost({
      workspaces: {
        truncated: false,
        workspaces: [
          { id: 'ws-perm', name: 'alpha', status: { state: 'permission' } },
          { id: 'ws-work', name: 'beta', status: { state: 'working' } },
          { id: 'ws-done', name: 'gamma', status: { state: 'done' } },
          { id: 'ws-perm-2', name: 'delta', status: { state: 'permission' } }
        ]
      },
      agentsByWs: {
        'ws-perm': [
          { state: 'waiting' },
          { state: 'blocked' },
          { state: 'working' },
          { state: 'done' }
        ],
        'ws-work': [{ state: 'waiting' }],
        'ws-perm-2': [{ state: 'blocked' }]
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 20 })
    await controller.start()

    assert.deepEqual(fakeHost.listAgentsCalls.sort(), ['ws-perm', 'ws-perm-2'])
    const payload = controller.getLastPayload()
    assert.ok(payload)
    assert.equal(payload.id, STATUS_BAR_ITEM_ID)
    assert.equal(payload.text, 'Quota 78% · Waiting 3')
    assert.equal(payload.tone, 'warning')
    assert.equal(payload.visible, true)
    assert.match(payload.tooltip, /claude \(5h\) 78%/)
    assert.match(payload.tooltip, /alpha \(2\)/)
    assert.match(payload.tooltip, /delta \(1\)/)

    const result = await controller.collector.collect(makeCollectContext(bus))
    assert.equal(result.status, 'ready')
    assert.equal(result.data?.waitingCount, 3)
    assert.equal(result.data?.waitingCountUncertain, false)
    assert.equal(result.data?.waitingWorkspaces.length, 2)

    controller.dispose()
  })

  it('debounces agent.status.changed and replaces workspace count cleanly without stale residuals', async () => {
    const { bus } = createFakeBus()
    const fakeHost = createFakeHost({
      workspaces: {
        truncated: false,
        workspaces: [{ id: 'ws-1', name: 'alpha', status: { state: 'permission' } }]
      },
      agentsByWs: {
        'ws-1': [{ state: 'waiting' }, { state: 'blocked' }]
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 30 })
    await controller.start()
    assert.equal(controller.getLastPayload()?.text, 'Waiting 2')
    const initialCalls = fakeHost.listAgentsCalls.length

    // Burst of 3 events for ws-1 collapses into one debounced agents.list call.
    fakeHost.setAgents('ws-1', [{ state: 'working' }])
    fakeHost.emitAgentStatusChanged({ workspaceId: 'ws-1', state: 'working' })
    fakeHost.emitAgentStatusChanged({ workspaceId: 'ws-1', state: 'working' })
    fakeHost.emitAgentStatusChanged({ workspaceListId: 'ws-1', state: 'done' })

    await wait(70)
    assert.equal(fakeHost.listAgentsCalls.length, initialCalls + 1)
    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'neutral')

    const result = await controller.collector.collect(makeCollectContext(bus))
    assert.equal(result.data?.waitingCount, 0)
    assert.equal(result.data?.waitingWorkspaces.length, 0)

    controller.dispose()
  })

  it('immediately removes deleted workspace counts on workspace.removed and ignores in-flight stale reads', async () => {
    const { bus } = createFakeBus()
    let resolveDelayed: ((agents: readonly StatusBarAgentEntry[]) => void) | null = null
    const delayedPromise = new Promise<readonly StatusBarAgentEntry[]>((resolve) => {
      resolveDelayed = resolve
    })

    const fakeHost = createFakeHost({
      workspaces: {
        truncated: false,
        workspaces: [
          { id: 'ws-1', name: 'alpha', status: { state: 'permission' } },
          { id: 'ws-2', name: 'beta', status: { state: 'permission' } }
        ]
      },
      agentsByWs: {
        'ws-1': [{ state: 'waiting' }],
        'ws-2': [{ state: 'blocked' }, { state: 'waiting' }]
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
    await controller.start()
    assert.equal(controller.getLastPayload()?.text, 'Waiting 3')

    // Remove ws-2 immediately (no debounce wait needed).
    fakeHost.emitWorkspaceRemoved({ workspaceListId: 'ws-2' })
    await wait(5)
    assert.equal(controller.getLastPayload()?.text, 'Waiting 1')

    // Simulate an in-flight agents.list response resolving after workspace.removed.
    const originalListAgents = fakeHost.host.listAgents
    fakeHost.host.listAgents = (wsId: string) => {
      if (wsId === 'ws-1') {
        return delayedPromise
      }
      return originalListAgents(wsId)
    }

    fakeHost.emitAgentStatusChanged({ workspaceId: 'ws-1', state: 'waiting' })
    await wait(30)
    assert.ok(resolveDelayed)
    fakeHost.emitWorkspaceRemoved({ workspaceId: 'ws-1' })
    ;(resolveDelayed as (agents: readonly StatusBarAgentEntry[]) => void)([
      { state: 'waiting' },
      { state: 'waiting' }
    ])
    await wait(15)

    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'neutral')

    controller.dispose()
  })

  it('marks waitingCountUncertain with + suffix for truncated, statusTruncated, 50-agent cap, and missing workspaceId', async () => {
    // 1. workspace list truncated
    {
      const { bus } = createFakeBus()
      const fakeHost = createFakeHost({
        workspaces: {
          truncated: true,
          workspaces: [{ id: 'ws-1', name: 'alpha', status: { state: 'permission' } }]
        },
        agentsByWs: { 'ws-1': [{ state: 'waiting' }] }
      })
      const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
      await controller.start()
      assert.equal(controller.getLastPayload()?.text, 'Waiting 1+')
      assert.match(controller.getLastPayload()?.tooltip ?? '', /workspace list truncated/)
      const res = await controller.collector.collect(makeCollectContext(bus))
      assert.equal(res.data?.waitingCountUncertain, true)
      assert.equal(res.truncated, true)
      controller.dispose()
    }

    // 2. statusTruncated
    {
      const { bus } = createFakeBus()
      const fakeHost = createFakeHost({
        workspaces: {
          truncated: false,
          statusTruncated: true,
          workspaces: [{ id: 'ws-1', name: 'alpha', status: { state: 'permission' } }]
        },
        agentsByWs: { 'ws-1': [{ state: 'blocked' }] }
      })
      const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
      await controller.start()
      assert.equal(controller.getLastPayload()?.text, 'Waiting 1+')
      assert.match(controller.getLastPayload()?.tooltip ?? '', /workspace status truncated/)
      controller.dispose()
    }

    // 3. 50-agent cap per workspace
    {
      const { bus } = createFakeBus()
      const fiftyAgents: StatusBarAgentEntry[] = [
        { state: 'waiting' },
        ...Array.from({ length: 49 }, () => ({ state: 'working' }))
      ]
      const fakeHost = createFakeHost({
        workspaces: {
          truncated: false,
          workspaces: [{ id: 'ws-1', name: 'alpha', status: { state: 'permission' } }]
        },
        agentsByWs: { 'ws-1': fiftyAgents }
      })
      const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
      await controller.start()
      assert.equal(controller.getLastPayload()?.text, 'Waiting 1+')
      assert.match(controller.getLastPayload()?.tooltip ?? '', /50/)
      const res = await controller.collector.collect(makeCollectContext(bus))
      assert.equal(res.data?.waitingWorkspaces[0]?.truncated, true)
      controller.dispose()
    }

    // 4. missing workspaceId event falls back to focused workspace and stays uncertain
    {
      const { bus } = createFakeBus(makeScope({ workspaceId: 'ws-focus', workspaceName: 'focus' }))
      const fakeHost = createFakeHost({
        workspaces: {
          truncated: false,
          workspaces: [{ id: 'ws-focus', name: 'focus', status: { state: 'working' } }]
        },
        agentsByWs: { 'ws-focus': [{ state: 'waiting' }] }
      })
      const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
      await controller.start()
      assert.equal(controller.getLastPayload()?.text, 'Waiting 0')

      fakeHost.emitAgentStatusChanged({ workspaceId: null, state: 'waiting' })
      await wait(50)
      assert.ok(fakeHost.listAgentsCalls.includes('ws-focus'))
      assert.equal(controller.getLastPayload()?.text, 'Waiting 1+')
      assert.match(controller.getLastPayload()?.tooltip ?? '', /missing workspaceId/)
      controller.dispose()
    }
  })

  it('strictly truncates text to 64 chars and tooltip to 256 chars and deduplicates identical payloads', async () => {
    const { bus } = createFakeBus()
    const longName = 'workspace-'.repeat(20)
    const fakeHost = createFakeHost({
      workspaces: {
        truncated: true,
        statusTruncated: true,
        workspaces: [
          { id: 'ws-1', name: longName, status: { state: 'permission' } },
          { id: 'ws-2', name: `${longName}-b`, status: { state: 'permission' } },
          { id: 'ws-3', name: `${longName}-c`, status: { state: 'permission' } },
          { id: 'ws-4', name: `${longName}-d`, status: { state: 'permission' } }
        ]
      },
      agentsByWs: {
        'ws-1': [{ state: 'waiting' }],
        'ws-2': [{ state: 'waiting' }],
        'ws-3': [{ state: 'waiting' }],
        'ws-4': [{ state: 'waiting' }]
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
    await controller.start()
    const countAfterStart = fakeHost.updates.length

    // Triggering collect with unchanged state must not emit a duplicate host update.
    await controller.collector.collect(makeCollectContext(bus))
    assert.equal(fakeHost.updates.length, countAfterStart)

    bus.setQuotaSummary({
      available: true,
      provider: 'a-very-long-provider-name-that-exceeds-normal-limits-'.repeat(3),
      windowLabel: 'rolling-seven-day-window-label-extra-long',
      remainingPercent: 55,
      resetsAt: Date.now() + 90 * 60_000,
      stale: true,
      updatedAt: Date.now()
    })
    await wait(10)

    const payload = controller.getLastPayload()
    assert.ok(payload)
    assert.ok(payload.text.length <= MAX_STATUS_TEXT_CHARS)
    assert.ok(payload.tooltip.length <= MAX_STATUS_TOOLTIP_CHARS)

    // Re-emitting the exact same quota summary must be deduplicated.
    const countAfterQuota = fakeHost.updates.length
    bus.setQuotaSummary({ ...bus.getQuotaSummary()! })
    await wait(10)
    assert.equal(fakeHost.updates.length, countAfterQuota)

    controller.dispose()
  })

  it('degrades to Waiting N when quota is unavailable and applies neutral/warning/danger tones', async () => {
    const { bus } = createFakeBus()
    const fakeHost = createFakeHost({
      workspaces: {
        truncated: false,
        workspaces: []
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
    await controller.start()

    // No quota yet, zero waiting -> neutral
    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'neutral')

    // Explicitly unavailable quota -> single-side degradation, still shows Waiting N
    bus.setQuotaSummary({
      available: false,
      provider: null,
      windowLabel: null,
      remainingPercent: null,
      resetsAt: null,
      stale: false,
      updatedAt: 1_000
    })
    await wait(5)
    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'neutral')

    // Quota > 20% and 0 waiting -> neutral
    bus.setQuotaSummary({
      available: true,
      provider: 'codex',
      windowLabel: '5h',
      remainingPercent: 50,
      resetsAt: null,
      stale: false,
      updatedAt: 2_000
    })
    await wait(5)
    assert.equal(controller.getLastPayload()?.text, 'Quota 50% · Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'neutral')

    // Quota <= 20% -> warning
    bus.setQuotaSummary({
      available: true,
      provider: 'codex',
      windowLabel: '5h',
      remainingPercent: 18,
      resetsAt: null,
      stale: true,
      updatedAt: 3_000
    })
    await wait(5)
    assert.equal(controller.getLastPayload()?.text, 'Quota ~18% · Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'warning')

    // Quota <= 10% -> danger
    bus.setQuotaSummary({
      available: true,
      provider: 'codex',
      windowLabel: '5h',
      remainingPercent: 10,
      resetsAt: null,
      stale: false,
      updatedAt: 4_000
    })
    await wait(5)
    assert.equal(controller.getLastPayload()?.text, 'Quota 10% · Waiting 0')
    assert.equal(controller.getLastPayload()?.tone, 'danger')

    controller.dispose()
  })

  it('silently disables host updates when statusBar.update throws in headless environments', async () => {
    const { bus } = createFakeBus()
    let attempts = 0
    const fakeHost = createFakeHost({
      workspaces: {
        truncated: false,
        workspaces: [{ id: 'ws-1', name: 'alpha', status: { state: 'permission' } }]
      },
      agentsByWs: { 'ws-1': [{ state: 'waiting' }] },
      onUpdate() {
        attempts += 1
        throw new Error('desktop status bar unavailable')
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 15 })
    await controller.start()
    assert.equal(attempts, 1)
    assert.equal(controller.getLastPayload(), null)

    // Subsequent quota updates and collector runs must not call updateStatusBar again or throw.
    bus.setQuotaSummary({
      available: true,
      provider: 'claude',
      windowLabel: '5h',
      remainingPercent: 5,
      resetsAt: null,
      stale: false,
      updatedAt: 1_000
    })
    await wait(10)
    const res = await controller.collector.collect(makeCollectContext(bus))
    assert.equal(attempts, 1)
    assert.equal(res.status, 'degraded')
    assert.equal(res.data?.hostUpdateDisabled, true)
    assert.equal(res.data?.waitingCount, 1)
    assert.equal(res.data?.tone, 'danger')

    controller.dispose()
  })

  it('serializes concurrent publish updates so A -> B -> A reverts are never dropped and clears sticky missingWorkspaceId on clean baseline', async () => {
    const { bus } = createFakeBus(makeScope({ workspaceId: 'ws-1', workspaceName: 'alpha' }))
    let releaseFirstUpdate: (() => void) | null = null
    const deliveredTexts: string[] = []
    let updateCallCount = 0

    const fakeHost = createFakeHost({
      workspaces: {
        truncated: false,
        workspaces: []
      },
      onUpdate(payload) {
        updateCallCount += 1
        deliveredTexts.push(payload.text)
        if (updateCallCount === 2) {
          return new Promise<void>((resolve) => {
            releaseFirstUpdate = resolve
          })
        }
        return undefined
      }
    })

    const controller = createStatusBarController({ bus, host: fakeHost.host, debounceMs: 10 })
    await controller.start()
    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')

    // Start update B (Quota 50%) which pauses in flight, then immediately revert to A (quota unavailable -> Waiting 0).
    bus.setQuotaSummary({
      available: true,
      provider: 'claude',
      windowLabel: '5h',
      remainingPercent: 50,
      resetsAt: null,
      stale: false,
      updatedAt: 1_000
    })
    await wait(5)
    assert.ok(releaseFirstUpdate !== null)

    bus.setQuotaSummary({
      available: false,
      provider: null,
      windowLabel: null,
      remainingPercent: null,
      resetsAt: null,
      stale: false,
      updatedAt: 2_000
    })
    const release = releaseFirstUpdate as (() => void) | null
    assert.ok(release !== null)
    release()
    await wait(20)

    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')
    assert.deepEqual(deliveredTexts, ['Waiting 0', 'Quota 50% · Waiting 0', 'Waiting 0'])

    // Missing workspaceId sets uncertain '+', then a clean non-truncated manual baseline sync clears it.
    fakeHost.emitAgentStatusChanged({ workspaceId: null, state: 'done' })
    await wait(30)
    assert.equal(controller.getLastPayload()?.text, 'Waiting 0+')

    const afterManual = await controller.collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: true
    })
    assert.equal(afterManual.data?.waitingCountUncertain, false)
    assert.equal(controller.getLastPayload()?.text, 'Waiting 0')

    // Pre-baseline quota update must show Waiting 0+ until baseline completes.
    const { bus: busPre } = createFakeBus()
    const hostPre = createFakeHost({ workspaces: { truncated: false, workspaces: [] } })
    const preCtrl = createStatusBarController({ bus: busPre, host: hostPre.host, debounceMs: 10 })
    preCtrl.attachListeners()
    busPre.setQuotaSummary({
      available: true,
      provider: 'claude',
      windowLabel: '5h',
      remainingPercent: 80,
      resetsAt: null,
      stale: false,
      updatedAt: 1_000
    })
    await wait(10)
    assert.equal(preCtrl.getLastPayload()?.text, 'Quota 80% · Waiting 0+')

    // Same-tick publish right after updateStatusBar resolves must not be dropped in drain cleanup.
    let resolveInFlight!: () => void
    let ticks = 0
    const hostRace = createFakeHost({
      workspaces: { truncated: false, workspaces: [] },
      onUpdate() {
        ticks += 1
        if (ticks === 2) {
          return new Promise<void>((r) => {
            resolveInFlight = r
          })
        }
        return undefined
      }
    })
    const { bus: busRace } = createFakeBus()
    const raceCtrl = createStatusBarController({ bus: busRace, host: hostRace.host, debounceMs: 10 })
    await raceCtrl.start()
    busRace.setQuotaSummary({
      available: true,
      provider: 'claude',
      windowLabel: '5h',
      remainingPercent: 70,
      resetsAt: null,
      stale: false,
      updatedAt: 1_000
    })
    await wait(5)
    resolveInFlight()
    await Promise.resolve()
    busRace.setQuotaSummary({
      available: true,
      provider: 'claude',
      windowLabel: '5h',
      remainingPercent: 60,
      resetsAt: null,
      stale: false,
      updatedAt: 2_000
    })
    await wait(15)
    assert.equal(raceCtrl.getLastPayload()?.text, 'Quota 60% · Waiting 0')

    preCtrl.dispose()
    raceCtrl.dispose()
    controller.dispose()
  })
})
