import assert from 'node:assert/strict'
import type os from 'node:os'
import { describe, it } from 'node:test'
import {
  buildScopeKey,
  type ActiveScope,
  type BlockSnapshot,
  type BlockViewHelpers
} from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import {
  createMachineCollector,
  MACHINE_COLLECTOR_TIMEOUT_MS,
  MACHINE_POLL_INTERVAL_MS,
  REMOTE_UNAVAILABLE_MESSAGE
} from '../../src/blocks/machine/collector.ts'
import {
  computeCpuPercent,
  formatBytesGb,
  parseDarwinVmStat,
  parseDfOutput,
  parseLinuxMeminfo,
  sampleLocalVitals
} from '../../src/blocks/machine/local-vitals.ts'
import type { MachineBlockData } from '../../src/blocks/machine/types.ts'
import { createMachineView, getMachineMetricTone } from '../../src/blocks/machine/view.ts'

class FakeElement {
  readonly tagName: string
  className = ''
  style: Record<string, string> = {}
  children: FakeElement[] = []
  parentNode: FakeElement | null = null
  private _textContent = ''
  private attrs = new Map<string, string>()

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
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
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

function makeHelpers(): BlockViewHelpers {
  return {
    openExternal: async () => ({ opened: true }),
    requestRefresh: async () => {},
    getStorage: async () => null,
    setStorage: async () => {}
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
})

describe('Block 6: Machine collector & fault isolation', () => {
  it('isolates single df failure so CPU (on valid delta) and Memory remain available, and degrades failed vm_stat/meminfo to N/A', async () => {
    const gib = 1024 ** 3
    const bus = new ContextBus('rt-test')
    let cpuTick = 0
    let currentTime = 1_700_000_000_000
    const collector = createMachineCollector({
      now: () => currentTime,
      deps: {
        platform: 'darwin',
        cpus: () => {
          cpuTick += 1
          return cpuTick === 1
            ? [makeCpuInfo(200, 50, 750)]
            : [makeCpuInfo(350, 150, 1500)]
        },
        loadavg: () => [1.25, 1.1, 0.95],
        totalmem: () => 16 * gib,
        freemem: () => 64 * 1024 * 1024,
        runCommand: async (command) => {
          if (command === 'df') {
            throw new Error('df timed out')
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
    assert.equal(collector.keepAliveWhenPanelClosed, false)
    assert.equal(collector.refreshOnScopeChange, true)
    assert.equal(collector.timeoutMs, MACHINE_COLLECTOR_TIMEOUT_MS)

    // First collect establishes CPU baseline (must not fabricate % from boot lifetime or loadavg).
    const warmup = await collector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(warmup.data?.cpu.available, false)
    assert.equal(warmup.data?.cpu.valueText, 'N/A')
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

    assert.equal(result.status, 'degraded')
    assert.equal(result.degradedReason, 'Disk unavailable')
    assert.equal(result.data?.state, 'local')
    assert.equal(result.data?.cpu.available, true)
    assert.equal(result.data?.cpu.percent, 25)
    assert.equal(result.data?.cpu.valueText, '25%')
    assert.equal(result.data?.memory.available, true)
    assert.equal(result.data?.disk.available, false)
    assert.equal(result.data?.disk.percent, null)
    assert.equal(result.data?.disk.valueText, 'N/A')

    // After > 30s sleep gap, stale CPU baseline expires cleanly to N/A instead of sleep-long average.
    currentTime += 45_000
    const postSleep = await collector.collect({
      scope: makeScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(postSleep.data?.cpu.available, false)
    assert.equal(postSleep.data?.cpu.valueText, 'N/A')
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
          return { stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/d 1000 400 600 40% /' }
        }
      }
    })
    assert.equal(darwinMemFail.memory.available, false)
    assert.equal(darwinMemFail.memory.valueText, 'N/A')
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

  it('returns remote-unavailable with data=null in 0 ms without invoking local commands', async () => {
    const bus = new ContextBus('rt-test')
    let commandCalls = 0
    const collector = createMachineCollector({
      now: () => 1_700_000_000_000,
      deps: {
        runCommand: async () => {
          commandCalls += 1
          return { stdout: '' }
        }
      }
    })

    const startedAt = Date.now()
    const remoteRes = await collector.collect({
      scope: makeScope({ isRemote: true, hostConfirmedLocal: false, hostLabel: 'remote-box' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    const elapsedMs = Date.now() - startedAt

    assert.ok(elapsedMs < 20, `Expected 0 ms return, got ${elapsedMs}ms`)
    assert.equal(commandCalls, 0)
    assert.equal(remoteRes.status, 'degraded')
    assert.equal(remoteRes.degradedReason, REMOTE_UNAVAILABLE_MESSAGE)
    assert.equal(remoteRes.data, null)

    // Unconfirmed local host must also return degraded data=null without running commands.
    const unconfirmed = await collector.collect({
      scope: makeScope({ isRemote: false, hostConfirmedLocal: false }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(commandCalls, 0)
    assert.equal(unconfirmed.status, 'degraded')
    assert.equal(unconfirmed.data, null)
    collector.dispose?.()
  })

  it('completes a live local sample in under 50 ms', async () => {
    // Capture a first baseline sample, wait 15ms for OS CPU ticks, then measure live sampling latency.
    const warmup = await sampleLocalVitals({ targetPath: process.cwd(), prevCpuSample: null })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const startedAt = performance.now()
    const sample = await sampleLocalVitals({
      targetPath: process.cwd(),
      prevCpuSample: warmup.cpuSample
    })
    const elapsedMs = performance.now() - startedAt

    assert.ok(elapsedMs < 50, `Expected live sample < 50 ms, got ${elapsedMs.toFixed(2)} ms`)
    assert.equal(sample.cpu.available, true)
    assert.equal(sample.memory.available, true)
    assert.equal(sample.disk.available, true)
  })
})

describe('Block 6: Machine view', () => {
  it('renders 3 MeterBar rows with correct warning/danger thresholds, tooltip, and textContent escaping', () => {
    assert.equal(getMachineMetricTone('cpu', 79.9), 'normal')
    assert.equal(getMachineMetricTone('cpu', 80), 'warning')
    assert.equal(getMachineMetricTone('cpu', 90), 'danger')
    assert.equal(getMachineMetricTone('memory', 84.9), 'normal')
    assert.equal(getMachineMetricTone('memory', 85), 'warning')
    assert.equal(getMachineMetricTone('memory', 92), 'danger')
    assert.equal(getMachineMetricTone('disk', 89.9), 'normal')
    assert.equal(getMachineMetricTone('disk', 90), 'warning')
    assert.equal(getMachineMetricTone('disk', 95), 'danger')

    const { doc, createRoot } = createFakeDocument()
    const view = createMachineView({ documentRef: doc })
    const container = createRoot()

    // Simulate an existing PanelShell degraded banner that view must preserve
    const banner = doc.createElement('div') as unknown as FakeElement
    banner.setAttribute('data-shell-banner', 'true')
    banner.textContent = 'Degraded banner'
    container.appendChild(banner)

    const data: MachineBlockData = {
      state: 'local',
      hostLabel: '<img src=x onerror=alert(1)>',
      cpu: { available: true, percent: 84, valueText: '84%' },
      memory: { available: true, percent: 94, valueText: '15.0/16 GB' },
      disk: { available: false, percent: null, valueText: '<script>N/A</script>' },
      loadAvg: [2.15, 1.8, 1.4],
      sampledAt: Date.UTC(2026, 11, 28, 12, 34, 56)
    }

    view.render(container as unknown as HTMLElement, makeSnapshot(data, { status: 'degraded' }), makeHelpers())

    // Existing PanelShell banner preserved
    assert.ok(container.findOne((el) => el.getAttribute('data-shell-banner') === 'true'))
    assert.ok(container.findOne((el) => el.getAttribute('data-machine-root') === 'true'))

    const rows = container.findAll((el) => el.className.includes('sc-meter-row'))
    assert.equal(rows.length, 3)

    assert.equal(rows[0]?.getAttribute('data-tone'), 'warning')
    assert.equal(rows[1]?.getAttribute('data-tone'), 'danger')
    assert.equal(rows[2]?.getAttribute('data-tone'), 'normal')
    assert.equal(rows[2]?.findOne((el) => el.className === 'sc-meter-fill')?.style.width, '0%')
    assert.equal(rows[2]?.findOne((el) => el.className === 'sc-meter-value')?.textContent, '<script>N/A</script>')

    const tooltip = rows[0]?.getAttribute('title') ?? ''
    assert.ok(tooltip.includes('Load: 2.15 / 1.80 / 1.40'))
    assert.ok(tooltip.includes('2026-12-28 12:34:56 UTC'))

    // Remote state displays honest muted notice
    view.render(
      container as unknown as HTMLElement,
      makeSnapshot({
        state: 'remote-unavailable',
        hostLabel: 'remote-box',
        cpu: { available: false, percent: null, valueText: 'N/A' },
        memory: { available: false, percent: null, valueText: 'N/A' },
        disk: { available: false, percent: null, valueText: 'N/A' },
        loadAvg: null,
        sampledAt: Date.UTC(2026, 11, 28, 12, 34, 56)
      }, { status: 'degraded' }),
      makeHelpers()
    )
    assert.equal(container.findAll((el) => el.className.includes('sc-meter-row')).length, 0)
    const remoteEl = container.findOne((el) => el.className.includes('sc-machine-remote'))
    assert.equal(remoteEl?.textContent, REMOTE_UNAVAILABLE_MESSAGE)
  })
})
