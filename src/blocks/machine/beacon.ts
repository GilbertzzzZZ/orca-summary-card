/**
 * Zero-SSH cross-machine host vitals beacon (`SC_HOST1 <json>`).
 * Enforces strict UTF-8 byte ceiling (<= 512 bytes), canonical chip brand allowlist,
 * arch enum allowlist, and interval allowlist ({5000, 60000}) so no hostname, path,
 * username, or arbitrary text can ever leak into plugin logs or cross-machine UI.
 */

import {
  runOrcaJson as defaultRunOrcaJson,
  withEnvironmentArgs,
  type SubprocessPriority
} from '../../core/orca-cli.ts'
import { UNAVAILABLE_METRIC, buildBytesMetricBar, formatBytesGb } from './local-vitals.ts'
import type { HostChipInfo, MachineMetricBar } from './types.ts'

export const HOST_BEACON_PREFIX = 'SC_HOST1 '
export const HOST_BEACON_VERSION = 1
export const HOST_BEACON_MAX_BYTES = 512
export const ALLOWED_BEACON_INTERVALS: ReadonlySet<number> = new Set([5_000, 60_000])

const MAX_RAW_LINE_CHARS = 8_192
const MAX_CORES = 4_096
const MAX_FUTURE_SKEW_MS = 60_000
const MIN_FRESHNESS_WINDOW_MS = 25_000
const DEFAULT_FOUND_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_EMPTY_CACHE_TTL_MS = 60_000
const DEFAULT_DISCOVERY_TIMEOUT_MS = 1_200
const DEFAULT_LOG_READ_TIMEOUT_MS = 1_500
const DEFAULT_MAX_COPIES_TO_INSPECT = 2

export type BeaconArch = 'arm64' | 'x64' | 'ia32' | 'arm' | 'other'
export type BeaconIntervalMs = 5_000 | 60_000

export interface HostBeaconPayload {
  readonly v: 1
  readonly ts: number
  readonly iv: BeaconIntervalMs
  b?: string
  readonly a?: BeaconArch
  readonly cc?: number
  readonly pc?: number
  readonly ec?: number
  readonly gc?: number
  readonly cpu?: number
  readonly gpu?: number
  readonly mem?: readonly [number, number, number]
  readonly disk?: readonly [number, number, number]
  readonly load?: readonly [number, number, number]
}

export interface EncodeHostBeaconInput {
  readonly ts: number
  readonly iv: number
  readonly chip?: HostChipInfo | null
  readonly cpu?: MachineMetricBar | null
  readonly gpu?: MachineMetricBar | null
  readonly memory?: MachineMetricBar | null
  readonly disk?: MachineMetricBar | null
  readonly loadAvg?: readonly number[] | null
}

export interface ParsedHostBeacon {
  readonly payload: HostBeaconPayload
  readonly ts: number
  readonly iv: BeaconIntervalMs
  readonly chip: HostChipInfo | null
  readonly cpu: MachineMetricBar
  readonly gpu: MachineMetricBar
  readonly memory: MachineMetricBar
  readonly disk: MachineMetricBar
  readonly loadAvg: readonly [number, number, number] | null
}

const GENERIC_BRAND_LITERALS: ReadonlySet<string> = new Set([
  'Apple Silicon',
  'ARM64',
  'x86_64'
])

const APPLE_SILICON_RE = /^Apple M[1-9]\d?(?: (?:Pro|Max|Ultra))?$/
const CPU_CLOCK_SUFFIX_RE = /\s+(?:CPU\s+)?@\s+\d+(?:\.\d+)?\s*[GM]Hz\b/gi
const FORBIDDEN_BRAND_TOKENS_RE = /[\\/@]|:\s*\/\/|\.\.|\.local\b|[\u0000-\u001f\u007f]/i

function clampPercent(value: number): number {
  if (value <= 0) {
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

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100
}

function isValidCoreCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_CORES
}

function isValidPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

function isValidBeaconInterval(value: unknown): value is BeaconIntervalMs {
  return typeof value === 'number' && ALLOWED_BEACON_INTERVALS.has(value)
}

/**
 * Normalizes and validates raw CPU brand strings against a strict canonical hardware
 * family/model allowlist. Any unrecognized string is omitted (`undefined`).
 */
export function sanitizeBeaconBrand(brand: string | null | undefined): string | undefined {
  if (typeof brand !== 'string') {
    return undefined
  }
  const normalized = brand.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0 || normalized.length > 128) {
    return undefined
  }
  // Strip standard hardware clock suffix (e.g. "CPU @ 2.40GHz") before checking forbidden "@" tokens
  // so real Intel Core / Xeon brand strings pass while emails and arbitrary "@" tokens stay rejected.
  const withoutClock = normalized.replace(CPU_CLOCK_SUFFIX_RE, '').replace(/\s+/g, ' ').trim()
  if (withoutClock.length === 0 || FORBIDDEN_BRAND_TOKENS_RE.test(withoutClock)) {
    return undefined
  }
  if (GENERIC_BRAND_LITERALS.has(withoutClock)) {
    return withoutClock
  }
  if (APPLE_SILICON_RE.test(withoutClock)) {
    return withoutClock
  }

  const stripped = withoutClock.replace(/\(R\)|\(TM\)|®|™/gi, '').replace(/\s+/g, ' ').trim()

  const intelUltra = /\bIntel\s+Core\s+Ultra\s+([579])\b/i.exec(stripped)
  if (intelUltra) {
    return `Intel Core Ultra ${intelUltra[1]}`
  }
  const intelCore = /\bIntel\s+Core\s+(i[3579])\b/i.exec(stripped)
  if (intelCore) {
    return `Intel Core ${intelCore[1]!.toLowerCase()}`
  }
  if (/\bIntel\s+Xeon\b/i.test(stripped)) {
    return 'Intel Xeon'
  }

  if (/\bAMD\s+(?:Ryzen\s+)?Threadripper\b/i.test(stripped)) {
    return 'AMD Threadripper'
  }
  const amdRyzen = /\bAMD\s+Ryzen\s+([3579])\b/i.exec(stripped)
  if (amdRyzen) {
    return `AMD Ryzen ${amdRyzen[1]}`
  }
  if (/\bAMD\s+EPYC\b/i.test(stripped)) {
    return 'AMD EPYC'
  }

  return undefined
}

export function sanitizeBeaconArch(arch: string | null | undefined): BeaconArch {
  if (arch === 'arm64' || arch === 'x64' || arch === 'ia32' || arch === 'arm') {
    return arch
  }
  return 'other'
}

function buildReconstructedChipInfo(params: {
  readonly brand: string | null
  readonly arch: BeaconArch | null
  readonly cpuCores: number | null
  readonly perfCores: number | null
  readonly effCores: number | null
  readonly gpuCores: number | null
  readonly memTotalBytes: number | null
}): HostChipInfo | null {
  const { brand, arch, cpuCores, perfCores, effCores, gpuCores, memTotalBytes } = params
  if (
    brand === null &&
    cpuCores === null &&
    perfCores === null &&
    effCores === null &&
    gpuCores === null &&
    arch === null
  ) {
    return null
  }

  const hasPerfBreakdown = perfCores !== null && effCores !== null && perfCores + effCores > 0
  let cpuPart: string | null = null
  if (cpuCores !== null && hasPerfBreakdown) {
    cpuPart = `${cpuCores}C (${perfCores}P+${effCores}E)`
  } else if (cpuCores !== null) {
    cpuPart = `${cpuCores}C`
  } else if (hasPerfBreakdown) {
    cpuPart = `${perfCores! + effCores!}C (${perfCores}P+${effCores}E)`
  }

  const gpuPart = gpuCores !== null ? `${gpuCores}G` : null
  const coreGpuPart =
    [cpuPart, gpuPart].filter((part): part is string => part !== null).join(' / ') || null

  const summaryParts = [brand, coreGpuPart].filter((part): part is string => part !== null)
  const effectiveArch = arch ?? 'other'
  const summary = summaryParts.length > 0 ? summaryParts.join(' · ') : effectiveArch

  const memPart =
    memTotalBytes !== null && Number.isFinite(memTotalBytes) && memTotalBytes > 0
      ? formatBytesGb(memTotalBytes)
      : null
  const detail = [brand, coreGpuPart, arch, memPart]
    .filter((part): part is string => part !== null)
    .join(' · ')

  return {
    brand,
    summary,
    detail: detail || summary,
    cpuCores,
    perfCores,
    effCores,
    gpuCores,
    arch: effectiveArch
  }
}

function encodeBytesTuple(
  metric: MachineMetricBar | null | undefined
): [number, number, number] | undefined {
  if (!metric || !metric.available) {
    return undefined
  }
  const used = metric.usedBytes
  const total = metric.totalBytes
  const pct = metric.percent
  if (
    typeof used !== 'number' ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof total !== 'number' ||
    !Number.isFinite(total) ||
    total <= 0 ||
    typeof pct !== 'number' ||
    !Number.isFinite(pct)
  ) {
    return undefined
  }
  const safeUsed = Math.round(Math.min(used, total))
  const safeTotal = Math.round(total)
  return [safeUsed, safeTotal, roundOneDecimal(clampPercent(pct))]
}

function parseBytesTuple(raw: unknown): readonly [number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 3) {
    return null
  }
  const [used, total, pct] = raw
  if (
    typeof used !== 'number' ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof total !== 'number' ||
    !Number.isFinite(total) ||
    total <= 0 ||
    used > total * 1.05 ||
    !isValidPercent(pct)
  ) {
    return null
  }
  return [Math.min(used, total), total, roundOneDecimal(pct)]
}

function parseLoadTuple(raw: unknown): readonly [number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 3) {
    return null
  }
  const [l1, l5, l15] = raw
  if (
    typeof l1 !== 'number' ||
    !Number.isFinite(l1) ||
    l1 < 0 ||
    typeof l5 !== 'number' ||
    !Number.isFinite(l5) ||
    l5 < 0 ||
    typeof l15 !== 'number' ||
    !Number.isFinite(l15) ||
    l15 < 0
  ) {
    return null
  }
  return [roundTwoDecimals(l1), roundTwoDecimals(l5), roundTwoDecimals(l15)]
}

export function encodeHostBeacon(input: EncodeHostBeaconInput): string | null {
  if (!Number.isFinite(input.ts) || input.ts <= 0) {
    return null
  }

  const iv: BeaconIntervalMs = input.iv === 60_000 ? 60_000 : 5_000
  const brand = sanitizeBeaconBrand(input.chip?.brand)
  const arch = input.chip?.arch ? sanitizeBeaconArch(input.chip.arch) : undefined
  const mem = encodeBytesTuple(input.memory)
  const disk = encodeBytesTuple(input.disk)

  let load: [number, number, number] | undefined
  if (
    input.loadAvg &&
    input.loadAvg.length >= 3 &&
    typeof input.loadAvg[0] === 'number' &&
    Number.isFinite(input.loadAvg[0]) &&
    input.loadAvg[0] >= 0 &&
    typeof input.loadAvg[1] === 'number' &&
    Number.isFinite(input.loadAvg[1]) &&
    input.loadAvg[1] >= 0 &&
    typeof input.loadAvg[2] === 'number' &&
    Number.isFinite(input.loadAvg[2]) &&
    input.loadAvg[2] >= 0
  ) {
    load = [
      roundTwoDecimals(input.loadAvg[0]),
      roundTwoDecimals(input.loadAvg[1]),
      roundTwoDecimals(input.loadAvg[2])
    ]
  }

  const payload: HostBeaconPayload = {
    v: HOST_BEACON_VERSION,
    ts: Math.round(input.ts),
    iv,
    ...(brand !== undefined ? { b: brand } : {}),
    ...(arch !== undefined ? { a: arch } : {}),
    ...(isValidCoreCount(input.chip?.cpuCores) ? { cc: input.chip.cpuCores } : {}),
    ...(isValidCoreCount(input.chip?.perfCores) ? { pc: input.chip.perfCores } : {}),
    ...(isValidCoreCount(input.chip?.effCores) ? { ec: input.chip.effCores } : {}),
    ...(isValidCoreCount(input.chip?.gpuCores) ? { gc: input.chip.gpuCores } : {}),
    ...(input.cpu?.available && isValidPercent(input.cpu.percent)
      ? { cpu: roundOneDecimal(clampPercent(input.cpu.percent)) }
      : {}),
    ...(input.gpu?.available && isValidPercent(input.gpu.percent)
      ? { gpu: roundOneDecimal(clampPercent(input.gpu.percent)) }
      : {}),
    ...(mem !== undefined ? { mem } : {}),
    ...(disk !== undefined ? { disk } : {}),
    ...(load !== undefined ? { load } : {})
  }

  let line = `${HOST_BEACON_PREFIX}${JSON.stringify(payload)}`
  if (Buffer.byteLength(line, 'utf8') > HOST_BEACON_MAX_BYTES) {
    delete payload.b
    line = `${HOST_BEACON_PREFIX}${JSON.stringify(payload)}`
  }
  if (Buffer.byteLength(line, 'utf8') > HOST_BEACON_MAX_BYTES) {
    return null
  }
  return line
}

export function parseHostBeaconLine(line: string): ParsedHostBeacon | null {
  if (typeof line !== 'string') {
    return null
  }
  const trimmed = line.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_RAW_LINE_CHARS) {
    return null
  }

  let jsonPart: string | null = null
  if (trimmed.startsWith(HOST_BEACON_PREFIX)) {
    jsonPart = trimmed.slice(HOST_BEACON_PREFIX.length)
  } else {
    const markerIndex = trimmed.indexOf(`${HOST_BEACON_PREFIX}{`)
    if (markerIndex >= 0) {
      jsonPart = trimmed.slice(markerIndex + HOST_BEACON_PREFIX.length)
    }
  }
  if (jsonPart === null) {
    return null
  }

  if (Buffer.byteLength(`${HOST_BEACON_PREFIX}${jsonPart}`, 'utf8') > HOST_BEACON_MAX_BYTES) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonPart)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const rec = parsed as Record<string, unknown>

  if (rec.v !== HOST_BEACON_VERSION) {
    return null
  }
  if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts) || rec.ts <= 0) {
    return null
  }
  if (!isValidBeaconInterval(rec.iv)) {
    return null
  }

  if (rec.cpu !== undefined && !isValidPercent(rec.cpu)) {
    return null
  }
  if (rec.gpu !== undefined && !isValidPercent(rec.gpu)) {
    return null
  }

  let memTuple: readonly [number, number, number] | null = null
  if (rec.mem !== undefined) {
    memTuple = parseBytesTuple(rec.mem)
    if (memTuple === null) {
      return null
    }
  }

  let diskTuple: readonly [number, number, number] | null = null
  if (rec.disk !== undefined) {
    diskTuple = parseBytesTuple(rec.disk)
    if (diskTuple === null) {
      return null
    }
  }

  let loadTuple: readonly [number, number, number] | null = null
  if (rec.load !== undefined) {
    loadTuple = parseLoadTuple(rec.load)
    if (loadTuple === null) {
      return null
    }
  }

  if (rec.cc !== undefined && !isValidCoreCount(rec.cc)) {
    return null
  }
  if (rec.pc !== undefined && !isValidCoreCount(rec.pc)) {
    return null
  }
  if (rec.ec !== undefined && !isValidCoreCount(rec.ec)) {
    return null
  }
  if (rec.gc !== undefined && !isValidCoreCount(rec.gc)) {
    return null
  }

  const brand = typeof rec.b === 'string' ? (sanitizeBeaconBrand(rec.b) ?? null) : null
  const arch = typeof rec.a === 'string' ? sanitizeBeaconArch(rec.a) : null
  const cpuCores = typeof rec.cc === 'number' ? rec.cc : null
  const perfCores = typeof rec.pc === 'number' ? rec.pc : null
  const effCores = typeof rec.ec === 'number' ? rec.ec : null
  const gpuCores = typeof rec.gc === 'number' ? rec.gc : null
  const ts = Math.round(rec.ts)
  const iv = rec.iv

  const cpuPct = typeof rec.cpu === 'number' ? roundOneDecimal(rec.cpu) : null
  const gpuPct = typeof rec.gpu === 'number' ? roundOneDecimal(rec.gpu) : null

  const cpuMetric: MachineMetricBar =
    cpuPct !== null
      ? { available: true, percent: cpuPct, valueText: `${Math.round(cpuPct)}%` }
      : UNAVAILABLE_METRIC
  const gpuMetric: MachineMetricBar =
    gpuPct !== null
      ? { available: true, percent: gpuPct, valueText: `${Math.round(gpuPct)}%` }
      : UNAVAILABLE_METRIC
  const memoryMetric =
    memTuple !== null ? buildBytesMetricBar(memTuple[0], memTuple[1], memTuple[2]) : UNAVAILABLE_METRIC
  const diskMetric =
    diskTuple !== null
      ? buildBytesMetricBar(diskTuple[0], diskTuple[1], diskTuple[2])
      : UNAVAILABLE_METRIC

  const payload: HostBeaconPayload = {
    v: HOST_BEACON_VERSION,
    ts,
    iv,
    ...(brand !== null ? { b: brand } : {}),
    ...(arch !== null ? { a: arch } : {}),
    ...(cpuCores !== null ? { cc: cpuCores } : {}),
    ...(perfCores !== null ? { pc: perfCores } : {}),
    ...(effCores !== null ? { ec: effCores } : {}),
    ...(gpuCores !== null ? { gc: gpuCores } : {}),
    ...(cpuPct !== null ? { cpu: cpuPct } : {}),
    ...(gpuPct !== null ? { gpu: gpuPct } : {}),
    ...(memTuple !== null ? { mem: memTuple } : {}),
    ...(diskTuple !== null ? { disk: diskTuple } : {}),
    ...(loadTuple !== null ? { load: loadTuple } : {})
  }

  return {
    payload,
    ts,
    iv,
    chip: buildReconstructedChipInfo({
      brand,
      arch,
      cpuCores,
      perfCores,
      effCores,
      gpuCores,
      memTotalBytes: memTuple ? memTuple[1] : null
    }),
    cpu: cpuMetric,
    gpu: gpuMetric,
    memory: memoryMetric,
    disk: diskMetric,
    loadAvg: loadTuple
  }
}

export function isHostBeaconFresh(
  beacon: Pick<ParsedHostBeacon, 'ts' | 'iv'>,
  nowMs: number = Date.now()
): boolean {
  if (
    !Number.isFinite(beacon.ts) ||
    !Number.isFinite(beacon.iv) ||
    !Number.isFinite(nowMs) ||
    !ALLOWED_BEACON_INTERVALS.has(beacon.iv)
  ) {
    return false
  }
  const ageMs = nowMs - beacon.ts
  const futureSkewMs = beacon.ts - nowMs
  return ageMs <= Math.max(MIN_FRESHNESS_WINDOW_MS, beacon.iv * 3) && futureSkewMs <= MAX_FUTURE_SKEW_MS
}

interface PluginListResponse {
  readonly ok?: unknown
  readonly result?: {
    readonly plugins?: ReadonlyArray<{
      readonly pluginKey?: unknown
      readonly status?: unknown
    }>
  }
}

interface PluginLogsResponse {
  readonly ok?: unknown
  readonly result?: {
    readonly pluginKey?: unknown
    readonly lines?: ReadonlyArray<string | { readonly ts?: unknown; readonly level?: unknown; readonly line?: unknown }>
  }
}

interface DiscoveredPluginsCacheEntry {
  readonly runningKeys: readonly string[]
  readonly idleKeys: readonly string[]
  readonly expiresAt: number
}

export interface RemoteHostBeaconReaderOptions {
  readonly runOrcaJson?: <T>(
    args: readonly string[],
    opts?: {
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
      readonly priority?: SubprocessPriority
    }
  ) => Promise<T>
  readonly now?: () => number
  readonly foundCacheTtlMs?: number
  readonly emptyCacheTtlMs?: number
  readonly maxDiscoveryTimeoutMs?: number
  readonly maxLogReadTimeoutMs?: number
  readonly maxCopiesToInspect?: number
}

export interface RemoteBeaconReadResult {
  readonly latest: ParsedHostBeacon | null
  readonly samples: readonly ParsedHostBeacon[]
  readonly pluginKey: string | null
  readonly exhausted: boolean
}

export class RemoteHostBeaconReader {
  private readonly runOrcaJsonFn: NonNullable<RemoteHostBeaconReaderOptions['runOrcaJson']>
  private readonly nowFn: () => number
  private readonly foundCacheTtlMs: number
  private readonly emptyCacheTtlMs: number
  private readonly maxDiscoveryTimeoutMs: number
  private readonly maxLogReadTimeoutMs: number
  private readonly maxCopiesToInspect: number
  private readonly discoveryCache = new Map<string, DiscoveredPluginsCacheEntry>()

  constructor(options: RemoteHostBeaconReaderOptions = {}) {
    this.runOrcaJsonFn = options.runOrcaJson ?? defaultRunOrcaJson
    this.nowFn = options.now ?? Date.now
    this.foundCacheTtlMs = options.foundCacheTtlMs ?? DEFAULT_FOUND_CACHE_TTL_MS
    this.emptyCacheTtlMs = options.emptyCacheTtlMs ?? DEFAULT_EMPTY_CACHE_TTL_MS
    this.maxDiscoveryTimeoutMs = options.maxDiscoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS
    this.maxLogReadTimeoutMs = options.maxLogReadTimeoutMs ?? DEFAULT_LOG_READ_TIMEOUT_MS
    this.maxCopiesToInspect = options.maxCopiesToInspect ?? DEFAULT_MAX_COPIES_TO_INSPECT
  }

  clear(): void {
    this.discoveryCache.clear()
  }

  async read(
    envId: string,
    opts: {
      readonly signal?: AbortSignal
      readonly deadlineAt?: number
      readonly shouldContinue?: () => boolean
    } = {}
  ): Promise<RemoteBeaconReadResult> {
    const trimmedEnv = envId.trim()
    const canContinue = (): boolean => !opts.signal?.aborted && opts.shouldContinue?.() !== false
    if (!trimmedEnv || !canContinue()) {
      return { latest: null, samples: [], pluginKey: null, exhausted: false }
    }

    const wallNow = () => Date.now()
    const remainingBudgetMs = (): number =>
      opts.deadlineAt !== undefined ? Math.max(0, opts.deadlineAt - wallNow()) : Number.POSITIVE_INFINITY

    const discovered = await this.discoverPluginKeys(
      trimmedEnv,
      opts.signal,
      remainingBudgetMs
    )
    if (!canContinue()) {
      return { latest: null, samples: [], pluginKey: null, exhausted: false }
    }
    if (!discovered) {
      return { latest: null, samples: [], pluginKey: null, exhausted: remainingBudgetMs() <= 0 }
    }

    const nowMs = this.nowFn()
    let winningBeacon: ParsedHostBeacon | null = null
    let winningSamples: readonly ParsedHostBeacon[] = []
    let winningKey: string | null = null

    const inspectCandidates = async (keys: readonly string[]): Promise<void> => {
      const limit = Math.min(this.maxCopiesToInspect, keys.length)
      for (let i = 0; i < limit; i += 1) {
        if (!canContinue()) {
          return
        }
        const remaining = remainingBudgetMs()
        if (remaining <= 0) {
          return
        }
        const pluginKey = keys[i]!
        const samples = await this.readPluginLogs(
          trimmedEnv,
          pluginKey,
          Math.min(this.maxLogReadTimeoutMs, remaining),
          opts.signal
        )
        const newest = samples.length > 0 ? samples[samples.length - 1]! : null
        if (
          newest &&
          isHostBeaconFresh(newest, nowMs) &&
          (!winningBeacon || newest.ts > winningBeacon.ts)
        ) {
          winningBeacon = newest
          winningSamples = samples
          winningKey = pluginKey
        }
      }
    }

    await inspectCandidates(discovered.runningKeys)
    if (!winningBeacon && discovered.idleKeys.length > 0 && canContinue() && remainingBudgetMs() > 0) {
      await inspectCandidates(discovered.idleKeys)
    }

    return {
      latest: winningBeacon,
      samples: winningSamples,
      pluginKey: winningKey,
      exhausted: remainingBudgetMs() <= 0
    }
  }

  private async discoverPluginKeys(
    envId: string,
    signal: AbortSignal | undefined,
    remainingBudgetMs: () => number
  ): Promise<{ readonly runningKeys: readonly string[]; readonly idleKeys: readonly string[] } | null> {
    const nowMs = this.nowFn()
    const cached = this.discoveryCache.get(envId)
    if (cached && nowMs < cached.expiresAt) {
      return { runningKeys: cached.runningKeys, idleKeys: cached.idleKeys }
    }

    const remaining = remainingBudgetMs()
    if (remaining <= 0) {
      return null
    }

    try {
      const resp = await this.runOrcaJsonFn<PluginListResponse>(
        withEnvironmentArgs(['plugin', 'list', '--json'], envId),
        {
          timeoutMs: Math.min(this.maxDiscoveryTimeoutMs, remaining),
          signal,
          priority: 'high'
        }
      )
      if (resp?.ok === false) {
        return null
      }
      const plugins = Array.isArray(resp?.result?.plugins) ? resp.result.plugins : []
      const runningKeys: string[] = []
      const idleKeys: string[] = []
      for (const entry of plugins) {
        const key = typeof entry?.pluginKey === 'string' ? entry.pluginKey.trim() : ''
        if (!key.endsWith('.summary-card')) {
          continue
        }
        if (entry?.status === 'running') {
          runningKeys.push(key)
        } else {
          idleKeys.push(key)
        }
      }
      const foundAny = runningKeys.length > 0 || idleKeys.length > 0
      this.discoveryCache.set(envId, {
        runningKeys,
        idleKeys,
        expiresAt: nowMs + (foundAny ? this.foundCacheTtlMs : this.emptyCacheTtlMs)
      })
      return { runningKeys, idleKeys }
    } catch {
      return null
    }
  }

  private async readPluginLogs(
    envId: string,
    pluginKey: string,
    timeoutMs: number,
    signal: AbortSignal | undefined
  ): Promise<ParsedHostBeacon[]> {
    try {
      const resp = await this.runOrcaJsonFn<PluginLogsResponse>(
        withEnvironmentArgs(['plugin', 'logs', pluginKey, '--json'], envId),
        {
          timeoutMs,
          signal,
          priority: 'high'
        }
      )
      if (resp?.ok === false) {
        return []
      }
      const lines = Array.isArray(resp?.result?.lines) ? resp.result.lines : []
      const byTs = new Map<number, ParsedHostBeacon>()
      for (const entry of lines) {
        const rawLine =
          typeof entry === 'string'
            ? entry
            : entry && typeof entry === 'object' && typeof entry.line === 'string'
              ? entry.line
              : null
        if (!rawLine) {
          continue
        }
        const parsed = parseHostBeaconLine(rawLine)
        if (!parsed) {
          continue
        }
        byTs.set(parsed.ts, parsed)
      }
      return Array.from(byTs.values()).sort((a, b) => a.ts - b.ts)
    } catch {
      return []
    }
  }
}
