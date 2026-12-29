/**
 * Block 6 (Host) collector.
 * Samples local CPU / GPU / Memory / Disk every 5 s while active (panel open or recent
 * activity after closing) and steps down to 60 s idle sampling after 5 min of inactivity,
 * recording into the 3-tier history store and emitting allowlisted `SC_HOST1` log beacons
 * even while viewing a remote workspace. Remote paired hosts read the freshest `SC_HOST1`
 * beacon within a shared 5 s deadline (Full tier + in-memory remote history), automatically
 * falling back to `diagnostics memory` (Basic tier) or quiet `remote-unavailable`.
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
  withEnvironmentArgs,
  type SubprocessPriority
} from '../../core/orca-cli.ts'
import {
  RemoteHostBeaconReader,
  encodeHostBeacon,
  type BeaconIntervalMs,
  type ParsedHostBeacon
} from './beacon.ts'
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
import type {
  HostChipInfo,
  HostHistoryQueryResult,
  HostTrendRange,
  MachineBlockData,
  MachineMetricBar
} from './types.ts'

export const MACHINE_POLL_INTERVAL_MS = 5_000
export const MACHINE_CLOSED_POLL_INTERVAL_MS = 5_000
export const MACHINE_IDLE_POLL_INTERVAL_MS = 60_000
export const MACHINE_COLLECTOR_TIMEOUT_MS = 5_000
export const CPU_BASELINE_MAX_AGE_MS = 90_000
export const REMOTE_UNAVAILABLE_MESSAGE = 'Remote machine vitals unavailable'

const REMOTE_TOTAL_BUDGET_MS = 4_600
const REMOTE_DISCOVERY_CAP_MS = 1_200
const REMOTE_LOG_READ_CAP_MS = 1_500
const REMOTE_FALLBACK_RESERVE_MS = 1_500
const MAX_REMOTE_HISTORY_ENVS = 8

/**
 * Bounded in-memory LRU registry (max 8 remote environments) holding deduplicated
 * `SC_HOST1` beacon trend history per paired `envId`. Never persisted to storage.
 */
export class RemoteHostHistoryRegistry {
  private readonly maxEntries: number
  private readonly stores = new Map<string, HostHistoryStore>()

  constructor(maxEntries: number = MAX_REMOTE_HISTORY_ENVS) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  ingest(envId: string, samples: readonly ParsedHostBeacon[]): number {
    const key = envId.trim()
    if (!key || samples.length === 0) {
      return 0
    }
    const store = this.getOrCreate(key)
    const sorted = [...samples].sort((a, b) => a.ts - b.ts)
    let added = 0
    for (const beacon of sorted) {
      const inserted = store.recordIfNew({
        sampledAt: beacon.ts,
        cpu: beacon.cpu.available ? beacon.cpu.percent : null,
        gpu: beacon.gpu.available ? beacon.gpu.percent : null,
        memory: beacon.memory.available ? beacon.memory.percent : null,
        disk: beacon.disk.available ? beacon.disk.percent : null,
        memTotalBytes: beacon.memory.totalBytes ?? null,
        diskTotalBytes: beacon.disk.totalBytes ?? null
      })
      if (inserted) {
        added += 1
      }
    }
    return added
  }

  query(envId: string, range: HostTrendRange, nowMs?: number): HostHistoryQueryResult | null {
    const key = envId.trim()
    const store = this.stores.get(key)
    if (!store) {
      return null
    }
    // Touch LRU order.
    this.stores.delete(key)
    this.stores.set(key, store)
    const latestTs = store.getLatestSampleMs() ?? 0
    const effectiveNowMs = Math.max(nowMs ?? Date.now(), latestTs)
    return store.query(range, effectiveNowMs)
  }

  hasHistory(envId: string): boolean {
    const store = this.stores.get(envId.trim())
    return store !== undefined && store.getLatestSampleMs() !== null
  }

  clear(): void {
    this.stores.clear()
  }

  private getOrCreate(key: string): HostHistoryStore {
    const existing = this.stores.get(key)
    if (existing) {
      this.stores.delete(key)
      this.stores.set(key, existing)
      return existing
    }
    if (this.stores.size >= this.maxEntries) {
      const oldestKey = this.stores.keys().next().value
      if (oldestKey !== undefined) {
        this.stores.delete(oldestKey)
      }
    }
    const created = new HostHistoryStore()
    this.stores.set(key, created)
    return created
  }
}

export interface MachineCollectorOptions {
  readonly pollIntervalMs?: number
  readonly closedPollIntervalMs?: number
  readonly idlePollIntervalMs?: number
  readonly timeoutMs?: number
  readonly commandTimeoutMs?: number
  readonly minCpuElapsedMs?: number
  readonly deps?: LocalVitalsDeps
  readonly sampleVitals?: (options: SampleLocalVitalsOptions) => Promise<LocalVitalsSample>
  readonly readChipInfo?: () => Promise<HostChipInfo | null>
  readonly historyStore?: HostHistoryStore
  readonly historyStorage?: HostHistoryStorageAdapter
  readonly isPanelActive?: () => boolean
  readonly getCurrentPollIntervalMs?: () => number | null
  readonly onBeaconLine?: (line: string) => void
  readonly remoteBeaconReader?: RemoteHostBeaconReader
  readonly remoteHistoryRegistry?: RemoteHostHistoryRegistry
  readonly runOrcaJson?: <T>(
    args: readonly string[],
    opts?: {
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
      readonly priority?: SubprocessPriority
    }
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
  const idlePollIntervalMs = options.idlePollIntervalMs ?? MACHINE_IDLE_POLL_INTERVAL_MS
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
  const runOrcaJsonFn = options.runOrcaJson ?? defaultRunOrcaJson
  const remoteHistoryRegistry = options.remoteHistoryRegistry ?? new RemoteHostHistoryRegistry()
  const remoteBeaconReader =
    options.remoteBeaconReader ??
    new RemoteHostBeaconReader({
      runOrcaJson: runOrcaJsonFn,
      now,
      maxDiscoveryTimeoutMs: REMOTE_DISCOVERY_CAP_MS,
      maxLogReadTimeoutMs: REMOTE_LOG_READ_CAP_MS
    })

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
  let lastLocalDiskTargetPath: string | null = null
  let lastLocalSampledAt: number | null = null
  let lastEmittedBeaconIv: number | null = null

  const getCurrentBeaconIv = (): BeaconIntervalMs => {
    const activeIv = options.getCurrentPollIntervalMs?.()
    return activeIv === idlePollIntervalMs || activeIv === MACHINE_IDLE_POLL_INTERVAL_MS
      ? 60_000
      : 5_000
  }

  const emitBeacon = (
    sample: LocalVitalsSample,
    resolvedCpu: MachineMetricBar,
    chip: HostChipInfo | null,
    iv: BeaconIntervalMs
  ): void => {
    if (!options.onBeaconLine) {
      return
    }
    const line = encodeHostBeacon({
      ts: sample.sampledAt,
      iv,
      chip,
      cpu: resolvedCpu,
      gpu: sample.gpu,
      memory: sample.memory,
      disk: sample.disk,
      loadAvg: sample.loadAvg
    })
    if (line === null) {
      return
    }
    lastEmittedBeaconIv = iv
    try {
      options.onBeaconLine(line)
    } catch {
      // Swallow beacon logging errors so sampling is never disrupted.
    }
  }

  interface LocalSampleOutcome {
    readonly sample: LocalVitalsSample
    readonly chip: HostChipInfo | null
    readonly resolvedCpu: MachineMetricBar
    readonly volumeKey: string
    readonly baselineExpired: boolean
    readonly cpuBaselineWarming: boolean
  }

  const sampleAndRecordLocal = async (
    targetPath: string,
    signal: AbortSignal,
    isRemoteBackground: boolean,
    currentTime: number,
    iv: BeaconIntervalMs
  ): Promise<LocalSampleOutcome | null> => {
    if (signal.aborted) {
      return null
    }
    const volumeKey = buildVolumeKey(targetPath, statDevFn)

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
        signal,
        prevCpuSample: activePrevCpuSample,
        lastValidCpuMetric,
        minCpuElapsedMs,
        commandTimeoutMs,
        deps: effectiveDeps
      })
    ])

    // Never commit cache, CPU baseline, beacon, or history points from an aborted sample.
    if (signal.aborted) {
      return null
    }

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

    lastLocalSampledAt = sample.sampledAt

    // Protect persisted 28-day disk history:
    // - During remote background sampling, skip disk writes whenever disk failed, volume
    //   could not be confirmed by device ID (e.g. deleted/unmounted local workspace path),
    //   or volume differs from persisted history.
    // - Even on local scopes, never let an unavailable disk probe wipe an existing volume's series.
    const persistedVolumeKey = historyStore.getDiskVolumeKey()
    const volumeConfirmedByDev = volumeKey.startsWith('dev:')
    const volumeDiffers = persistedVolumeKey !== null && volumeKey !== persistedVolumeKey
    const skipDiskWrite = isRemoteBackground
      ? !sample.disk.available || !volumeConfirmedByDev || volumeDiffers
      : !sample.disk.available && volumeDiffers

    historyStore.record({
      sampledAt: sample.sampledAt,
      cpu: sample.cpu.available && !sample.cpuTooShort ? sample.cpu.percent : null,
      gpu: sample.gpu.available ? sample.gpu.percent : null,
      memory: sample.memory.available ? sample.memory.percent : null,
      disk: skipDiskWrite ? null : sample.disk.available ? sample.disk.percent : null,
      memTotalBytes: sample.memory.totalBytes ?? null,
      ...(skipDiskWrite
        ? {}
        : {
            diskTotalBytes: sample.disk.totalBytes ?? null,
            diskVolumeKey: volumeKey
          })
    })
    if (historyStorage) {
      void historyStore.maybeFlush(historyStorage, false, sample.sampledAt)
    }

    emitBeacon(sample, resolvedCpu, chip, iv)

    return {
      sample,
      chip,
      resolvedCpu,
      volumeKey,
      baselineExpired,
      cpuBaselineWarming
    }
  }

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
    idlePollIntervalMs,
    keepAliveWhenPanelClosed: true,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? MACHINE_COLLECTOR_TIMEOUT_MS,

    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<MachineBlockData>> {
      const hostIdentityKey = buildHostIdentityKey(ctx)
      const currentTime = now()
      const currentIv = getCurrentBeaconIv()
      const ivChanged = lastEmittedBeaconIv !== null && currentIv !== lastEmittedBeaconIv

      if (ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal) {
        lastSeenHostIdentityKey = hostIdentityKey
        const envId = ctx.scope.environmentId?.trim() ?? ''
        const localTargetPath = lastLocalDiskTargetPath ?? (homedirFn() || '/')
        const localDue =
          lastLocalSampledAt === null ||
          currentTime < lastLocalSampledAt ||
          currentTime - lastLocalSampledAt >= currentIv ||
          ivChanged

        const runBackgroundLocal = (): Promise<LocalSampleOutcome | null> =>
          localDue
            ? sampleAndRecordLocal(localTargetPath, ctx.signal, true, currentTime, currentIv).catch(
                () => null
              )
            : Promise.resolve(null)

        const makeUnavailableRemote = (): BlockCollectResult<MachineBlockData> => ({
          status: 'ready',
          data: {
            state: 'remote-unavailable',
            hostLabel: ctx.scope.hostLabel,
            isRemoteHost: true,
            remoteTier: 'unavailable',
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
        })

        // Panel closed on remote scope: 0 remote CLI calls, preserve cached remote snapshot
        // (with its original sampledAt so onPanelWake never skips), keep local beacon alive.
        if (options.isPanelActive?.() === false) {
          await runBackgroundLocal()
          if (remoteCachedResult !== null && remoteCachedHostKey === hostIdentityKey) {
            return remoteCachedResult
          }
          return makeUnavailableRemote()
        }

        if (!envId) {
          await runBackgroundLocal()
          return makeUnavailableRemote()
        }

        const remoteCacheFresh =
          !ctx.manual &&
          remoteCachedResult !== null &&
          remoteCachedSampledAt !== null &&
          remoteCachedHostKey === hostIdentityKey &&
          currentTime >= remoteCachedSampledAt &&
          currentTime - remoteCachedSampledAt < pollIntervalMs
        if (remoteCacheFresh && remoteCachedResult !== null) {
          await runBackgroundLocal()
          return remoteCachedResult
        }

        const localPromise = runBackgroundLocal()
        const deadlineAt = Date.now() + REMOTE_TOTAL_BUDGET_MS

        let remoteResult: BlockCollectResult<MachineBlockData> | null = null

        // Full tier: read freshest SC_HOST1 log beacon while reserving >= 1.5 s for Basic fallback.
        const isStillPanelActive = (): boolean => options.isPanelActive?.() !== false
        try {
          const beaconDeadline = deadlineAt - REMOTE_FALLBACK_RESERVE_MS
          const beaconRead = await remoteBeaconReader.read(envId, {
            signal: ctx.signal,
            deadlineAt: beaconDeadline,
            shouldContinue: isStillPanelActive
          })
          if (beaconRead.latest && isStillPanelActive()) {
            remoteHistoryRegistry.ingest(envId, beaconRead.samples)
            remoteResult = {
              status: 'ready',
              data: {
                state: 'local',
                hostLabel: ctx.scope.hostLabel,
                isRemoteHost: true,
                remoteTier: 'full',
                supportsHistory: true,
                cpu: beaconRead.latest.cpu,
                gpu: beaconRead.latest.gpu,
                memory: beaconRead.latest.memory,
                disk: beaconRead.latest.disk,
                chip: beaconRead.latest.chip,
                history: null,
                diskVolumeKey: null,
                loadAvg: beaconRead.latest.loadAvg,
                sampledAt: beaconRead.latest.ts
              }
            }
          }
        } catch {
          // Fall through to Basic tier diagnostics memory probe.
        }

        // Basic tier fallback: orca diagnostics memory --environment <envId> --json.
        // Never spawn a new remote CLI call if the panel closed while discovery was in flight.
        if (remoteResult === null && !ctx.signal.aborted && isStillPanelActive()) {
          try {
            const remainingBudgetMs = Math.max(1, Math.min(2_500, deadlineAt - Date.now()))
            const resp = await runOrcaJsonFn<RemoteDiagnosticsMemoryResponse>(
              withEnvironmentArgs(['diagnostics', 'memory', '--json'], envId),
              {
                timeoutMs: remainingBudgetMs,
                signal: ctx.signal,
                priority: 'high'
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
              remoteResult = {
                status: 'ready',
                data: {
                  state: 'local',
                  hostLabel: ctx.scope.hostLabel,
                  isRemoteHost: true,
                  remoteTier: 'basic',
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
            }
          } catch {
            // Fall through to quiet remote-unavailable notice when paired host is offline.
          }
        }

        await localPromise

        if (remoteResult !== null) {
          if (!ctx.signal.aborted) {
            remoteCachedResult = remoteResult
            remoteCachedSampledAt = currentTime
            remoteCachedHostKey = hostIdentityKey
          }
          return remoteResult
        }

        return makeUnavailableRemote()
      }

      const rawTarget = ctx.scope.workspacePath?.trim()
      const targetPath = rawTarget && rawTarget.length > 0 ? rawTarget : (homedirFn() || '/')
      const volumeKey = buildVolumeKey(targetPath, statDevFn)
      lastLocalDiskTargetPath = targetPath

      const hostChanged =
        lastSeenHostIdentityKey !== null && lastSeenHostIdentityKey !== hostIdentityKey
      const cacheFresh =
        cachedResult !== null &&
        cachedSampledAt !== null &&
        cachedHostIdentityKey === hostIdentityKey &&
        cachedVolumeKey === volumeKey &&
        !hostChanged &&
        !ivChanged &&
        currentTime >= cachedSampledAt &&
        currentTime - cachedSampledAt < pollIntervalMs

      if (ctx.signal.aborted) {
        return { status: 'hidden', data: null }
      }

      if (!ctx.manual && cacheFresh && cachedResult) {
        return cachedResult
      }

      const outcome = await sampleAndRecordLocal(targetPath, ctx.signal, false, currentTime, currentIv)
      if (!outcome) {
        return { status: 'hidden', data: null }
      }

      lastSeenHostIdentityKey = hostIdentityKey
      const { sample, chip, resolvedCpu, cpuBaselineWarming } = outcome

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

      // Only reuse healthy snapshots from the 5s cache so transient degraded/error states recover immediately.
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
      remoteCachedResult = null
      remoteCachedSampledAt = null
      remoteCachedHostKey = null
      lastSeenHostIdentityKey = null
      lastLocalDiskTargetPath = null
      lastLocalSampledAt = null
      lastEmittedBeaconIv = null
      remoteBeaconReader.clear()
    }
  }
}
