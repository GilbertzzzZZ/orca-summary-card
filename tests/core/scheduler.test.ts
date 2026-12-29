import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ContextBus } from '../../src/core/context-bus.ts'
import { FaultIsolator } from '../../src/core/fault-isolator.ts'
import { PRESENCE_POLL_MS, PRESENCE_TTL_MS } from '../../src/core/ipc.ts'
import { BlockScheduler } from '../../src/core/scheduler.ts'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('BlockScheduler', () => {
  it('keeps panel continuously active across 18s renewal loop beyond 120s without false sleep', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    let polls = 0
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 10_000,
      async collect() {
        polls += 1
        return { status: 'ready', data: { polls } }
      }
    })
    scheduler.start()
    assert.equal(scheduler.isPanelActive(), false)
    assert.equal(polls, 0)

    let leaseGeneration = 1
    let activeController = new AbortController()
    let pending = scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      activeController.signal
    )
    await flushMicrotasks()
    assert.equal(scheduler.isPanelActive(), true)
    assert.equal(scheduler.getActivePanelCount(), 1)
    assert.equal(polls, 1)

    // Renew 8 times (8 * 18s = 144s > 120s) with small 50ms inter-request gap.
    for (let round = 0; round < 8; round++) {
      for (let elapsed = 0; elapsed < PRESENCE_POLL_MS; elapsed += 1_000) {
        t.mock.timers.tick(1_000)
        await flushMicrotasks()
      }
      const res = await pending
      assert.equal(res.ok, true)
      assert.equal(res.leaseGeneration, leaseGeneration)
      assert.equal(res.activePanels, 1)
      assert.equal(scheduler.isPanelActive(), true)

      // Gap between normal return and immediate renewal must stay inside 25s TTL.
      t.mock.timers.tick(50)
      assert.equal(scheduler.isPanelActive(), true)

      leaseGeneration += 1
      activeController = new AbortController()
      pending = scheduler.handlePresence(
        { clientId: 'panel-1', leaseGeneration, pollMs: PRESENCE_POLL_MS },
        'panel-1',
        activeController.signal
      )
      await flushMicrotasks()
    }

    assert.equal(scheduler.isPanelActive(), true)
    // Wake triggered 1 immediate run + 14 periodic runs across ~144.4s.
    assert.ok(polls >= 14, `expected continuous polling, got ${polls}`)

    activeController.abort()
    await pending
    scheduler.dispose()
  })

  it('ignores abort from a stale leaseGeneration so it never removes a newer lease', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    let polls = 0
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 10_000,
      async collect() {
        polls += 1
        return { status: 'ready', data: { polls } }
      }
    })

    const ac1 = new AbortController()
    const p1 = scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      ac1.signal
    )
    await flushMicrotasks()
    assert.equal(scheduler.getActivePanelCount(), 1)

    const ac2 = new AbortController()
    const p2 = scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration: 2, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      ac2.signal
    )
    await flushMicrotasks()
    assert.equal(scheduler.getActivePanelCount(), 1)

    // Old request aborts late; leaseGeneration 2 must remain active.
    ac1.abort()
    await p1
    assert.equal(scheduler.isPanelActive(), true)
    assert.equal(scheduler.getActivePanelCount(), 1)

    // Delayed request with lower generation must not regress leaseGeneration 2.
    const acOld = new AbortController()
    const oldRes = await scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      acOld.signal
    )
    assert.equal(oldRes.activePanels, 1)

    // Aborting current generation 2 immediately sleeps the scheduler.
    ac2.abort()
    await p2
    assert.equal(scheduler.isPanelActive(), false)
    assert.equal(scheduler.getActivePanelCount(), 0)
    scheduler.dispose()
  })

  it('sleeps immediately on abort and wakes cleanly on rapid reopen', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    let polls = 0
    scheduler.register({
      id: 'workspace-repos',
      pollIntervalMs: 5_000,
      async collect() {
        polls += 1
        return { status: 'ready', data: { polls } }
      }
    })
    scheduler.start()

    const ac1 = new AbortController()
    const p1 = scheduler.handlePresence(
      { clientId: 'panel-a', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-a',
      ac1.signal
    )
    await flushMicrotasks()
    assert.equal(polls, 1)
    assert.equal(scheduler.isPanelActive(), true)

    // Immediate abort puts non-keepAlive block to sleep.
    ac1.abort()
    await p1
    assert.equal(scheduler.isPanelActive(), false)

    t.mock.timers.tick(60_000)
    await flushMicrotasks()
    assert.equal(polls, 1)

    // Rapid reopen wakes and triggers fresh collection + polling.
    const ac2 = new AbortController()
    const p2 = scheduler.handlePresence(
      { clientId: 'panel-a', leaseGeneration: 2, pollMs: PRESENCE_POLL_MS },
      'panel-a',
      ac2.signal
    )
    await flushMicrotasks()
    assert.equal(scheduler.isPanelActive(), true)
    assert.equal(polls, 2)

    t.mock.timers.tick(5_000)
    await flushMicrotasks()
    assert.equal(polls, 3)

    ac2.abort()
    await p2
    scheduler.dispose()
  })

  it('reclaims unrenewed lease via 25s TTL fallback timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    let polls = 0
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 10_000,
      async collect() {
        polls += 1
        return { status: 'ready', data: { polls } }
      }
    })

    const ac = new AbortController()
    const p = scheduler.handlePresence(
      { clientId: 'panel-ttl', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-ttl',
      ac.signal
    )
    await flushMicrotasks()
    assert.equal(scheduler.isPanelActive(), true)

    // Poll returns normally at 18s; panel fails to renew.
    t.mock.timers.tick(PRESENCE_POLL_MS)
    await p
    assert.equal(scheduler.isPanelActive(), true)

    // Still alive right before 25s TTL.
    t.mock.timers.tick(PRESENCE_TTL_MS - PRESENCE_POLL_MS - 1)
    assert.equal(scheduler.isPanelActive(), true)

    // TTL expires at 25s and sleeps scheduler.
    t.mock.timers.tick(1)
    assert.equal(scheduler.isPanelActive(), false)
    const pollsAtSleep = polls

    t.mock.timers.tick(30_000)
    await flushMicrotasks()
    assert.equal(polls, pollsAtSleep)
    scheduler.dispose()
  })

  it('backs off keepAlive blocks to idlePollIntervalMs after inactivity and restores on activity', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator, {
      idleThresholdMs: 5 * 60_000
    })

    let quotaPolls = 0
    let visiblePolls = 0
    scheduler.register({
      id: 'quota',
      pollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      idlePollIntervalMs: 10 * 60_000,
      refreshOnScopeChange: false,
      async collect() {
        quotaPolls += 1
        return { status: 'ready', data: { quotaPolls } }
      }
    })
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 60_000,
      async collect() {
        visiblePolls += 1
        return { status: 'ready', data: { visiblePolls } }
      }
    })

    scheduler.start()
    await flushMicrotasks()
    assert.equal(quotaPolls, 1)
    assert.equal(visiblePolls, 0)
    assert.equal(scheduler.getBlockPollInterval('quota'), 60_000)

    // Advance 5 minutes with no activity; quota runs at 60s cadence then backs off to 10m.
    t.mock.timers.tick(5 * 60_000)
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('quota'), 10 * 60_000)
    const pollsAtIdle = quotaPolls
    assert.equal(visiblePolls, 0)

    // During next 9 minutes while idle, quota must not poll.
    t.mock.timers.tick(9 * 60_000)
    await flushMicrotasks()
    assert.equal(quotaPolls, pollsAtIdle)

    // At 10 minutes idle, quota polls once.
    t.mock.timers.tick(60_000)
    await flushMicrotasks()
    assert.equal(quotaPolls, pollsAtIdle + 1)

    // Activity restores normal 60s polling interval.
    scheduler.recordActivity()
    assert.equal(scheduler.getBlockPollInterval('quota'), 60_000)
    const pollsAfterActivity = quotaPolls
    t.mock.timers.tick(60_000)
    await flushMicrotasks()
    assert.equal(quotaPolls, pollsAfterActivity + 1)

    scheduler.dispose()
  })

  it('refreshes active blocks with refreshOnScopeChange !== false on scope changes only when awake', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    let contextCalls = 0
    let quotaCalls = 0
    scheduler.register({
      id: 'context',
      async collect() {
        contextCalls += 1
        return { status: 'ready', data: { contextCalls } }
      }
    })
    scheduler.register({
      id: 'quota',
      refreshOnScopeChange: false,
      async collect() {
        quotaCalls += 1
        return { status: 'ready', data: { quotaCalls } }
      }
    })

    // Panel closed: scope change must not refresh non-keepAlive blocks.
    bus.applyWorkspaceContext({ workspaceId: 'ws-1', displayName: 'One' })
    await flushMicrotasks()
    assert.equal(contextCalls, 0)
    assert.equal(quotaCalls, 0)

    // Open panel: wakes both blocks once.
    const ac = new AbortController()
    const p = scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      ac.signal
    )
    await flushMicrotasks()
    assert.equal(contextCalls, 1)
    assert.equal(quotaCalls, 1)

    // Scope change while active: refreshes context, skips quota (refreshOnScopeChange: false).
    bus.applyWorkspaceContext({ workspaceId: 'ws-2', displayName: 'Two' })
    await flushMicrotasks()
    assert.equal(contextCalls, 2)
    assert.equal(quotaCalls, 1)

    ac.abort()
    await p
    scheduler.dispose()
  })

  it('does not evict a newer same-generation lease on abort, clamps pollMs below TTL, and skips fresh keepAlive on wake', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator, {
      presenceTtlMs: 1_000,
      defaultPollMs: 5_000
    })

    let quotaPolls = 0
    scheduler.register({
      id: 'quota',
      pollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: false,
      async collect() {
        quotaPolls += 1
        return { status: 'ready', data: { quotaPolls } }
      }
    })
    scheduler.start()
    await flushMicrotasks()
    assert.equal(quotaPolls, 1)

    // Opening panel 55s after initial keepAlive run skips immediate collect AND preserves the remaining 5s cadence.
    t.mock.timers.tick(55_000)
    await flushMicrotasks()
    assert.equal(quotaPolls, 1)

    const ac1 = new AbortController()
    const p1 = scheduler.handlePresence(
      { clientId: 'panel-dup', leaseGeneration: 1, pollMs: 10_000 },
      'panel-dup',
      ac1.signal
    )
    await flushMicrotasks()
    assert.equal(quotaPolls, 1)

    // Second request arrives with the SAME leaseGeneration 1 and supersedes the first.
    const ac2 = new AbortController()
    const p2 = scheduler.handlePresence(
      { clientId: 'panel-dup', leaseGeneration: 1, pollMs: 10_000 },
      'panel-dup',
      ac2.signal
    )
    const firstRes = await p1
    assert.equal(firstRes.runtimeId, bus.runtimeId)

    // Aborting the superseded same-generation request must NOT evict the active lease.
    ac1.abort()
    assert.equal(scheduler.isPanelActive(), true)
    assert.equal(scheduler.getActivePanelCount(), 1)

    // Requested pollMs=10_000 must be clamped to <= 800ms (80% of 1_000ms TTL).
    t.mock.timers.tick(800)
    const secondRes = await p2
    assert.equal(secondRes.ok, true)
    assert.equal(secondRes.runtimeId, bus.runtimeId)
    assert.equal(scheduler.isPanelActive(), true)

    // Renew lease and advance remaining 4,200ms in 700ms steps (total 60s since t=0):
    // quota MUST poll on schedule at 60s, not wait another full 60s after wake.
    let gen = 2
    let activeAc = new AbortController()
    let activeP = scheduler.handlePresence(
      { clientId: 'panel-dup', leaseGeneration: gen, pollMs: 800 },
      'panel-dup',
      activeAc.signal
    )
    for (let step = 0; step < 6; step += 1) {
      t.mock.timers.tick(700)
      await flushMicrotasks()
      if (step < 5) {
        gen += 1
        activeAc = new AbortController()
        activeP = scheduler.handlePresence(
          { clientId: 'panel-dup', leaseGeneration: gen, pollMs: 800 },
          'panel-dup',
          activeAc.signal
        )
      }
    }
    assert.equal(quotaPolls, 2)

    activeAc.abort()
    await activeP
    scheduler.dispose()
  })

  it('uses closedPollIntervalMs when panel is closed and keeps Host 60s ticks intact when Quota enters idle at 300s', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator, {
      idleThresholdMs: 300_000
    })

    const hostTicks: number[] = []
    const startNow = Date.now()
    let quotaPolls = 0

    scheduler.register({
      id: 'machine',
      pollIntervalMs: 8_000,
      closedPollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: false,
      async collect() {
        const at = Math.round((Date.now() - startNow) / 1000)
        hostTicks.push(at)
        return { status: 'ready', data: { sampledAt: Date.now() } }
      }
    })
    scheduler.register({
      id: 'quota',
      pollIntervalMs: 60_000,
      idlePollIntervalMs: 10 * 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: false,
      async collect() {
        quotaPolls += 1
        return { status: 'ready', data: { quotaPolls } }
      }
    })

    scheduler.start()
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('machine'), 60_000)
    assert.equal(scheduler.getBlockPollInterval('quota'), 60_000)

    // Advance 360s in 1s steps so timers fire at exact boundaries.
    for (let sec = 1; sec <= 360; sec += 1) {
      t.mock.timers.tick(1_000)
      await flushMicrotasks()
    }

    // Quota backed off at 300s without resetting Host's 60s timer.
    assert.equal(scheduler.getBlockPollInterval('quota'), 10 * 60_000)
    assert.equal(scheduler.getBlockPollInterval('machine'), 60_000)
    assert.deepEqual(hostTicks, [0, 60, 120, 180, 240, 300, 360])

    scheduler.dispose()
  })

  it('uses data.sampledAt on onPanelWake and onPanelSleep to decide immediate catch-up vs remaining cadence', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    let hostPolls = 0
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 8_000,
      closedPollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: false,
      async collect() {
        hostPolls += 1
        // Simulate sampledAt being 3s earlier than updatedAt on the first sample,
        // and equal to Date.now() thereafter.
        const sampledAt = hostPolls === 1 ? Date.now() - 3_000 : Date.now()
        return { status: 'ready', data: { sampledAt, hostPolls } }
      }
    })

    scheduler.start()
    await flushMicrotasks()
    assert.equal(hostPolls, 1)

    // Advance 3s: updatedAt elapsed is 3s (< 8s), sampledAt elapsed is 6s (< 8s).
    // Wake must reuse snapshot and schedule next tick in 2s (8s - 6s), NOT 5s!
    t.mock.timers.tick(3_000)
    await flushMicrotasks()
    const ac1 = new AbortController()
    const p1 = scheduler.handlePresence(
      { clientId: 'panel-wake', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-wake',
      ac1.signal
    )
    await flushMicrotasks()
    assert.equal(hostPolls, 1)

    t.mock.timers.tick(1_999)
    await flushMicrotasks()
    assert.equal(hostPolls, 1)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(hostPolls, 2)

    // Close panel right after poll #2 (sampledAt = now): sleep cadence preserves full 60s.
    ac1.abort()
    await p1
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('machine'), 60_000)

    // Advance 9s (>= 8s since sampledAt): waking must immediately catch up!
    t.mock.timers.tick(9_000)
    await flushMicrotasks()
    assert.equal(hostPolls, 2)

    const ac2 = new AbortController()
    const p2 = scheduler.handlePresence(
      { clientId: 'panel-wake', leaseGeneration: 2, pollMs: PRESENCE_POLL_MS },
      'panel-wake',
      ac2.signal
    )
    await flushMicrotasks()
    assert.equal(hostPolls, 3)

    // Next active tick runs 8s later.
    t.mock.timers.tick(8_000)
    await flushMicrotasks()
    assert.equal(hostPolls, 4)

    ac2.abort()
    await p2
    scheduler.dispose()
  })

  it('recomputes remaining wake cadence when onPanelWake collect returns a cached snapshot from an earlier sampledAt', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator)

    const t0 = Date.now()
    let calls = 0
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 8_000,
      closedPollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: true,
      async collect() {
        calls += 1
        // Simulate scope-change wake at t=7s returning cached snapshot sampled at t=0.
        if (calls === 1) {
          return { status: 'ready', data: { sampledAt: t0 } }
        }
        return { status: 'ready', data: { sampledAt: Date.now() } }
      }
    })

    // Advance 7s without any snapshot on the new scope, then open panel:
    // wake triggers collect #1 which returns cached sampledAt = t0 (7s old).
    t.mock.timers.tick(7_000)
    const ac = new AbortController()
    const p = scheduler.handlePresence(
      { clientId: 'panel-cached', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-cached',
      ac.signal
    )
    await flushMicrotasks()
    assert.equal(calls, 1)

    // Next real sample MUST fire 1s later (at t=8s), NOT 8s later (at t=15s)!
    t.mock.timers.tick(999)
    await flushMicrotasks()
    assert.equal(calls, 1)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(calls, 2)

    ac.abort()
    await p
    scheduler.dispose()
  })

  it('applies remotePollIntervalMs on remote scopes, keeps keepAlive alive when closed on remote, wakes remote immediately, and emits idle step-down collect even with in-flight run', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    let onWorkspaceChanged: ((ctx: { workspaceId?: string | null; displayName?: string | null } | null) => void) | null = null
    const bus = new ContextBus()
    await bus.start({
      readContext: async () => ({ workspaceId: 'ws-local', displayName: 'Local' }),
      listWorkspaces: async () => [
        { id: 'ws-local', name: 'Local', path: '/tmp/local', branch: 'main', hostId: 'local' },
        { id: 'ws-remote', name: 'Remote', path: '/srv/remote', branch: 'main', hostId: 'runtime:env-1' }
      ],
      onWorkspaceChanged(listener) {
        onWorkspaceChanged = listener
        return () => undefined
      }
    })

    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator, { idleThresholdMs: 300_000 })

    let tasksPolls = 0
    let machinePolls = 0
    const machineIntervalsSeen: Array<number | null> = []
    let holdMachineCollect: (() => void) | null = null

    scheduler.register({
      id: 'tasks-and-threads',
      pollIntervalMs: 5_000,
      remotePollIntervalMs: 3_000,
      async collect() {
        tasksPolls += 1
        return { status: 'ready', data: { tasksPolls } }
      }
    })
    scheduler.register({
      id: 'machine',
      pollIntervalMs: 5_000,
      closedPollIntervalMs: 5_000,
      idlePollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: true,
      async collect({ scope }) {
        machinePolls += 1
        machineIntervalsSeen.push(scheduler.getBlockPollInterval('machine'))
        if (holdMachineCollect) {
          await new Promise<void>((resolve) => {
            const release = holdMachineCollect
            holdMachineCollect = null
            setTimeout(() => {
              release?.()
              resolve()
            }, 200)
          })
        }
        return {
          status: 'ready',
          data: { sampledAt: Date.now(), isRemoteHost: scope.isRemote }
        }
      }
    })

    // 1. Open panel on local scope: tasks-and-threads runs at 5s.
    const ac1 = new AbortController()
    const p1 = scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration: 1, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      ac1.signal
    )
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('tasks-and-threads'), 5_000)

    // 2. Switch to remote scope while open: tasks-and-threads switches immediately to 3s remotePollIntervalMs.
    onWorkspaceChanged!({ workspaceId: 'ws-remote', displayName: 'Remote' })
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('tasks-and-threads'), 3_000)
    const tasksAfterRemoteSwitch = tasksPolls
    t.mock.timers.tick(3_000)
    await flushMicrotasks()
    assert.equal(tasksPolls, tasksAfterRemoteSwitch + 1)

    // 3. Close panel while on remote scope: keepAlive machine MUST remain scheduled (5s closed cadence).
    ac1.abort()
    await p1
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('machine'), 5_000)
    const machineBeforeClosedTick = machinePolls
    t.mock.timers.tick(5_000)
    await flushMicrotasks()
    assert.equal(machinePolls, machineBeforeClosedTick + 1)

    // 4. Wake panel on remote scope 1s after closed-panel placeholder sample: MUST fetch immediately (not skip on sampledAt).
    t.mock.timers.tick(1_000)
    await flushMicrotasks()
    const machineBeforeWake = machinePolls
    const ac2 = new AbortController()
    const p2 = scheduler.handlePresence(
      { clientId: 'panel-1', leaseGeneration: 2, pollMs: PRESENCE_POLL_MS },
      'panel-1',
      ac2.signal
    )
    await flushMicrotasks()
    assert.equal(machinePolls, machineBeforeWake + 1)

    // 5. Close panel, bump activity 100ms after a 5s tick so idle hits at T+305.1s while T+305.0s collect is in flight.
    ac2.abort()
    await p2
    await flushMicrotasks()
    t.mock.timers.tick(5_000)
    await flushMicrotasks()
    t.mock.timers.tick(100)
    scheduler.recordActivity()
    t.mock.timers.tick(4_900)
    await flushMicrotasks()
    for (let step = 0; step < 58; step += 1) {
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
    }
    t.mock.timers.tick(4_900)
    await flushMicrotasks()
    holdMachineCollect = () => {}
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(isolator.hasInFlight('machine'), true)
    assert.equal(machineIntervalsSeen[machineIntervalsSeen.length - 1], 5_000)
    // Hit T+305.1s idle transition while the T+305.0s 5s collect is still in flight.
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('machine'), 60_000)
    // Let the in-flight collect settle (100ms later); follow-up collect MUST run immediately with 60_000 interval.
    t.mock.timers.tick(100)
    await flushMicrotasks()
    await flushMicrotasks()
    await flushMicrotasks()
    assert.equal(machineIntervalsSeen[machineIntervalsSeen.length - 1], 60_000)

    scheduler.dispose()
  })

  it('emits immediate 60s idle collect when closing a panel open >= 5m and runs follow-up collect when waking remote during an in-flight closed collect', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const bus = new ContextBus()
    await bus.start({
      readContext: async () => ({ workspaceId: 'ws-remote', displayName: 'Remote' }),
      listWorkspaces: async () => [
        { id: 'ws-remote', name: 'Remote', path: '/srv/remote', branch: 'main', hostId: 'runtime:env-1' }
      ],
      onWorkspaceChanged: () => () => undefined
    })
    const isolator = new FaultIsolator(bus)
    const scheduler = new BlockScheduler(bus, isolator, { idleThresholdMs: 300_000 })

    const intervalsSeen: Array<{ interval: number | null; active: boolean }> = []
    let holdNextCollect = false

    scheduler.register({
      id: 'machine',
      pollIntervalMs: 5_000,
      closedPollIntervalMs: 5_000,
      idlePollIntervalMs: 60_000,
      keepAliveWhenPanelClosed: true,
      refreshOnScopeChange: true,
      async collect() {
        const active = scheduler.isPanelActive()
        intervalsSeen.push({ interval: scheduler.getBlockPollInterval('machine'), active })
        if (holdNextCollect) {
          holdNextCollect = false
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 150)
          })
        }
        return { status: 'ready', data: { sampledAt: Date.now(), isRemoteHost: true } }
      }
    })

    // 1. Keep panel open for > 5 minutes via presence renewals without activity events, then close.
    let gen = 1
    let ac = new AbortController()
    let p = scheduler.handlePresence(
      { clientId: 'panel-idle-close', leaseGeneration: gen, pollMs: 15_000 },
      'panel-idle-close',
      ac.signal
    )
    await flushMicrotasks()
    for (let i = 0; i < 21; i += 1) {
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
      t.mock.timers.tick(5_000)
      await flushMicrotasks()
      await p
      gen += 1
      ac = new AbortController()
      p = scheduler.handlePresence(
        { clientId: 'panel-idle-close', leaseGeneration: gen, pollMs: 15_000 },
        'panel-idle-close',
        ac.signal
      )
      await flushMicrotasks()
    }
    // Over 315s elapsed with no workspace/agent activity -> closing panel steps straight to 60_000 AND emits immediately.
    const countBeforeClose = intervalsSeen.length
    ac.abort()
    await p
    await flushMicrotasks()
    await flushMicrotasks()
    assert.equal(scheduler.getBlockPollInterval('machine'), 60_000)
    assert.equal(intervalsSeen.length, countBeforeClose + 1)
    assert.equal(intervalsSeen[intervalsSeen.length - 1]!.interval, 60_000)

    // 2. Wake panel on remote scope while a closed-panel collect is in flight -> must run follow-up collect after settlement.
    holdNextCollect = true
    t.mock.timers.tick(60_000)
    await flushMicrotasks()
    assert.equal(isolator.hasInFlight('machine'), true)
    assert.equal(intervalsSeen[intervalsSeen.length - 1]!.active, false)

    const wakeAc = new AbortController()
    const wakeP = scheduler.handlePresence(
      { clientId: 'panel-idle-close', leaseGeneration: gen + 1, pollMs: PRESENCE_POLL_MS },
      'panel-idle-close',
      wakeAc.signal
    )
    await flushMicrotasks()
    t.mock.timers.tick(150)
    await flushMicrotasks()
    await flushMicrotasks()
    await flushMicrotasks()
    assert.equal(intervalsSeen[intervalsSeen.length - 1]!.active, true)

    wakeAc.abort()
    await wakeP
    scheduler.dispose()
  })
})
