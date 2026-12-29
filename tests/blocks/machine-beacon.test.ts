import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  HOST_BEACON_MAX_BYTES,
  HOST_BEACON_PREFIX,
  RemoteHostBeaconReader,
  encodeHostBeacon,
  isHostBeaconFresh,
  parseHostBeaconLine,
  sanitizeBeaconArch,
  sanitizeBeaconBrand
} from '../../src/blocks/machine/beacon.ts'
import type { HostChipInfo } from '../../src/blocks/machine/types.ts'

describe('SC_HOST1 beacon allowlists, encoding & parsing', () => {
  it('accepts only canonical hardware brands and rejects paths, hostnames, emails, URLs, and arbitrary strings', () => {
    assert.equal(sanitizeBeaconBrand('Apple M1'), 'Apple M1')
    assert.equal(sanitizeBeaconBrand('Apple M2 Max'), 'Apple M2 Max')
    assert.equal(sanitizeBeaconBrand('Apple M4'), 'Apple M4')
    assert.equal(sanitizeBeaconBrand('Apple M4 Pro'), 'Apple M4 Pro')
    assert.equal(sanitizeBeaconBrand('Apple M4 Ultra'), 'Apple M4 Ultra')
    assert.equal(sanitizeBeaconBrand('Intel(R) Core(TM) i9-14900K'), 'Intel Core i9')
    assert.equal(sanitizeBeaconBrand('Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz'), 'Intel Core i9')
    assert.equal(sanitizeBeaconBrand('Intel Core i5'), 'Intel Core i5')
    assert.equal(sanitizeBeaconBrand('Intel Core Ultra 7 155H'), 'Intel Core Ultra 7')
    assert.equal(sanitizeBeaconBrand('Intel(R) Xeon(R) Gold 6330'), 'Intel Xeon')
    assert.equal(sanitizeBeaconBrand('Intel(R) Xeon(R) Gold 6330 CPU @ 2.00GHz'), 'Intel Xeon')
    assert.equal(sanitizeBeaconBrand('AMD Ryzen 9 7950X'), 'AMD Ryzen 9')
    assert.equal(sanitizeBeaconBrand('AMD Ryzen 5'), 'AMD Ryzen 5')
    assert.equal(sanitizeBeaconBrand('AMD EPYC 9654'), 'AMD EPYC')
    assert.equal(sanitizeBeaconBrand('AMD Ryzen Threadripper 7980X'), 'AMD Threadripper')
    assert.equal(sanitizeBeaconBrand('Apple Silicon'), 'Apple Silicon')
    assert.equal(sanitizeBeaconBrand('ARM64'), 'ARM64')
    assert.equal(sanitizeBeaconBrand('x86_64'), 'x86_64')

    const rejected = [
      '',
      '   ',
      null,
      undefined,
      '../private/data',
      'dev-box.local',
      'demo_user',
      '/Users/demo/project',
      'C:\\Users\\demo',
      'user@example.com',
      'Intel Core i7 user@example.com',
      'Intel(R) Core(TM) i7-9700K @ admin@corp.local',
      'https://example.com/status',
      'Apple M4 dev-box.local',
      'Intel Core i7 /Users/alice',
      'Custom Workstation CPU',
      'Apple M4\nInjected'
    ]
    for (const candidate of rejected) {
      assert.equal(sanitizeBeaconBrand(candidate), undefined, `should reject: ${String(candidate)}`)
    }
  })

  it('strictly whitelists arch enum values', () => {
    assert.equal(sanitizeBeaconArch('arm64'), 'arm64')
    assert.equal(sanitizeBeaconArch('x64'), 'x64')
    assert.equal(sanitizeBeaconArch('ia32'), 'ia32')
    assert.equal(sanitizeBeaconArch('arm'), 'arm')
    assert.equal(sanitizeBeaconArch('mips'), 'other')
    assert.equal(sanitizeBeaconArch('dev-box.local'), 'other')
    assert.equal(sanitizeBeaconArch(null), 'other')
  })

  it('round-trips a full beacon under 512 UTF-8 bytes and reconstructs HostChipInfo deterministically', () => {
    const gib = 1024 ** 3
    const chip: HostChipInfo = {
      brand: 'Apple M4 Pro',
      summary: 'ignored arbitrary summary',
      detail: 'ignored /Users/demo detail',
      cpuCores: 14,
      perfCores: 10,
      effCores: 4,
      gpuCores: 20,
      arch: 'arm64'
    }
    const ts = Date.UTC(2026, 11, 29, 12, 0, 0)
    const encoded = encodeHostBeacon({
      ts,
      iv: 5_000,
      chip,
      cpu: { available: true, percent: 27.4, valueText: '27%' },
      gpu: { available: true, percent: 12.6, valueText: '13%' },
      memory: {
        available: true,
        percent: 62.5,
        valueText: '30 / 48 GB',
        usedBytes: 30 * gib,
        totalBytes: 48 * gib
      },
      disk: {
        available: true,
        percent: 45.2,
        valueText: '452 / 1000 GB',
        usedBytes: 452 * gib,
        totalBytes: 1000 * gib
      },
      loadAvg: [1.234, 2.345, 3.456]
    })

    assert.ok(encoded)
    assert.ok(encoded.startsWith(HOST_BEACON_PREFIX))
    assert.ok(Buffer.byteLength(encoded, 'utf8') <= HOST_BEACON_MAX_BYTES)
    assert.ok(!encoded.includes('ignored'))
    assert.ok(!encoded.includes('/Users/'))

    const parsed = parseHostBeaconLine(encoded)
    assert.ok(parsed)
    assert.equal(parsed.ts, ts)
    assert.equal(parsed.iv, 5_000)
    assert.equal(parsed.cpu.available, true)
    assert.equal(parsed.cpu.percent, 27.4)
    assert.equal(parsed.gpu.available, true)
    assert.equal(parsed.gpu.percent, 12.6)
    assert.equal(parsed.memory.available, true)
    assert.equal(parsed.memory.percent, 62.5)
    assert.equal(parsed.disk.available, true)
    assert.equal(parsed.disk.percent, 45.2)
    assert.deepEqual(parsed.loadAvg, [1.23, 2.35, 3.46])
    assert.equal(parsed.chip?.brand, 'Apple M4 Pro')
    assert.equal(parsed.chip?.summary, 'Apple M4 Pro · 14C (10P+4E) / 20G')
    assert.equal(parsed.chip?.detail, 'Apple M4 Pro · 14C (10P+4E) / 20G · arm64 · 48 GB')

    // Prefix wrapper from host log output parses cleanly too.
    const wrapped = parseHostBeaconLine(`[info] ${encoded}`)
    assert.ok(wrapped)
    assert.equal(wrapped.ts, ts)
  })

  it('rejects non-allowlisted iv values, hostile brands, out-of-range numbers, and oversized lines', () => {
    const ts = Date.UTC(2026, 11, 29, 12, 0, 0)

    // Non-allowlisted iv rejected
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":1,"ts":${ts},"iv":1000,"cpu":10}`), null)
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":1,"ts":${ts},"iv":999999,"cpu":10}`), null)
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":1,"ts":${ts},"iv":8000,"cpu":10}`), null)

    // Wrong version / invalid ts / malformed JSON
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":2,"ts":${ts},"iv":5000,"cpu":10}`), null)
    assert.equal(parseHostBeaconLine('SC_HOST1 {"v":1,"ts":0,"iv":5000,"cpu":10}'), null)
    assert.equal(parseHostBeaconLine('SC_HOST1 {not-json'), null)

    // Out-of-bounds percentages or negative metrics
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":1,"ts":${ts},"iv":5000,"cpu":101}`), null)
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":1,"ts":${ts},"iv":5000,"gpu":-1}`), null)
    assert.equal(parseHostBeaconLine(`SC_HOST1 {"v":1,"ts":${ts},"iv":5000,"load":[-1,0,0]}`), null)

    // Oversized UTF-8 beacon (> 512 bytes) rejected
    const oversized = `SC_HOST1 {"v":1,"ts":${ts},"iv":5000,"b":"${'é'.repeat(300)}"}`
    assert.ok(Buffer.byteLength(oversized, 'utf8') > HOST_BEACON_MAX_BYTES)
    assert.equal(parseHostBeaconLine(oversized), null)

    // Hostile brand string is omitted rather than surfaced in reconstructed chip info
    const hostile = parseHostBeaconLine(
      `SC_HOST1 {"v":1,"ts":${ts},"iv":60000,"b":"dev-box.local","a":"arm64","cc":8,"cpu":15}`
    )
    assert.ok(hostile)
    assert.equal(hostile.iv, 60_000)
    assert.equal(hostile.chip?.brand, null)
    assert.equal(hostile.chip?.summary, '8C')
    assert.ok(!JSON.stringify(hostile.chip).includes('dev-box.local'))

    // encodeHostBeacon coerces unknown iv to 5000
    const coerced = encodeHostBeacon({ ts, iv: 12_345, cpu: { available: true, percent: 50, valueText: '50%' } })
    assert.ok(coerced)
    assert.equal(parseHostBeaconLine(coerced)?.iv, 5_000)
  })

  it('evaluates beacon freshness across 5 s, 60 s, and clock-skew windows', () => {
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0)

    // iv: 5000 -> freshness window is max(25s, 15s) = 25s
    assert.equal(isHostBeaconFresh({ ts: nowMs - 20_000, iv: 5_000 }, nowMs), true)
    assert.equal(isHostBeaconFresh({ ts: nowMs - 25_000, iv: 5_000 }, nowMs), true)
    assert.equal(isHostBeaconFresh({ ts: nowMs - 30_000, iv: 5_000 }, nowMs), false)

    // iv: 60000 -> freshness window is max(25s, 180s) = 180s
    assert.equal(isHostBeaconFresh({ ts: nowMs - 120_000, iv: 60_000 }, nowMs), true)
    assert.equal(isHostBeaconFresh({ ts: nowMs - 180_000, iv: 60_000 }, nowMs), true)
    assert.equal(isHostBeaconFresh({ ts: nowMs - 200_000, iv: 60_000 }, nowMs), false)

    // Future clock skew bounded at +60s
    assert.equal(isHostBeaconFresh({ ts: nowMs + 45_000, iv: 5_000 }, nowMs), true)
    assert.equal(isHostBeaconFresh({ ts: nowMs + 65_000, iv: 5_000 }, nowMs), false)
  })
})

describe('RemoteHostBeaconReader', () => {
  it('discovers plugins with 5 min / 60 s caching, parses object lines, selects newest running copy, and passes priority high', async () => {
    let nowMs = 1_700_000_000_000
    const calls: Array<{ args: readonly string[]; priority?: string; timeoutMs?: number }> = []
    const beaconOlder = encodeHostBeacon({
      ts: nowMs - 10_000,
      iv: 5_000,
      cpu: { available: true, percent: 12, valueText: '12%' }
    })!
    const beaconNewer = encodeHostBeacon({
      ts: nowMs - 2_000,
      iv: 5_000,
      cpu: { available: true, percent: 48, valueText: '48%' }
    })!

    const reader = new RemoteHostBeaconReader({
      now: () => nowMs,
      runOrcaJson: async <T>(
        args: readonly string[],
        opts?: { readonly timeoutMs?: number; readonly priority?: 'high' | 'normal' }
      ) => {
        calls.push({ args, priority: opts?.priority, timeoutMs: opts?.timeoutMs })
        if (args[0] === 'plugin' && args[1] === 'list') {
          if (args.includes('env-empty')) {
            return { ok: true, result: { plugins: [{ pluginKey: 'local.other', status: 'running' }] } } as T
          }
          return {
            ok: true,
            result: {
              plugins: [
                { pluginKey: 'org.other-plugin', status: 'running' },
                { pluginKey: 'local.summary-card', status: 'running' },
                { pluginKey: 'gh.summary-card', status: 'running' },
                { pluginKey: 'idle.summary-card', status: 'stopped' }
              ]
            }
          } as T
        }
        if (args[0] === 'plugin' && args[1] === 'logs') {
          const pluginKey = args[2]
          if (pluginKey === 'local.summary-card') {
            return {
              ok: true,
              result: {
                pluginKey,
                lines: [
                  { ts: nowMs - 15_000, level: 'info', line: 'normal startup log' },
                  { ts: nowMs - 10_000, level: 'info', line: beaconOlder },
                  { ts: nowMs - 10_000, level: 'info', line: 'SC_HOST1 {corrupt' }
                ]
              }
            } as T
          }
          return {
            ok: true,
            result: {
              pluginKey,
              lines: [beaconNewer, beaconNewer]
            }
          } as T
        }
        throw new Error(`unexpected args: ${args.join(' ')}`)
      }
    })

    const res1 = await reader.read('env-mac', { deadlineAt: Date.now() + 3_100 })
    assert.equal(res1.pluginKey, 'gh.summary-card')
    assert.equal(res1.latest?.cpu.percent, 48)
    assert.equal(res1.samples.length, 1) // deduplicated by ts
    assert.ok(calls.every((c) => c.priority === 'high'))
    // 1 list + 2 running log reads (idle copy skipped because a running copy was fresh)
    assert.equal(calls.length, 3)

    // Within 5 min cache TTL, plugin list is NOT re-called.
    nowMs += 60_000
    await reader.read('env-mac', { deadlineAt: Date.now() + 3_100 })
    const listCalls = calls.filter((c) => c.args[1] === 'list')
    assert.equal(listCalls.length, 1)

    // After 5 min, plugin list IS refreshed.
    nowMs += 5 * 60_000
    await reader.read('env-mac', { deadlineAt: Date.now() + 3_100 })
    assert.equal(calls.filter((c) => c.args[1] === 'list').length, 2)

    // Empty plugin list caches for 60 s only.
    const emptyRes1 = await reader.read('env-empty', { deadlineAt: Date.now() + 3_100 })
    assert.equal(emptyRes1.latest, null)
    const emptyListBefore = calls.filter((c) => c.args[1] === 'list' && c.args.includes('env-empty')).length
    assert.equal(emptyListBefore, 1)

    nowMs += 30_000
    await reader.read('env-empty', { deadlineAt: Date.now() + 3_100 })
    assert.equal(calls.filter((c) => c.args[1] === 'list' && c.args.includes('env-empty')).length, 1)

    nowMs += 31_000
    await reader.read('env-empty', { deadlineAt: Date.now() + 3_100 })
    assert.equal(calls.filter((c) => c.args[1] === 'list' && c.args.includes('env-empty')).length, 2)
  })

  it('caps discovery timeout and stops when deadline is exhausted so Basic fallback retains budget', async () => {
    const timeouts: number[] = []
    const reader = new RemoteHostBeaconReader({
      maxDiscoveryTimeoutMs: 1_200,
      runOrcaJson: async <T>(_args: readonly string[], opts?: { readonly timeoutMs?: number }) => {
        if (opts?.timeoutMs !== undefined) {
          timeouts.push(opts.timeoutMs)
        }
        throw new Error('timeout')
      }
    })

    const res = await reader.read('env-slow', { deadlineAt: Date.now() + 3_100 })
    assert.equal(res.latest, null)
    assert.equal(timeouts.length, 1)
    assert.ok(timeouts[0]! <= 1_200)

    const exhaustedRes = await reader.read('env-slow', { deadlineAt: Date.now() - 10 })
    assert.equal(exhaustedRes.latest, null)
    assert.equal(exhaustedRes.exhausted, true)
    assert.equal(timeouts.length, 1)
  })

  it('stops before plugin logs when shouldContinue becomes false mid-discovery', async () => {
    let panelOpen = true
    const calls: string[] = []
    const reader = new RemoteHostBeaconReader({
      runOrcaJson: async <T>(args: readonly string[]) => {
        calls.push(args.join(' '))
        if (args[0] === 'plugin' && args[1] === 'list') {
          panelOpen = false
          return {
            ok: true,
            result: { plugins: [{ pluginKey: 'local.summary-card', status: 'running' }] }
          } as T
        }
        throw new Error('plugin logs must not be called after panel closes')
      }
    })
    const res = await reader.read('env-close', {
      deadlineAt: Date.now() + 3_000,
      shouldContinue: () => panelOpen
    })
    assert.equal(res.latest, null)
    assert.equal(calls.length, 1)
  })
})
