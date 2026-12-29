import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  GLOBAL_SCOPE_KEY,
  MAX_BLOCK_SNAPSHOT_BYTES,
  type BlockCollector,
  type BlockSnapshot
} from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import { FaultIsolator } from '../../src/core/fault-isolator.ts'
import { sanitizeSnapshotForIpc, sanitizeSnapshotMapForIpc } from '../../src/core/ipc.ts'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('FaultIsolator', () => {
  it('isolates synchronous throws without affecting other blocks', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)

    const throwingCollector: BlockCollector = {
      id: 'context',
      collect() {
        throw new Error('sync boom')
      }
    }
    const healthyCollector: BlockCollector<{ ok: boolean }> = {
      id: 'machine',
      async collect() {
        return { status: 'ready', data: { ok: true } }
      }
    }

    isolator.register(throwingCollector)
    isolator.register(healthyCollector)

    const [errSnap, okSnap] = await Promise.all([
      isolator.collect('context'),
      isolator.collect('machine')
    ])

    assert.equal(errSnap?.status, 'error')
    assert.equal(errSnap?.data, null)
    assert.match(errSnap?.errorMessage ?? '', /sync boom/)
    assert.equal(okSnap?.status, 'ready')
    assert.deepEqual(okSnap?.data, { ok: true })
    assert.equal(isolator.getSnapshot('machine')?.status, 'ready')
    assert.equal(isolator.getAllSnapshots().context?.status, 'error')
    assert.equal(isolator.getAllSnapshots().machine?.status, 'ready')
    isolator.dispose()
  })

  it('isolates async rejections', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)

    isolator.register({
      id: 'issues-and-prs',
      async collect() {
        throw new Error('async failure')
      }
    })

    const snap = await isolator.collect('issues-and-prs')
    assert.equal(snap?.status, 'error')
    assert.equal(snap?.data, null)
    assert.match(snap?.errorMessage ?? '', /async failure/)
    isolator.dispose()
  })

  it('aborts timed-out collectors and emits an error snapshot', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    let sawAbort = false

    isolator.register({
      id: 'workspace-repos',
      timeoutMs: 30,
      collect({ signal }) {
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            sawAbort = true
            reject(new Error('aborted inside collector'))
          })
        })
      }
    })

    const snap = await isolator.collect('workspace-repos')
    assert.equal(sawAbort, true)
    assert.equal(snap?.status, 'error')
    assert.match(snap?.errorMessage ?? '', /timed out after 30ms/)
    isolator.dispose()
  })

  it('deduplicates in-flight runs per (blockId, scopeKey) and allows different scopes concurrently', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const deferredA = createDeferred<string>()
    const deferredB = createDeferred<string>()
    const calls: string[] = []

    isolator.register({
      id: 'context',
      async collect({ scope }) {
        calls.push(scope.workspaceId ?? 'none')
        const value = scope.workspaceId === 'ws-a' ? await deferredA.promise : await deferredB.promise
        return { status: 'ready', data: value }
      }
    })

    bus.applyWorkspaceContext({ workspaceId: 'ws-a', displayName: 'A' })
    const pA1 = isolator.collect('context')
    const pA2 = isolator.collect('context')
    assert.equal(pA1, pA2)
    assert.deepEqual(calls, ['ws-a'])

    bus.applyWorkspaceContext({ workspaceId: 'ws-b', displayName: 'B' })
    const pB = isolator.collect('context')
    assert.notEqual(pB, pA1)
    assert.deepEqual(calls, ['ws-a', 'ws-b'])

    deferredB.resolve('data-b')
    const snapB = await pB
    assert.equal(snapB?.data, 'data-b')

    deferredA.resolve('data-a')
    await pA1
    // Old ws-a result must be discarded because active scope is ws-b.
    assert.equal(isolator.getSnapshot('context')?.data, 'data-b')
    isolator.dispose()
  })

  it('discards slow out-of-order generation return during A -> B -> A switch', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const emitted: BlockSnapshot[] = []
    isolator.onSnapshot((s) => emitted.push(s))

    const slowA = createDeferred<string>()
    let aCalls = 0
    const seenAborts: boolean[] = []

    isolator.register({
      id: 'tasks-and-threads',
      async collect({ scope, signal }) {
        if (scope.workspaceId === 'ws-a') {
          aCalls += 1
          const runNum = aCalls
          signal.addEventListener('abort', () => {
            seenAborts[runNum - 1] = true
          })
          if (runNum === 1) {
            const val = await slowA.promise
            return { status: 'ready', data: val }
          }
          return { status: 'ready', data: 'A-fresh' }
        }
        return { status: 'ready', data: 'B-fresh' }
      }
    })

    // Generation 1: A (slow)
    bus.applyWorkspaceContext({ workspaceId: 'ws-a', displayName: 'A' })
    const genAGen = bus.getScope().generation
    const pSlowA = isolator.collect('tasks-and-threads')

    // Generation 2: B (fast)
    bus.applyWorkspaceContext({ workspaceId: 'ws-b', displayName: 'B' })
    const snapB = await isolator.collect('tasks-and-threads')
    assert.equal(snapB?.data, 'B-fresh')

    // Generation 3: back to A (fast) - must not be blocked by stale A run
    bus.applyWorkspaceContext({ workspaceId: 'ws-a', displayName: 'A' })
    const latestAGen = bus.getScope().generation
    assert.ok(latestAGen > genAGen)
    const snapAFresh = await isolator.collect('tasks-and-threads')
    assert.equal(snapAFresh?.data, 'A-fresh')
    assert.equal(snapAFresh?.generation, latestAGen)
    assert.equal(seenAborts[0], true)

    // Slow first A finally resolves; must be discarded without overwriting A-fresh or emitting.
    const countBeforeLate = emitted.length
    slowA.resolve('A-stale')
    await pSlowA

    assert.equal(isolator.getSnapshot('tasks-and-threads')?.data, 'A-fresh')
    assert.equal(isolator.getSnapshot('tasks-and-threads')?.generation, latestAGen)
    assert.equal(emitted.length, countBeforeLate)
    isolator.dispose()
  })

  it('degrades circular / non-serializable snapshots in place without throwing', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)

    isolator.register({
      id: 'quota',
      async collect() {
        const circular: Record<string, unknown> = { name: 'cycle' }
        circular.self = circular
        return { status: 'ready', data: circular }
      }
    })

    const snap = await isolator.collect('quota')
    assert.equal(snap?.status, 'degraded')
    assert.equal(snap?.data, null)
    assert.equal(snap?.truncated, true)
    assert.match(snap?.degradedReason ?? '', /serialization failed/i)
    isolator.dispose()
  })

  it('degrades snapshots exceeding 32 KiB byte limit', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)

    isolator.register({
      id: 'workspace-repos',
      async collect() {
        return {
          status: 'ready',
          data: { blob: 'x'.repeat(MAX_BLOCK_SNAPSHOT_BYTES + 1024) }
        }
      }
    })

    const snap = await isolator.collect('workspace-repos')
    assert.equal(snap?.status, 'degraded')
    assert.equal(snap?.data, null)
    assert.equal(snap?.truncated, true)
    assert.match(snap?.degradedReason ?? '', /exceeded/i)
    isolator.dispose()
  })

  it('trips circuit breaker after 3 consecutive failures, backs off, and recovers on retry()', async () => {
    let clock = 1_000
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus, {
      now: () => clock,
      maxFailuresBeforeTrip: 3,
      baseBackoffMs: 5_000,
      maxBackoffMs: 20_000
    })

    let calls = 0
    let shouldFail = true
    isolator.register({
      id: 'machine',
      async collect() {
        calls += 1
        if (shouldFail) {
          throw new Error(`fail #${calls}`)
        }
        return { status: 'ready', data: { recovered: true } }
      }
    })

    // 3 consecutive failures trip the circuit breaker.
    await isolator.collect('machine')
    await isolator.collect('machine')
    const third = await isolator.collect('machine')
    assert.equal(calls, 3)
    assert.equal(third?.status, 'error')

    // Within backoff window, collect() skips execution.
    clock += 4_999
    await isolator.collect('machine')
    assert.equal(calls, 3)

    // After first 5s backoff expires, one probe is allowed and doubles backoff to 10s on failure.
    clock += 1
    await isolator.collect('machine')
    assert.equal(calls, 4)

    clock += 9_999
    await isolator.collect('machine')
    assert.equal(calls, 4)

    // Manual retry() resets circuit breaker immediately even inside backoff window.
    shouldFail = false
    const recovered = await isolator.retry('machine')
    assert.equal(calls, 5)
    assert.equal(recovered?.status, 'ready')
    assert.deepEqual(recovered?.data, { recovered: true })

    // Subsequent normal collect runs immediately without backoff.
    await isolator.collect('machine')
    assert.equal(calls, 6)
    isolator.dispose()
  })

  it('isolates throwing snapshot listeners', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    let secondCalled = false

    isolator.onSnapshot(() => {
      throw new Error('listener error')
    })
    isolator.onSnapshot(() => {
      secondCalled = true
    })

    isolator.register({
      id: 'status-bar',
      async collect() {
        return { status: 'ready', data: { label: 'ok' } }
      }
    })

    const snap = await isolator.collect('status-bar')
    assert.equal(snap?.status, 'ready')
    assert.equal(secondCalled, true)
    isolator.dispose()
  })

  it('enforces object count, nesting depth, huge errorMessage truncation, and aggregate map budget', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)

    // Object count > 1,000 degrades cleanly.
    isolator.register({
      id: 'workspace-repos',
      async collect() {
        const items = Array.from({ length: 1_200 }, (_, i) => ({ id: i }))
        return { status: 'ready', data: { items } }
      }
    })
    const tooManyObjs = await isolator.collect('workspace-repos')
    assert.equal(tooManyObjs?.status, 'degraded')
    assert.equal(tooManyObjs?.data, null)
    assert.match(tooManyObjs?.degradedReason ?? '', /object count/i)

    // Nesting depth > 32 degrades cleanly.
    isolator.register({
      id: 'tasks-and-threads',
      async collect() {
        let nested: Record<string, unknown> = { leaf: true }
        for (let i = 0; i < 40; i += 1) {
          nested = { child: nested }
        }
        return { status: 'ready', data: nested }
      }
    })
    const tooDeep = await isolator.collect('tasks-and-threads')
    assert.equal(tooDeep?.status, 'degraded')
    assert.equal(tooDeep?.data, null)
    assert.match(tooDeep?.degradedReason ?? '', /nesting depth/i)

    // 1 MiB error message is truncated and never overflows snapshot byte limit.
    isolator.register({
      id: 'issues-and-prs',
      async collect() {
        throw new Error('E'.repeat(1_024 * 1_024))
      }
    })
    const hugeErr = await isolator.collect('issues-and-prs')
    assert.equal(hugeErr?.status, 'error')
    assert.ok((hugeErr?.errorMessage?.length ?? 0) <= 512)
    assert.ok(Buffer.byteLength(JSON.stringify(hugeErr), 'utf8') < MAX_BLOCK_SNAPSHOT_BYTES)

    // Aggregate map budget degrades trailing blocks when total bytes exceed ceiling.
    const bigSnapA = sanitizeSnapshotForIpc({
      blockId: 'context',
      status: 'ready',
      scopeKey: 's1',
      generation: 1,
      version: 1,
      updatedAt: 1,
      data: { pad: 'a'.repeat(10_000) }
    })
    const bigSnapB = sanitizeSnapshotForIpc({
      blockId: 'machine',
      status: 'ready',
      scopeKey: 's1',
      generation: 1,
      version: 1,
      updatedAt: 1,
      data: { pad: 'b'.repeat(10_000) }
    })
    const boundedMap = sanitizeSnapshotMapForIpc(
      { context: bigSnapA, machine: bigSnapB },
      { maxTotalBytes: 12_000 }
    )
    assert.equal(boundedMap.context?.status, 'ready')
    assert.equal(boundedMap.machine?.status, 'degraded')
    assert.equal(boundedMap.machine?.data, null)
    isolator.dispose()
  })

  it('keeps refreshOnScopeChange: false global blocks alive across workspace switches and filters scope-sensitive caches', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const slowQuota = createDeferred<string>()
    let quotaAborted = false

    isolator.register({
      id: 'quota',
      refreshOnScopeChange: false,
      async collect({ signal }) {
        signal.addEventListener('abort', () => {
          quotaAborted = true
        })
        const val = await slowQuota.promise
        return { status: 'ready', data: { tier: val } }
      }
    })
    isolator.register({
      id: 'context',
      refreshOnScopeChange: true,
      async collect({ scope }) {
        return { status: 'ready', data: { ws: scope.workspaceId } }
      }
    })

    bus.applyWorkspaceContext({ workspaceId: 'ws-a', displayName: 'A' })
    const pQuota = isolator.collect('quota')
    await isolator.collect('context')
    assert.equal(isolator.getSnapshot('context')?.data && (isolator.getSnapshot('context')!.data as { ws: string }).ws, 'ws-a')

    // Switch to ws-b while quota is still in flight.
    bus.applyWorkspaceContext({ workspaceId: 'ws-b', displayName: 'B' })
    // Context snapshot from ws-a must be filtered out immediately so B never sees A's cache.
    assert.equal(isolator.getSnapshot('context'), null)
    assert.equal(isolator.getAllSnapshots().context, undefined)
    assert.equal(quotaAborted, false)

    // Slow global quota settles after scope switch and MUST still commit under GLOBAL_SCOPE_KEY.
    slowQuota.resolve('pro-89%')
    const quotaSnap = await pQuota
    assert.equal(quotaSnap?.status, 'ready')
    assert.equal(quotaSnap?.scopeKey, GLOBAL_SCOPE_KEY)
    assert.deepEqual(quotaSnap?.data, { tier: 'pro-89%' })
    assert.equal(isolator.getAllSnapshots().quota?.scopeKey, GLOBAL_SCOPE_KEY)
    isolator.dispose()
  })

  it('aborts in-flight scope-sensitive runs across rapid A -> B -> C -> D switches and handles null-prototype throws', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const abortedScopes: string[] = []

    isolator.register({
      id: 'workspace-repos',
      refreshOnScopeChange: true,
      collect({ scope, signal }) {
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedScopes.push(scope.workspaceId ?? 'none')
            reject(new Error('superseded'))
          })
        })
      }
    })

    bus.applyWorkspaceContext({ workspaceId: 'ws-a', displayName: 'A' })
    const pA = isolator.collect('workspace-repos')
    bus.applyWorkspaceContext({ workspaceId: 'ws-b', displayName: 'B' })
    const pB = isolator.collect('workspace-repos')
    bus.applyWorkspaceContext({ workspaceId: 'ws-c', displayName: 'C' })
    const pC = isolator.collect('workspace-repos')
    bus.applyWorkspaceContext({ workspaceId: 'ws-d', displayName: 'D' })

    await Promise.all([pA, pB, pC])
    assert.deepEqual(abortedScopes, ['ws-a', 'ws-b', 'ws-c'])

    // Null-prototype / malformed thrown values and non-string Error.name must never cause double-throw.
    isolator.register({
      id: 'machine',
      collect() {
        const weird = Object.create(null) as Record<string, unknown>
        weird.message = null
        throw weird
      }
    })
    const weirdSnap = await isolator.collect('machine')
    assert.equal(weirdSnap?.status, 'error')
    assert.ok(typeof weirdSnap?.errorMessage === 'string' && weirdSnap.errorMessage.length > 0)

    isolator.register({
      id: 'status-bar',
      collect() {
        const err = new Error('')
        ;(err as unknown as { name: unknown }).name = 12345
        throw err
      }
    })
    const badNameSnap = await isolator.collect('status-bar')
    assert.equal(badNameSnap?.status, 'error')
    assert.equal(badNameSnap?.errorMessage, 'Error')

    // Host structural byte accounting catches dense numeric arrays (15,000 zeros = ~30 KiB JSON but ~180 KiB host cost).
    const denseNumsSnap = sanitizeSnapshotForIpc({
      blockId: 'quota',
      status: 'ready',
      scopeKey: 'global',
      generation: 1,
      version: 1,
      updatedAt: 1,
      data: { nums: Array.from({ length: 15_000 }, () => 0) }
    })
    assert.equal(denseNumsSnap.status, 'degraded')
    assert.equal(denseNumsSnap.data, null)
    assert.match(denseNumsSnap.degradedReason ?? '', /host byte limit/i)

    // Long legitimate 296-char scopeKey is preserved verbatim so getSnapshot/getAllSnapshots never drop it.
    const longWorkspaceId = `proj::/${'nested-dir/'.repeat(24)}workspace`
    bus.applyWorkspaceContext({ workspaceId: longWorkspaceId, displayName: 'deep-ws' })
    const longScopeKey = bus.getScope().scopeKey
    assert.ok(longScopeKey.length > 280, `expected >280 char scopeKey, got ${longScopeKey.length}`)
    isolator.register({
      id: 'context',
      async collect({ scope }) {
        return { status: 'ready', data: { name: scope.workspaceName } }
      }
    })
    const longSnap = await isolator.collect('context')
    assert.equal(longSnap?.scopeKey, longScopeKey)
    assert.equal(isolator.getSnapshot('context')?.scopeKey, longScopeKey)
    assert.equal(isolator.getAllSnapshots().context?.scopeKey, longScopeKey)
    isolator.dispose()
  })

  it('tracks hasInFlight accurately and patches latest snapshot with version bump, guards, and IPC budget enforcement', async () => {
    const bus = new ContextBus()
    const isolator = new FaultIsolator(bus)
    const gate = createDeferred<void>()
    const pushed: number[] = []
    isolator.onSnapshot((snap) => {
      pushed.push(snap.version)
    })

    isolator.register({
      id: 'tasks-and-threads',
      async collect() {
        await gate.promise
        return { status: 'ready', data: { state: 'working', count: 1 } }
      }
    })

    bus.applyWorkspaceContext({ workspaceId: 'ws-patch', displayName: 'Patch' })
    const scope = bus.getScope()
    assert.equal(isolator.hasInFlight('tasks-and-threads'), false)

    const collectPromise = isolator.collect('tasks-and-threads')
    assert.equal(isolator.hasInFlight('tasks-and-threads'), true)
    gate.resolve()
    const initial = await collectPromise
    assert.equal(isolator.hasInFlight('tasks-and-threads'), false)
    assert.equal(initial?.version, 1)

    // Mismatched scopeKey or generation returns null and does not bump version.
    assert.equal(
      isolator.patchLatestSnapshot('tasks-and-threads', 'wrong-scope', scope.generation, () => ({
        state: 'done'
      })),
      null
    )
    assert.equal(
      isolator.patchLatestSnapshot('tasks-and-threads', scope.scopeKey, scope.generation + 1, () => ({
        state: 'done'
      })),
      null
    )
    // Returning null from updater is a no-op.
    assert.equal(
      isolator.patchLatestSnapshot('tasks-and-threads', scope.scopeKey, scope.generation, () => null),
      null
    )

    // Valid patch increments version and notifies snapshot listeners.
    const patched = isolator.patchLatestSnapshot<{ state: string; count: number }>(
      'tasks-and-threads',
      scope.scopeKey,
      scope.generation,
      (prev) => ({ ...prev, state: 'done' })
    )
    assert.equal(patched?.version, 2)
    assert.deepEqual(patched?.data, { state: 'done', count: 1 })
    assert.deepEqual(pushed, [1, 2])

    // Oversized patch is caught by sanitizeSnapshotForIpc budget.
    const oversized = isolator.patchLatestSnapshot<{ state: string; pad?: string }>(
      'tasks-and-threads',
      scope.scopeKey,
      scope.generation,
      (prev) => ({ ...prev, pad: 'x'.repeat(MAX_BLOCK_SNAPSHOT_BYTES + 1024) })
    )
    assert.equal(oversized?.status, 'degraded')
    assert.equal(oversized?.data, null)

    isolator.dispose()
  })
})
