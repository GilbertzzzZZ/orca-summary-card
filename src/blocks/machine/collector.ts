/**
 * Block 6 (Host) collector.
 * Samples local CPU / GPU / Memory / Disk every 8 s while the panel is active and drops
 * immediately to 60 s background sampling when closed (recording into the 3-tier history store
 * without pushing snapshots to closed panels). Reuses the cached snapshot on same-host
 * same-volume scope changes within pollIntervalMs so thread switches never trigger CPU
 * micro-windows or push duplicate history points. Remote or unconfirmed hosts return a quiet
 * ready remote-unavailable state in 0 ms without running any local commands.
 */

import os from 'node:os'
import path from 'node:path'
import type {
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import {
  runOrcaJson as defaultRunOrcaJson,
  withEnvironmentArgs
} from '../../core/orca-cli.ts'
import { HostHistoryStore, type HostHistoryStorageAdapter } from './history-store.ts'
import {
  DEFAULT_MIN_CPU_ELAPSED_MS,
  DEFAULT_VITAL_COMMAND_TIMEOUT_MS,
  UNAVAILABLE_METRIC,
  buildBytesMetricBar,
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
import type { HostChipInfo, MachineBlockData, MachineMetricBar } from './types.ts'

export const MACHINE_POLL_INTERVAL_MS = 8_000
export const MACHINE_CLOSED_POLL_INTERVAL_MS = 60_000
export const MACHINE_COLLECTOR_TIMEOUT_MS = 3_000
export const CPU_BASELINE_MAX_AGE_MS = 90_000
export const REMOTE_UNAVAILABLE_MESSAGE = 'Remote machine vitals unavailable'

export interface MachineCollectorOptions {
  readonly pollIntervalMs?: number
  readonly closedPollIntervalMs?: number
  readonly timeoutMs?: number
  readonly commandTimeoutMs?: number
  readonly minCpuElapsedMs?: number
  readonly deps?: LocalVitalsDeps
  readonly sampleVitals?: (options: SampleLocalVitalsOptions) => Promise<LocalVitalsSample>
  readonly readChipInfo?: () => Promise<HostChipInfo | null>
  readonly historyStore?: HostHistoryStore
  readonly historyStorage?: HostHistoryStorageAdapter
  readonly runOrcaJson?: <T>(
    args: readonly string[],
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ) => Promise<T>
  readonly now?: () => number
}

interface RemoteDiagnosticsMemoryResponse {
  readonly ok?: unknown
  readonly result?: {
    readonly host?: {
      readonly totalMemory?: unknown
      readonly usedMemory?: unknown
      readonly memoryUsagePercent?: unknown
      readonly cpuCoreCount?: unknown
      readonly loadAverage1m?: unknown
    }
  }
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
  return `${ctx.scope.isRemote ? '1' : '0'}::${ctx.scope.hostConfirmedLocal ? '1' : '0'}::${ctx.scope.environmentId ?? ''}::${ctx.scope.hostLabel}`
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
  const closedPollIntervalMs = options.closedPollIntervalMs ?? MACHINE_CLOSED_POLL_INTERVAL_MS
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
  const historyStore = options.historyStore ?? new HostHistoryStore()
  const historyStorage = options.historyStorage

  let prevCpuSample: CpuTimesSample | null = null
  let prevCpuSampledAt: number | null = null
  let lastValidCpuMetric: MachineMetricBar | null = null

  let chipInfoLoaded = false
  let cachedChipInfo: HostChipInfo | null = null
  let chipInfoInFlight: Promise<HostChipInfo | null> | null = null
  let lifecycleEpoch = 0

  let cachedResult: BlockCollectResult<MachineBlockData> | null = null
  let cachedSampledAt: number | null = null
  let cachedHostIdentityKey: string | null = null
  let cachedVolumeKey: string | null = null
  let remoteCachedResult: BlockCollectResult<MachineBlockData> | null = null
  let remoteCachedSampledAt: number | null = null
  let remoteCachedHostKey: string | null = null
  let lastSeenHostIdentityKey: string | null = null
  const runOrcaJsonFn = options.runOrcaJson ?? defaultRunOrcaJson

  // Decoupled from per-collect AbortSignal so rapid scope switches during startup
  // cannot abort sysctl/ioreg and permanently poison the static chip info cache.
  const ensureChipInfo = async (): Promise<HostChipInfo | null> => {
    if (chipInfoLoaded) {
      return cachedChipInfo
    }
    if (chipInfoInFlight) {
      return chipInfoInFlight
    }
    const epoch = lifecycleEpoch
    const probe = (async (): Promise<HostChipInfo | null> => {
      if (options.readChipInfo) {
        const info = await options.readChipInfo()
        if (epoch === lifecycleEpoch) {
          cachedChipInfo = info
          chipInfoLoaded = true
        }
        return info
      }
      if (options.sampleVitals && !options.deps?.runCommand) {
        if (epoch === lifecycleEpoch) {
          cachedChipInfo = null
          chipInfoLoaded = true
        }
        return null
      }
      const info = await readStaticHostChipInfo(options.deps, {
        timeoutMs: commandTimeoutMs
      })
      if (epoch === lifecycleEpoch) {
        cachedChipInfo = info
        chipInfoLoaded = true
      }
      return info
    })()

    chipInfoInFlight = probe
    try {
      return await probe
    } catch {
      return null
    } finally {
      if (chipInfoInFlight === probe) {
        chipInfoInFlight = null
      }
    }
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
    closedPollIntervalMs,
    keepAliveWhenPanelClosed: true,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? MACHINE_COLLECTOR_TIMEOUT_MS,

    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<MachineBlockData>> {
      const hostIdentityKey = buildHostIdentityKey(ctx)
      const currentTime = now()

      if (ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal) {
        lastSeenHostIdentityKey = hostIdentityKey
        const envId = ctx.scope.environmentId?.trim() ?? ''
        if (!envId) {
          return {
            status: 'ready',
            data: {
              state: 'remote-unavailable',
              hostLabel: ctx.scope.hostLabel,
              isRemoteHost: true,
              supportsHistory: false,
              cpu: UNAVAILABLE_METRIC,
              gpu: UNAVAILABLE_METRIC,
              memory: UNAVAILABLE_METRIC,
              disk: UNAVAILABLE_METRIC,
              chip: null,
              history: null,
              diskVolumeKey: null,
              loadAvg: null,
              sampledAt: currentTime
            }
          }
        }

        const remoteCacheFresh =
          !ctx.manual &&
          remoteCachedResult !== null &&
          remoteCachedSampledAt !== null &&
          remoteCachedHostKey === hostIdentityKey &&
          currentTime >= remoteCachedSampledAt &&
          currentTime - remoteCachedSampledAt < pollIntervalMs
        if (remoteCacheFresh && remoteCachedResult !== null) {
          return remoteCachedResult
        }

        try {
          const resp = await runOrcaJsonFn<RemoteDiagnosticsMemoryResponse>(
            withEnvironmentArgs(['diagnostics', 'memory', '--json'], envId),
            {
              timeoutMs: Math.min(2_500, options.timeoutMs ?? MACHINE_COLLECTOR_TIMEOUT_MS),
              signal: ctx.signal
            }
          )
          const hostObj = resp?.ok !== false ? resp?.result?.host : undefined
          const totalMem =
            typeof hostObj?.totalMemory === 'number' && Number.isFinite(hostObj.totalMemory)
              ? hostObj.totalMemory
              : null
          const usedMem =
            typeof hostObj?.usedMemory === 'number' && Number.isFinite(hostObj.usedMemory)
              ? hostObj.usedMemory
              : null
          const memPct =
            typeof hostObj?.memoryUsagePercent === 'number' &&
            Number.isFinite(hostObj.memoryUsagePercent)
              ? hostObj.memoryUsagePercent
              : null
          const cores =
            typeof hostObj?.cpuCoreCount === 'number' &&
            Number.isFinite(hostObj.cpuCoreCount) &&
            hostObj.cpuCoreCount > 0
              ? Math.round(hostObj.cpuCoreCount)
              : null
          const load1m =
            typeof hostObj?.loadAverage1m === 'number' && Number.isFinite(hostObj.loadAverage1m)
              ? hostObj.loadAverage1m
              : null

          const memoryMetric =
            totalMem !== null && usedMem !== null
              ? buildBytesMetricBar(usedMem, totalMem, memPct)
              : UNAVAILABLE_METRIC

          if (memoryMetric.available || cores !== null || load1m !== null) {
            const chip: HostChipInfo | null =
              cores !== null
                ? {
                    brand: null,
                    summary: `${cores}C`,
                    detail: `${cores} CPU cores`,
                    cpuCores: cores,
                    perfCores: null,
                    effCores: null,
                    gpuCores: null,
                    arch: 'remote'
                  }
                : null
            const result: BlockCollectResult<MachineBlockData> = {
              status: 'ready',
              data: {
                state: 'local',
                hostLabel: ctx.scope.hostLabel,
                isRemoteHost: true,
                supportsHistory: false,
                cpu: UNAVAILABLE_METRIC,
                gpu: UNAVAILABLE_METRIC,
                memory: memoryMetric,
                disk: UNAVAILABLE_METRIC,
                chip,
                history: null,
                diskVolumeKey: null,
                loadAvg: load1m !== null ? [load1m] : null,
                sampledAt: currentTime
              }
            }
            if (!ctx.signal.aborted) {
              remoteCachedResult = result
              remoteCachedSampledAt = currentTime
              remoteCachedHostKey = hostIdentityKey
            }
            return result
          }
        } catch {
          // Fall through to quiet remote-unavailable notice when paired host is offline.
        }

        return {
          status: 'ready',
          data: {
            state: 'remote-unavailable',
            hostLabel: ctx.scope.hostLabel,
            isRemoteHost: true,
            supportsHistory: false,
            cpu: UNAVAILABLE_METRIC,
            gpu: UNAVAILABLE_METRIC,
            memory: UNAVAILABLE_METRIC,
            disk: UNAVAILABLE_METRIC,
            chip: null,
            history: null,
            diskVolumeKey: null,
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

      if (ctx.signal.aborted) {
        return { status: 'hidden', data: null }
      }

      if (!ctx.manual && cacheFresh && cachedResult) {
        return cachedResult
      }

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
        ensureChipInfo(),
        sampleVitals({
          targetPath,
          signal: ctx.signal,
          prevCpuSample: activePrevCpuSample,
          lastValidCpuMetric,
          minCpuElapsedMs,
          commandTimeoutMs,
          deps: effectiveDeps
        })
      ])

      // Never commit cache, CPU baseline, or history points from an aborted sample.
      if (ctx.signal.aborted) {
        return { status: 'hidden', data: null }
      }

      lastSeenHostIdentityKey = hostIdentityKey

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

      // Never record stale pre-sleep lastValidCpuMetric into history buckets.
      historyStore.record({
        sampledAt: sample.sampledAt,
        cpu: sample.cpu.available && !sample.cpuTooShort ? sample.cpu.percent : null,
        gpu: sample.gpu.available ? sample.gpu.percent : null,
        memory: sample.memory.available ? sample.memory.percent : null,
        disk: sample.disk.available ? sample.disk.percent : null,
        memTotalBytes: sample.memory.totalBytes ?? null,
        diskTotalBytes: sample.disk.totalBytes ?? null,
        diskVolumeKey: volumeKey
      })
      if (historyStorage) {
        void historyStore.maybeFlush(historyStorage, false, sample.sampledAt)
      }

      const data: MachineBlockData = {
        state: 'local',
        hostLabel: ctx.scope.hostLabel,
        cpu: resolvedCpu,
        gpu: sample.gpu,
        memory: sample.memory,
        disk: sample.disk,
        chip,
        history: null,
        diskVolumeKey: volumeKey,
        loadAvg: sample.loadAvg,
        sampledAt: sample.sampledAt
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
            ...data,
            degradedNote: 'All local machine vitals unavailable'
          },
          errorMessage: 'Unable to collect local machine vitals'
        }
      } else if (reportableFailures.length > 0) {
        const degradedNote = `${reportableFailures.map(formatMetricLabel).join(', ')} unavailable`
        result = {
          status: 'degraded',
          data: {
            ...data,
            degradedNote
          },
          degradedReason: degradedNote
        }
      } else {
        result = {
          status: 'ready',
          data
        }
      }

      // Only reuse healthy snapshots from the 8s cache so transient degraded/error states recover immediately.
      if (result.status === 'ready') {
        cachedResult = result
        cachedSampledAt = sample.sampledAt
        cachedHostIdentityKey = hostIdentityKey
        cachedVolumeKey = volumeKey
      }
      return result
    },

    dispose(): void {
      lifecycleEpoch += 1
      prevCpuSample = null
      prevCpuSampledAt = null
      lastValidCpuMetric = null
      chipInfoLoaded = false
      cachedChipInfo = null
      chipInfoInFlight = null
      cachedResult = null
      cachedSampledAt = null
      cachedHostIdentityKey = null
      cachedVolumeKey = null
      lastSeenHostIdentityKey = null
    }
  }
}
