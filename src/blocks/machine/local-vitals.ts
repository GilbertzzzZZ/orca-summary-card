/**
 * Local-host CPU / GPU / Memory / Disk vitals sampling, static chip info, and pure parsers.
 * All subprocess calls flow through core/orca-cli.ts so they share the global
 * SubprocessPool concurrency cap.
 */

import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { runCommand as defaultRunCommand } from '../../core/orca-cli.ts'
import type { HostChipInfo, MachineMetricBar } from './types.ts'

export const DEFAULT_VITAL_COMMAND_TIMEOUT_MS = 1_500
export const DEFAULT_MIN_CPU_ELAPSED_MS = 1_000
export const MIN_CPU_DELTA_TICKS = 100

const BYTES_PER_KIB = 1024
const BYTES_PER_GIB = 1024 ** 3
const DEFAULT_DARWIN_PAGE_SIZE = 4_096

export type MachineMetricKind = 'cpu' | 'gpu' | 'memory' | 'disk'

export interface CpuTimesSample {
  readonly idle: number
  readonly total: number
  readonly sampledAt?: number
}

export type CpuDeltaResult =
  | { readonly status: 'ok'; readonly percent: number }
  | { readonly status: 'too-short' }
  | { readonly status: 'invalid' }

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
  readonly statDev?: (filePath: string) => number | null
  readonly cpus?: () => readonly os.CpuInfo[]
  readonly loadavg?: () => readonly number[]
  readonly totalmem?: () => number
  readonly freemem?: () => number
  readonly homedir?: () => string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly now?: () => number
}

export interface SampleLocalVitalsOptions {
  readonly targetPath?: string | null
  readonly signal?: AbortSignal
  readonly prevCpuSample?: CpuTimesSample | null
  readonly lastValidCpuMetric?: MachineMetricBar | null
  readonly minCpuElapsedMs?: number
  readonly onCpuSample?: (sample: CpuTimesSample) => void
  readonly commandTimeoutMs?: number
  readonly deps?: LocalVitalsDeps
}

export interface LocalVitalsSample {
  readonly cpu: MachineMetricBar
  readonly gpu: MachineMetricBar
  readonly memory: MachineMetricBar
  readonly disk: MachineMetricBar
  readonly loadAvg: readonly [number, number, number] | null
  readonly sampledAt: number
  readonly cpuSample: CpuTimesSample | null
  readonly cpuTooShort?: boolean
  readonly failedMetrics: readonly MachineMetricKind[]
}

export const UNAVAILABLE_METRIC: MachineMetricBar = {
  available: false,
  percent: null,
  valueText: 'N/A'
}

let modulePrevCpuSample: CpuTimesSample | null = null

export function defaultStatDev(filePath: string): number | null {
  try {
    const dev = statSync(filePath).dev
    return typeof dev === 'number' && Number.isFinite(dev) ? dev : null
  } catch {
    return null
  }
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

export function buildBytesMetricBar(
  usedBytes: number,
  totalBytes: number,
  percentOverride?: number | null
): MachineMetricBar {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    return UNAVAILABLE_METRIC
  }
  const safeUsed = Math.max(0, Math.min(usedBytes, totalBytes))
  const rawPct =
    typeof percentOverride === 'number' && Number.isFinite(percentOverride)
      ? percentOverride
      : (safeUsed / totalBytes) * 100
  const percent = roundOneDecimal(clampPercent(rawPct))
  const usedText = formatGbNumber(safeUsed)
  const totalText = formatGbNumber(totalBytes)
  return {
    available: true,
    percent,
    valueText: `${usedText} / ${totalText} GB`,
    usedBytes: safeUsed,
    totalBytes,
    usedText,
    totalText,
    unit: 'GB'
  }
}

function formatUsageRatioGb(usedBytes: number, totalBytes: number): string {
  return `${formatGbNumber(usedBytes)} / ${formatGbNumber(totalBytes)} GB`
}

export function snapshotCpuTimes(
  cpus: readonly os.CpuInfo[],
  sampledAt?: number
): CpuTimesSample | null {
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
  if (typeof sampledAt === 'number' && Number.isFinite(sampledAt)) {
    return { idle, total, sampledAt }
  }
  return { idle, total }
}

/**
 * Evaluates a CPU delta between two cumulative os.cpus() snapshots.
 * Rejects micro-windows (< minElapsedMs or < MIN_CPU_DELTA_TICKS when minElapsedMs > 0)
 * with `{ status: 'too-short' }` so callers keep their previous baseline untouched.
 */
export function computeCpuDelta(
  prev: CpuTimesSample | null,
  curr: CpuTimesSample | null,
  minElapsedMs: number = DEFAULT_MIN_CPU_ELAPSED_MS
): CpuDeltaResult {
  if (
    !prev ||
    !curr ||
    !Number.isFinite(prev.total) ||
    !Number.isFinite(prev.idle) ||
    !Number.isFinite(curr.total) ||
    !Number.isFinite(curr.idle) ||
    curr.total <= 0
  ) {
    return { status: 'invalid' }
  }

  const deltaTotal = curr.total - prev.total
  const deltaIdle = curr.idle - prev.idle
  if (!Number.isFinite(deltaTotal) || !Number.isFinite(deltaIdle) || deltaTotal < 0 || deltaIdle < 0) {
    return { status: 'invalid' }
  }

  const enforceWindow = Number.isFinite(minElapsedMs) && minElapsedMs > 0
  if (
    enforceWindow &&
    typeof prev.sampledAt === 'number' &&
    typeof curr.sampledAt === 'number' &&
    Number.isFinite(prev.sampledAt) &&
    Number.isFinite(curr.sampledAt) &&
    curr.sampledAt - prev.sampledAt < minElapsedMs
  ) {
    return { status: 'too-short' }
  }

  if (deltaTotal === 0) {
    return enforceWindow ? { status: 'too-short' } : { status: 'invalid' }
  }

  if (enforceWindow && deltaTotal < MIN_CPU_DELTA_TICKS) {
    return { status: 'too-short' }
  }

  const busy = Math.max(0, deltaTotal - deltaIdle)
  return {
    status: 'ok',
    percent: roundOneDecimal(clampPercent((busy / deltaTotal) * 100))
  }
}

/**
 * Computes CPU busy percentage from two cumulative os.cpus() snapshots.
 * Returns null when no prior baseline exists, window is too short, or delta is invalid
 * (never substitutes boot-lifetime averages or load-average heuristics).
 */
export function computeCpuPercent(
  prev: CpuTimesSample | null,
  curr: CpuTimesSample | null,
  minElapsedMs: number = DEFAULT_MIN_CPU_ELAPSED_MS
): number | null {
  const result = computeCpuDelta(prev, curr, minElapsedMs)
  return result.status === 'ok' ? result.percent : null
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
 * Parses macOS `ioreg -r -d 1 -w 0 -c IOAccelerator` output for
 * `"Device Utilization %"` inside `"PerformanceStatistics" = { ... }`.
 * Returns a clamped 0..100 integer percentage, or null when unavailable.
 */
export function parseDarwinGpuUtilization(ioregOutput: string): number | null {
  if (typeof ioregOutput !== 'string' || ioregOutput.trim().length === 0) {
    return null
  }
  const blockPattern = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/g
  const values: number[] = []
  let blockMatch: RegExpExecArray | null
  while ((blockMatch = blockPattern.exec(ioregOutput)) !== null) {
    const body = blockMatch[1]
    if (!body) {
      continue
    }
    const utilMatch = /"Device Utilization %"\s*=\s*(-?\d+(?:\.\d+)?)/.exec(body)
    const raw = utilMatch?.[1]
    if (!raw) {
      continue
    }
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed)) {
      values.push(clampPercent(parsed))
    }
  }
  if (values.length === 0) {
    return null
  }
  const avg = values.reduce((sum, val) => sum + val, 0) / values.length
  return Math.round(clampPercent(avg))
}

/**
 * Parses macOS `ioreg -r -d 1 -w 0 -c IOAccelerator` output for `"gpu-core-count"`.
 */
export function parseDarwinGpuCoreCount(ioregOutput: string): number | null {
  if (typeof ioregOutput !== 'string' || ioregOutput.trim().length === 0) {
    return null
  }
  const count = parseIntCapture(ioregOutput, /"gpu-core-count"\s*=\s*(\d+)/)
  return count !== null && count > 0 ? count : null
}

function parseSysctlKeyValues(output: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    const sepIndex = line.indexOf(':')
    if (sepIndex <= 0) {
      continue
    }
    const key = line.slice(0, sepIndex).trim()
    const value = line.slice(sepIndex + 1).trim()
    if (key && value) {
      map.set(key, value)
    }
  }
  return map
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) {
    return null
  }
  const value = Number.parseInt(raw, 10)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function buildHostChipInfo(params: {
  readonly brand: string | null
  readonly cpuCores: number | null
  readonly perfCores: number | null
  readonly effCores: number | null
  readonly gpuCores: number | null
  readonly arch: string
  readonly totalMemBytes: number
}): HostChipInfo {
  const cleanBrand = params.brand ? params.brand.replace(/\s+/g, ' ').trim() || null : null
  const hasPerfBreakdown =
    params.perfCores !== null &&
    params.effCores !== null &&
    params.perfCores + params.effCores > 0

  let cpuPart: string | null = null
  if (params.cpuCores !== null && hasPerfBreakdown) {
    cpuPart = `${params.cpuCores}C (${params.perfCores}P+${params.effCores}E)`
  } else if (params.cpuCores !== null) {
    cpuPart = `${params.cpuCores}C`
  } else if (hasPerfBreakdown) {
    cpuPart = `${params.perfCores! + params.effCores!}C (${params.perfCores}P+${params.effCores}E)`
  }

  const gpuPart = params.gpuCores !== null ? `${params.gpuCores}G` : null
  const coreGpuPart = [cpuPart, gpuPart].filter((part): part is string => part !== null).join(' / ') || null

  const summaryParts = [cleanBrand, coreGpuPart].filter((part): part is string => part !== null)
  const summary = summaryParts.length > 0 ? summaryParts.join(' · ') : params.arch

  const memPart =
    Number.isFinite(params.totalMemBytes) && params.totalMemBytes > 0
      ? formatBytesGb(params.totalMemBytes)
      : null
  const detail = [cleanBrand, coreGpuPart, params.arch, memPart]
    .filter((part): part is string => part !== null)
    .join(' · ')

  return {
    brand: cleanBrand,
    summary,
    detail,
    cpuCores: params.cpuCores,
    perfCores: params.perfCores,
    effCores: params.effCores,
    gpuCores: params.gpuCores,
    arch: params.arch
  }
}

/**
 * Reads static host chip information once (macOS sysctl + ioreg gpu-core-count;
 * non-darwin falls back to os.cpus()[0].model + core count + arch).
 */
export async function readStaticHostChipInfo(
  deps: LocalVitalsDeps = {},
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}
): Promise<HostChipInfo> {
  const runCmd = deps.runCommand ?? defaultRunCommand
  const cpusFn = deps.cpus ?? os.cpus
  const totalmemFn = deps.totalmem ?? os.totalmem
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const timeoutMs = options.timeoutMs ?? DEFAULT_VITAL_COMMAND_TIMEOUT_MS

  let fallbackBrand: string | null = null
  let fallbackCores: number | null = null
  try {
    const cpus = cpusFn()
    if (Array.isArray(cpus) && cpus.length > 0) {
      fallbackCores = cpus.length
      const model = cpus[0]?.model
      if (typeof model === 'string' && model.trim().length > 0) {
        fallbackBrand = model.trim()
      }
    }
  } catch {
    // Ignore os.cpus() failures.
  }

  let totalMemBytes = 0
  try {
    totalMemBytes = totalmemFn()
  } catch {
    totalMemBytes = 0
  }

  if (platform !== 'darwin' || options.signal?.aborted) {
    return buildHostChipInfo({
      brand: fallbackBrand,
      cpuCores: fallbackCores,
      perfCores: null,
      effCores: null,
      gpuCores: null,
      arch,
      totalMemBytes
    })
  }

  const [sysctlSettled, ioregSettled] = await Promise.allSettled([
    runCmd(
      'sysctl',
      [
        'machdep.cpu.brand_string',
        'hw.ncpu',
        'hw.perflevel0.physicalcpu',
        'hw.perflevel1.physicalcpu'
      ],
      { timeoutMs, signal: options.signal }
    ),
    runCmd('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], {
      timeoutMs,
      signal: options.signal
    })
  ])

  let sysctlStdout = ''
  if (sysctlSettled.status === 'fulfilled') {
    sysctlStdout = sysctlSettled.value.stdout
  } else {
    // On Intel Macs, missing perflevel keys make sysctl exit 1 while still writing valid stdout.
    const errStdout = (sysctlSettled.reason as { stdout?: unknown } | undefined)?.stdout
    if (typeof errStdout === 'string') {
      sysctlStdout = errStdout
    }
  }

  const sysctlValues = parseSysctlKeyValues(sysctlStdout)
  const brand = sysctlValues.get('machdep.cpu.brand_string') ?? fallbackBrand
  const cpuCores = parsePositiveInt(sysctlValues.get('hw.ncpu')) ?? fallbackCores
  const perfCores = parsePositiveInt(sysctlValues.get('hw.perflevel0.physicalcpu'))
  const effCores = parsePositiveInt(sysctlValues.get('hw.perflevel1.physicalcpu'))
  const gpuCores =
    ioregSettled.status === 'fulfilled'
      ? parseDarwinGpuCoreCount(ioregSettled.value.stdout)
      : null

  return buildHostChipInfo({
    brand,
    cpuCores,
    perfCores,
    effCores,
    gpuCores,
    arch,
    totalMemBytes
  })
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
  const usedText = formatGbNumber(usage.usedBytes)
  const totalText = formatGbNumber(usage.totalBytes)
  return {
    available: true,
    percent: usage.percent,
    valueText: formatUsageRatioGb(usage.usedBytes, usage.totalBytes),
    usedBytes: usage.usedBytes,
    totalBytes: usage.totalBytes,
    usedText,
    totalText,
    unit: 'GB'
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
  prevSample: CpuTimesSample | null,
  sampledAt: number,
  minCpuElapsedMs: number,
  lastValidCpuMetric: MachineMetricBar | null
): {
  readonly metric: MachineMetricBar
  readonly sample: CpuTimesSample | null
  readonly updateBaseline: boolean
  readonly tooShort: boolean
} {
  try {
    const cpus = cpusFn()
    const sample = snapshotCpuTimes(cpus, sampledAt)
    const delta = computeCpuDelta(prevSample, sample, minCpuElapsedMs)
    if (delta.status === 'too-short') {
      return {
        metric: lastValidCpuMetric?.available ? lastValidCpuMetric : UNAVAILABLE_METRIC,
        sample: prevSample,
        updateBaseline: false,
        tooShort: true
      }
    }
    if (delta.status === 'invalid') {
      return {
        metric: UNAVAILABLE_METRIC,
        sample,
        updateBaseline: sample !== null,
        tooShort: false
      }
    }
    return {
      metric: {
        available: true,
        percent: delta.percent,
        valueText: `${Math.round(delta.percent)}%`
      },
      sample,
      updateBaseline: true,
      tooShort: false
    }
  } catch {
    return {
      metric: UNAVAILABLE_METRIC,
      sample: null,
      updateBaseline: false,
      tooShort: false
    }
  }
}

export async function sampleGpuMetric(
  platform: NodeJS.Platform,
  runCmd: NonNullable<LocalVitalsDeps['runCommand']>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<MachineMetricBar> {
  if (platform !== 'darwin' || signal?.aborted) {
    return UNAVAILABLE_METRIC
  }
  try {
    const result = await runCmd('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], {
      timeoutMs,
      signal
    })
    const percent = parseDarwinGpuUtilization(result.stdout)
    if (percent === null) {
      return UNAVAILABLE_METRIC
    }
    return {
      available: true,
      percent,
      valueText: `${Math.round(percent)}%`
    }
  } catch {
    return UNAVAILABLE_METRIC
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
      return UNAVAILABLE_METRIC
    }
  } else if (platform === 'linux') {
    try {
      const content = await readTextFile('/proc/meminfo')
      usage = parseLinuxMeminfo(content)
    } catch {
      return UNAVAILABLE_METRIC
    }
  } else {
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
 * Samples local CPU, GPU, Memory, and Disk vitals concurrently with per-metric fault isolation.
 * GPU unavailability does not add to `failedMetrics`.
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
  const minCpuElapsedMs = options.minCpuElapsedMs ?? DEFAULT_MIN_CPU_ELAPSED_MS

  const useModuleSample = options.prevCpuSample === undefined
  const prevCpuSample = useModuleSample ? modulePrevCpuSample : options.prevCpuSample

  const rawTarget = options.targetPath?.trim()
  const targetPath = rawTarget && rawTarget.length > 0 ? rawTarget : (homedirFn() || '/')

  const sampledAt = nowFn()
  const loadAvg = readLoadAvg(loadavgFn)
  const cpuOutcome = sampleCpuMetric(
    cpusFn,
    prevCpuSample ?? null,
    sampledAt,
    minCpuElapsedMs,
    options.lastValidCpuMetric ?? null
  )
  if (cpuOutcome.updateBaseline && cpuOutcome.sample) {
    if (useModuleSample) {
      modulePrevCpuSample = cpuOutcome.sample
    }
    options.onCpuSample?.(cpuOutcome.sample)
  }

  const [gpuSettled, memorySettled, diskSettled] = await Promise.allSettled([
    sampleGpuMetric(platform, runCmd, timeoutMs, options.signal),
    sampleMemoryMetric(platform, runCmd, readTextFile, totalmemFn, freememFn, timeoutMs, options.signal),
    sampleDiskMetric(targetPath, runCmd, timeoutMs, options.signal)
  ])

  const gpu = gpuSettled.status === 'fulfilled' ? gpuSettled.value : UNAVAILABLE_METRIC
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
    gpu,
    memory,
    disk,
    loadAvg,
    sampledAt,
    cpuSample: cpuOutcome.sample,
    ...(cpuOutcome.tooShort ? { cpuTooShort: true } : {}),
    failedMetrics
  }
}
