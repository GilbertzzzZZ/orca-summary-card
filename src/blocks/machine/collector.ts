/**
 * Block 6 (Host) collector.
 * Samples local CPU / GPU / Memory / Disk every 8 s while the panel is active and sleeps
 * immediately when closed. Reuses the cached snapshot on same-host same-volume scope
 * changes within pollIntervalMs so thread switches never trigger CPU micro-windows or
 * push duplicate history points. Remote or unconfirmed hosts return a quiet ready
 * remote-unavailable state in 0 ms without running any local commands.
 */

import os from 'node:os'
import path from 'node:path'
import type {
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import {
  DEFAULT_MIN_CPU_ELAPSED_MS,
  DEFAULT_VITAL_COMMAND_TIMEOUT_MS,
  UNAVAILABLE_METRIC,
  defaultStatDev,
  readStaticHostChipInfo,
  sampleLocalVitals,
  snapshotCpuTimes,
  type CpuTimesSample,
  type LocalVitalsDeps,
  type LocalVitalsSample,
  type MachineMetricKind,
  type SampleLocalVitalsOptions
} from './local-vitals.ts'
import type { HostChipInfo, HostTrendHistory, MachineBlockData, MachineMetricBar } from './types.ts'

export const MACHINE_POLL_INTERVAL_MS = 8_000
export const MACHINE_COLLECTOR_TIMEOUT_MS = 3_000
export const CPU_BASELINE_MAX_AGE_MS = 30_000
export const MAX_HISTORY_POINTS = 240
export const REMOTE_UNAVAILABLE_MESSAGE = 'Remote machine vitals unavailable'

export interface MachineCollectorOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly commandTimeoutMs?: number
  readonly minCpuElapsedMs?: number
  readonly deps?: LocalVitalsDeps
  readonly sampleVitals?: (options: SampleLocalVitalsOptions) => Promise<LocalVitalsSample>
  readonly readChipInfo?: () => Promise<HostChipInfo | null>
  readonly now?: () => number
}

function formatMetricLabel(kind: MachineMetricKind): string {
  if (kind === 'cpu') {
    return 'CPU'
  }
  if (kind === 'gpu') {
    return 'GPU'
  }
  if (kind === 'memory') {
    return 'Memory'
  }
  return 'Disk'
}

function buildHostIdentityKey(ctx: BlockCollectContext): string {
  return `${ctx.scope.isRemote ? '1' : '0'}::${ctx.scope.hostConfirmedLocal ? '1' : '0'}::${ctx.scope.hostLabel}`
}

function buildVolumeKey(targetPath: string, statDevFn: (filePath: string) => number | null): string {
  const dev = statDevFn(targetPath)
  if (dev !== null && Number.isFinite(dev)) {
    return `dev:${dev}`
  }
  return `path:${path.resolve(targetPath)}`
}

export function createMachineCollector(
  options: MachineCollectorOptions = {}
): BlockCollector<MachineBlockData> {
  const pollIntervalMs = options.pollIntervalMs ?? MACHINE_POLL_INTERVAL_MS
  const sampleVitals = options.sampleVitals ?? sampleLocalVitals
  const now = options.now ?? options.deps?.now ?? Date.now
  const effectiveDeps: LocalVitalsDeps | undefined =
    options.deps?.now || !options.now
      ? options.deps
      : { ...(options.deps ?? {}), now: options.now }
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_VITAL_COMMAND_TIMEOUT_MS
  const minCpuElapsedMs = options.minCpuElapsedMs ?? DEFAULT_MIN_CPU_ELAPSED_MS
  const homedirFn = options.deps?.homedir ?? os.homedir
  const statDevFn = options.deps?.statDev ?? defaultStatDev
  const windowMinutes = Math.max(1, Math.round((MAX_HISTORY_POINTS * pollIntervalMs) / 60_000))

  let prevCpuSample: CpuTimesSample | null = null
  let prevCpuSampledAt: number | null = null
  let lastValidCpuMetric: MachineMetricBar | null = null

  let chipInfoLoaded = false
  let cachedChipInfo: HostChipInfo | null = null

  let cachedResult: BlockCollectResult<MachineBlockData> | null = null
  let cachedSampledAt: number | null = null
  let cachedHostIdentityKey: string | null = null
  let cachedVolumeKey: string | null = null
  let lastSeenHostIdentityKey: string | null = null

  const historyTimestamps: number[] = []
  const historyCpu: Array<number | null> = []
  const historyGpu: Array<number | null> = []
  const historyMemory: Array<number | null> = []
  const historyDisk: Array<number | null> = []

  const pushHistoryPoint = (data: MachineBlockData): void => {
    historyTimestamps.push(data.sampledAt)
    historyCpu.push(data.cpu.available ? data.cpu.percent : null)
    historyGpu.push(data.gpu.available ? data.gpu.percent : null)
    historyMemory.push(data.memory.available ? data.memory.percent : null)
    historyDisk.push(data.disk.available ? data.disk.percent : null)
    while (historyTimestamps.length > MAX_HISTORY_POINTS) {
      historyTimestamps.shift()
      historyCpu.shift()
      historyGpu.shift()
      historyMemory.shift()
      historyDisk.shift()
    }
  }

  const snapshotHistory = (): HostTrendHistory => ({
    timestamps: historyTimestamps.slice(),
    cpu: historyCpu.slice(),
    gpu: historyGpu.slice(),
    memory: historyMemory.slice(),
    disk: historyDisk.slice(),
    windowMinutes
  })

  const ensureChipInfo = async (signal?: AbortSignal): Promise<HostChipInfo | null> => {
    if (chipInfoLoaded) {
      return cachedChipInfo
    }
    if (options.readChipInfo) {
      try {
        cachedChipInfo = await options.readChipInfo()
      } catch {
        cachedChipInfo = null
      }
      chipInfoLoaded = true
      return cachedChipInfo
    }
    if (options.sampleVitals && !options.deps?.runCommand) {
      chipInfoLoaded = true
      cachedChipInfo = null
      return null
    }
    try {
      cachedChipInfo = await readStaticHostChipInfo(options.deps, {
        timeoutMs: commandTimeoutMs,
        signal
      })
    } catch {
      cachedChipInfo = null
    }
    chipInfoLoaded = true
    return cachedChipInfo
  }

  // Prime a real host baseline at collector creation when using live os.cpus(),
  // so the first panel render already has a true recent delta without blocking.
  if (!options.sampleVitals && !options.deps?.cpus) {
    try {
      const initialAt = now()
      const initial = snapshotCpuTimes(os.cpus(), initialAt)
      if (initial) {
        prevCpuSample = initial
        prevCpuSampledAt = initial.sampledAt ?? initialAt
      }
    } catch {
      prevCpuSample = null
      prevCpuSampledAt = null
    }
  }

  return {
    id: 'machine',
    pollIntervalMs,
    keepAliveWhenPanelClosed: false,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? MACHINE_COLLECTOR_TIMEOUT_MS,

    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<MachineBlockData>> {
      const hostIdentityKey = buildHostIdentityKey(ctx)
      const currentTime = now()

      if (ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal) {
        lastSeenHostIdentityKey = hostIdentityKey
        return {
          status: 'ready',
          data: {
            state: 'remote-unavailable',
            hostLabel: ctx.scope.hostLabel,
            cpu: UNAVAILABLE_METRIC,
            gpu: UNAVAILABLE_METRIC,
            memory: UNAVAILABLE_METRIC,
            disk: UNAVAILABLE_METRIC,
            chip: null,
            history: null,
            loadAvg: null,
            sampledAt: currentTime
          }
        }
      }

      const rawTarget = ctx.scope.workspacePath?.trim()
      const targetPath = rawTarget && rawTarget.length > 0 ? rawTarget : (homedirFn() || '/')
      const volumeKey = buildVolumeKey(targetPath, statDevFn)

      const hostChanged =
        lastSeenHostIdentityKey !== null && lastSeenHostIdentityKey !== hostIdentityKey
      const cacheFresh =
        cachedResult !== null &&
        cachedSampledAt !== null &&
        cachedHostIdentityKey === hostIdentityKey &&
        cachedVolumeKey === volumeKey &&
        !hostChanged &&
        currentTime >= cachedSampledAt &&
        currentTime - cachedSampledAt < pollIntervalMs

      if (!ctx.manual && cacheFresh && cachedResult) {
        return cachedResult
      }

      lastSeenHostIdentityKey = hostIdentityKey

      // Expire stale CPU baselines (e.g. after panel sleep/wake) so post-wake
      // CPU readings never reflect long-dormant averages.
      const baselineExpired =
        prevCpuSample !== null &&
        prevCpuSampledAt !== null &&
        currentTime - prevCpuSampledAt > CPU_BASELINE_MAX_AGE_MS
      const activePrevCpuSample =
        prevCpuSample !== null && !baselineExpired ? prevCpuSample : null
      const cpuBaselineWarming = activePrevCpuSample === null

      const [chip, sample] = await Promise.all([
        ensureChipInfo(ctx.signal),
        sampleVitals({
          targetPath,
          signal: ctx.signal,
          prevCpuSample: activePrevCpuSample,
          lastValidCpuMetric,
          minCpuElapsedMs,
          onCpuSample: (next) => {
            prevCpuSample = next
            prevCpuSampledAt = next.sampledAt ?? now()
          },
          commandTimeoutMs,
          deps: effectiveDeps
        })
      ])

      if (!sample.cpuTooShort && sample.cpuSample) {
        prevCpuSample = sample.cpuSample
        prevCpuSampledAt = sample.cpuSample.sampledAt ?? sample.sampledAt
      }

      let resolvedCpu = sample.cpu
      if (sample.cpu.available && !sample.cpuTooShort) {
        lastValidCpuMetric = sample.cpu
      } else if (baselineExpired || sample.cpuTooShort) {
        resolvedCpu = lastValidCpuMetric ?? UNAVAILABLE_METRIC
      }

      const baseData: MachineBlockData = {
        state: 'local',
        hostLabel: ctx.scope.hostLabel,
        cpu: resolvedCpu,
        gpu: sample.gpu,
        memory: sample.memory,
        disk: sample.disk,
        chip,
        history: null,
        loadAvg: sample.loadAvg,
        sampledAt: sample.sampledAt
      }

      pushHistoryPoint(baseData)
      const dataWithHistory: MachineBlockData = {
        ...baseData,
        history: snapshotHistory()
      }

      const reportableFailures = sample.failedMetrics.filter((kind) => {
        if (kind === 'gpu') {
          return false
        }
        if (kind === 'cpu' && (cpuBaselineWarming || sample.cpuTooShort === true || resolvedCpu.available)) {
          return false
        }
        return true
      })

      let result: BlockCollectResult<MachineBlockData>
      if (reportableFailures.length === 3) {
        result = {
          status: 'error',
          data: {
            ...dataWithHistory,
            degradedNote: 'All local machine vitals unavailable'
          },
          errorMessage: 'Unable to collect local machine vitals'
        }
      } else if (reportableFailures.length > 0) {
        const degradedNote = `${reportableFailures.map(formatMetricLabel).join(', ')} unavailable`
        result = {
          status: 'degraded',
          data: {
            ...dataWithHistory,
            degradedNote
          },
          degradedReason: degradedNote
        }
      } else {
        result = {
          status: 'ready',
          data: dataWithHistory
        }
      }

      cachedResult = result
      cachedSampledAt = sample.sampledAt
      cachedHostIdentityKey = hostIdentityKey
      cachedVolumeKey = volumeKey
      return result
    },

    dispose(): void {
      prevCpuSample = null
      prevCpuSampledAt = null
      lastValidCpuMetric = null
      chipInfoLoaded = false
      cachedChipInfo = null
      cachedResult = null
      cachedSampledAt = null
      cachedHostIdentityKey = null
      cachedVolumeKey = null
      lastSeenHostIdentityKey = null
      historyTimestamps.length = 0
      historyCpu.length = 0
      historyGpu.length = 0
      historyMemory.length = 0
      historyDisk.length = 0
    }
  }
}
