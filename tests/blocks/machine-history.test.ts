import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_BLOCK_SNAPSHOT_DEPTH,
  type BlockViewHelpers
} from '../../src/core/block-contract.ts'
import {
  IPC_METHODS,
  measureHostPayloadCost,
  parseHostHistoryRequest
} from '../../src/core/ipc.ts'
import { RemoteHostHistoryRegistry } from '../../src/blocks/machine/collector.ts'
import { encodeHostBeacon, parseHostBeaconLine } from '../../src/blocks/machine/beacon.ts'
import {
  HOST_HISTORY_FLUSH_INTERVAL_MS,
  HOST_HISTORY_M15_KEYS,
  HOST_HISTORY_M1_KEY,
  HostHistoryStore,
  getM15ShardSlot,
  type HostHistoryStorageAdapter
} from '../../src/blocks/machine/history-store.ts'
import {
  HOST_TREND_RANGES,
  HOST_TREND_RANGE_SPECS
} from '../../src/blocks/machine/types.ts'

const MAX_SHARD_JSON_BYTES = 64 * 1024
const MAX_SHARD_HOST_BYTES = 128 * 1024
const MAX_SHARD_OBJECTS = 30

function createMemoryStorage(): {
  storage: HostHistoryStorageAdapter
  map: Map<string, unknown>
  writes: string[]
} {
  const map = new Map<string, unknown>()
  const writes: string[] = []
  return {
    map,
    writes,
    storage: {
      async get(key: string): Promise<unknown> {
        const value = map.get(key)
        return value === undefined ? null : JSON.parse(JSON.stringify(value))
      },
      async set(key: string, value: unknown): Promise<void> {
        writes.push(key)
        map.set(key, JSON.parse(JSON.stringify(value)))
      }
    }
  }
}

describe('HostHistoryStore & IPC contracts', () => {
  it('validates host.getHistory IPC method and strict range parsing', () => {
    assert.equal(IPC_METHODS.HOST_GET_HISTORY, 'host.getHistory')
    for (const range of HOST_TREND_RANGES) {
      assert.deepEqual(parseHostHistoryRequest({ range }), { range })
    }
    assert.equal(parseHostHistoryRequest(null), null)
    assert.equal(parseHostHistoryRequest({}), null)
    assert.equal(parseHostHistoryRequest({ range: '5m' }), null)
    assert.equal(parseHostHistoryRequest({ range: '30d' }), null)
    assert.equal(parseHostHistoryRequest({ range: 60 }), null)
    // Compile-time check for optional BlockViewHelpers.getHostHistory
    const _typeCheck: Pick<BlockViewHelpers, 'getHostHistory'> = {}
    assert.equal(_typeCheck.getHostHistory, undefined)
  })

  it('returns exact slot counts, granularities, and aligned grids for all 10 ranges', () => {
    const store = new HostHistoryStore()
    // Aligned to a clean 6-hour boundary in UTC.
    const baseSec = Math.floor(Date.UTC(2026, 11, 29, 12, 0, 0) / 1000)
    const nowMs = (baseSec + 120) * 1000

    store.record({
      sampledAt: nowMs - 180_000,
      cpu: 20,
      gpu: 10,
      memory: 50,
      disk: 40,
      memTotalBytes: 24 * 1024 ** 3,
      diskTotalBytes: 1000 * 1024 ** 3,
      diskVolumeKey: 'dev:100'
    })
    store.record({
      sampledAt: nowMs,
      cpu: 40,
      gpu: 30,
      memory: 60,
      disk: 42,
      memTotalBytes: 24 * 1024 ** 3,
      diskTotalBytes: 1000 * 1024 ** 3,
      diskVolumeKey: 'dev:100'
    })

    const expectedSlots: Record<string, number> = {
      '1h': 60,
      '3h': 90,
      '6h': 72,
      '12h': 72,
      '1d': 96,
      '3d': 72,
      '7d': 84,
      '14d': 84,
      '28d': 112
    }

    for (const range of HOST_TREND_RANGES) {
      const spec = HOST_TREND_RANGE_SPECS[range]
      const res = store.query(range, nowMs)
      assert.equal(res.range, range)
      assert.equal(res.stepSec, spec.stepSec)
      assert.equal(res.windowSec, spec.windowSec)
      assert.equal(res.diskVolumeKey, 'dev:100')
      assert.equal(res.memTotalBytes, 24 * 1024 ** 3)
      assert.equal(res.diskTotalBytes, 1000 * 1024 ** 3)
      assert.equal(res.timestamps.length, res.cpu.avg.length)
      assert.equal(res.timestamps.length, res.cpu.max.length)
      assert.equal(res.timestamps.length, res.gpu.avg.length)
      assert.equal(res.timestamps.length, res.memory.avg.length)
      assert.equal(res.timestamps.length, res.disk.avg.length)
      if (range !== '10m') {
        assert.equal(res.timestamps.length, expectedSlots[range], `slot count mismatch for ${range}`)
        assert.equal(res.endMs - res.startMs, spec.windowSec * 1000)
        // Aligned to stepSec grid.
        assert.equal((res.startMs / 1000) % spec.stepSec, 0)
        assert.ok(res.timestamps[0]! >= res.startMs)
        assert.ok(res.timestamps[res.timestamps.length - 1]! < res.endMs)
      }
      assert.ok(res.recordedSec >= 0 && res.recordedSec <= spec.windowSec)
    }
  })

  it('preserves zero-drift weighted averages across serialize -> hydrate -> append (4x10 + 10.2 + 10.2 === 10.1)', async () => {
    const { storage } = createMemoryStorage()
    const baseMs = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000) * 1000
    const store1 = new HostHistoryStore()

    const firstValues = [10, 10, 10, 10, 10.2]
    for (let i = 0; i < firstValues.length; i += 1) {
      store1.record({
        sampledAt: baseMs + i * 8_000,
        cpu: firstValues[i]!,
        gpu: 20,
        memory: 50,
        disk: 30,
        diskVolumeKey: 'dev:1'
      })
    }

    const flushed = await store1.maybeFlush(storage, true, baseMs + 40_000)
    assert.equal(flushed, true)

    // Hydrate into a fresh store simulating Worker restart.
    const store2 = new HostHistoryStore()
    await store2.hydrate(storage, baseMs + 48_000)

    // Append one more 10.2 in the same 1-minute bucket.
    store2.record({
      sampledAt: baseMs + 48_000,
      cpu: 10.2,
      gpu: 20,
      memory: 50,
      disk: 30,
      diskVolumeKey: 'dev:1'
    })

    const res1h = store2.query('1h', baseMs + 50_000)
    const lastIdx = res1h.cpu.avg.length - 1
    // (4 * 100 + 102 + 102) / 6 = 604 / 6 = 100.666... -> 10.1 (NOT 10.0 from rounded avg)
    assert.equal(res1h.cpu.avg[lastIdx], 10.1)
    assert.equal(res1h.cpu.max[lastIdx], 10.2)

    const res1d = store2.query('1d', baseMs + 50_000)
    const lastDayIdx = res1d.cpu.avg.length - 1
    assert.equal(res1d.cpu.avg[lastDayIdx], 10.1)
    assert.equal(res1d.cpu.max[lastDayIdx], 10.2)
  })

  it('merges 10m hybrid m1 + raw without double counting and inserts null break on >150s gaps', async () => {
    const { storage } = createMemoryStorage()
    const baseMs = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000) * 1000

    // Seed m1 buckets via a prior store (minutes 0, 1, 5, 6) simulating pre-restart history.
    const prior = new HostHistoryStore()
    prior.record({ sampledAt: baseMs + 0 * 60_000 + 5_000, cpu: 11, gpu: 1, memory: 40, disk: 30, diskVolumeKey: 'dev:1' })
    prior.record({ sampledAt: baseMs + 1 * 60_000 + 5_000, cpu: 22, gpu: 2, memory: 41, disk: 30, diskVolumeKey: 'dev:1' })
    // Minute 5 overlaps with raw point below — must NOT be double counted!
    prior.record({ sampledAt: baseMs + 5 * 60_000 + 5_000, cpu: 99, gpu: 9, memory: 99, disk: 99, diskVolumeKey: 'dev:1' })
    await prior.maybeFlush(storage, true, baseMs + 5 * 60_000 + 10_000)

    const store = new HostHistoryStore()
    await store.hydrate(storage, baseMs + 6 * 60_000)

    // Raw points start inside minute 5 (at +5m 20s) and continue at +5m 28s.
    store.record({ sampledAt: baseMs + 5 * 60_000 + 20_000, cpu: 33, gpu: 3, memory: 50, disk: 31, diskVolumeKey: 'dev:1' })
    store.record({ sampledAt: baseMs + 5 * 60_000 + 28_000, cpu: 44, gpu: 4, memory: 51, disk: 31, diskVolumeKey: 'dev:1' })

    const res = store.query('10m', baseMs + 6 * 60_000)
    // Expected points:
    // 0: m1 min 0 (cpu 11)
    // 1: m1 min 1 (cpu 22)
    // 2: null break between min 1 (60s) and raw +5m20s (320s) -> gap 260s > 150s
    // 3: raw +5m20s (cpu 33) — m1 min 5 (cpu 99) excluded!
    // 4: raw +5m28s (cpu 44)
    assert.deepEqual(res.cpu.avg, [11, 22, null, 33, 44])
    assert.equal(res.timestamps[2], Math.round((res.timestamps[1]! + res.timestamps[3]!) / 2))
    assert.equal(res.recordedSec, 360)

    // 60s background points must NOT insert null breaks (60s <= 150s).
    const bgStore = new HostHistoryStore()
    bgStore.record({ sampledAt: baseMs, cpu: 10, gpu: 5, memory: 50, disk: 30, diskVolumeKey: 'dev:1' })
    bgStore.record({ sampledAt: baseMs + 60_000, cpu: 20, gpu: 6, memory: 50, disk: 30, diskVolumeKey: 'dev:1' })
    bgStore.record({ sampledAt: baseMs + 120_000, cpu: 30, gpu: 7, memory: 50, disk: 30, diskVolumeKey: 'dev:1' })
    const bgRes = bgStore.query('10m', baseMs + 120_000)
    assert.deepEqual(bgRes.cpu.avg, [10, 20, 30])
  })

  it('clears disk across all 3 tiers on diskVolumeKey change while preserving CPU/GPU/Memory', () => {
    const store = new HostHistoryStore()
    const baseMs = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000) * 1000

    store.record({
      sampledAt: baseMs,
      cpu: 15,
      gpu: 5,
      memory: 50,
      disk: 40,
      diskVolumeKey: 'dev:100'
    })
    store.record({
      sampledAt: baseMs + 60_000,
      cpu: 25,
      gpu: 10,
      memory: 55,
      disk: 80,
      diskVolumeKey: 'dev:200'
    })

    const r10m = store.query('10m', baseMs + 60_000)
    assert.deepEqual(r10m.cpu.avg, [15, 25])
    assert.deepEqual(r10m.gpu.avg, [5, 10])
    assert.deepEqual(r10m.memory.avg, [50, 55])
    assert.deepEqual(r10m.disk.avg, [null, 80])
    assert.equal(r10m.diskVolumeKey, 'dev:200')

    const r1h = store.query('1h', baseMs + 60_000)
    assert.deepEqual(r1h.cpu.avg.slice(-2), [15, 25])
    assert.deepEqual(r1h.disk.avg.slice(-2), [null, 80])

    const r1d = store.query('1d', baseMs + 60_000)
    assert.equal(r1d.cpu.avg[r1d.cpu.avg.length - 1], 20)
    assert.equal(r1d.disk.avg[r1d.disk.avg.length - 1], 80)
  })

  it('flushes only dirty shards, enforces 10-minute throttle, and tolerates corrupt hydrated storage', async () => {
    const { storage, map, writes } = createMemoryStorage()
    const baseMs = Math.floor(Date.UTC(2026, 11, 29, 10, 0, 0) / 1000) * 1000
    const store = new HostHistoryStore()

    store.record({
      sampledAt: baseMs,
      cpu: 10,
      gpu: 5,
      memory: 50,
      disk: 40,
      diskVolumeKey: 'dev:1'
    })

    const expectedSlot = getM15ShardSlot(Math.floor(baseMs / 1000 / 900) * 900)
    assert.deepEqual(store.getDirtyShardKeys(), [
      HOST_HISTORY_M1_KEY,
      HOST_HISTORY_M15_KEYS[expectedSlot]
    ])

    // Throttled flush before 10m returns false and writes nothing.
    assert.equal(await store.maybeFlush(storage, false, baseMs + HOST_HISTORY_FLUSH_INTERVAL_MS - 1), false)
    assert.equal(writes.length, 0)

    // At 10m, writes ONLY m1 + active m15 slot (never all 4 shards).
    assert.equal(await store.maybeFlush(storage, false, baseMs + HOST_HISTORY_FLUSH_INTERVAL_MS), true)
    assert.deepEqual(writes, [HOST_HISTORY_M1_KEY, HOST_HISTORY_M15_KEYS[expectedSlot]])
    assert.equal(store.hasDirtyShards(), false)

    // Corrupt storage values are safely ignored on hydrate().
    map.set(HOST_HISTORY_M1_KEY, { v: 99, bad: true })
    map.set(HOST_HISTORY_M15_KEYS[0], 'not-an-object')
    const recovered = new HostHistoryStore()
    await recovered.hydrate(storage, baseMs + HOST_HISTORY_FLUSH_INTERVAL_MS)
    assert.equal(recovered.query('10m', baseMs + HOST_HISTORY_FLUSH_INTERVAL_MS).recordedSec, 0)
  })

  it('meets dual JSON (<= 64 KiB) and host structural (<= 128 KiB, <= 30 objects) budgets on full m1 (720) and m15 (672) shards', () => {
    const store = new HostHistoryStore()
    const baseSec = Math.floor(Date.UTC(2026, 11, 29, 0, 0, 0) / 1000 / 604_800) * 604_800
    const activeSlot = getM15ShardSlot(baseSec)

    // Fill 672 full 15-minute buckets in one 7-day calendar shard (all 4 metrics populated with decimals).
    for (let i = 0; i < 672; i += 1) {
      const bucketSec = baseSec + i * 900
      store.record({
        sampledAt: (bucketSec + 10) * 1000,
        cpu: 87.3,
        gpu: 64.9,
        memory: 78.4,
        disk: 52.1,
        memTotalBytes: 32 * 1024 ** 3,
        diskTotalBytes: 1000 * 1024 ** 3,
        diskVolumeKey: 'dev:42'
      })
    }

    // Fill 720 full 1-minute buckets (last 12 hours) ending right inside the same shard.
    const m1StartSec = baseSec + 672 * 900 - 720 * 60
    for (let i = 0; i < 720; i += 1) {
      store.record({
        sampledAt: (m1StartSec + i * 60) * 1000,
        cpu: 91.7,
        gpu: 75.8,
        memory: 84.2,
        disk: 53.6,
        memTotalBytes: 32 * 1024 ** 3,
        diskTotalBytes: 1000 * 1024 ** 3,
        diskVolumeKey: 'dev:42'
      })
    }

    const m1Payload = store.serializeM1()
    assert.equal(m1Payload.ts.length, 720)
    const m1JsonBytes = new TextEncoder().encode(JSON.stringify(m1Payload)).byteLength
    assert.ok(m1JsonBytes <= MAX_SHARD_JSON_BYTES, `m1 JSON bytes ${m1JsonBytes} > ${MAX_SHARD_JSON_BYTES}`)
    const m1Cost = measureHostPayloadCost(
      m1Payload,
      MAX_SHARD_HOST_BYTES,
      MAX_SHARD_OBJECTS,
      MAX_BLOCK_SNAPSHOT_DEPTH
    )
    assert.equal(m1Cost.ok, true, m1Cost.ok ? '' : m1Cost.reason)
    if (m1Cost.ok) {
      assert.ok(m1Cost.hostBytes <= MAX_SHARD_HOST_BYTES)
      assert.ok(m1Cost.objects <= MAX_SHARD_OBJECTS)
    }

    const m15Payload = store.serializeM15Shard(activeSlot)
    assert.equal(m15Payload.ts.length, 672)
    const m15JsonBytes = new TextEncoder().encode(JSON.stringify(m15Payload)).byteLength
    assert.ok(m15JsonBytes <= MAX_SHARD_JSON_BYTES, `m15 JSON bytes ${m15JsonBytes} > ${MAX_SHARD_JSON_BYTES}`)
    const m15Cost = measureHostPayloadCost(
      m15Payload,
      MAX_SHARD_HOST_BYTES,
      MAX_SHARD_OBJECTS,
      MAX_BLOCK_SNAPSHOT_DEPTH
    )
    assert.equal(m15Cost.ok, true, m15Cost.ok ? '' : m15Cost.reason)
    if (m15Cost.ok) {
      assert.ok(m15Cost.hostBytes <= MAX_SHARD_HOST_BYTES)
      assert.ok(m15Cost.objects <= MAX_SHARD_OBJECTS)
    }
  })

  it('prevents overwriting persisted shards after a hydrate read error until re-read succeeds and merges', async () => {
    const map = new Map<string, unknown>()
    const baseMs = Date.UTC(2026, 11, 29, 2, 0, 0)
    const initial = new HostHistoryStore()
    for (let i = 0; i < 10; i += 1) {
      initial.record({
        sampledAt: baseMs + i * 60_000,
        cpu: 20 + i,
        gpu: 10,
        memory: 50,
        disk: 40,
        diskVolumeKey: 'dev:1'
      })
    }
    const baseStorage: HostHistoryStorageAdapter = {
      async get(key) {
        return map.get(key) ?? null
      },
      async set(key, value) {
        map.set(key, value)
      }
    }
    await initial.maybeFlush(baseStorage, true, baseMs + 600_000)
    assert.equal((map.get(HOST_HISTORY_M1_KEY) as { ts: number[] }).ts.length, 10)

    let failReads = true
    let writeCount = 0
    const flakyStorage: HostHistoryStorageAdapter = {
      async get(key) {
        if (failReads) {
          throw new Error('transient storage read error')
        }
        return map.get(key) ?? null
      },
      async set(key, value) {
        writeCount += 1
        map.set(key, value)
      }
    }

    const restarted = new HostHistoryStore()
    await restarted.hydrate(flakyStorage, baseMs + 660_000)
    restarted.record({
      sampledAt: baseMs + 660_000,
      cpu: 55,
      gpu: 15,
      memory: 52,
      disk: 40,
      diskVolumeKey: 'dev:1'
    })

    // While storage reads still fail, force flush MUST NOT clobber the 10 persisted buckets.
    const wroteWhileFailing = await restarted.maybeFlush(flakyStorage, true, baseMs + 660_000)
    assert.equal(wroteWhileFailing, false)
    assert.equal(writeCount, 0)
    assert.equal((map.get(HOST_HISTORY_M1_KEY) as { ts: number[] }).ts.length, 10)

    // Once storage read recovers, flush merges existing 10 buckets + 1 new bucket -> 11 buckets!
    failReads = false
    const wroteAfterRecovery = await restarted.maybeFlush(flakyStorage, true, baseMs + 660_000)
    assert.equal(wroteAfterRecovery, true)
    assert.equal((map.get(HOST_HISTORY_M1_KEY) as { ts: number[] }).ts.length, 11)
  })

  it('awaits in-flight flushChain when maybeFlush(storage, true) is called during shutdown', async () => {
    const baseMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    const store = new HostHistoryStore({ flushIntervalMs: 1_000 })
    store.record({
      sampledAt: baseMs,
      cpu: 30,
      gpu: 10,
      memory: 50,
      disk: 40,
      diskVolumeKey: 'dev:1'
    })

    const releases: Array<() => void> = []
    let finishedWrites = 0
    const slowStorage: HostHistoryStorageAdapter = {
      async get() {
        return null
      },
      async set() {
        await new Promise<void>((resolve) => {
          releases.push(resolve)
        })
        finishedWrites += 1
      }
    }

    // Start throttled flush (blocks on first storage.set)
    const bgFlush = store.maybeFlush(slowStorage, false, baseMs + 2_000)
    await Promise.resolve()

    let forceSettled = false
    const forceFlush = store.maybeFlush(slowStorage, true, baseMs + 2_100).then((res) => {
      forceSettled = true
      return res
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(forceSettled, false, 'force flush must wait for in-flight flushChain')

    // Release both m1 and m15 writes
    for (let i = 0; i < 4; i += 1) {
      while (releases.length > 0) {
        releases.shift()?.()
      }
      await Promise.resolve()
      await Promise.resolve()
    }
    await Promise.all([bgFlush, forceFlush])
    assert.equal(forceSettled, true)
    assert.equal(finishedWrites, 2)
  })

  it('reports real recordedSec instead of aligned 6h slot start on fresh single sample in 28d range, after expired hydrate, and after restart', async () => {
    // 1. Fresh store single sample at UTC 05:59:58
    const store = new HostHistoryStore()
    const t0 = Date.UTC(2026, 11, 29, 5, 59, 58)
    store.record({
      sampledAt: t0,
      cpu: 18,
      gpu: 9,
      memory: 60,
      disk: 70,
      diskVolumeKey: 'dev:1'
    })
    const q1 = store.query('28d', t0 + 8_000)
    assert.ok(q1.recordedSec <= 15, `Expected ~8s recordedSec, got ${q1.recordedSec}`)

    // 2. First sample flushed & re-hydrated after restart still preserves real ~8s recordedSec (not 15m)
    const map = new Map<string, unknown>()
    const memStorage: HostHistoryStorageAdapter = {
      async get(key) {
        return map.get(key) ?? null
      },
      async set(key, value) {
        map.set(key, value)
      }
    }
    await store.maybeFlush(memStorage, true, t0 + 8_000)
    const restarted = new HostHistoryStore()
    await restarted.hydrate(memStorage, t0 + 8_000)
    const q2 = restarted.query('28d', t0 + 8_000)
    assert.ok(q2.recordedSec <= 15, `Expected ~8s after restart, got ${q2.recordedSec}`)

    // 3. Hydrating 29-day-expired history (pruned to 0 surviving buckets) + 1 fresh sample -> ~8s (not 15m)
    const expiredStore = new HostHistoryStore()
    const expiredTs = t0 - 29 * 86_400_000
    expiredStore.record({
      sampledAt: expiredTs,
      cpu: 40,
      gpu: 20,
      memory: 50,
      disk: 50,
      diskVolumeKey: 'dev:1'
    })
    const expiredMap = new Map<string, unknown>()
    const expiredStorage: HostHistoryStorageAdapter = {
      async get(key) {
        return expiredMap.get(key) ?? null
      },
      async set(key, value) {
        expiredMap.set(key, value)
      }
    }
    await expiredStore.maybeFlush(expiredStorage, true, expiredTs + 10_000)

    const freshAfterExpired = new HostHistoryStore()
    await freshAfterExpired.hydrate(expiredStorage, t0)
    freshAfterExpired.record({
      sampledAt: t0,
      cpu: 18,
      gpu: 9,
      memory: 60,
      disk: 70,
      diskVolumeKey: 'dev:1'
    })
    const q3 = freshAfterExpired.query('28d', t0 + 8_000)
    assert.ok(q3.recordedSec <= 15, `Expected ~8s after expired hydrate, got ${q3.recordedSec}`)
  })

  it('uses stepSec=5 for 10m range, deduplicates overlapping batches via recordIfNew, and handles fast remote clocks', () => {
    assert.equal(HOST_TREND_RANGE_SPECS['10m'].stepSec, 5)

    const store = new HostHistoryStore()
    const t1 = Date.UTC(2026, 11, 29, 10, 0, 10)
    const t2 = t1 + 5_000
    const t3 = t2 + 5_000
    const t4 = t3 + 5_000

    assert.equal(store.recordIfNew({ sampledAt: t1, cpu: 10, gpu: 5, memory: 40, disk: 30 }), true)
    assert.equal(store.recordIfNew({ sampledAt: t2, cpu: 20, gpu: 5, memory: 40, disk: 30 }), true)
    assert.equal(store.recordIfNew({ sampledAt: t3, cpu: 30, gpu: 5, memory: 40, disk: 30 }), true)
    // Overlapping batch [t2, t3, t4] skips t2 & t3 and records only t4.
    assert.equal(store.recordIfNew({ sampledAt: t2, cpu: 99, gpu: 5, memory: 40, disk: 30 }), false)
    assert.equal(store.recordIfNew({ sampledAt: t3, cpu: 99, gpu: 5, memory: 40, disk: 30 }), false)
    assert.equal(store.recordIfNew({ sampledAt: t4, cpu: 40, gpu: 5, memory: 40, disk: 30 }), true)
    assert.equal(store.getLatestSampleMs(), t4)

    // Verify zero double counting in m1 bucket (4 samples: 10,20,30,40 -> sum10 = 1000, cnt = 4).
    const m1 = store.serializeM1()
    assert.equal(m1.cpuCnt[0], 4)
    assert.equal(m1.cpuSum10[0], 1000)

    // RemoteHostHistoryRegistry handles +20s fast remote clock without dropping latest 10m point.
    const registry = new RemoteHostHistoryRegistry()
    const localNow = Date.UTC(2026, 11, 29, 11, 0, 0)
    const fastRemoteTs = localNow + 20_000
    const beacon = parseHostBeaconLine(
      encodeHostBeacon({
        ts: fastRemoteTs,
        iv: 5_000,
        cpu: { available: true, percent: 33, valueText: '33%' }
      })!
    )!
    registry.ingest('env-fast', [beacon])
    assert.equal(registry.hasHistory('env-fast'), true)
    const q = registry.query('env-fast', '10m', localNow)
    assert.ok(q)
    assert.deepEqual(q.cpu.avg, [33])
    assert.equal(q.timestamps[0], fastRemoteTs)
  })
})
