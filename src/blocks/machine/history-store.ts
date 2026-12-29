/**
 * Three-tier persistent host resource history store.
 * - Tier 1 (in-memory only): raw samples retained for 15 minutes (900 s).
 * - Tier 2 (persisted, single key): 60 s buckets retained for 12 hours (<= 720 buckets).
 * - Tier 3 (persisted, 4 fixed 7-day calendar shards): 900 s buckets retained for 28 days (<= 672 buckets/shard).
 *
 * Uses columnar arrays with integer tenths sums (`sum10`) and per-metric sample counts (`cnt`)
 * so weighted averages survive serialize -> hydrate -> append cycles with zero rounding drift.
 */

import {
  HOST_TREND_RANGE_SPECS,
  type HostHistoryMetricSeries,
  type HostHistoryQueryResult,
  type HostTrendRange
} from './types.ts'

export const HOST_HISTORY_M1_KEY = 'host.history.v1.m1'
export const HOST_HISTORY_M15_KEYS = [
  'host.history.v1.m15.0',
  'host.history.v1.m15.1',
  'host.history.v1.m15.2',
  'host.history.v1.m15.3'
] as const

export const HOST_HISTORY_FLUSH_INTERVAL_MS = 10 * 60_000

const RAW_RETENTION_MS = 15 * 60_000
const M1_STEP_SEC = 60
const M1_RETENTION_SEC = 12 * 3_600
const M1_MAX_BUCKETS = 720
const M15_STEP_SEC = 900
const M15_SHARD_SPAN_SEC = 7 * 86_400
const M15_RETENTION_SEC = 28 * 86_400
const M15_MAX_BUCKETS_PER_SHARD = 672
const RAW_GAP_BREAK_MS = 150_000

export interface HostHistoryStorageAdapter {
  /** Returns the stored value directly (or null/undefined when absent). */
  get(key: string): Promise<unknown>
  /** Persists the JSON-serializable value for the given key. */
  set(key: string, value: unknown): Promise<void>
}

export interface HostHistorySampleInput {
  readonly sampledAt: number
  readonly cpu: number | null
  readonly gpu: number | null
  readonly memory: number | null
  readonly disk: number | null
  readonly memTotalBytes?: number | null
  readonly diskTotalBytes?: number | null
  readonly diskVolumeKey?: string | null
}

export interface HostHistoryShardPayload {
  readonly v: 1
  readonly stepSec: number
  readonly diskVolumeKey: string | null
  readonly memTotalBytes: number | null
  readonly diskTotalBytes: number | null
  readonly earliestSampleMs?: number | null
  readonly ts: number[]
  readonly cpuSum10: number[]
  readonly cpuMax: number[]
  readonly cpuCnt: number[]
  readonly gpuSum10: number[]
  readonly gpuMax: number[]
  readonly gpuCnt: number[]
  readonly memSum10: number[]
  readonly memMax: number[]
  readonly memCnt: number[]
  readonly diskSum10: number[]
  readonly diskMax: number[]
  readonly diskCnt: number[]
}

export interface HostHistoryStoreOptions {
  readonly flushIntervalMs?: number
}

interface MetricAccumulator {
  sum10: number
  max: number
  cnt: number
}

interface BucketEntry {
  readonly ts: number
  cpu: MetricAccumulator
  gpu: MetricAccumulator
  mem: MetricAccumulator
  disk: MetricAccumulator
}

interface RawPointEntry {
  readonly tsMs: number
  cpu: number | null
  gpu: number | null
  mem: number | null
  disk: number | null
}

function createAccumulator(): MetricAccumulator {
  return { sum10: 0, max: 0, cnt: 0 }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0
  }
  if (value >= 100) {
    return 100
  }
  return value
}

function toTenths(value: number): number {
  return Math.round(clampPercent(value) * 10)
}

function roundOneDecimal(value: number): number {
  return Math.round(clampPercent(value) * 10) / 10
}

function normalizeOptionalPercent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null
  }
  return clampPercent(value)
}

function normalizeOptionalPositiveBytes(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null
  }
  return value
}

function addSampleToAccumulator(acc: MetricAccumulator, value: number | null): void {
  if (value === null) {
    return
  }
  const tenths = toTenths(value)
  const rounded = tenths / 10
  acc.sum10 += tenths
  acc.max = acc.cnt === 0 ? rounded : Math.max(acc.max, rounded)
  acc.cnt += 1
}

function mergeAccumulator(target: MetricAccumulator, source: MetricAccumulator): void {
  if (source.cnt <= 0) {
    return
  }
  target.sum10 += source.sum10
  target.max = target.cnt === 0 ? source.max : Math.max(target.max, source.max)
  target.cnt += source.cnt
}

function clearAccumulator(acc: MetricAccumulator): boolean {
  const hadData = acc.cnt > 0
  acc.sum10 = 0
  acc.max = 0
  acc.cnt = 0
  return hadData
}

function finalizeAccumulator(acc: MetricAccumulator): { avg: number | null; max: number | null } {
  if (acc.cnt <= 0) {
    return { avg: null, max: null }
  }
  return {
    avg: Math.round(acc.sum10 / acc.cnt) / 10,
    max: roundOneDecimal(acc.max)
  }
}

export function getM15ShardSlot(bucketStartSec: number): number {
  const weekIndex = Math.floor(bucketStartSec / M15_SHARD_SPAN_SEC)
  return ((weekIndex % 4) + 4) % 4
}

function serializeBuckets(
  buckets: Map<number, BucketEntry>,
  stepSec: number,
  diskVolumeKey: string | null,
  memTotalBytes: number | null,
  diskTotalBytes: number | null,
  earliestSampleMs: number | null
): HostHistoryShardPayload {
  const sorted = Array.from(buckets.values()).sort((a, b) => a.ts - b.ts)
  const ts: number[] = []
  const cpuSum10: number[] = []
  const cpuMax: number[] = []
  const cpuCnt: number[] = []
  const gpuSum10: number[] = []
  const gpuMax: number[] = []
  const gpuCnt: number[] = []
  const memSum10: number[] = []
  const memMax: number[] = []
  const memCnt: number[] = []
  const diskSum10: number[] = []
  const diskMax: number[] = []
  const diskCnt: number[] = []

  for (const bucket of sorted) {
    ts.push(bucket.ts)
    cpuSum10.push(bucket.cpu.cnt > 0 ? Math.round(bucket.cpu.sum10) : 0)
    cpuMax.push(bucket.cpu.cnt > 0 ? roundOneDecimal(bucket.cpu.max) : 0)
    cpuCnt.push(bucket.cpu.cnt)
    gpuSum10.push(bucket.gpu.cnt > 0 ? Math.round(bucket.gpu.sum10) : 0)
    gpuMax.push(bucket.gpu.cnt > 0 ? roundOneDecimal(bucket.gpu.max) : 0)
    gpuCnt.push(bucket.gpu.cnt)
    memSum10.push(bucket.mem.cnt > 0 ? Math.round(bucket.mem.sum10) : 0)
    memMax.push(bucket.mem.cnt > 0 ? roundOneDecimal(bucket.mem.max) : 0)
    memCnt.push(bucket.mem.cnt)
    diskSum10.push(bucket.disk.cnt > 0 ? Math.round(bucket.disk.sum10) : 0)
    diskMax.push(bucket.disk.cnt > 0 ? roundOneDecimal(bucket.disk.max) : 0)
    diskCnt.push(bucket.disk.cnt)
  }

  let validEarliestBucketMs: number | null = null
  for (const bucket of sorted) {
    if (
      validEarliestBucketMs === null &&
      (bucket.cpu.cnt > 0 || bucket.gpu.cnt > 0 || bucket.mem.cnt > 0 || bucket.disk.cnt > 0)
    ) {
      validEarliestBucketMs = bucket.ts * 1000
    }
  }
  const shardEarliestSampleMs =
    validEarliestBucketMs !== null &&
    earliestSampleMs !== null &&
    Number.isFinite(earliestSampleMs) &&
    earliestSampleMs >= validEarliestBucketMs &&
    earliestSampleMs < validEarliestBucketMs + stepSec * 1000
      ? Math.round(earliestSampleMs)
      : validEarliestBucketMs

  return {
    v: 1,
    stepSec,
    diskVolumeKey,
    memTotalBytes,
    diskTotalBytes,
    ...(shardEarliestSampleMs !== null ? { earliestSampleMs: shardEarliestSampleMs } : {}),
    ts,
    cpuSum10,
    cpuMax,
    cpuCnt,
    gpuSum10,
    gpuMax,
    gpuCnt,
    memSum10,
    memMax,
    memCnt,
    diskSum10,
    diskMax,
    diskCnt
  }
}

function sanitizeAccumulatorTuple(sum10Raw: unknown, maxRaw: unknown, cntRaw: unknown): MetricAccumulator {
  if (
    typeof sum10Raw !== 'number' ||
    !Number.isFinite(sum10Raw) ||
    typeof maxRaw !== 'number' ||
    !Number.isFinite(maxRaw) ||
    typeof cntRaw !== 'number' ||
    !Number.isFinite(cntRaw) ||
    !Number.isInteger(cntRaw) ||
    cntRaw <= 0
  ) {
    return createAccumulator()
  }
  return {
    sum10: Math.max(0, Math.round(sum10Raw)),
    max: roundOneDecimal(maxRaw),
    cnt: cntRaw
  }
}

function parseShardPayload(
  raw: unknown,
  expectedStepSec: number
): {
  diskVolumeKey: string | null
  memTotalBytes: number | null
  diskTotalBytes: number | null
  earliestSampleMs: number | null
  buckets: Map<number, BucketEntry>
  latestTs: number
} | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (rec.v !== 1 || rec.stepSec !== expectedStepSec) {
    return null
  }

  const requiredArrays = [
    'ts',
    'cpuSum10',
    'cpuMax',
    'cpuCnt',
    'gpuSum10',
    'gpuMax',
    'gpuCnt',
    'memSum10',
    'memMax',
    'memCnt',
    'diskSum10',
    'diskMax',
    'diskCnt'
  ] as const

  for (const key of requiredArrays) {
    if (!Array.isArray(rec[key])) {
      return null
    }
  }

  const tsArr = rec.ts as unknown[]
  const len = tsArr.length
  for (const key of requiredArrays) {
    if ((rec[key] as unknown[]).length !== len) {
      return null
    }
  }

  const cpuSum10 = rec.cpuSum10 as unknown[]
  const cpuMax = rec.cpuMax as unknown[]
  const cpuCnt = rec.cpuCnt as unknown[]
  const gpuSum10 = rec.gpuSum10 as unknown[]
  const gpuMax = rec.gpuMax as unknown[]
  const gpuCnt = rec.gpuCnt as unknown[]
  const memSum10 = rec.memSum10 as unknown[]
  const memMax = rec.memMax as unknown[]
  const memCnt = rec.memCnt as unknown[]
  const diskSum10 = rec.diskSum10 as unknown[]
  const diskMax = rec.diskMax as unknown[]
  const diskCnt = rec.diskCnt as unknown[]

  const buckets = new Map<number, BucketEntry>()
  let latestTs = -1

  for (let i = 0; i < len; i += 1) {
    const bucketTs = tsArr[i]
    if (typeof bucketTs !== 'number' || !Number.isInteger(bucketTs) || bucketTs <= 0) {
      continue
    }
    const existing = buckets.get(bucketTs)
    const entry: BucketEntry = existing ?? {
      ts: bucketTs,
      cpu: createAccumulator(),
      gpu: createAccumulator(),
      mem: createAccumulator(),
      disk: createAccumulator()
    }
    mergeAccumulator(entry.cpu, sanitizeAccumulatorTuple(cpuSum10[i], cpuMax[i], cpuCnt[i]))
    mergeAccumulator(entry.gpu, sanitizeAccumulatorTuple(gpuSum10[i], gpuMax[i], gpuCnt[i]))
    mergeAccumulator(entry.mem, sanitizeAccumulatorTuple(memSum10[i], memMax[i], memCnt[i]))
    mergeAccumulator(entry.disk, sanitizeAccumulatorTuple(diskSum10[i], diskMax[i], diskCnt[i]))
    buckets.set(bucketTs, entry)
    if (bucketTs > latestTs) {
      latestTs = bucketTs
    }
  }

  const diskVolumeKey =
    typeof rec.diskVolumeKey === 'string' && rec.diskVolumeKey.length > 0
      ? rec.diskVolumeKey
      : null

  const earliestSampleMs =
    typeof rec.earliestSampleMs === 'number' &&
    Number.isFinite(rec.earliestSampleMs) &&
    rec.earliestSampleMs > 0
      ? Math.round(rec.earliestSampleMs)
      : null

  return {
    diskVolumeKey,
    memTotalBytes: normalizeOptionalPositiveBytes(rec.memTotalBytes),
    diskTotalBytes: normalizeOptionalPositiveBytes(rec.diskTotalBytes),
    earliestSampleMs,
    buckets,
    latestTs
  }
}

function pruneBucketMap(
  map: Map<number, BucketEntry>,
  cutoffSec: number,
  maxBuckets: number
): boolean {
  let changed = false
  for (const ts of map.keys()) {
    if (ts <= cutoffSec) {
      map.delete(ts)
      changed = true
    }
  }
  if (map.size > maxBuckets) {
    const sortedKeys = Array.from(map.keys()).sort((a, b) => a - b)
    const removeCount = sortedKeys.length - maxBuckets
    for (let i = 0; i < removeCount; i += 1) {
      map.delete(sortedKeys[i]!)
      changed = true
    }
  }
  return changed
}

function hasAnyValidMetric(
  cpu: number | null,
  gpu: number | null,
  mem: number | null,
  disk: number | null
): boolean {
  return cpu !== null || gpu !== null || mem !== null || disk !== null
}

function makeSeries(avg: Array<number | null>, max: Array<number | null>): HostHistoryMetricSeries {
  return { avg, max }
}

export class HostHistoryStore {
  private readonly flushIntervalMs: number
  private readonly rawPoints: RawPointEntry[] = []
  private readonly m1Buckets = new Map<number, BucketEntry>()
  private readonly m15Shards: Array<Map<number, BucketEntry>> = [
    new Map(),
    new Map(),
    new Map(),
    new Map()
  ]

  private diskVolumeKey: string | null = null
  private memTotalBytes: number | null = null
  private diskTotalBytes: number | null = null
  private earliestSampleMs: number | null = null
  private maxRecordedTs = 0
  private dirtyM1 = false
  private readonly dirtyM15Slots = new Set<number>()
  private unhydratedM1 = false
  private readonly unhydratedM15Slots = new Set<number>()
  private lastFlushAt: number | null = null
  private flushChain: Promise<void> = Promise.resolve()

  constructor(options: HostHistoryStoreOptions = {}) {
    this.flushIntervalMs = options.flushIntervalMs ?? HOST_HISTORY_FLUSH_INTERVAL_MS
  }

  getDiskVolumeKey(): string | null {
    return this.diskVolumeKey
  }

  getLatestSampleMs(): number | null {
    return this.maxRecordedTs > 0 ? this.maxRecordedTs : null
  }

  recordIfNew(sample: HostHistorySampleInput, minSpacingMs: number = 2_000): boolean {
    if (!Number.isFinite(sample.sampledAt) || sample.sampledAt <= 0) {
      return false
    }
    const roundedTs = Math.round(sample.sampledAt)
    if (
      this.maxRecordedTs > 0 &&
      (roundedTs <= this.maxRecordedTs || roundedTs - this.maxRecordedTs < minSpacingMs)
    ) {
      return false
    }
    const prevMax = this.maxRecordedTs
    this.record(sample)
    return this.maxRecordedTs > prevMax
  }

  hasDirtyShards(): boolean {
    return this.dirtyM1 || this.dirtyM15Slots.size > 0
  }

  getDirtyShardKeys(): string[] {
    const keys: string[] = []
    if (this.dirtyM1) {
      keys.push(HOST_HISTORY_M1_KEY)
    }
    const slots = Array.from(this.dirtyM15Slots).sort((a, b) => a - b)
    for (const slot of slots) {
      keys.push(HOST_HISTORY_M15_KEYS[slot]!)
    }
    return keys
  }

  record(sample: HostHistorySampleInput): void {
    const sampledAt = sample.sampledAt
    if (!Number.isFinite(sampledAt) || sampledAt <= 0) {
      return
    }
    const nowSec = Math.floor(sampledAt / 1000)

    if (sample.memTotalBytes !== undefined && sample.memTotalBytes !== null) {
      this.memTotalBytes = normalizeOptionalPositiveBytes(sample.memTotalBytes) ?? this.memTotalBytes
    }
    if (sample.diskTotalBytes !== undefined && sample.diskTotalBytes !== null) {
      this.diskTotalBytes = normalizeOptionalPositiveBytes(sample.diskTotalBytes) ?? this.diskTotalBytes
    }

    if (sample.diskVolumeKey !== undefined && sample.diskVolumeKey !== null) {
      const nextVol = sample.diskVolumeKey
      if (this.diskVolumeKey !== null && this.diskVolumeKey !== nextVol) {
        this.clearDiskSeries()
      }
      this.diskVolumeKey = nextVol
    }

    const cpu = normalizeOptionalPercent(sample.cpu)
    const gpu = normalizeOptionalPercent(sample.gpu)
    const mem = normalizeOptionalPercent(sample.memory)
    const disk = normalizeOptionalPercent(sample.disk)

    if (!hasAnyValidMetric(cpu, gpu, mem, disk)) {
      return
    }

    const roundedSampledAt = Math.round(sampledAt)
    if (this.earliestSampleMs === null || roundedSampledAt < this.earliestSampleMs) {
      this.earliestSampleMs = roundedSampledAt
    }
    if (roundedSampledAt > this.maxRecordedTs) {
      this.maxRecordedTs = roundedSampledAt
    }

    // Tier 1: raw points in memory (keep sorted by timestamp).
    const rawEntry: RawPointEntry = { tsMs: roundedSampledAt, cpu, gpu, mem, disk }
    if (
      this.rawPoints.length === 0 ||
      rawEntry.tsMs >= this.rawPoints[this.rawPoints.length - 1]!.tsMs
    ) {
      this.rawPoints.push(rawEntry)
    } else {
      let insertIdx = this.rawPoints.length
      while (insertIdx > 0 && this.rawPoints[insertIdx - 1]!.tsMs > rawEntry.tsMs) {
        insertIdx -= 1
      }
      this.rawPoints.splice(insertIdx, 0, rawEntry)
    }
    const rawCutoffMs = rawEntry.tsMs - RAW_RETENTION_MS
    while (this.rawPoints.length > 0 && this.rawPoints[0]!.tsMs < rawCutoffMs) {
      this.rawPoints.shift()
    }

    // Tier 2: 60s buckets (12h retention, <= 720 buckets).
    const m1Ts = Math.floor(nowSec / M1_STEP_SEC) * M1_STEP_SEC
    const m1Bucket = this.getOrCreateBucket(this.m1Buckets, m1Ts)
    addSampleToAccumulator(m1Bucket.cpu, cpu)
    addSampleToAccumulator(m1Bucket.gpu, gpu)
    addSampleToAccumulator(m1Bucket.mem, mem)
    addSampleToAccumulator(m1Bucket.disk, disk)
    this.dirtyM1 = true
    pruneBucketMap(this.m1Buckets, nowSec - M1_RETENTION_SEC, M1_MAX_BUCKETS)

    // Tier 3: 900s buckets across 4 fixed 7-day calendar shards (28d retention).
    const m15Ts = Math.floor(nowSec / M15_STEP_SEC) * M15_STEP_SEC
    const slot = getM15ShardSlot(m15Ts)
    const shard = this.m15Shards[slot]!
    const m15Bucket = this.getOrCreateBucket(shard, m15Ts)
    addSampleToAccumulator(m15Bucket.cpu, cpu)
    addSampleToAccumulator(m15Bucket.gpu, gpu)
    addSampleToAccumulator(m15Bucket.mem, mem)
    addSampleToAccumulator(m15Bucket.disk, disk)
    this.dirtyM15Slots.add(slot)
    pruneBucketMap(shard, nowSec - M15_RETENTION_SEC, M15_MAX_BUCKETS_PER_SHARD)

    if (this.lastFlushAt === null) {
      this.lastFlushAt = sampledAt
    }
  }

  query(range: HostTrendRange, nowMs: number = Date.now()): HostHistoryQueryResult {
    const spec = HOST_TREND_RANGE_SPECS[range]
    if (range === '10m') {
      return this.queryHybrid10m(nowMs)
    }
    const useM1 = range === '1h' || range === '3h' || range === '6h' || range === '12h'
    return this.queryGrid(range, spec.stepSec, spec.windowSec, nowMs, useM1)
  }

  serializeM1(): HostHistoryShardPayload {
    return serializeBuckets(
      this.m1Buckets,
      M1_STEP_SEC,
      this.diskVolumeKey,
      this.memTotalBytes,
      this.diskTotalBytes,
      this.earliestSampleMs
    )
  }

  serializeM15Shard(slot: number): HostHistoryShardPayload {
    const normalizedSlot = ((slot % 4) + 4) % 4
    return serializeBuckets(
      this.m15Shards[normalizedSlot]!,
      M15_STEP_SEC,
      this.diskVolumeKey,
      this.memTotalBytes,
      this.diskTotalBytes,
      this.earliestSampleMs
    )
  }

  async hydrate(storage: HostHistoryStorageAdapter, nowMs: number = Date.now()): Promise<void> {
    const nowSec = Math.floor(nowMs / 1000)

    let m1Raw: unknown = null
    let m1ReadFailed = false
    try {
      m1Raw = await storage.get(HOST_HISTORY_M1_KEY)
    } catch {
      m1Raw = null
      m1ReadFailed = true
    }
    if (m1ReadFailed) {
      this.unhydratedM1 = true
    } else {
      this.unhydratedM1 = false
    }
    const m1Parsed = m1ReadFailed ? null : parseShardPayload(m1Raw, M1_STEP_SEC)

    const m15ParsedList: Array<{
      slot: number
      parsed: NonNullable<ReturnType<typeof parseShardPayload>>
    }> = []
    for (let slot = 0; slot < HOST_HISTORY_M15_KEYS.length; slot += 1) {
      let shardRaw: unknown = null
      let shardReadFailed = false
      try {
        shardRaw = await storage.get(HOST_HISTORY_M15_KEYS[slot]!)
      } catch {
        shardRaw = null
        shardReadFailed = true
      }
      if (shardReadFailed) {
        this.unhydratedM15Slots.add(slot)
        continue
      }
      this.unhydratedM15Slots.delete(slot)
      const parsed = parseShardPayload(shardRaw, M15_STEP_SEC)
      if (parsed) {
        m15ParsedList.push({ slot, parsed })
      }
    }

    // Choose authoritative diskVolumeKey and capacity metadata from the newest hydrated shard.
    let newestMetaTs = -1
    let resolvedVolume: string | null = this.diskVolumeKey
    let resolvedMemTotal = this.memTotalBytes
    let resolvedDiskTotal = this.diskTotalBytes

    const considerMeta = (parsed: NonNullable<ReturnType<typeof parseShardPayload>>): void => {
      if (parsed.latestTs >= newestMetaTs) {
        newestMetaTs = parsed.latestTs
        if (parsed.diskVolumeKey !== null) {
          resolvedVolume = parsed.diskVolumeKey
        }
        if (parsed.memTotalBytes !== null) {
          resolvedMemTotal = parsed.memTotalBytes
        }
        if (parsed.diskTotalBytes !== null) {
          resolvedDiskTotal = parsed.diskTotalBytes
        }
      } else {
        if (resolvedVolume === null && parsed.diskVolumeKey !== null) {
          resolvedVolume = parsed.diskVolumeKey
        }
        if (resolvedMemTotal === null && parsed.memTotalBytes !== null) {
          resolvedMemTotal = parsed.memTotalBytes
        }
        if (resolvedDiskTotal === null && parsed.diskTotalBytes !== null) {
          resolvedDiskTotal = parsed.diskTotalBytes
        }
      }
    }

    if (m1Parsed) {
      considerMeta(m1Parsed)
      let diskCleared = false
      if (resolvedVolume !== null && m1Parsed.diskVolumeKey !== null && m1Parsed.diskVolumeKey !== resolvedVolume) {
        for (const bucket of m1Parsed.buckets.values()) {
          if (clearAccumulator(bucket.disk)) {
            diskCleared = true
          }
        }
      }
      for (const [ts, bucket] of m1Parsed.buckets) {
        this.mergeIntoMap(this.m1Buckets, ts, bucket)
      }
      const pruned = pruneBucketMap(this.m1Buckets, nowSec - M1_RETENTION_SEC, M1_MAX_BUCKETS)
      if (diskCleared || pruned) {
        this.dirtyM1 = true
      }
      this.considerSurvivingEarliest(this.m1Buckets, M1_STEP_SEC, m1Parsed.earliestSampleMs)
    }

    for (const { slot, parsed } of m15ParsedList) {
      considerMeta(parsed)
      const target = this.m15Shards[slot]!
      let diskCleared = false
      if (resolvedVolume !== null && parsed.diskVolumeKey !== null && parsed.diskVolumeKey !== resolvedVolume) {
        for (const bucket of parsed.buckets.values()) {
          if (clearAccumulator(bucket.disk)) {
            diskCleared = true
          }
        }
      }
      const touchedSlots = new Set<number>([slot])
      for (const [ts, bucket] of parsed.buckets) {
        // Place hydrated buckets into their canonical calendar slot so stale cross-slot data stays consistent.
        const canonicalSlot = getM15ShardSlot(ts)
        this.mergeIntoMap(this.m15Shards[canonicalSlot]!, ts, bucket)
        touchedSlots.add(canonicalSlot)
        if (canonicalSlot !== slot) {
          this.dirtyM15Slots.add(canonicalSlot)
        }
      }
      const pruned = pruneBucketMap(target, nowSec - M15_RETENTION_SEC, M15_MAX_BUCKETS_PER_SHARD)
      if (diskCleared || pruned) {
        this.dirtyM15Slots.add(slot)
      }
      for (const touchedSlot of touchedSlots) {
        if (touchedSlot !== slot) {
          pruneBucketMap(
            this.m15Shards[touchedSlot]!,
            nowSec - M15_RETENTION_SEC,
            M15_MAX_BUCKETS_PER_SHARD
          )
        }
        this.considerSurvivingEarliest(
          this.m15Shards[touchedSlot]!,
          M15_STEP_SEC,
          parsed.earliestSampleMs
        )
      }
    }

    // Reconcile any earlier diskVolumeKey mismatch across shards after all shards are inspected.
    if (this.diskVolumeKey === null && resolvedVolume !== null) {
      this.diskVolumeKey = resolvedVolume
    } else if (this.diskVolumeKey !== null && resolvedVolume !== null && this.diskVolumeKey !== resolvedVolume) {
      // Live in-memory volume takes precedence if already set before hydrate().
      this.clearDiskSeries()
    }
    this.memTotalBytes = resolvedMemTotal
    this.diskTotalBytes = resolvedDiskTotal

    if (m1Parsed && this.diskVolumeKey !== null && m1Parsed.diskVolumeKey !== null && m1Parsed.diskVolumeKey !== this.diskVolumeKey) {
      for (const bucket of this.m1Buckets.values()) {
        if (clearAccumulator(bucket.disk)) {
          this.dirtyM1 = true
        }
      }
    }
    for (const { slot, parsed } of m15ParsedList) {
      if (this.diskVolumeKey !== null && parsed.diskVolumeKey !== null && parsed.diskVolumeKey !== this.diskVolumeKey) {
        for (const bucket of this.m15Shards[slot]!.values()) {
          if (clearAccumulator(bucket.disk)) {
            this.dirtyM15Slots.add(slot)
          }
        }
      }
    }
  }

  /**
   * Flushes only dirty shards through a serialized write queue.
   * When `force` is false, throttles writes to `flushIntervalMs` (default 10 minutes).
   * When `force` is true, always awaits any in-flight `flushChain` before checking dirty shards.
   */
  maybeFlush(
    storage: HostHistoryStorageAdapter,
    force = false,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    if (!force) {
      if (!this.hasDirtyShards()) {
        return Promise.resolve(false)
      }
      if (this.lastFlushAt === null) {
        this.lastFlushAt = nowMs
        return Promise.resolve(false)
      }
      if (nowMs - this.lastFlushAt < this.flushIntervalMs) {
        return Promise.resolve(false)
      }
    }

    this.lastFlushAt = nowMs
    let wroteAny = false

    const ensureM1HydratedBeforeWrite = async (): Promise<boolean> => {
      if (!this.unhydratedM1) {
        return true
      }
      try {
        const raw = await storage.get(HOST_HISTORY_M1_KEY)
        const parsed = parseShardPayload(raw, M1_STEP_SEC)
        if (parsed) {
          const volumeMismatch =
            this.diskVolumeKey !== null &&
            parsed.diskVolumeKey !== null &&
            parsed.diskVolumeKey !== this.diskVolumeKey
          for (const [ts, bucket] of parsed.buckets) {
            if (volumeMismatch) {
              clearAccumulator(bucket.disk)
            }
            this.mergeIntoMap(this.m1Buckets, ts, bucket)
          }
          pruneBucketMap(this.m1Buckets, Math.floor(nowMs / 1000) - M1_RETENTION_SEC, M1_MAX_BUCKETS)
          this.considerSurvivingEarliest(this.m1Buckets, M1_STEP_SEC, parsed.earliestSampleMs)
        }
        this.unhydratedM1 = false
        return true
      } catch {
        return false
      }
    }

    const ensureM15HydratedBeforeWrite = async (slot: number): Promise<boolean> => {
      if (!this.unhydratedM15Slots.has(slot)) {
        return true
      }
      try {
        const raw = await storage.get(HOST_HISTORY_M15_KEYS[slot]!)
        const parsed = parseShardPayload(raw, M15_STEP_SEC)
        if (parsed) {
          const volumeMismatch =
            this.diskVolumeKey !== null &&
            parsed.diskVolumeKey !== null &&
            parsed.diskVolumeKey !== this.diskVolumeKey
          for (const [ts, bucket] of parsed.buckets) {
            if (volumeMismatch) {
              clearAccumulator(bucket.disk)
            }
            const canonicalSlot = getM15ShardSlot(ts)
            this.mergeIntoMap(this.m15Shards[canonicalSlot]!, ts, bucket)
          }
          pruneBucketMap(
            this.m15Shards[slot]!,
            Math.floor(nowMs / 1000) - M15_RETENTION_SEC,
            M15_MAX_BUCKETS_PER_SHARD
          )
          this.considerSurvivingEarliest(
            this.m15Shards[slot]!,
            M15_STEP_SEC,
            parsed.earliestSampleMs
          )
        }
        this.unhydratedM15Slots.delete(slot)
        return true
      } catch {
        return false
      }
    }

    const run = async (): Promise<void> => {
      if (this.dirtyM1) {
        const canWrite = await ensureM1HydratedBeforeWrite()
        if (canWrite) {
          this.dirtyM1 = false
          const payload = this.serializeM1()
          try {
            await storage.set(HOST_HISTORY_M1_KEY, payload)
            wroteAny = true
          } catch {
            this.dirtyM1 = true
          }
        }
      }

      const slots = Array.from(this.dirtyM15Slots).sort((a, b) => a - b)
      for (const slot of slots) {
        const canWrite = await ensureM15HydratedBeforeWrite(slot)
        if (!canWrite) {
          continue
        }
        this.dirtyM15Slots.delete(slot)
        const payload = this.serializeM15Shard(slot)
        try {
          await storage.set(HOST_HISTORY_M15_KEYS[slot]!, payload)
          wroteAny = true
        } catch {
          this.dirtyM15Slots.add(slot)
        }
      }
    }

    const next = this.flushChain.then(run, run)
    this.flushChain = next
    return next.then(() => wroteAny)
  }

  private considerSurvivingEarliest(
    map: Map<number, BucketEntry>,
    stepSec: number,
    persistedEarliestMs: number | null
  ): void {
    let earliestBucketMs: number | null = null
    for (const bucket of map.values()) {
      const hasValid =
        bucket.cpu.cnt > 0 || bucket.gpu.cnt > 0 || bucket.mem.cnt > 0 || bucket.disk.cnt > 0
      if (!hasValid) {
        continue
      }
      const ms = bucket.ts * 1000
      if (earliestBucketMs === null || ms < earliestBucketMs) {
        earliestBucketMs = ms
      }
    }
    if (earliestBucketMs === null) {
      return
    }
    const candidateMs =
      persistedEarliestMs !== null &&
      persistedEarliestMs >= earliestBucketMs &&
      persistedEarliestMs < earliestBucketMs + stepSec * 1000
        ? persistedEarliestMs
        : earliestBucketMs
    if (this.earliestSampleMs === null || candidateMs < this.earliestSampleMs) {
      this.earliestSampleMs = candidateMs
    }
  }

  private clearDiskSeries(): void {
    for (const pt of this.rawPoints) {
      pt.disk = null
    }
    for (const bucket of this.m1Buckets.values()) {
      if (clearAccumulator(bucket.disk)) {
        this.dirtyM1 = true
      }
    }
    for (let slot = 0; slot < this.m15Shards.length; slot += 1) {
      for (const bucket of this.m15Shards[slot]!.values()) {
        if (clearAccumulator(bucket.disk)) {
          this.dirtyM15Slots.add(slot)
        }
      }
    }
  }

  private getOrCreateBucket(map: Map<number, BucketEntry>, ts: number): BucketEntry {
    const existing = map.get(ts)
    if (existing) {
      return existing
    }
    const created: BucketEntry = {
      ts,
      cpu: createAccumulator(),
      gpu: createAccumulator(),
      mem: createAccumulator(),
      disk: createAccumulator()
    }
    map.set(ts, created)
    return created
  }

  private mergeIntoMap(map: Map<number, BucketEntry>, ts: number, source: BucketEntry): void {
    const target = this.getOrCreateBucket(map, ts)
    mergeAccumulator(target.cpu, source.cpu)
    mergeAccumulator(target.gpu, source.gpu)
    mergeAccumulator(target.mem, source.mem)
    mergeAccumulator(target.disk, source.disk)
  }

  private queryHybrid10m(nowMs: number): HostHistoryQueryResult {
    const spec = HOST_TREND_RANGE_SPECS['10m']
    const endMs = Math.round(nowMs)
    const startMs = endMs - spec.windowSec * 1000

    const rawInWindow = this.rawPoints.filter((pt) => pt.tsMs >= startMs && pt.tsMs <= endMs)
    const firstRawBucketStartMs =
      rawInWindow.length > 0
        ? Math.floor(rawInWindow[0]!.tsMs / (M1_STEP_SEC * 1000)) * (M1_STEP_SEC * 1000)
        : Number.POSITIVE_INFINITY

    interface HybridPoint {
      readonly tsMs: number
      readonly cpuAvg: number | null
      readonly cpuMax: number | null
      readonly gpuAvg: number | null
      readonly gpuMax: number | null
      readonly memAvg: number | null
      readonly memMax: number | null
      readonly diskAvg: number | null
      readonly diskMax: number | null
    }

    const combined: HybridPoint[] = []

    const m1Entries = Array.from(this.m1Buckets.values()).sort((a, b) => a.ts - b.ts)
    for (const bucket of m1Entries) {
      const bucketMs = bucket.ts * 1000
      if (bucketMs < startMs || bucketMs >= firstRawBucketStartMs || bucketMs > endMs) {
        continue
      }
      const cpu = finalizeAccumulator(bucket.cpu)
      const gpu = finalizeAccumulator(bucket.gpu)
      const mem = finalizeAccumulator(bucket.mem)
      const disk = finalizeAccumulator(bucket.disk)
      if (!hasAnyValidMetric(cpu.avg, gpu.avg, mem.avg, disk.avg)) {
        continue
      }
      combined.push({
        tsMs: bucketMs,
        cpuAvg: cpu.avg,
        cpuMax: cpu.max,
        gpuAvg: gpu.avg,
        gpuMax: gpu.max,
        memAvg: mem.avg,
        memMax: mem.max,
        diskAvg: disk.avg,
        diskMax: disk.max
      })
    }

    for (const pt of rawInWindow) {
      if (!hasAnyValidMetric(pt.cpu, pt.gpu, pt.mem, pt.disk)) {
        continue
      }
      const cpuVal = pt.cpu !== null ? roundOneDecimal(pt.cpu) : null
      const gpuVal = pt.gpu !== null ? roundOneDecimal(pt.gpu) : null
      const memVal = pt.mem !== null ? roundOneDecimal(pt.mem) : null
      const diskVal = pt.disk !== null ? roundOneDecimal(pt.disk) : null
      combined.push({
        tsMs: pt.tsMs,
        cpuAvg: cpuVal,
        cpuMax: cpuVal,
        gpuAvg: gpuVal,
        gpuMax: gpuVal,
        memAvg: memVal,
        memMax: memVal,
        diskAvg: diskVal,
        diskMax: diskVal
      })
    }

    const timestamps: number[] = []
    const cpuAvg: Array<number | null> = []
    const cpuMax: Array<number | null> = []
    const gpuAvg: Array<number | null> = []
    const gpuMax: Array<number | null> = []
    const memAvg: Array<number | null> = []
    const memMax: Array<number | null> = []
    const diskAvg: Array<number | null> = []
    const diskMax: Array<number | null> = []

    let earliestValidMs: number | null = null
    for (let i = 0; i < combined.length; i += 1) {
      const point = combined[i]!
      if (i > 0) {
        const prev = combined[i - 1]!
        if (point.tsMs - prev.tsMs > RAW_GAP_BREAK_MS) {
          timestamps.push(Math.round((prev.tsMs + point.tsMs) / 2))
          cpuAvg.push(null)
          cpuMax.push(null)
          gpuAvg.push(null)
          gpuMax.push(null)
          memAvg.push(null)
          memMax.push(null)
          diskAvg.push(null)
          diskMax.push(null)
        }
      }
      if (earliestValidMs === null) {
        earliestValidMs = point.tsMs
      }
      timestamps.push(point.tsMs)
      cpuAvg.push(point.cpuAvg)
      cpuMax.push(point.cpuMax)
      gpuAvg.push(point.gpuAvg)
      gpuMax.push(point.gpuMax)
      memAvg.push(point.memAvg)
      memMax.push(point.memMax)
      diskAvg.push(point.diskAvg)
      diskMax.push(point.diskMax)
    }

    const recordedSec =
      earliestValidMs !== null
        ? Math.max(0, Math.min(spec.windowSec, Math.round((endMs - earliestValidMs) / 1000)))
        : 0

    return {
      range: '10m',
      stepSec: spec.stepSec,
      windowSec: spec.windowSec,
      startMs,
      endMs,
      recordedSec,
      diskVolumeKey: this.diskVolumeKey,
      memTotalBytes: this.memTotalBytes,
      diskTotalBytes: this.diskTotalBytes,
      timestamps,
      cpu: makeSeries(cpuAvg, cpuMax),
      gpu: makeSeries(gpuAvg, gpuMax),
      memory: makeSeries(memAvg, memMax),
      disk: makeSeries(diskAvg, diskMax)
    }
  }

  private queryGrid(
    range: HostTrendRange,
    stepSec: number,
    windowSec: number,
    nowMs: number,
    useM1: boolean
  ): HostHistoryQueryResult {
    const nowSec = Math.floor(nowMs / 1000)
    const latestSlotStartSec = Math.floor(nowSec / stepSec) * stepSec
    const slotCount = Math.round(windowSec / stepSec)
    const gridStartSec = latestSlotStartSec - (slotCount - 1) * stepSec
    const startMs = gridStartSec * 1000
    const endMs = (latestSlotStartSec + stepSec) * 1000

    const slots: BucketEntry[] = Array.from({ length: slotCount }, (_, i) => ({
      ts: gridStartSec + i * stepSec,
      cpu: createAccumulator(),
      gpu: createAccumulator(),
      mem: createAccumulator(),
      disk: createAccumulator()
    }))

    let earliestSourceBucketSec: number | null = null
    const mergeSource = (source: Map<number, BucketEntry>): void => {
      for (const bucket of source.values()) {
        if (bucket.ts < gridStartSec) {
          continue
        }
        const idx = Math.floor((bucket.ts - gridStartSec) / stepSec)
        if (idx < 0 || idx >= slotCount) {
          continue
        }
        const hasValid =
          bucket.cpu.cnt > 0 || bucket.gpu.cnt > 0 || bucket.mem.cnt > 0 || bucket.disk.cnt > 0
        if (hasValid && (earliestSourceBucketSec === null || bucket.ts < earliestSourceBucketSec)) {
          earliestSourceBucketSec = bucket.ts
        }
        const target = slots[idx]!
        mergeAccumulator(target.cpu, bucket.cpu)
        mergeAccumulator(target.gpu, bucket.gpu)
        mergeAccumulator(target.mem, bucket.mem)
        mergeAccumulator(target.disk, bucket.disk)
      }
    }

    if (useM1) {
      mergeSource(this.m1Buckets)
    } else {
      for (const shard of this.m15Shards) {
        mergeSource(shard)
      }
    }

    const timestamps: number[] = []
    const cpuAvg: Array<number | null> = []
    const cpuMax: Array<number | null> = []
    const gpuAvg: Array<number | null> = []
    const gpuMax: Array<number | null> = []
    const memAvg: Array<number | null> = []
    const memMax: Array<number | null> = []
    const diskAvg: Array<number | null> = []
    const diskMax: Array<number | null> = []

    let earliestValidMs: number | null = null
    for (const slot of slots) {
      const slotMs = slot.ts * 1000
      const cpu = finalizeAccumulator(slot.cpu)
      const gpu = finalizeAccumulator(slot.gpu)
      const mem = finalizeAccumulator(slot.mem)
      const disk = finalizeAccumulator(slot.disk)
      if (earliestValidMs === null && hasAnyValidMetric(cpu.avg, gpu.avg, mem.avg, disk.avg)) {
        earliestValidMs = slotMs
      }
      timestamps.push(slotMs)
      cpuAvg.push(cpu.avg)
      cpuMax.push(cpu.max)
      gpuAvg.push(gpu.avg)
      gpuMax.push(gpu.max)
      memAvg.push(mem.avg)
      memMax.push(mem.max)
      diskAvg.push(disk.avg)
      diskMax.push(disk.max)
    }

    const baseStepMs = (useM1 ? M1_STEP_SEC : M15_STEP_SEC) * 1000
    let effectiveEarliestMs: number | null =
      earliestSourceBucketSec !== null ? earliestSourceBucketSec * 1000 : earliestValidMs
    if (
      effectiveEarliestMs !== null &&
      this.earliestSampleMs !== null &&
      this.earliestSampleMs > effectiveEarliestMs &&
      this.earliestSampleMs < effectiveEarliestMs + baseStepMs
    ) {
      effectiveEarliestMs = this.earliestSampleMs
    }

    const recordedSec =
      effectiveEarliestMs !== null
        ? Math.max(0, Math.min(windowSec, Math.round((nowMs - effectiveEarliestMs) / 1000)))
        : 0

    return {
      range,
      stepSec,
      windowSec,
      startMs,
      endMs,
      recordedSec,
      diskVolumeKey: this.diskVolumeKey,
      memTotalBytes: this.memTotalBytes,
      diskTotalBytes: this.diskTotalBytes,
      timestamps,
      cpu: makeSeries(cpuAvg, cpuMax),
      gpu: makeSeries(gpuAvg, gpuMax),
      memory: makeSeries(memAvg, memMax),
      disk: makeSeries(diskAvg, diskMax)
    }
  }
}
