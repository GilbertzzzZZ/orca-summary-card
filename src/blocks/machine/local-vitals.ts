/**
 * Local-host CPU / Memory / Disk vitals sampling and pure parsers.
 * All subprocess calls flow through core/orca-cli.ts so they share the global
 * SubprocessPool concurrency cap.
 */

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { runCommand as defaultRunCommand } from '../../core/orca-cli.ts'
import type { MachineMetricBar } from './types.ts'

export const DEFAULT_VITAL_COMMAND_TIMEOUT_MS = 1_500

const BYTES_PER_KIB = 1024
const BYTES_PER_GIB = 1024 ** 3
const DEFAULT_DARWIN_PAGE_SIZE = 4_096

export type MachineMetricKind = 'cpu' | 'memory' | 'disk'

export interface CpuTimesSample {
  readonly idle: number
  readonly total: number
}

export interface BytesUsage {
  readonly usedBytes: number
  readonly totalBytes: number
  readonly percent: number
}

export interface LocalVitalsDeps {
  readonly runCommand?: (
    command: string,
    args: readonly string[],
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ) => Promise<{ stdout: string }>
  readonly readTextFile?: (filePath: string) => Promise<string>
  readonly cpus?: () => readonly os.CpuInfo[]
  readonly loadavg?: () => readonly number[]
  readonly totalmem?: () => number
  readonly freemem?: () => number
  readonly homedir?: () => string
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
}

export interface SampleLocalVitalsOptions {
  readonly targetPath?: string | null
  readonly signal?: AbortSignal
  readonly prevCpuSample?: CpuTimesSample | null
  readonly onCpuSample?: (sample: CpuTimesSample) => void
  readonly commandTimeoutMs?: number
  readonly deps?: LocalVitalsDeps
}

export interface LocalVitalsSample {
  readonly cpu: MachineMetricBar
  readonly memory: MachineMetricBar
  readonly disk: MachineMetricBar
  readonly loadAvg: readonly [number, number, number] | null
  readonly sampledAt: number
  readonly cpuSample: CpuTimesSample | null
  readonly failedMetrics: readonly MachineMetricKind[]
}

export const UNAVAILABLE_METRIC: MachineMetricBar = {
  available: false,
  percent: null,
  valueText: 'N/A'
}

let modulePrevCpuSample: CpuTimesSample | null = null

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0
  }
  if (value >= 100) {
    return 100
  }
  return value
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10
}

function formatGbNumber(bytes: number): string {
  const gb = Math.max(0, bytes) / BYTES_PER_GIB
  if (gb >= 100) {
    return String(Math.round(gb))
  }
  const rounded = roundOneDecimal(gb)
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function formatBytesGb(bytes: number): string {
  return `${formatGbNumber(bytes)} GB`
}

function formatUsageRatioGb(usedBytes: number, totalBytes: number): string {
  return `${formatGbNumber(usedBytes)}/${formatGbNumber(totalBytes)} GB`
}

export function snapshotCpuTimes(cpus: readonly os.CpuInfo[]): CpuTimesSample | null {
  if (!Array.isArray(cpus) || cpus.length === 0) {
    return null
  }
  let idle = 0
  let total = 0
  for (const cpu of cpus) {
    const times = cpu.times
    const coreTotal = times.user + times.nice + times.sys + times.idle + times.irq
    if (!Number.isFinite(coreTotal) || !Number.isFinite(times.idle)) {
      continue
    }
    idle += times.idle
    total += coreTotal
  }
  if (total <= 0) {
    return null
  }
  return { idle, total }
}

/**
 * Computes CPU busy percentage from two cumulative os.cpus() snapshots.
 * When prev is null, falls back to the instantaneous non-idle ratio of curr.
 */
export function computeCpuPercent(
  prev: CpuTimesSample | null,
  curr: CpuTimesSample | null
): number | null {
  if (!curr || !Number.isFinite(curr.total) || !Number.isFinite(curr.idle) || curr.total <= 0) {
    return null
  }

  if (!prev) {
    const busy = curr.total - curr.idle
    return roundOneDecimal(clampPercent((busy / curr.total) * 100))
  }

  const deltaTotal = curr.total - prev.total
  const deltaIdle = curr.idle - prev.idle
  if (!Number.isFinite(deltaTotal) || !Number.isFinite(deltaIdle) || deltaTotal <= 0) {
    return null
  }

  const busy = deltaTotal - deltaIdle
  return roundOneDecimal(clampPercent((busy / deltaTotal) * 100))
}

function parseIntCapture(output: string, pattern: RegExp): number | null {
  const match = pattern.exec(output)
  const raw = match?.[1]
  if (!raw) {
    return null
  }
  const value = Number.parseInt(raw, 10)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Parses macOS `vm_stat` output into used/total bytes and percentage.
 * Uses (active + wired + compressor) * pageSize clamped to totalMemBytes.
 */
export function parseDarwinVmStat(output: string, totalMemBytes: number): BytesUsage | null {
  if (
    typeof output !== 'string' ||
    output.trim().length === 0 ||
    !Number.isFinite(totalMemBytes) ||
    totalMemBytes <= 0
  ) {
    return null
  }

  const parsedPageSize = parseIntCapture(output, /page size of\s+(\d+)\s+bytes/i)
  const pageSize =
    parsedPageSize !== null && parsedPageSize > 0 ? parsedPageSize : DEFAULT_DARWIN_PAGE_SIZE

  const active = parseIntCapture(output, /Pages active:\s+(\d+)\.?/i)
  const wired = parseIntCapture(output, /Pages wired down:\s+(\d+)\.?/i)
  if (active === null || wired === null) {
    return null
  }

  const compressed = parseIntCapture(output, /Pages occupied by compressor:\s+(\d+)\.?/i) ?? 0
  const rawUsedBytes = (active + wired + compressed) * pageSize
  const usedBytes = Math.min(totalMemBytes, Math.max(0, rawUsedBytes))
  const percent = roundOneDecimal(clampPercent((usedBytes / totalMemBytes) * 100))

  return {
    usedBytes,
    totalBytes: totalMemBytes,
    percent
  }
}

/**
 * Parses Linux `/proc/meminfo` using MemTotal - MemAvailable.
 */
export function parseLinuxMeminfo(output: string): BytesUsage | null {
  if (typeof output !== 'string' || output.trim().length === 0) {
    return null
  }

  const totalKb = parseIntCapture(output, /^MemTotal:\s+(\d+)\s*kB/im)
  const availableKb = parseIntCapture(output, /^MemAvailable:\s+(\d+)\s*kB/im)
  if (totalKb === null || totalKb <= 0 || availableKb === null) {
    return null
  }

  const totalBytes = totalKb * BYTES_PER_KIB
  const availableBytes = availableKb * BYTES_PER_KIB
  const usedBytes = Math.min(totalBytes, Math.max(0, totalBytes - availableBytes))
  const percent = roundOneDecimal(clampPercent((usedBytes / totalBytes) * 100))

  return {
    usedBytes,
    totalBytes,
    percent
  }
}

/**
 * Parses POSIX / macOS / Linux `df -k <path>` output.
 * Handles wrapped filesystem lines, optional macOS inode columns, and mount paths with spaces.
 */
export function parseDfOutput(output: string): BytesUsage | null {
  if (typeof output !== 'string') {
    return null
  }

  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 2) {
    return null
  }

  const dataLine = lines.slice(1).join(' ')
  const match = /\s(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%(?:\s|$)/.exec(dataLine)
  const blocksRaw = match?.[1]
  const usedRaw = match?.[2]
  const availRaw = match?.[3]
  if (!blocksRaw || !usedRaw || !availRaw) {
    return null
  }

  const blocksKb = Number.parseInt(blocksRaw, 10)
  const usedKb = Number.parseInt(usedRaw, 10)
  const availKb = Number.parseInt(availRaw, 10)
  if (
    !Number.isFinite(blocksKb) ||
    !Number.isFinite(usedKb) ||
    !Number.isFinite(availKb) ||
    blocksKb < 0 ||
    usedKb < 0 ||
    availKb < 0
  ) {
    return null
  }

  const usableKb = usedKb + availKb
  const totalKb = usableKb > 0 ? usableKb : blocksKb
  if (totalKb <= 0) {
    return null
  }

  const totalBytes = totalKb * BYTES_PER_KIB
  const usedBytes = Math.min(totalBytes, Math.max(0, usedKb * BYTES_PER_KIB))
  const percent = roundOneDecimal(clampPercent((usedBytes / totalBytes) * 100))

  return {
    usedBytes,
    totalBytes,
    percent
  }
}

function readOsFallbackMemory(
  totalmem: () => number,
  freemem: () => number
): BytesUsage | null {
  const totalBytes = totalmem()
  const freeBytes = freemem()
  if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || totalBytes <= 0) {
    return null
  }
  const usedBytes = Math.min(totalBytes, Math.max(0, totalBytes - freeBytes))
  const percent = roundOneDecimal(clampPercent((usedBytes / totalBytes) * 100))
  return {
    usedBytes,
    totalBytes,
    percent
  }
}

function toUsageMetric(usage: BytesUsage | null): MachineMetricBar {
  if (!usage) {
    return UNAVAILABLE_METRIC
  }
  return {
    available: true,
    percent: usage.percent,
    valueText: formatUsageRatioGb(usage.usedBytes, usage.totalBytes),
    usedBytes: usage.usedBytes,
    totalBytes: usage.totalBytes
  }
}

function readLoadAvg(loadavgFn: () => readonly number[]): readonly [number, number, number] | null {
  try {
    const avg = loadavgFn()
    const m1 = avg[0]
    const m5 = avg[1]
    const m15 = avg[2]
    if (
      typeof m1 === 'number' &&
      typeof m5 === 'number' &&
      typeof m15 === 'number' &&
      Number.isFinite(m1) &&
      Number.isFinite(m5) &&
      Number.isFinite(m15)
    ) {
      return [m1, m5, m15]
    }
  } catch {
    // Ignore unsupported loadavg platforms.
  }
  return null
}

function sampleCpuMetric(
  cpusFn: () => readonly os.CpuInfo[],
  loadAvg: readonly [number, number, number] | null,
  prevSample: CpuTimesSample | null
): { readonly metric: MachineMetricBar; readonly sample: CpuTimesSample | null } {
  try {
    const cpus = cpusFn()
    const sample = snapshotCpuTimes(cpus)
    let percent = computeCpuPercent(prevSample, sample)
    if (percent === null && loadAvg && cpus.length > 0) {
      percent = roundOneDecimal(clampPercent((loadAvg[0] / cpus.length) * 100))
    }
    if (percent === null) {
      return { metric: UNAVAILABLE_METRIC, sample }
    }
    return {
      metric: {
        available: true,
        percent,
        valueText: `${Math.round(percent)}%`
      },
      sample
    }
  } catch {
    return { metric: UNAVAILABLE_METRIC, sample: null }
  }
}

async function sampleMemoryMetric(
  platform: NodeJS.Platform,
  runCmd: NonNullable<LocalVitalsDeps['runCommand']>,
  readTextFile: NonNullable<LocalVitalsDeps['readTextFile']>,
  totalmem: () => number,
  freemem: () => number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<MachineMetricBar> {
  if (signal?.aborted) {
    return UNAVAILABLE_METRIC
  }

  let usage: BytesUsage | null = null
  const totalBytes = (() => {
    try {
      return totalmem()
    } catch {
      return 0
    }
  })()

  if (platform === 'darwin') {
    try {
      const result = await runCmd('vm_stat', [], { timeoutMs, signal })
      usage = parseDarwinVmStat(result.stdout, totalBytes)
    } catch {
      if (signal?.aborted) {
        return UNAVAILABLE_METRIC
      }
      usage = null
    }
  } else if (platform === 'linux') {
    try {
      const content = await readTextFile('/proc/meminfo')
      usage = parseLinuxMeminfo(content)
    } catch {
      if (signal?.aborted) {
        return UNAVAILABLE_METRIC
      }
      usage = null
    }
  }

  if (!usage) {
    try {
      usage = readOsFallbackMemory(totalmem, freemem)
    } catch {
      usage = null
    }
  }

  return toUsageMetric(usage)
}

async function sampleDiskMetric(
  targetPath: string,
  runCmd: NonNullable<LocalVitalsDeps['runCommand']>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<MachineMetricBar> {
  if (signal?.aborted) {
    return UNAVAILABLE_METRIC
  }
  try {
    const result = await runCmd('df', ['-k', targetPath], { timeoutMs, signal })
    return toUsageMetric(parseDfOutput(result.stdout))
  } catch {
    return UNAVAILABLE_METRIC
  }
}

/**
 * Samples local CPU, Memory, and Disk vitals concurrently with per-metric fault isolation.
 */
export async function sampleLocalVitals(
  options: SampleLocalVitalsOptions = {}
): Promise<LocalVitalsSample> {
  const deps = options.deps ?? {}
  const runCmd = deps.runCommand ?? defaultRunCommand
  const readTextFile = deps.readTextFile ?? ((filePath: string) => readFile(filePath, 'utf8'))
  const cpusFn = deps.cpus ?? os.cpus
  const loadavgFn = deps.loadavg ?? os.loadavg
  const totalmemFn = deps.totalmem ?? os.totalmem
  const freememFn = deps.freemem ?? os.freemem
  const homedirFn = deps.homedir ?? os.homedir
  const platform = deps.platform ?? process.platform
  const nowFn = deps.now ?? Date.now
  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_VITAL_COMMAND_TIMEOUT_MS

  const useModuleSample = options.prevCpuSample === undefined
  const prevCpuSample = useModuleSample ? modulePrevCpuSample : options.prevCpuSample

  const rawTarget = options.targetPath?.trim()
  const targetPath = rawTarget && rawTarget.length > 0 ? rawTarget : (homedirFn() || '/')

  const loadAvg = readLoadAvg(loadavgFn)
  const cpuOutcome = sampleCpuMetric(cpusFn, loadAvg, prevCpuSample ?? null)
  if (cpuOutcome.sample) {
    if (useModuleSample) {
      modulePrevCpuSample = cpuOutcome.sample
    }
    options.onCpuSample?.(cpuOutcome.sample)
  }

  const [memorySettled, diskSettled] = await Promise.allSettled([
    sampleMemoryMetric(platform, runCmd, readTextFile, totalmemFn, freememFn, timeoutMs, options.signal),
    sampleDiskMetric(targetPath, runCmd, timeoutMs, options.signal)
  ])

  const memory = memorySettled.status === 'fulfilled' ? memorySettled.value : UNAVAILABLE_METRIC
  const disk = diskSettled.status === 'fulfilled' ? diskSettled.value : UNAVAILABLE_METRIC

  const failedMetrics: MachineMetricKind[] = []
  if (!cpuOutcome.metric.available) {
    failedMetrics.push('cpu')
  }
  if (!memory.available) {
    failedMetrics.push('memory')
  }
  if (!disk.available) {
    failedMetrics.push('disk')
  }

  return {
    cpu: cpuOutcome.metric,
    memory,
    disk,
    loadAvg,
    sampledAt: nowFn(),
    cpuSample: cpuOutcome.sample,
    failedMetrics
  }
}
