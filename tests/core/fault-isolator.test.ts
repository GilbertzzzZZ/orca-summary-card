import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_BLOCK_SNAPSHOT_BYTES,
  type BlockCollector,
  type BlockSnapshot
} from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import { FaultIsolator } from '../../src/core/fault-isolator.ts'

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
})
