import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type os from 'node:os'
import { describe, it } from 'node:test'
import {
  MAX_BLOCK_SNAPSHOT_BYTES,
  MAX_BLOCK_SNAPSHOT_DEPTH,
  MAX_BLOCK_SNAPSHOT_OBJECTS,
  buildScopeKey,
  type ActiveScope,
  type BlockSnapshot,
  type BlockViewHelpers
} from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import { measureHostPayloadCost } from '../../src/core/ipc.ts'
import {
  CPU_BASELINE_MAX_AGE_MS,
  MACHINE_CLOSED_POLL_INTERVAL_MS,
  MACHINE_COLLECTOR_TIMEOUT_MS,
  MACHINE_IDLE_POLL_INTERVAL_MS,
  MACHINE_POLL_INTERVAL_MS,
  RemoteHostHistoryRegistry,
  createMachineCollector
} from '../../src/blocks/machine/collector.ts'
import { encodeHostBeacon, parseHostBeaconLine } from '../../src/blocks/machine/beacon.ts'
import { HostHistoryStore } from '../../src/blocks/machine/history-store.ts'
import {
  UNAVAILABLE_METRIC,
  computeCpuDelta,
  computeCpuPercent,
  formatBytesGb,
  parseDarwinGpuCoreCount,
  parseDarwinGpuUtilization,
  parseDarwinVmStat,
  parseDfOutput,
  parseLinuxMeminfo,
  readStaticHostChipInfo,
  sampleGpuMetric,
  sampleLocalVitals,
  snapshotCpuTimes
} from '../../src/blocks/machine/local-vitals.ts'
import {
  HOST_TREND_RANGES,
  type HostChipInfo,
  type HostHistoryQueryResult,
  type HostTrendRange,
  type MachineBlockData
} from '../../src/blocks/machine/types.ts'
import {
  HOST_TREND_RANGE_STORAGE_KEY,
  createMachineView,
  getMachineMetricTone
} from '../../src/blocks/machine/view.ts'
import type { HostHistoryIpcResponse } from '../../src/core/ipc.ts'

class FakeElement {
  readonly tagName: string
  className = ''
  hidden = false
  value = ''
  style: Record<string, string> = {}
  children: FakeElement[] = []
  parentNode: FakeElement | null = null
  private _textContent = ''
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<(ev?: unknown) => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent
    }
    return this._textContent + this.children.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.children = []
    this._textContent = String(value)
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
    if (name === 'hidden') {
      this.hidden = true
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
    if (name === 'hidden') {
      this.hidden = false
    }
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) {
      child.parentNode.removeChild(child)
    }
    child.parentNode = this
    this.children.push(child)
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child)
    if (idx !== -1) {
      this.children.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  addEventListener(event: string, listener: (ev?: unknown) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  click(): void {
    const list = this.listeners.get('click') ?? []
    for (const fn of list) {
      fn()
    }
  }

  change(nextValue: string): void {
    this.value = nextValue
    const list = this.listeners.get('change') ?? []
    for (const fn of list) {
      fn({ target: this })
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      if (predicate(node)) {
        out.push(node)
      }
      for (const child of node.children) {
        walk(child)
      }
    }
    walk(this)
    return out
  }

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | null {
    return this.findAll(predicate)[0] ?? null
  }
}

function createFakeDocument(): { doc: Document; createRoot: () => FakeElement } {
  const doc = {
    createElement(tag: string): FakeElement {
      return new FakeElement(tag)
    },
    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag)
    }
  } as unknown as Document
  return {
    doc,
    createRoot: () => new FakeElement('div')
  }
}

function makeScope(overrides: Partial<ActiveScope> = {}): ActiveScope {
  const hostId = overrides.hostId ?? 'local'
  const workspaceId = overrides.workspaceId === undefined ? 'local::/workspace/demo' : overrides.workspaceId
  const sessionId = overrides.sessionId ?? null
  return {
    runtimeId: 'rt-test',
    workspaceId,
    workspaceName: 'demo',
    workspacePath: '/workspace/demo',
    branch: 'main',
    hostId,
    hostLabel: 'local',
    isRemote: false,
    hostConfirmedLocal: true,
    sessionId,
    sessionTitle: null,
    agent: null,
    scopeKey: buildScopeKey({ hostId, workspaceId, sessionId }),
    generation: 1,
    ...overrides
  }
}

function makeHelpers(overrides: Partial<BlockViewHelpers> = {}): BlockViewHelpers {
  return {
    openExternal: async () => ({ opened: true }),
    requestRefresh: async () => {},
    getStorage: async () => null,
    setStorage: async () => {},
    ...overrides
  }
}

function makeSnapshot(
  data: MachineBlockData | null,
  overrides: Partial<BlockSnapshot<MachineBlockData>> = {}
): BlockSnapshot<MachineBlockData> {
  return {
    blockId: 'machine',
    status: 'ready',
    scopeKey: 'local::/workspace/demo::workspace',
    generation: 1,
    version: 1,
    updatedAt: Date.UTC(2026, 11, 28, 12, 0, 0),
    data,
    ...overrides
  }
}

function makeCpuInfo(user: number, sys: number, idle: number): os.CpuInfo {
  return {
    model: 'Synthetic CPU',
    speed: 3200,
    times: { user, nice: 0, sys, idle, irq: 0 }
  }
}

describe('Block 6: Machine parsers & helpers', () => {
  it('parses macOS vm_stat with 4096 and 16384 page sizes and clamps to total memory', () => {
    const gib = 1024 ** 3
    const vmStat4k = [
      'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
      'Pages free:                               100000.',
      'Pages active:                            1500000.',
      'Pages wired down:                         500000.',
      'Pages occupied by compressor:            1000000.'
    ].join('\n')

    const parsed4k = parseDarwinVmStat(vmStat4k, 16 * gib)
    assert.ok(parsed4k)
    assert.equal(parsed4k.usedBytes, 3_000_000 * 4_096)
    assert.equal(parsed4k.totalBytes, 16 * gib)
    assert.equal(parsed4k.percent, 71.5)

    const vmStat16k = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                40000.',
      'Pages active:                             300000.',
      'Pages wired down:                         150000.',
      'Pages occupied by compressor:             200000.'
    ].join('\n')

    const parsed16k = parseDarwinVmStat(vmStat16k, 16 * gib)
    assert.ok(parsed16k)
    assert.equal(parsed16k.usedBytes, 650_000 * 16_384)
    assert.equal(parsed16k.totalBytes, 16 * gib)
    assert.equal(parsed16k.percent, 62)

    // Overflowing page sum must clamp to totalMemBytes / 100%
    const clamped = parseDarwinVmStat(vmStat16k, 8 * gib)
    assert.ok(clamped)
    assert.equal(clamped.usedBytes, 8 * gib)
    assert.equal(clamped.percent, 100)

    assert.equal(parseDarwinVmStat('invalid output', 16 * gib), null)
  })

  it('parses Linux /proc/meminfo using MemTotal minus MemAvailable', () => {
    const meminfo = [
      'MemTotal:       16384000 kB',
      'MemFree:         2048000 kB',
      'MemAvailable:    4096000 kB',
      'Buffers:          512000 kB'
    ].join('\n')

    const parsed = parseLinuxMeminfo(meminfo)
    assert.ok(parsed)
    assert.equal(parsed.totalBytes, 16_384_000 * 1024)
    assert.equal(parsed.usedBytes, (16_384_000 - 4_096_000) * 1024)
    assert.equal(parsed.percent, 75)

    assert.equal(parseLinuxMeminfo('MemTotal: 16384000 kB\nMemFree: 100 kB'), null)
  })

  it('parses macOS and Linux df -k outputs including mount paths with spaces and wrapped lines', () => {
    const macDf = [
      'Filesystem     1024-blocks      Used Available Capacity iused     ifree %iused  Mounted on',
      '/dev/disk3s1s1   239362496  13438208  95174712    13%  486811 951747120    0%   /Volumes/My Drive/Work'
    ].join('\n')

    const parsedMac = parseDfOutput(macDf)
    assert.ok(parsedMac)
    assert.equal(parsedMac.usedBytes, 13_438_208 * 1024)
    assert.equal(parsedMac.totalBytes, (13_438_208 + 95_174_712) * 1024)
    assert.equal(parsedMac.percent, 12.4)

    const linuxWrappedDf = [
      'Filesystem                    1K-blocks     Used Available Use% Mounted on',
      '/dev/mapper/vg0-workspace_vol',
      '                              100000000 85000000  15000000  85% /mnt/work space'
    ].join('\n')

    const parsedLinux = parseDfOutput(linuxWrappedDf)
    assert.ok(parsedLinux)
    assert.equal(parsedLinux.usedBytes, 85_000_000 * 1024)
    assert.equal(parsedLinux.totalBytes, 100_000_000 * 1024)
    assert.equal(parsedLinux.percent, 85)

    assert.equal(parseDfOutput('header only'), null)
  })

  it('computes CPU percent strictly from valid snapshot deltas (no boot-lifetime average) and formats GB values', () => {
    assert.equal(computeCpuPercent(null, { idle: 800, total: 1000 }), null)
    assert.equal(computeCpuPercent({ idle: 800, total: 1000 }, { idle: 920, total: 1400 }), 70)
    assert.equal(computeCpuPercent({ idle: 1000, total: 1000 }, { idle: 1000, total: 1000 }), null)
    assert.equal(computeCpuPercent({ idle: 100, total: 200 }, { idle: 50, total: 200 }), null)

    const gib = 1024 ** 3
    assert.equal(formatBytesGb(11.8 * gib), '11.8 GB')
    assert.equal(formatBytesGb(16 * gib), '16 GB')
    assert.equal(formatBytesGb(420.4 * gib), '420 GB')
  })

  it('rejects CPU micro-windows (< 1000 ms or < 100 ticks) and preserves previous baseline', async () => {
    const prev = snapshotCpuTimes([makeCpuInfo(200, 100, 700)], 10_000)
    assert.ok(prev)
    assert.equal(prev.sampledAt, 10_000)

    // 20 ms micro-window with 0 idle ticks would spike to 100% without protection.
    const spikeCurr = snapshotCpuTimes([makeCpuInfo(250, 150, 700)], 10_020)
    assert.ok(spikeCurr)
    assert.deepEqual(computeCpuDelta(prev, spikeCurr, 1_000), { status: 'too-short' })
    assert.equal(computeCpuPercent(prev, spikeCurr, 1_000), null)

    // Even with >= 1000 ms elapsed, tiny tick deltas (< 100) are rejected as too-short.
    const tinyTickCurr = snapshotCpuTimes([makeCpuInfo(220, 110, 710)], 12_000)
    assert.deepEqual(computeCpuDelta(prev, tinyTickCurr, 1_000), { status: 'too-short' })

    // Explicit minElapsedMs: 0 bypasses micro-window guard.
    assert.deepEqual(computeCpuDelta(prev, spikeCurr, 0), { status: 'ok', percent: 100 })

    // sampleLocalVitals preserves lastValidCpuMetric and refuses to overwrite baseline.
    let updatedBaseline: unknown = null
    const lastValid = { available: true, percent: 14, valueText: '14%' }
    const sample = await sampleLocalVitals({
      prevCpuSample: prev,
      lastValidCpuMetric: lastValid,
      minCpuElapsedMs: 1_000,
      onCpuSample: (next) => {
        updatedBaseline = next
      },
      deps: {
        platform: 'linux',
        now: () => 10_025,
        cpus: () => [makeCpuInfo(290, 190, 700)],
        totalmem: () => 16 * 1024 ** 3,
        readTextFile: async () => 'MemTotal: 16384000 kB\nMemAvailable: 8192000 kB\n',
        runCommand: async () => ({
          stdout: 'Filesystem 1024-blocks Used Available Use% Mounted on\n/dev/d 1000 400 600 40% /'
        })
      }
    })
    assert.equal(sample.cpuTooShort, true)
    assert.deepEqual(sample.cpu, lastValid)
    assert.deepEqual(sample.cpuSample, prev)
    assert.equal(updatedBaseline, null)
    // Spaced slash formatting and structured fields populated on Memory and Disk.
    assert.equal(sample.memory.unit, 'GB')
    assert.equal(sample.memory.usedText, '7.8')
    assert.equal(sample.memory.totalText, '15.6')
    assert.equal(sample.memory.valueText, '7.8 / 15.6 GB')
    assert.equal(sample.disk.unit, 'GB')
    assert.equal(sample.disk.valueText, `${sample.disk.usedText} / ${sample.disk.totalText} GB`)
  })

  it('parses macOS GPU utilization and core counts from IOAccelerator output and handles non-darwin fallback', async () => {
    const sampleIoreg = [
      '+-o AGXAcceleratorG16G  <class IOAccelerator>',
      '  {',
      '    "Device Utilization %" = 99',
      '    "PerformanceStatistics" = {"In use system memory (driver)"=0,"Tiler Utilization %"=16,"Renderer Utilization %"=15,"Device Utilization %"=16,"SplitSceneCount"=0}',
      '    "gpu-core-count" = 10',
      '  }'
    ].join('\n')

    assert.equal(parseDarwinGpuUtilization(sampleIoreg), 16)
    assert.equal(parseDarwinGpuCoreCount(sampleIoreg), 10)

    // Clamping out-of-range values inside PerformanceStatistics and ignoring outside keys.
    assert.equal(
      parseDarwinGpuUtilization('"PerformanceStatistics" = {"Device Utilization %"=142}'),
      100
    )
    assert.equal(
      parseDarwinGpuUtilization('"PerformanceStatistics" = {"Device Utilization %"=-4}'),
      0
    )
    assert.equal(
      parseDarwinGpuUtilization('"Device Utilization %" = 55'),
      null
    )
    assert.equal(parseDarwinGpuUtilization(''), null)
    assert.equal(parseDarwinGpuCoreCount('"gpu-core-count" = 0'), null)
    assert.equal(parseDarwinGpuCoreCount('no gpu info'), null)

    // Non-darwin GPU returns UNAVAILABLE_METRIC without invoking subprocesses.
    let called = false
    const linuxGpu = await sampleGpuMetric(
      'linux',
      async () => {
        called = true
        return { stdout: sampleIoreg }
      },
      1_500
    )
    assert.equal(called, false)
    assert.deepEqual(linuxGpu, UNAVAILABLE_METRIC)
  })

  it('reads static host chip info for Apple Silicon, Intel partial sysctl, and non-darwin fallback', async () => {
    const gib = 1024 ** 3
    const appleChip = await readStaticHostChipInfo({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 16 * gib,
      cpus: () => Array.from({ length: 10 }, () => makeCpuInfo(100, 50, 850)),
      runCommand: async (command) => {
        if (command === 'sysctl') {
          return {
            stdout: [
              'machdep.cpu.brand_string: Apple M4',
              'hw.ncpu: 10',
              'hw.perflevel0.physicalcpu: 4',
              'hw.perflevel1.physicalcpu: 6'
            ].join('\n')
          }
        }
        return { stdout: '"gpu-core-count" = 10' }
      }
    })
    assert.equal(appleChip.brand, 'Apple M4')
    assert.equal(appleChip.summary, 'Apple M4 · 10C (4P+6E) / 10G')
    assert.equal(appleChip.detail, 'Apple M4 · 10C (4P+6E) / 10G · arm64 · 16 GB')
    assert.equal(appleChip.cpuCores, 10)
    assert.equal(appleChip.perfCores, 4)
    assert.equal(appleChip.effCores, 6)
    assert.equal(appleChip.gpuCores, 10)
    assert.equal(appleChip.arch, 'arm64')

    // Intel Mac: sysctl exits non-zero on missing perflevel keys while still returning valid stdout.
    const intelChip = await readStaticHostChipInfo({
      platform: 'darwin',
      arch: 'x64',
      totalmem: () => 32 * gib,
      cpus: () => Array.from({ length: 12 }, () => makeCpuInfo(100, 50, 850)),
      runCommand: async (command) => {
        if (command === 'sysctl') {
          const err = new Error('exit 1') as Error & { stdout: string }
          err.stdout = [
            'machdep.cpu.brand_string: Intel Core i7',
            'hw.ncpu: 12'
          ].join('\n')
          throw err
        }
        throw new Error('ioreg unavailable')
      }
    })
    assert.equal(intelChip.summary, 'Intel Core i7 · 12C')
    assert.equal(intelChip.detail, 'Intel Core i7 · 12C · x64 · 32 GB')
    assert.equal(intelChip.perfCores, null)
    assert.equal(intelChip.effCores, null)
    assert.equal(intelChip.gpuCores, null)

    // Non-darwin fallback never runs sysctl or ioreg.
    let cmdCalls = 0
    const linuxChip = await readStaticHostChipInfo({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 64 * gib,
      cpus: () =>
        Array.from({ length: 8 }, () => ({
          model: 'Synthetic Server CPU',
          speed: 3000,
          times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 }
        })),
      runCommand: async () => {
        cmdCalls += 1
        return { stdout: '' }
      }
    })
    assert.equal(cmdCalls, 0)
    assert.equal(linuxChip.summary, 'Synthetic Server CPU · 8C')
    assert.equal(linuxChip.detail, 'Synthetic Server CPU · 8C · x64 · 64 GB')
  })
})

describe('Block 6: Machine collector & fault isolation', () => {
  it('isolates single df failure so CPU (on valid delta) and Memory remain available, ignores GPU failure, and degrades failed vm_stat/meminfo to N/A', async () => {
    const gib = 1024 ** 3
    const bus = new ContextBus('rt-test')
    let cpuTick = 0
    let currentTime = 1_700_000_000_000
    let chipCalls = 0
    const collector = createMachineCollector({
      now: () => currentTime,
      readChipInfo: async (): Promise<HostChipInfo> => {
        chipCalls += 1
        return {
          brand: 'Apple M4',
          summary: 'Apple M4 · 10C (4P+6E) / 10G',
          detail: 'Apple M4 · 10C (4P+6E) / 10G · arm64 · 16 GB',
          cpuCores: 10,
          perfCores: 4,
          effCores: 6,
          gpuCores: 10,
          arch: 'arm64'
        }
      },
      deps: {
        platform: 'darwin',
        statDev: () => 16777234,
        cpus: () => {
          cpuTick += 1
          if (cpuTick === 1) {
            return [makeCpuInfo(200, 50, 750)]
          }
          if (cpuTick === 2) {
            return [makeCpuInfo(350, 150, 1500)]
          }
          return [makeCpuInfo(500, 250, 2250)]
        },
        loadavg: () => [1.25, 1.1, 0.95],
        totalmem: () => 16 * gib,
        freemem: () => 64 * 1024 * 1024,
        runCommand: async (command) => {
          if (command === 'df') {
            throw new Error('df timed out')
          }
          if (command === 'ioreg') {
            throw new Error('ioreg unavailable')
          }
          return {
            stdout: [
              'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
              'Pages active: 300000.',
              'Pages wired down: 150000.',
              'Pages occupied by compressor: 100000.'
            ].join('\n')
          }
        }
      }
    })

    assert.equal(collector.id, 'machine')
    assert.equal(collector.pollIntervalMs, MACHINE_POLL_INTERVAL_MS)
    assert.equal(collector.closedPollIntervalMs, MACHINE_CLOSED_POLL_INTERVAL_MS)
    assert.equal(collector.closedPollIntervalMs, 5_000)
    assert.equal(collector.idlePollIntervalMs, MACHINE_IDLE_POLL_INTERVAL_MS)
    assert.equal(collector.idlePollIntervalMs, 60_000)
    assert.equal(collector.keepAliveWhenPanelClosed, true)
    assert.equal(collector.refreshOnScopeChange, true)
    assert.equal(collector.timeoutMs, MACHINE_COLLECTOR_TIMEOUT_MS)
    assert.equal(CPU_BASELINE_MAX_AGE_MS, 90_000)

    // First collect establishes CPU baseline (must not fabricate % or flash CPU unavailable).
    const warmup = await collector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(chipCalls, 1)
    assert.equal(warmup.status, 'degraded')
    assert.equal(warmup.degradedReason, 'Disk unavailable')
    assert.equal(warmup.data?.cpu.available, false)
    assert.equal(warmup.data?.cpu.valueText, 'N/A')
    assert.equal(warmup.data?.gpu.available, false)
    assert.equal(warmup.data?.memory.available, true)
    assert.equal(warmup.data?.disk.available, false)

    // Second collect within baseline TTL computes true delta (deltaTotal=1000, deltaIdle=750 -> 25%).
    currentTime += 8_000
    const result = await collector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(chipCalls, 1)
    assert.equal(result.status, 'degraded')
    assert.equal(result.degradedReason, 'Disk unavailable')
    assert.equal(result.data?.state, 'local')
    assert.equal(result.data?.cpu.available, true)
    assert.equal(result.data?.cpu.percent, 25)
    assert.equal(result.data?.cpu.valueText, '25%')
    assert.equal(result.data?.gpu.available, false)
    assert.equal(result.data?.memory.available, true)
    assert.equal(result.data?.disk.available, false)
    assert.equal(result.data?.disk.percent, null)
    assert.equal(result.data?.disk.valueText, 'N/A')

    // After > 30s sleep gap, stale CPU baseline re-primes silently and preserves lastValidCpuMetric.
    currentTime += CPU_BASELINE_MAX_AGE_MS + 15_000
    const postSleep = await collector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(postSleep.degradedReason, 'Disk unavailable')
    assert.equal(postSleep.data?.cpu.available, true)
    assert.equal(postSleep.data?.cpu.percent, 25)
    assert.equal(postSleep.data?.cpu.valueText, '25%')
    collector.dispose?.()

    // Darwin vm_stat failure and Linux /proc/meminfo failure must return N/A (never os.freemem()).
    const darwinMemFail = await sampleLocalVitals({
      prevCpuSample: { idle: 750, total: 1000 },
      deps: {
        platform: 'darwin',
        cpus: () => [makeCpuInfo(350, 150, 1500)],
        totalmem: () => 16 * gib,
        freemem: () => 64 * 1024 * 1024,
        runCommand: async (command) => {
          if (command === 'vm_stat') {
            throw new Error('vm_stat failed')
          }
          if (command === 'ioreg') {
            return { stdout: '"PerformanceStatistics" = {"Device Utilization %"=22}' }
          }
          return { stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/d 1000 400 600 40% /' }
        }
      }
    })
    assert.equal(darwinMemFail.memory.available, false)
    assert.equal(darwinMemFail.memory.valueText, 'N/A')
    assert.equal(darwinMemFail.gpu.available, true)
    assert.equal(darwinMemFail.gpu.percent, 22)
    assert.equal(darwinMemFail.disk.available, true)

    const linuxMemFail = await sampleLocalVitals({
      prevCpuSample: { idle: 750, total: 1000 },
      deps: {
        platform: 'linux',
        cpus: () => [makeCpuInfo(350, 150, 1500)],
        totalmem: () => 16 * gib,
        freemem: () => 64 * 1024 * 1024,
        readTextFile: async () => {
          throw new Error('ENOENT')
        },
        runCommand: async () => ({
          stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/d 1000 400 600 40% /'
        })
      }
    })
    assert.equal(linuxMemFail.memory.available, false)
    assert.equal(linuxMemFail.memory.valueText, 'N/A')
  })

  it('reuses cached snapshot on same-host same-volume scope changes, refreshes on new dev or manual refresh, and never flashes CPU degraded on sleep/wake', async () => {
    const gib = 1024 ** 3
    const bus = new ContextBus('rt-test')
    let currentTime = 1_700_000_000_000
    let commandCalls = 0
    let cpuTick = 0
    const devByPath = new Map<string, number>([
      ['/workspace/alpha', 100],
      ['/workspace/beta', 100],
      ['/Volumes/External/gamma', 200]
    ])

    const historyStore = new HostHistoryStore()
    const collector = createMachineCollector({
      now: () => currentTime,
      historyStore,
      deps: {
        platform: 'darwin',
        statDev: (filePath) => devByPath.get(filePath) ?? null,
        cpus: () => {
          cpuTick += 1
          return [makeCpuInfo(cpuTick * 200, cpuTick * 50, cpuTick * 1750)]
        },
        loadavg: () => [1.0, 0.9, 0.8],
        totalmem: () => 16 * gib,
        runCommand: async (command) => {
          commandCalls += 1
          if (command === 'ioreg') {
            return { stdout: '"PerformanceStatistics" = {"Device Utilization %"=12}\n"gpu-core-count" = 10' }
          }
          if (command === 'sysctl') {
            return { stdout: 'machdep.cpu.brand_string: Apple M4\nhw.ncpu: 10' }
          }
          if (command === 'vm_stat') {
            return {
              stdout: [
                'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
                'Pages active: 250000.',
                'Pages wired down: 100000.',
                'Pages occupied by compressor: 50000.'
              ].join('\n')
            }
          }
          return {
            stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/d 1000000 500000 500000 50% /'
          }
        }
      }
    })

    // Initial warmup returns status: 'ready' (no yellow CPU unavailable banner) with history: null.
    const first = await collector.collect({
      scope: makeScope({ workspacePath: '/workspace/alpha', sessionId: 's1' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(first.status, 'ready')
    assert.equal(first.data?.history, null)
    assert.equal(first.data?.diskVolumeKey, 'dev:100')
    assert.equal(historyStore.query('10m', currentTime).timestamps.length, 1)
    const callsAfterFirst = commandCalls

    // Same-host same-volume thread switch within 8 s: 0 subprocess calls, 0 duplicate history points.
    currentTime += 200
    const cached = await collector.collect({
      scope: makeScope({ workspacePath: '/workspace/beta', sessionId: 's2' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(cached.status, 'ready')
    assert.equal(commandCalls, callsAfterFirst)
    assert.equal(cached.data?.history, null)
    assert.equal(cached.data?.sampledAt, first.data?.sampledAt)
    assert.equal(historyStore.query('10m', currentTime).timestamps.length, 1)

    // Advance past pollIntervalMs to record a valid CPU reading (12.5%).
    currentTime += MACHINE_POLL_INTERVAL_MS
    const second = await collector.collect({
      scope: makeScope({ workspacePath: '/workspace/beta', sessionId: 's2' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(second.status, 'ready')
    assert.equal(second.data?.cpu.available, true)
    assert.equal(second.data?.cpu.percent, 12.5)
    assert.equal(second.data?.gpu.available, true)
    assert.equal(second.data?.gpu.percent, 12)
    assert.equal(second.data?.history, null)
    assert.equal(historyStore.query('10m', currentTime).timestamps.length, 2)
    const callsAfterSecond = commandCalls

    // Manual refresh inside micro-window bypasses cache, preserves last valid CPU for live bar,
    // does not overwrite baseline, and MUST NOT pollute historyStore with stale CPU.
    currentTime += 150
    const manual = await collector.collect({
      scope: makeScope({ workspacePath: '/workspace/beta', sessionId: 's2' }),
      signal: new AbortController().signal,
      bus,
      manual: true
    })
    assert.ok(commandCalls > callsAfterSecond)
    assert.equal(manual.status, 'ready')
    assert.equal(manual.data?.cpu.percent, 12.5)
    assert.equal(manual.data?.history, null)
    assert.equal(historyStore.query('10m', currentTime).timestamps.length, 3)
    assert.equal(historyStore.query('10m', currentTime).cpu.avg[2], null)
    const callsAfterManual = commandCalls

    // Different mounted volume dev triggers a fresh sample even within pollIntervalMs.
    currentTime += 100
    const diffVol = await collector.collect({
      scope: makeScope({ workspacePath: '/Volumes/External/gamma', sessionId: 's3' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.ok(commandCalls > callsAfterManual)
    assert.equal(diffVol.status, 'ready')
    assert.equal(diffVol.data?.diskVolumeKey, 'dev:200')
    assert.equal(historyStore.query('10m', currentTime).timestamps.length, 4)

    // Sleep/wake baseline expiry (> 90s) returns status: 'ready' silently without flashing degraded,
    // keeps lastValidCpuMetric on the live bar, and records null CPU in historyStore.
    currentTime += CPU_BASELINE_MAX_AGE_MS + 10_000
    const postWake = await collector.collect({
      scope: makeScope({ workspacePath: '/Volumes/External/gamma', sessionId: 's3' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(postWake.status, 'ready')
    assert.equal(postWake.degradedReason, undefined)
    assert.equal(postWake.data?.cpu.available, true)
    assert.equal(postWake.data?.cpu.percent, 12.5)
    assert.equal(postWake.data?.history, null)
    const afterWakeHistory = historyStore.query('10m', currentTime)
    assert.equal(afterWakeHistory.cpu.avg[afterWakeHistory.cpu.avg.length - 1], null)
    assert.ok(afterWakeHistory.disk.avg[afterWakeHistory.disk.avg.length - 1] !== null)
    collector.dispose?.()
  })

  it('keeps inline snapshots history-free and delegates multi-tier history to HostHistoryStore', async () => {
    const bus = new ContextBus('rt-test')
    const historyStore = new HostHistoryStore()
    let currentTime = 1_700_000_000_000
    let seq = 0

    const collector = createMachineCollector({
      now: () => currentTime,
      historyStore,
      sampleVitals: async (opts) => {
        seq += 1
        return {
          cpu: { available: true, percent: seq % 100, valueText: `${seq % 100}%` },
          gpu: { available: true, percent: (seq * 3) % 100, valueText: `${(seq * 3) % 100}%` },
          memory: {
            available: true,
            percent: 68.5,
            valueText: '11 / 16 GB',
            usedText: '11',
            totalText: '16',
            unit: 'GB',
            usedBytes: 11 * 1024 ** 3,
            totalBytes: 16 * 1024 ** 3
          },
          disk: {
            available: true,
            percent: 73.2,
            valueText: '682 / 931 GB',
            usedText: '682',
            totalText: '931',
            unit: 'GB',
            usedBytes: 682 * 1024 ** 3,
            totalBytes: 931 * 1024 ** 3
          },
          loadAvg: [1.5, 1.2, 1.0],
          sampledAt: currentTime,
          cpuSample: opts.prevCpuSample ?? { idle: 1000, total: 2000, sampledAt: currentTime },
          failedMetrics: []
        }
      },
      readChipInfo: async () => ({
        brand: 'Apple M4',
        summary: 'Apple M4 · 10C (4P+6E) / 10G',
        detail: 'Apple M4 · 10C (4P+6E) / 10G · arm64 · 16 GB',
        cpuCores: 10,
        perfCores: 4,
        effCores: 6,
        gpuCores: 10,
        arch: 'arm64'
      })
    })

    const totalSamples = 260
    let lastResult = null
    for (let i = 0; i < totalSamples; i += 1) {
      currentTime += MACHINE_POLL_INTERVAL_MS
      lastResult = await collector.collect({
        scope: makeScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
    }

    assert.ok(lastResult?.data)
    assert.equal(lastResult.data.history, null)
    const history1h = historyStore.query('1h', currentTime)
    assert.equal(history1h.timestamps.length, 60)
    assert.equal(history1h.memTotalBytes, 16 * 1024 ** 3)
    assert.equal(history1h.diskTotalBytes, 931 * 1024 ** 3)

    const snapshot = makeSnapshot(lastResult.data)
    const jsonBytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength
    assert.ok(
      jsonBytes <= MAX_BLOCK_SNAPSHOT_BYTES,
      `Expected JSON bytes <= ${MAX_BLOCK_SNAPSHOT_BYTES}, got ${jsonBytes}`
    )
    const cost = measureHostPayloadCost(
      snapshot,
      MAX_BLOCK_SNAPSHOT_BYTES,
      MAX_BLOCK_SNAPSHOT_OBJECTS,
      MAX_BLOCK_SNAPSHOT_DEPTH
    )
    assert.equal(cost.ok, true)
    if (cost.ok) {
      assert.ok(cost.hostBytes <= MAX_BLOCK_SNAPSHOT_BYTES)
      assert.ok(cost.objects <= MAX_BLOCK_SNAPSHOT_OBJECTS)
    }

    collector.dispose?.()
  })

  it('returns ready remote-unavailable state with 0 remote CLI calls while keeping local background beacon sampling alive', async () => {
    const bus = new ContextBus('rt-test')
    let commandCalls = 0
    let remoteCliCalls = 0
    const emitted: string[] = []
    const collector = createMachineCollector({
      now: () => 1_700_000_000_000,
      onBeaconLine: (line) => emitted.push(line),
      runOrcaJson: async <T>() => {
        remoteCliCalls += 1
        return { ok: false } as T
      },
      deps: {
        runCommand: async () => {
          commandCalls += 1
          return { stdout: '' }
        }
      }
    })

    const remoteRes = await collector.collect({
      scope: makeScope({ isRemote: true, hostConfirmedLocal: false, hostLabel: 'remote-box' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(remoteCliCalls, 0)
    assert.ok(commandCalls > 0, 'expected local background sampling to keep beacon/history alive')
    assert.equal(emitted.length, 1)
    assert.equal(remoteRes.status, 'ready')
    assert.equal(remoteRes.degradedReason, undefined)
    assert.equal(remoteRes.data?.state, 'remote-unavailable')
    assert.equal(remoteRes.data?.remoteTier, 'unavailable')
    assert.equal(remoteRes.data?.hostLabel, 'remote-box')
    assert.deepEqual(remoteRes.data?.cpu, UNAVAILABLE_METRIC)
    assert.deepEqual(remoteRes.data?.gpu, UNAVAILABLE_METRIC)
    assert.deepEqual(remoteRes.data?.memory, UNAVAILABLE_METRIC)
    assert.deepEqual(remoteRes.data?.disk, UNAVAILABLE_METRIC)
    assert.equal(remoteRes.data?.chip, null)
    assert.equal(remoteRes.data?.history, null)
    assert.equal(remoteRes.data?.loadAvg, null)

    const callsAfterFirst = commandCalls
    // Unconfirmed local host at the same timestamp skips duplicate local sampling and returns quiet remote-unavailable.
    const unconfirmed = await collector.collect({
      scope: makeScope({ isRemote: false, hostConfirmedLocal: false }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(remoteCliCalls, 0)
    assert.equal(commandCalls, callsAfterFirst)
    assert.equal(unconfirmed.status, 'ready')
    assert.equal(unconfirmed.data?.state, 'remote-unavailable')
    assert.equal(unconfirmed.data?.remoteTier, 'unavailable')
    collector.dispose?.()
  })

  it('completes a live local sample in under 50 ms', async () => {
    // Capture a first baseline sample, wait 15ms for OS CPU ticks, then measure live sampling latency.
    const warmup = await sampleLocalVitals({ targetPath: process.cwd(), prevCpuSample: null })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const startedAt = performance.now()
    const sample = await sampleLocalVitals({
      targetPath: process.cwd(),
      prevCpuSample: warmup.cpuSample,
      minCpuElapsedMs: 0
    })
    const elapsedMs = performance.now() - startedAt

    assert.ok(elapsedMs < 50, `Expected live sample < 50 ms, got ${elapsedMs.toFixed(2)} ms`)
    assert.equal(sample.cpu.available, true)
    assert.equal(sample.memory.available, true)
    assert.equal(sample.disk.available, true)
  })
})

describe('Block 6: Host view', () => {
  it('renders Host title, identity+chip copy button, 4 metrics in CPU->GPU->Memory->Disk order with ratio slots, and quiet remote state', () => {
    assert.equal(getMachineMetricTone('cpu', 79.9), 'normal')
    assert.equal(getMachineMetricTone('cpu', 80), 'warning')
    assert.equal(getMachineMetricTone('cpu', 90), 'danger')
    assert.equal(getMachineMetricTone('gpu', 84.9), 'normal')
    assert.equal(getMachineMetricTone('gpu', 85), 'warning')
    assert.equal(getMachineMetricTone('gpu', 92), 'danger')
    assert.equal(getMachineMetricTone('memory', 84.9), 'normal')
    assert.equal(getMachineMetricTone('memory', 85), 'warning')
    assert.equal(getMachineMetricTone('memory', 92), 'danger')
    assert.equal(getMachineMetricTone('disk', 89.9), 'normal')
    assert.equal(getMachineMetricTone('disk', 90), 'warning')
    assert.equal(getMachineMetricTone('disk', 95), 'danger')

    const { doc, createRoot } = createFakeDocument()
    const copied: string[] = []
    const view = createMachineView({ documentRef: doc })
    assert.equal(view.title, 'Host')
    const container = createRoot()

    // Simulate an existing PanelShell degraded banner that view must preserve
    const banner = doc.createElement('div') as unknown as FakeElement
    banner.setAttribute('data-shell-banner', 'true')
    banner.textContent = 'Degraded banner'
    container.appendChild(banner)

    const chip: HostChipInfo = {
      brand: 'Apple M4',
      summary: 'Apple M4 · 10C (4P+6E) / 10G',
      detail: 'Apple M4 · 10C (4P+6E) / 10G · arm64 · 16 GB',
      cpuCores: 10,
      perfCores: 4,
      effCores: 6,
      gpuCores: 10,
      arch: 'arm64'
    }

    const data: MachineBlockData = {
      state: 'local',
      hostLabel: 'dev-mac',
      cpu: { available: true, percent: 84, valueText: '84%' },
      gpu: { available: true, percent: 87, valueText: '87%' },
      memory: { available: true, percent: 94, valueText: '15.0 / 16 GB', usedText: '15.0', totalText: '16', unit: 'GB' },
      disk: { available: false, percent: null, valueText: '<script>N/A</script>' },
      chip,
      history: null,
      loadAvg: [2.15, 1.8, 1.4],
      sampledAt: Date.UTC(2026, 11, 28, 12, 34, 56)
    }

    view.render(
      container as unknown as HTMLElement,
      makeSnapshot(data, { status: 'degraded' }),
      makeHelpers({
        copyText: async (text) => {
          copied.push(text)
          return true
        }
      })
    )

    // Existing PanelShell banner preserved
    assert.ok(container.findOne((el) => el.getAttribute('data-shell-banner') === 'true'))
    assert.ok(container.findOne((el) => el.getAttribute('data-machine-root') === 'true'))

    // Host identity button with chip summary, detail tooltip, and click copy
    const identityBtn = container.findOne((el) => el.getAttribute('data-action') === 'copy-host')
    assert.ok(identityBtn)
    assert.equal(identityBtn.textContent, 'dev-mac · Apple M4 · 10C (4P+6E) / 10G')
    assert.equal(identityBtn.getAttribute('title'), chip.detail)
    identityBtn.click()
    assert.deepEqual(copied, ['dev-mac · Apple M4 · 10C (4P+6E) / 10G'])

    // 4 metric groups in strict order CPU -> GPU -> Memory -> Disk
    const groups = container.findAll((el) => el.className.includes('sc-host-metric-group'))
    assert.deepEqual(
      groups.map((g) => g.getAttribute('data-metric')),
      ['cpu', 'gpu', 'memory', 'disk']
    )

    const rows = container.findAll((el) => el.className.includes('sc-meter-row'))
    assert.equal(rows.length, 4)
    assert.equal(rows[0]?.getAttribute('data-tone'), 'warning')
    assert.equal(rows[1]?.getAttribute('data-tone'), 'warning')
    assert.equal(rows[2]?.getAttribute('data-tone'), 'danger')
    assert.equal(rows[3]?.getAttribute('data-tone'), 'normal')
    assert.equal(rows[3]?.findOne((el) => el.className === 'sc-meter-fill')?.style.width, '0%')
    assert.equal(rows[3]?.findOne((el) => el.className === 'sc-meter-value')?.textContent, '<script>N/A</script>')

    // Memory uses spaced fixed-width ratio slots
    const memRatio = rows[2]?.findOne((el) => el.className.includes('sc-meter-value-ratio'))
    assert.ok(memRatio)
    assert.equal(memRatio.findOne((el) => el.getAttribute('data-slot') === 'used')?.textContent, '15.0')
    assert.equal(memRatio.findOne((el) => el.getAttribute('data-slot') === 'slash')?.textContent, ' / ')
    assert.equal(memRatio.findOne((el) => el.getAttribute('data-slot') === 'total')?.textContent, '16')
    assert.equal(memRatio.findOne((el) => el.getAttribute('data-slot') === 'unit')?.textContent, ' GB')

    const tooltip = rows[0]?.getAttribute('title') ?? ''
    assert.ok(tooltip.includes('Load: 2.15 / 1.80 / 1.40'))
    assert.ok(tooltip.includes('2026-12-28 12:34:56 UTC'))

    // Remote state displays single quiet line with resolved hostLabel
    view.render(
      container as unknown as HTMLElement,
      makeSnapshot({
        state: 'remote-unavailable',
        hostLabel: 'remote-box',
        cpu: { available: false, percent: null, valueText: 'N/A' },
        gpu: { available: false, percent: null, valueText: 'N/A' },
        memory: { available: false, percent: null, valueText: 'N/A' },
        disk: { available: false, percent: null, valueText: 'N/A' },
        chip: null,
        history: null,
        loadAvg: null,
        sampledAt: Date.UTC(2026, 11, 28, 12, 34, 56)
      }, { status: 'ready' }),
      makeHelpers()
    )
    assert.equal(container.findAll((el) => el.className.includes('sc-meter-row')).length, 0)
    const remoteEl = container.findOne((el) => el.className.includes('sc-machine-remote'))
    assert.equal(remoteEl?.textContent, 'remote-box · Remote host vitals unavailable')
  })

  it('toggles interactive 68px trend charts, awaits range hydration, refreshes via patch/onTick/degraded render, and rejects stale/cross-volume responses', async () => {
    const { doc, createRoot } = createFakeDocument()
    const view = createMachineView({ documentRef: doc })
    const container = createRoot()
    assert.equal(typeof view.patch, 'function')
    assert.equal(typeof view.onTick, 'function')

    const makeData = (
      cpuPct: number,
      gpuPct: number,
      sampledAt: number,
      diskVolumeKey = 'dev:100'
    ): MachineBlockData => ({
      state: 'local',
      hostLabel: 'dev-mac',
      cpu: { available: true, percent: cpuPct, valueText: `${cpuPct}%` },
      gpu: { available: true, percent: gpuPct, valueText: `${gpuPct}%` },
      memory: { available: true, percent: 68, valueText: '11 / 16 GB', usedText: '11', totalText: '16', unit: 'GB' },
      disk: { available: true, percent: 73, valueText: '682 / 931 GB', usedText: '682', totalText: '931', unit: 'GB' },
      chip: {
        brand: 'Apple M4',
        summary: 'Apple M4 · 10C (4P+6E) / 10G',
        detail: 'Apple M4 · 10C (4P+6E) / 10G · arm64 · 16 GB',
        cpuCores: 10,
        perfCores: 4,
        effCores: 6,
        gpuCores: 10,
        arch: 'arm64'
      },
      history: null,
      diskVolumeKey,
      loadAvg: [1.2, 1.1, 1.0],
      sampledAt
    })

    const makeHistory = (
      range: HostTrendRange,
      pts: number[],
      diskVolumeKey = 'dev:100'
    ): HostHistoryQueryResult => {
      const endMs = 1_700_000_060_000
      const windowSec = range === '7d' ? 604_800 : 3_600
      return {
        range,
        stepSec: range === '7d' ? 7_200 : 60,
        windowSec,
        startMs: endMs - windowSec * 1000,
        endMs,
        recordedSec: 1_920,
        diskVolumeKey,
        memTotalBytes: 16 * 1024 ** 3,
        diskTotalBytes: 931 * 1024 ** 3,
        timestamps: pts.map((_, i) => endMs - (pts.length - 1 - i) * 60_000),
        cpu: { avg: pts, max: pts },
        gpu: { avg: pts.map((v) => Math.max(0, v - 5)), max: pts.map((v) => Math.max(0, v - 5)) },
        memory: { avg: pts.map(() => 68), max: pts.map(() => 68) },
        disk: { avg: pts.map(() => 73), max: pts.map(() => 73) }
      }
    }

    let resolveStorage!: (value: unknown) => void
    const storedWrites: Array<{ key: string; value: unknown }> = []
    const historyCalls: Array<{
      range: HostTrendRange
      resolve: (res: HostHistoryIpcResponse | null) => void
    }> = []
    const copied: string[] = []

    const helpers = makeHelpers({
      copyText: async (text) => {
        copied.push(text)
        return true
      },
      getStorage: async <T>(key: string) => {
        assert.equal(key, HOST_TREND_RANGE_STORAGE_KEY)
        return new Promise<T | null>((resolve) => {
          resolveStorage = resolve as (value: unknown) => void
        })
      },
      setStorage: async (key, value) => {
        storedWrites.push({ key, value })
      },
      getHostHistory: async (range) =>
        new Promise<HostHistoryIpcResponse | null>((resolve) => {
          historyCalls.push({ range, resolve })
        })
    })

    view.render(container as unknown as HTMLElement, makeSnapshot(makeData(14, 6, 1_700_000_000_000)), helpers)

    // Copy feedback sets data-copied="true" on Host identity button.
    const identityBtn = container.findOne((el) => el.getAttribute('data-action') === 'copy-host')!
    identityBtn.click()
    await Promise.resolve()
    assert.deepEqual(copied, ['dev-mac · Apple M4 · 10C (4P+6E) / 10G'])
    assert.equal(identityBtn.getAttribute('data-copied'), 'true')
    assert.equal(identityBtn.getAttribute('title'), 'Copied')

    // Collapsed state: zero charts, zero history calls, hidden 10-option range select, bar-chart icon.
    assert.equal(container.findAll((el) => el.getAttribute('data-trend-chart') === 'true').length, 0)
    assert.equal(historyCalls.length, 0)

    const rangeSelect = container.findOne((el) => el.getAttribute('data-action') === 'select-trend-range')!
    assert.ok(rangeSelect)
    assert.equal(rangeSelect.hidden, true)
    assert.equal(rangeSelect.style.display, 'none')
    assert.equal(rangeSelect.children.length, HOST_TREND_RANGES.length)
    assert.equal(rangeSelect.children[0]?.textContent, '10 Minutes')
    assert.equal(rangeSelect.children[9]?.textContent, '28 Days')

    const trendsAllBtn = container.findOne((el) => el.getAttribute('data-action') === 'toggle-all-trends')!
    assert.equal(trendsAllBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(trendsAllBtn.findOne((el) => el.getAttribute('data-icon') === 'bar-chart')?.tagName, 'SVG')
    assert.equal(trendsAllBtn.findOne((el) => el.getAttribute('data-icon') === 'trending-up'), null)

    // Expanding CPU before storage hydration completes waits for host.trendRange so it never flashes 1h -> 7d.
    const cpuGroup = container.findOne((el) => el.getAttribute('data-metric') === 'cpu')!
    const cpuBar = cpuGroup.findOne((el) => el.getAttribute('data-meter-key') === 'cpu')!
    const initialFill = cpuBar.findOne((el) => el.className === 'sc-meter-fill')!
    cpuBar.click()
    assert.equal(cpuBar.getAttribute('aria-expanded'), 'true')
    assert.equal(rangeSelect.hidden, false)
    assert.equal(rangeSelect.style.display, '')
    assert.equal(container.findAll((el) => el.getAttribute('data-trend-chart') === 'true').length, 1)
    assert.equal(historyCalls.length, 0)

    resolveStorage('7d')
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(rangeSelect.value, '7d')
    assert.equal(historyCalls.length, 1)
    assert.equal(historyCalls[0]?.range, '7d')

    historyCalls[0]!.resolve({
      ok: true,
      runtimeId: 'rt-1',
      scopeKey: 'local::/workspace/demo::workspace',
      generation: 1,
      hostLabel: 'dev-mac',
      diskVolumeKey: 'dev:100',
      history: makeHistory('7d', [10, 14, 30])
    })
    await new Promise((r) => setTimeout(r, 0))

    const cpuChart = cpuGroup.findOne((el) => el.getAttribute('data-trend-chart') === 'true')!
    assert.ok(!cpuChart.textContent.includes('~32m'))
    assert.ok(cpuChart.textContent.includes('32m recorded'))
    const cpuLine = cpuChart.findOne((el) => el.getAttribute('data-trend-part') === 'line')!
    const initialD = cpuLine.getAttribute('d')

    // Changing range persists to storage and fetches the newly selected range immediately.
    rangeSelect.change('1h')
    assert.deepEqual(storedWrites, [{ key: HOST_TREND_RANGE_STORAGE_KEY, value: '1h' }])
    assert.equal(historyCalls.length, 2)
    assert.equal(historyCalls[1]?.range, '1h')
    historyCalls[1]!.resolve({
      ok: true,
      runtimeId: 'rt-1',
      scopeKey: 'local::/workspace/demo::workspace',
      generation: 1,
      hostLabel: 'dev-mac',
      diskVolumeKey: 'dev:100',
      history: makeHistory('1h', [10, 14, 42])
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.notEqual(cpuChart.findOne((el) => el.getAttribute('data-trend-part') === 'line')?.getAttribute('d'), initialD)

    // patch() updates bar width AND triggers silent history refresh when sampledAt changes.
    const patched = view.patch!(
      container as unknown as HTMLElement,
      makeSnapshot(makeData(91, 20, 1_700_000_008_000), { version: 2 }),
      helpers
    )
    assert.equal(patched, true)
    assert.equal(cpuGroup.findOne((el) => el.getAttribute('data-meter-key') === 'cpu'), cpuBar)
    assert.equal(initialFill.style.width, '91%')
    assert.equal(cpuBar.getAttribute('data-tone'), 'danger')
    assert.equal(historyCalls.length, 3)

    // Cross-volume response must be discarded!
    const lineBeforeBadVol = cpuChart.findOne((el) => el.getAttribute('data-trend-part') === 'line')?.getAttribute('d')
    historyCalls[2]!.resolve({
      ok: true,
      runtimeId: 'rt-1',
      scopeKey: 'local::/workspace/demo::workspace',
      generation: 1,
      hostLabel: 'dev-mac',
      diskVolumeKey: 'dev:999',
      history: makeHistory('1h', [99, 99, 99], 'dev:999')
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(
      cpuChart.findOne((el) => el.getAttribute('data-trend-part') === 'line')?.getAttribute('d'),
      lineBeforeBadVol
    )

    // onTick() triggers refresh when expanded and sampledAt changes.
    view.onTick!(makeSnapshot(makeData(91, 20, 1_700_000_016_000), { version: 3 }), helpers)
    assert.equal(historyCalls.length, 4)

    // Degraded full render() triggers refresh when expanded and sampledAt changes.
    view.render(
      container as unknown as HTMLElement,
      makeSnapshot(makeData(50, 20, 1_700_000_024_000), { version: 4, status: 'degraded' }),
      helpers
    )
    assert.equal(historyCalls.length, 5)

    // Stale response (index 3) arriving after newer request (index 4) is discarded.
    const latestChart = container.findOne((el) => el.getAttribute('data-trend-chart') === 'true')!
    historyCalls[3]!.resolve({
      ok: true,
      runtimeId: 'rt-1',
      scopeKey: 'local::/workspace/demo::workspace',
      generation: 1,
      hostLabel: 'dev-mac',
      diskVolumeKey: 'dev:100',
      history: makeHistory('1h', [5, 5, 5])
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.ok(!latestChart.textContent.includes('Peak 5%'))

    historyCalls[4]!.resolve({
      ok: true,
      runtimeId: 'rt-1',
      scopeKey: 'local::/workspace/demo::workspace',
      generation: 1,
      hostLabel: 'dev-mac',
      diskVolumeKey: 'dev:100',
      history: makeHistory('1h', [20, 50, 62])
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.ok(latestChart.textContent.includes('Peak 62%'))

    // Expand-all shows all 4 charts; collapsing hides select and stops history requests.
    const latestAllBtn = container.findOne((el) => el.getAttribute('data-action') === 'toggle-all-trends')!
    latestAllBtn.click()
    assert.equal(latestAllBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(container.findAll((el) => el.getAttribute('data-trend-chart') === 'true').length, 4)

    latestAllBtn.click()
    assert.equal(latestAllBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(container.findAll((el) => el.getAttribute('data-trend-chart') === 'true').length, 0)
    const countWhenCollapsed = historyCalls.length
    view.onTick!(makeSnapshot(makeData(50, 20, 1_700_000_032_000), { version: 5 }), helpers)
    assert.equal(historyCalls.length, countWhenCollapsed)

    // State transition local -> remote-unavailable forces patch() to return false
    assert.equal(
      view.patch!(
        container as unknown as HTMLElement,
        makeSnapshot({
          state: 'remote-unavailable',
          hostLabel: 'remote-box',
          cpu: { available: false, percent: null, valueText: 'N/A' },
          gpu: { available: false, percent: null, valueText: 'N/A' },
          memory: { available: false, percent: null, valueText: 'N/A' },
          disk: { available: false, percent: null, valueText: 'N/A' },
          chip: null,
          history: null,
          loadAvg: null,
          sampledAt: 1_700_000_040_000
        }, { version: 6 }),
        helpers
      ),
      false
    )
  })

  it('keeps machine view strictly browser-safe (zero node:* imports, zero innerHTML)', async () => {
    const source = await readFile(new URL('../../src/blocks/machine/view.ts', import.meta.url), 'utf8')
    assert.ok(!/from\s+['"]node:/.test(source), 'machine/view.ts must not import node:* modules')
    assert.ok(!/\binnerHTML\b/.test(source), 'machine/view.ts must not use innerHTML')
  })

  it('does not poison chip cache, 8s vitals cache, or history on abort and clears disk series on mount change', async () => {
    const bus = new ContextBus('rt-abort')
    let now = 1_700_000_000_000
    let devId = 1001
    let sampleCount = 0
    let chipAttempts = 0
    let releaseFirstVitals: (() => void) | null = null

    const historyStore = new HostHistoryStore()
    const collector = createMachineCollector({
      now: () => now,
      historyStore,
      deps: {
        statDev: () => devId,
        runCommand: async () => ({ stdout: '' })
      },
      readChipInfo: async () => {
        chipAttempts += 1
        return {
          brand: 'Apple M4',
          summary: 'Apple M4 · 10C (4P+6E) / 10G',
          detail: 'Apple M4 · 10C (4P+6E) / 10G · arm64 · 16 GB',
          cpuCores: 10,
          perfCores: 4,
          effCores: 6,
          gpuCores: 10,
          arch: 'arm64'
        }
      },
      sampleVitals: async (opts) => {
        sampleCount += 1
        if (sampleCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstVitals = resolve
          })
          return {
            cpu: { available: false, percent: null, valueText: 'N/A' },
            gpu: { available: false, percent: null, valueText: 'N/A' },
            memory: { available: false, percent: null, valueText: 'N/A' },
            disk: { available: false, percent: null, valueText: 'N/A' },
            loadAvg: null,
            sampledAt: now,
            cpuSample: null,
            failedMetrics: ['memory', 'disk']
          }
        }
        return {
          cpu: { available: true, percent: 15, valueText: '15%' },
          gpu: { available: true, percent: 5, valueText: '5%' },
          memory: { available: true, percent: 50, valueText: '8 / 16 GB', usedText: '8', totalText: '16', unit: 'GB' },
          disk: {
            available: true,
            percent: devId === 1001 ? 40 : 80,
            valueText: devId === 1001 ? '400 / 1000 GB' : '800 / 1000 GB',
            usedText: devId === 1001 ? '400' : '800',
            totalText: '1000',
            unit: 'GB'
          },
          loadAvg: [1, 1, 1],
          sampledAt: now,
          cpuSample: { idle: 850, total: 1000, sampledAt: now },
          failedMetrics: []
        }
      }
    })

    // First collect gets aborted mid-flight; must return hidden and leave cache/history clean.
    const abortCtrl = new AbortController()
    const firstPromise = collector.collect({
      scope: makeScope(),
      signal: abortCtrl.signal,
      bus,
      manual: false
    })
    abortCtrl.abort()
    const finishFirst = releaseFirstVitals as (() => void) | null
    assert.ok(finishFirst)
    finishFirst()
    const abortedRes = await firstPromise
    assert.equal(abortedRes.status, 'hidden')

    // Immediate next collect (same timestamp!) must NOT hit poisoned 8s cache and retains intact chip info.
    const secondRes = await collector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(secondRes.status, 'ready')
    assert.equal(secondRes.data?.chip?.summary, 'Apple M4 · 10C (4P+6E) / 10G')
    assert.equal(chipAttempts, 1)
    assert.equal(secondRes.data?.history, null)
    assert.deepEqual(historyStore.query('10m', now).cpu.avg, [15])
    assert.deepEqual(historyStore.query('10m', now).disk.avg, [40])

    // Switching mount volume clears prior disk points to null while preserving CPU/GPU/Memory trends.
    devId = 2002
    now += 8_000
    const thirdRes = await collector.collect({
      scope: makeScope({ workspacePath: '/Volumes/External/repo' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(thirdRes.status, 'ready')
    assert.equal(thirdRes.data?.history, null)
    assert.equal(thirdRes.data?.diskVolumeKey, 'dev:2002')
    assert.deepEqual(historyStore.query('10m', now).cpu.avg, [15, 15])
    assert.deepEqual(historyStore.query('10m', now).disk.avg, [null, 80])

    // Live sampleLocalVitals abort must NOT advance prevCpuSample before abort check.
    let liveNow = 2_000_000_000_000
    let liveTick = 0
    let releaseAbortedCmd: (() => void) | null = null
    const liveCollector = createMachineCollector({
      now: () => liveNow,
      readChipInfo: async () => null,
      deps: {
        platform: 'linux',
        statDev: () => 5001,
        totalmem: () => 16 * 1024 ** 3,
        readTextFile: async () => 'MemTotal: 16384000 kB\nMemAvailable: 8192000 kB\n',
        cpus: () => {
          liveTick += 1
          if (liveTick === 1) return [makeCpuInfo(200, 50, 750)]
          if (liveTick === 2) return [makeCpuInfo(350, 150, 1500)]
          return [makeCpuInfo(350, 150, 1500)]
        },
        runCommand: async () => {
          if (liveTick === 2) {
            await new Promise<void>((resolve) => {
              releaseAbortedCmd = resolve
            })
          }
          return { stdout: 'Filesystem 1024-blocks Used Available Use% Mounted on\n/dev/d 1000 400 600 40% /' }
        }
      }
    })
    await liveCollector.collect({ scope: makeScope(), signal: new AbortController().signal, bus, manual: false })
    liveNow += 8_000
    const liveAbort = new AbortController()
    const abortedLiveP = liveCollector.collect({ scope: makeScope(), signal: liveAbort.signal, bus, manual: false })
    await new Promise((r) => setTimeout(r, 5))
    liveAbort.abort()
    const finishLive = releaseAbortedCmd as (() => void) | null
    assert.ok(finishLive)
    finishLive()
    assert.equal((await abortedLiveP).status, 'hidden')

    // 100ms later: baseline was NOT overwritten by the aborted collect, so CPU computes valid 25%.
    liveNow += 100
    const recoveredLive = await liveCollector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(recoveredLive.status, 'ready')
    assert.equal(recoveredLive.data?.cpu.available, true)
    assert.equal(recoveredLive.data?.cpu.percent, 25)
  })

  it('falls back to Basic diagnostics memory when no remote beacon exists and hides unavailable metrics and trend controls', async () => {
    const cliArgs: Array<readonly string[]> = []
    const bus = new ContextBus('rt-remote-host')
    const collector = createMachineCollector({
      now: () => 1_700_000_000_000,
      sampleVitals: async () => ({
        cpu: UNAVAILABLE_METRIC,
        gpu: UNAVAILABLE_METRIC,
        memory: UNAVAILABLE_METRIC,
        disk: UNAVAILABLE_METRIC,
        loadAvg: null,
        sampledAt: 1_700_000_000_000,
        cpuSample: null,
        failedMetrics: []
      }),
      runOrcaJson: async <T>(args: readonly string[]) => {
        cliArgs.push(args)
        if (args[0] === 'plugin' && args[1] === 'list') {
          return { ok: true, result: { plugins: [] } } as T
        }
        return {
          ok: true,
          result: {
            host: {
              totalMemory: 32 * 1024 ** 3,
              usedMemory: 12.5 * 1024 ** 3,
              memoryUsagePercent: 39.06,
              cpuCoreCount: 12,
              loadAverage1m: 1.85
            }
          }
        } as T
      }
    })

    const remoteScope = makeScope({
      isRemote: true,
      hostConfirmedLocal: false,
      hostId: 'runtime:env-mac',
      hostLabel: 'RemoteMac',
      environmentId: 'env-mac'
    })

    const res = await collector.collect({
      scope: remoteScope,
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.deepEqual(cliArgs[0], ['plugin', 'list', '--json', '--environment', 'env-mac'])
    assert.deepEqual(cliArgs[1], ['diagnostics', 'memory', '--json', '--environment', 'env-mac'])
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.state, 'local')
    assert.equal(res.data?.isRemoteHost, true)
    assert.equal(res.data?.remoteTier, 'basic')
    assert.equal(res.data?.supportsHistory, false)
    assert.equal(res.data?.chip?.summary, '12C')
    assert.equal(res.data?.memory.available, true)
    assert.equal(res.data?.memory.percent, 39.1)
    assert.equal(res.data?.cpu.available, false)
    assert.deepEqual(res.data?.loadAvg, [1.85])

    const { doc, createRoot } = createFakeDocument()
    const container = createRoot()
    const view = createMachineView({ documentRef: doc })
    view.render(
      container as unknown as HTMLElement,
      {
        blockId: 'machine',
        scopeKey: remoteScope.scopeKey,
        generation: 1,
        version: 1,
        status: 'ready',
        updatedAt: 1_700_000_000_000,
        data: res.data!
      },
      {
        openExternal: async () => ({ opened: true }),
        requestRefresh: async () => {},
        getStorage: async () => null,
        setStorage: async () => {}
      }
    )

    assert.equal(container.findOne((el) => el.className === 'sc-host-name')?.textContent, 'RemoteMac')
    assert.equal(container.findOne((el) => el.className === 'sc-host-chip')?.textContent, '12C · load 1.85')
    assert.equal(container.findOne((el) => el.className.includes('sc-host-trends-all-btn')), null)
    const metricGroups = container.findAll((el) => el.className === 'sc-host-metric-group')
    assert.equal(metricGroups.length, 1)
    assert.equal(metricGroups[0]?.getAttribute('data-metric'), 'memory')
  })

  it('emits SC_HOST1 beacons on active/idle cadence, bypasses cache on iv change, and protects cold-start disk history on remote scopes', async () => {
    const bus = new ContextBus('rt-beacon')
    let now = 1_700_000_000_000
    let activePollIv = 5_000
    const emitted: string[] = []
    const localCollector = createMachineCollector({
      now: () => now,
      getCurrentPollIntervalMs: () => activePollIv,
      onBeaconLine: (line) => emitted.push(line),
      readChipInfo: async () => ({
        brand: 'Apple M4',
        summary: 'Apple M4 · 10C',
        detail: 'Apple M4 · 10C · arm64',
        cpuCores: 10,
        perfCores: null,
        effCores: null,
        gpuCores: null,
        arch: 'arm64'
      }),
      sampleVitals: async () => ({
        cpu: { available: true, percent: 22, valueText: '22%' },
        gpu: { available: true, percent: 9, valueText: '9%' },
        memory: { available: true, percent: 50, valueText: '8 / 16 GB', usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
        disk: { available: true, percent: 40, valueText: '400 / 1000 GB', usedBytes: 400 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
        loadAvg: [1.1, 1.0, 0.9],
        sampledAt: now,
        cpuSample: { idle: 780, total: 1000, sampledAt: now },
        failedMetrics: []
      })
    })

    await localCollector.collect({ scope: makeScope(), signal: new AbortController().signal, bus, manual: false })
    assert.equal(emitted.length, 1)
    assert.equal(parseHostBeaconLine(emitted[0]!)?.iv, 5_000)

    // Stepping 5_000 -> 60_000 right after a fresh sample bypasses 5s cacheFresh to emit iv=60000 immediately.
    now += 100
    activePollIv = 60_000
    await localCollector.collect({ scope: makeScope(), signal: new AbortController().signal, bus, manual: false })
    assert.equal(emitted.length, 2)
    assert.equal(parseHostBeaconLine(emitted[1]!)?.iv, 60_000)
    localCollector.dispose?.()

    // Cold-start remote boot with pre-hydrated external diskVolumeKey MUST NOT wipe persisted disk history.
    const persistedStore = new HostHistoryStore()
    persistedStore.record({
      sampledAt: now - 60_000,
      cpu: 10,
      gpu: 5,
      memory: 40,
      disk: 77,
      diskVolumeKey: 'dev:9999'
    })
    const remoteEmitted: string[] = []
    let cliCalls = 0
    let panelActive = true
    const remoteHistoryRegistry = new RemoteHostHistoryRegistry()
    const remoteBeaconLine = encodeHostBeacon({
      ts: now,
      iv: 5_000,
      chip: {
        brand: 'Apple M4 Pro',
        summary: 'Apple M4 Pro · 14C',
        detail: 'Apple M4 Pro · 14C · arm64',
        cpuCores: 14,
        perfCores: null,
        effCores: null,
        gpuCores: null,
        arch: 'arm64'
      },
      cpu: { available: true, percent: 31, valueText: '31%' },
      gpu: { available: true, percent: 15, valueText: '15%' },
      memory: { available: true, percent: 60, valueText: '19.2 / 32 GB', usedBytes: 19.2 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 },
      disk: { available: true, percent: 55, valueText: '550 / 1000 GB', usedBytes: 550 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
      loadAvg: [2.1, 1.9, 1.7]
    })!

    const remoteCollector = createMachineCollector({
      now: () => now,
      historyStore: persistedStore,
      remoteHistoryRegistry,
      isPanelActive: () => panelActive,
      onBeaconLine: (line) => remoteEmitted.push(line),
      deps: {
        statDev: () => 1111 // differs from persisted dev:9999
      },
      sampleVitals: async () => ({
        cpu: { available: true, percent: 18, valueText: '18%' },
        gpu: { available: true, percent: 6, valueText: '6%' },
        memory: { available: true, percent: 45, valueText: '7.2 / 16 GB', usedBytes: 7.2 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
        disk: { available: true, percent: 25, valueText: '250 / 1000 GB', usedBytes: 250 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
        loadAvg: [0.8, 0.7, 0.6],
        sampledAt: now,
        cpuSample: { idle: 820, total: 1000, sampledAt: now },
        failedMetrics: []
      }),
      runOrcaJson: async <T>(args: readonly string[]) => {
        cliCalls += 1
        if (args[0] === 'plugin' && args[1] === 'list') {
          return { ok: true, result: { plugins: [{ pluginKey: 'local.summary-card', status: 'running' }] } } as T
        }
        return { ok: true, result: { pluginKey: 'local.summary-card', lines: [{ ts: now, level: 'info', line: remoteBeaconLine }] } } as T
      }
    })

    const remoteScope = makeScope({
      isRemote: true,
      hostConfirmedLocal: false,
      environmentId: 'env-peer',
      hostLabel: 'PeerHost'
    })

    const fullRes = await remoteCollector.collect({
      scope: remoteScope,
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(fullRes.data?.remoteTier, 'full')
    assert.equal(fullRes.data?.supportsHistory, true)
    assert.equal(fullRes.data?.cpu.percent, 31)
    assert.equal(remoteHistoryRegistry.hasHistory('env-peer'), true)
    assert.equal(remoteEmitted.length, 1)
    // Persisted disk history on dev:9999 MUST remain intact!
    assert.equal(persistedStore.getDiskVolumeKey(), 'dev:9999')
    assert.equal(persistedStore.query('10m', now).disk.avg[0], 77)

    // Panel closed on remote scope: 0 remote CLI calls, preserves cached remote snapshot, keeps ticking local beacon.
    panelActive = false
    const callsBeforeClosed = cliCalls
    now += 6_000
    const closedRes = await remoteCollector.collect({
      scope: remoteScope,
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(cliCalls, callsBeforeClosed)
    assert.equal(closedRes.data?.remoteTier, 'full')
    assert.equal(closedRes.data?.sampledAt, fullRes.data?.sampledAt)
    assert.equal(remoteEmitted.length, 2)
    remoteCollector.dispose?.()
  })

  it('isolates remote history in MachineView by scopeKey/generation and hides load suffix on full remote tier', async () => {
    const { doc, createRoot } = createFakeDocument()
    const view = createMachineView({ documentRef: doc })
    const container = createRoot()

    const makeFullRemoteData = (sampledAt: number): MachineBlockData => ({
      state: 'local',
      hostLabel: 'SameLabel',
      isRemoteHost: true,
      remoteTier: 'full',
      supportsHistory: true,
      cpu: { available: true, percent: 25, valueText: '25%' },
      gpu: { available: true, percent: 10, valueText: '10%' },
      memory: { available: true, percent: 50, valueText: '8 / 16 GB', usedText: '8', totalText: '16', unit: 'GB' },
      disk: { available: true, percent: 40, valueText: '400 / 1000 GB', usedText: '400', totalText: '1000', unit: 'GB' },
      chip: {
        brand: 'Apple M4',
        summary: 'Apple M4 · 10C / 10G',
        detail: 'Apple M4 · 10C / 10G · arm64 · 16 GB',
        cpuCores: 10,
        perfCores: null,
        effCores: null,
        gpuCores: 10,
        arch: 'arm64'
      },
      history: null,
      diskVolumeKey: null,
      loadAvg: [2.5, 2.0, 1.5],
      sampledAt
    })

    const pending: Array<(res: HostHistoryIpcResponse | null) => void> = []
    const helpers = makeHelpers({
      getStorage: async () => '1h' as never,
      getHostHistory: async () => new Promise((resolve) => pending.push(resolve))
    })

    view.render(
      container as unknown as HTMLElement,
      makeSnapshot(makeFullRemoteData(1_700_000_000_000), {
        scopeKey: 'runtime:env-a::ws::workspace',
        generation: 1
      }),
      helpers
    )

    // Full remote tier does NOT append "· load 2.50" in header chip summary.
    assert.equal(
      container.findOne((el) => el.className === 'sc-host-chip')?.textContent,
      'Apple M4 · 10C / 10G'
    )

    // Expand CPU chart on env-a and then switch to env-b (same hostLabel, diskVolumeKey: null).
    const cpuBar = container.findOne((el) => el.getAttribute('data-meter-key') === 'cpu')!
    cpuBar.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(pending.length, 1)

    view.render(
      container as unknown as HTMLElement,
      makeSnapshot(makeFullRemoteData(1_700_000_005_000), {
        scopeKey: 'runtime:env-b::ws::workspace',
        generation: 2
      }),
      helpers
    )
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(pending.length, 2)

    // Respond to env-b request with mismatched scopeKey (env-a) -> must be rejected!
    pending[1]!({
      ok: true,
      runtimeId: 'rt-1',
      scopeKey: 'runtime:env-a::ws::workspace',
      generation: 1,
      hostLabel: 'SameLabel',
      diskVolumeKey: null,
      history: {
        range: '1h',
        stepSec: 60,
        windowSec: 3600,
        startMs: 1_700_000_000_000 - 3_600_000,
        endMs: 1_700_000_000_000,
        recordedSec: 60,
        diskVolumeKey: null,
        memTotalBytes: 16 * 1024 ** 3,
        diskTotalBytes: 1000 * 1024 ** 3,
        timestamps: [1_700_000_000_000],
        cpu: { avg: [99], max: [99] },
        gpu: { avg: [99], max: [99] },
        memory: { avg: [99], max: [99] },
        disk: { avg: [99], max: [99] }
      }
    })
    await new Promise((r) => setTimeout(r, 0))
    const chart = container.findOne((el) => el.getAttribute('data-trend-chart') === 'true')!
    assert.ok(!chart.textContent.includes('Peak 99%'))

    // GPU-less full remote host initializes toggle-all aria-expanded="true" when all 3 visible charts are expanded.
    const noGpuData: MachineBlockData = {
      ...makeFullRemoteData(1_700_000_010_000),
      gpu: UNAVAILABLE_METRIC
    }
    const containerNoGpu = createRoot()
    const viewNoGpu = createMachineView({ documentRef: doc })
    viewNoGpu.render(
      containerNoGpu as unknown as HTMLElement,
      makeSnapshot(noGpuData, { scopeKey: 'runtime:env-nogpu::ws::workspace', generation: 3 }),
      helpers
    )
    const allBtnNoGpu = containerNoGpu.findOne((el) => el.getAttribute('data-action') === 'toggle-all-trends')!
    allBtnNoGpu.click()
    assert.equal(allBtnNoGpu.getAttribute('aria-expanded'), 'true')
    // Re-rendering (fresh DOM) with all 3 visible metrics expanded must initialize aria-expanded="true".
    viewNoGpu.render(
      containerNoGpu as unknown as HTMLElement,
      makeSnapshot(noGpuData, { scopeKey: 'runtime:env-nogpu::ws::workspace', generation: 3 }),
      helpers
    )
    const reRenderedBtn = containerNoGpu.findOne((el) => el.getAttribute('data-action') === 'toggle-all-trends')!
    assert.equal(reRenderedBtn.getAttribute('aria-expanded'), 'true')
  })

  it('protects 28d disk history when last local workspace path disappears during remote sampling and stops remote CLI on panel close', async () => {
    const bus = new ContextBus('rt-disk-guard')
    let now = 1_700_000_000_000
    let statReturnsNull = false
    let panelActive = true
    const remoteCliCalls: string[] = []
    const historyStore = new HostHistoryStore()

    const collector = createMachineCollector({
      now: () => now,
      historyStore,
      isPanelActive: () => panelActive,
      deps: {
        statDev: () => (statReturnsNull ? null : 4242)
      },
      sampleVitals: async () => ({
        cpu: { available: true, percent: 20, valueText: '20%' },
        gpu: { available: true, percent: 10, valueText: '10%' },
        memory: { available: true, percent: 50, valueText: '8 / 16 GB', totalBytes: 16 * 1024 ** 3 },
        disk: statReturnsNull
          ? UNAVAILABLE_METRIC
          : { available: true, percent: 42, valueText: '420 / 1000 GB', totalBytes: 1000 * 1024 ** 3 },
        loadAvg: [1, 1, 1],
        sampledAt: now,
        cpuSample: { idle: 800, total: 1000, sampledAt: now },
        failedMetrics: statReturnsNull ? ['disk'] : []
      }),
      runOrcaJson: async <T>(args: readonly string[]) => {
        remoteCliCalls.push(args.join(' '))
        if (args[0] === 'plugin' && args[1] === 'list') {
          // Simulate user closing panel while discovery is in flight.
          panelActive = false
          return {
            ok: true,
            result: { plugins: [{ pluginKey: 'local.summary-card', status: 'running' }] }
          } as T
        }
        throw new Error(`unexpected remote CLI after panel close: ${args.join(' ')}`)
      }
    })

    // 1. Local sample seeds disk series at 42% on dev:4242.
    await collector.collect({
      scope: makeScope({ workspacePath: '/tmp/ext-vol/repo' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.deepEqual(historyStore.query('10m', now).disk.avg, [42])

    // 2. Switch to remote while local workspace path disappears (statDev -> null, disk unavailable).
    // Also closes panel mid-discovery -> MUST NOT call plugin logs or diagnostics memory,
    // AND MUST NOT wipe prior 42% disk history!
    statReturnsNull = true
    now += 6_000
    await collector.collect({
      scope: makeScope({
        isRemote: true,
        hostConfirmedLocal: false,
        hostId: 'runtime:env-x',
        hostLabel: 'RemoteX',
        environmentId: 'env-x'
      }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.deepEqual(remoteCliCalls, ['plugin list --json --environment env-x'])
    assert.equal(historyStore.getDiskVolumeKey(), 'dev:4242')
    assert.equal(historyStore.query('10m', now).disk.avg[0], 42)
  })
})
