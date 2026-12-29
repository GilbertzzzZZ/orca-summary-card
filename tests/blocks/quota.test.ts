import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  buildScopeKey,
  GLOBAL_SCOPE_KEY,
  type ActiveScope,
  type BlockSnapshot,
  type BlockViewHelpers
} from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import {
  createQuotaCollector,
  DEFAULT_QUOTA_CACHE_TTL_MS,
  DEFAULT_QUOTA_IDLE_POLL_INTERVAL_MS
} from '../../src/blocks/quota/collector.ts'
import {
  AGENT_TO_PROVIDER_KEY,
  computeTimeRemainingPercent,
  formatAccountLabel,
  formatCompactQuotaWindowLabel,
  formatCountdown,
  normalizeEpochMs,
  parseAccountListRateLimits
} from '../../src/blocks/quota/rate-limits-parser.ts'
import {
  createQuotaView,
  formatCompactQuotaLabel,
  QUOTA_DISPLAY_MODE_STORAGE_KEY
} from '../../src/blocks/quota/view.ts'
import type { QuotaBlockData } from '../../src/blocks/quota/types.ts'

class FakeElement {
  readonly tagName: string
  className = ''
  style: Record<string, string> = {}
  children: FakeElement[] = []
  parentNode: FakeElement | null = null
  private _textContent = ''
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<() => void>>()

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

  removeAttribute(name: string): void {
    this.attrs.delete(name)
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

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  click(): void {
    this.dispatch('click')
  }

  dispatch(event: string): void {
    const list = this.listeners.get(event) ?? []
    for (const fn of list) {
      fn()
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

function makeHelpers(overrides: Partial<{
  storage: Map<string, unknown>
  onRefresh: (blockId: string) => void
  getStorageImpl: <T>(key: string) => Promise<T | null>
  setStorageImpl: (key: string, value: unknown) => Promise<void>
}> = {}): BlockViewHelpers {
  const storage = overrides.storage ?? new Map<string, unknown>()
  return {
    openExternal: async () => ({ opened: true }),
    requestRefresh: async (blockId) => {
      overrides.onRefresh?.(blockId)
    },
    getStorage:
      overrides.getStorageImpl ??
      (async <T>(key: string) => (storage.has(key) ? (storage.get(key) as T) : null)),
    setStorage:
      overrides.setStorageImpl ??
      (async (key: string, value: unknown) => {
        storage.set(key, value)
      })
  }
}

function makeSnapshot(data: QuotaBlockData | null, overrides: Partial<BlockSnapshot<QuotaBlockData>> = {}): BlockSnapshot<QuotaBlockData> {
  return {
    blockId: 'quota',
    status: 'ready',
    scopeKey: GLOBAL_SCOPE_KEY,
    generation: 1,
    version: 1,
    updatedAt: 1_700_000_000_000,
    data,
    ...overrides
  }
}

function createSampleAccountListPayload(nowMs: number): Record<string, unknown> {
  const nowSec = Math.floor(nowMs / 1000)
  return {
    ok: true,
    result: {
      claude: {
        systemDefaultEmail: 'user-b@example.com',
        activeAccountId: 'claude-acc-1',
        accounts: [{ id: 'claude-acc-1', email: 'user-b@example.com' }]
      },
      codex: {
        systemDefault: { email: 'user-c@example.com' }
      },
      antigravity: {
        currentAccount: { email: 'user-a@example.com' }
      },
      rateLimits: {
        claude: {
          provider: 'claude',
          status: 'ok',
          planType: 'Pro',
          updatedAt: nowMs - 10_000,
          session: {
            usedPercent: 3,
            windowMinutes: 300,
            resetsAt: nowSec + 4 * 3600 + 12 * 60
          },
          weekly: {
            usedPercent: 54.3,
            windowMinutes: 10_080,
            resetsAt: nowMs + (2 * 86400 + 5 * 3600) * 1000
          }
        },
        codex: {
          provider: 'codex',
          status: 'ready',
          planType: 'ProLite',
          weekly: {
            usedPercent: 3,
            windowMinutes: 10_080,
            resetsAt: nowSec + 6 * 86400 + 14 * 3600
          },
          rateLimitResetCredits: {
            availableCount: 2,
            nextExpiresAt: nowSec + 12 * 86400
          }
        },
        antigravity: {
          provider: 'antigravity',
          status: 'ok',
          buckets: [
            { id: 'gem-5h', name: 'Gemini 5h', usedPercent: 5, windowMinutes: 300, resetsAt: nowMs + (3 * 3600 + 54 * 60) * 1000 },
            { id: 'gem-7d', name: 'Gemini 7d', usedPercent: 22, windowMinutes: 10_080, resetsAt: nowMs + (3 * 86400 + 18 * 3600) * 1000 },
            { id: '3p-5h', group: '3P', windowName: '5h', usedPercent: 0, windowMinutes: 300, resetsAt: null },
            { id: '3p-7d', group: '3P', windowName: '7d', usedPercent: 13, windowMinutes: 10_080, resetsAt: nowMs + (1 * 86400 + 20 * 3600) * 1000 }
          ]
        },
        copilot: {
          provider: 'copilot',
          status: 'ok',
          planType: 'Individual',
          buckets: [
            { id: 'premium', group: 'Premium', windowName: 'Monthly', usedPercent: 85, windowMinutes: 43_200, resetsAt: nowMs + 10 * 86400 * 1000 }
          ],
          usageMetadata: {
            account: { email: 'user-d@example.com' }
          }
        },
        deepseek: {
          provider: 'deepseek',
          status: 'ok',
          prepaidBalance: {
            amount: 12.5,
            currency: 'USD'
          }
        },
        opencodeGo: {
          provider: 'opencodeGo',
          status: 'ok',
          apiSpend: {
            todayUsd: 1.42
          },
          usageMetadata: {
            apiKeyBilling: true,
            account: { id: 'account-e' }
          }
        },
        kimi: {
          provider: 'kimi',
          status: 'error',
          error: 'Rate limit endpoint unavailable'
        },
        grok: {
          provider: 'grok',
          status: 'unavailable'
        }
      }
    }
  }
}

describe('Block 5: Quota parser & helpers', () => {
  const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)

  it('maps all 14 native providers and common aliases', () => {
    const canonical = [
      'claude',
      'codex',
      'gemini',
      'opencodeGo',
      'kimi',
      'minimax',
      'grok',
      'antigravity',
      'cursor',
      'copilot',
      'zcode',
      'muse',
      'deepseek',
      'mistralVibe'
    ]
    for (const key of canonical) {
      assert.equal(AGENT_TO_PROVIDER_KEY[key], key)
    }
    assert.equal(AGENT_TO_PROVIDER_KEY['claude-code'], 'claude')
    assert.equal(AGENT_TO_PROVIDER_KEY['gemini-cli'], 'gemini')
    assert.equal(AGENT_TO_PROVIDER_KEY['opencode'], 'opencodeGo')
    assert.equal(AGENT_TO_PROVIDER_KEY['mistral'], 'mistralVibe')
  })

  it('parses Claude, Codex, Antigravity, Copilot, DeepSeek, OpenCode Go, and error/unavailable providers', () => {
    const parsed = parseAccountListRateLimits(createSampleAccountListPayload(nowMs), nowMs)

    // Claude: 5H + 7D, full email preserved, seconds & ms resetsAt normalized
    const claude = parsed.providers.claude
    assert.ok(claude)
    assert.equal(claude.displayName, 'Claude')
    assert.equal(claude.planType, 'Pro')
    assert.equal(claude.accountLabel, 'user-b@example.com')
    assert.equal(claude.kind, 'windows')
    assert.equal(claude.bars.length, 2)
    assert.equal(claude.bars[0]?.label, '5H')
    assert.equal(claude.bars[0]?.usedPercent, 3)
    assert.equal(claude.bars[0]?.remainingPercent, 97)
    assert.equal(claude.bars[0]?.resetsAt, nowMs + (4 * 3600 + 12 * 60) * 1000)
    assert.equal(claude.bars[1]?.label, '7D')
    assert.equal(claude.bars[1]?.remainingPercent, 45.7)

    // Codex: weekly (7D) + reset credits + full email preserved
    const codex = parsed.providers.codex
    assert.ok(codex)
    assert.equal(codex.status, 'ok')
    assert.equal(codex.accountLabel, 'user-c@example.com')
    assert.deepEqual(codex.resetCredits, {
      availableCount: 2,
      nextExpiresAt: nowMs + 12 * 86400 * 1000
    })

    // Antigravity: 4 buckets with name and group+windowName labels, full email preserved
    const ag = parsed.providers.antigravity
    assert.ok(ag)
    assert.equal(ag.accountLabel, 'user-a@example.com')
    assert.deepEqual(
      ag.bars.map((b) => b.label),
      ['Gemini 5h', 'Gemini 7d', '3P 5h', '3P 7d']
    )
    assert.equal(ag.bars[1]?.remainingPercent, 78)

    // Copilot: buckets + usageMetadata full email label
    const copilot = parsed.providers.copilot
    assert.ok(copilot)
    assert.equal(copilot.accountLabel, 'user-d@example.com')
    assert.equal(copilot.bars[0]?.label, 'Premium Monthly')
    assert.equal(copilot.bars[0]?.remainingPercent, 15)

    // DeepSeek: prepaid balance
    const deepseek = parsed.providers.deepseek
    assert.ok(deepseek)
    assert.equal(deepseek.kind, 'prepaid')
    assert.equal(deepseek.summaryText, 'Balance: $12.50')

    // OpenCode Go: API spend / apiKeyBilling
    const opencodeGo = parsed.providers.opencodeGo
    assert.ok(opencodeGo)
    assert.equal(opencodeGo.kind, 'api-spend')
    assert.equal(opencodeGo.summaryText, 'Today API spend: $1.42')
    assert.equal(opencodeGo.accountLabel, 'account-e')

    // Error & unavailable providers
    assert.equal(parsed.providers.kimi?.status, 'error')
    assert.equal(parsed.providers.kimi?.errorMessage, 'Rate limit endpoint unavailable')
    assert.equal(parsed.providers.grok?.status, 'unavailable')

    // Tightest summary picks Copilot Premium Monthly (15% remaining)
    assert.deepEqual(parsed.tightestSummary, {
      available: true,
      provider: 'Copilot',
      windowLabel: 'Premium Monthly',
      remainingPercent: 15,
      resetsAt: nowMs + 10 * 86400 * 1000,
      stale: false,
      updatedAt: nowMs
    })
  })

  it('normalizes epoch timestamps, clamps percents, and formats countdowns & marker positions', () => {
    assert.equal(normalizeEpochMs(1_700_000_000), 1_700_000_000_000)
    assert.equal(normalizeEpochMs(1_700_000_000_000), 1_700_000_000_000)
    assert.equal(normalizeEpochMs(null), null)

    const clamped = parseAccountListRateLimits(
      {
        ok: true,
        result: {
          rateLimits: {
            claude: {
              status: 'ok',
              session: { usedPercent: 145, windowMinutes: 300 },
              weekly: { usedPercent: -12, windowMinutes: 10_080 }
            }
          }
        }
      },
      nowMs
    )
    assert.equal(clamped.providers.claude?.bars[0]?.usedPercent, 100)
    assert.equal(clamped.providers.claude?.bars[0]?.remainingPercent, 0)
    assert.equal(clamped.providers.claude?.bars[1]?.usedPercent, 0)
    assert.equal(clamped.providers.claude?.bars[1]?.remainingPercent, 100)

    assert.equal(formatCountdown(nowMs + (3 * 86400 + 18 * 3600) * 1000, nowMs), '3D 18H')
    assert.equal(formatCountdown(nowMs + (4 * 3600 + 12 * 60) * 1000, nowMs), '4H 12m')
    assert.equal(formatCountdown(nowMs + 28 * 60 * 1000, nowMs), '28m')
    assert.equal(formatCountdown(nowMs + 10_000, nowMs), '<1m')
    assert.equal(formatCountdown(null, nowMs), null)

    assert.equal(computeTimeRemainingPercent(nowMs + 150 * 60_000, 300, nowMs), 50)
    assert.equal(computeTimeRemainingPercent(nowMs + 600 * 60_000, 300, nowMs), 100)
    assert.equal(computeTimeRemainingPercent(nowMs - 10_000, 300, nowMs), 0)
    assert.equal(computeTimeRemainingPercent(nowMs + 1000, null, nowMs), null)
  })

  it('preserves full email labels up to 120 chars, formats compact uppercase window labels, and sorts 5H above 7D per group', () => {
    assert.equal(formatAccountLabel('  alice.smith@example.com  '), 'alice.smith@example.com')
    const longEmail = `${'a'.repeat(115)}@example.com`
    const clampedEmail = formatAccountLabel(longEmail)
    assert.ok(clampedEmail)
    assert.equal(clampedEmail.length, 120)
    assert.ok(clampedEmail.endsWith('…'))

    assert.equal(formatCompactQuotaWindowLabel('Gemini Models · Five Hour'), 'Gemini 5H')
    assert.equal(formatCompactQuotaWindowLabel('Gemini Models · Weekly'), 'Gemini 7D')
    assert.equal(formatCompactQuotaWindowLabel('Claude and GPT models · Five Hour'), 'Claude/GPT 5H')
    assert.equal(formatCompactQuotaWindowLabel('Claude and GPT models · Weekly'), 'Claude/GPT 7D')
    assert.equal(formatCompactQuotaWindowLabel('5h'), '5H')
    assert.equal(formatCompactQuotaWindowLabel('7d'), '7D')
    assert.equal(formatCompactQuotaWindowLabel('Weekly'), '7D')

    const parsed = parseAccountListRateLimits(
      {
        ok: true,
        result: {
          rateLimits: {
            antigravity: {
              provider: 'antigravity',
              status: 'ok',
              buckets: [
                { id: 'gem-7d', name: 'Gemini Models · Weekly', usedPercent: 22, windowMinutes: 10_080 },
                { id: '3p-7d', name: 'Claude and GPT models · Weekly', usedPercent: 13, windowMinutes: 10_080 },
                { id: 'gem-5h', name: 'Gemini Models · Five Hour', usedPercent: 5, windowMinutes: 300 },
                { id: '3p-5h', name: 'Claude and GPT models · Five Hour', usedPercent: 0, windowMinutes: 300 }
              ]
            }
          }
        }
      },
      nowMs
    )
    // Original full bar.label is preserved for tooltip/aria-label, while 5H is ordered before 7D inside each group.
    assert.deepEqual(
      parsed.providers.antigravity?.bars.map((b) => b.label),
      [
        'Gemini Models · Five Hour',
        'Gemini Models · Weekly',
        'Claude and GPT models · Five Hour',
        'Claude and GPT models · Weekly'
      ]
    )
    assert.deepEqual(
      parsed.providers.antigravity?.bars.map((b) => formatCompactQuotaWindowLabel(b.label)),
      ['Gemini 5H', 'Gemini 7D', 'Claude/GPT 5H', 'Claude/GPT 7D']
    )
  })
})

describe('Block 5: Quota collector', () => {
  it('publishes tightestSummary to ContextBus, reports honest local label, and handles unsupported agents', async () => {
    let clock = Date.UTC(2026, 11, 28, 12, 0, 0)
    const bus = new ContextBus('rt-test')
    const summaries: unknown[] = []
    bus.onQuotaSummaryChange((s) => summaries.push(s))

    const collector = createQuotaCollector({
      now: () => clock,
      fetchAccountList: async () => createSampleAccountListPayload(clock)
    })

    assert.equal(collector.id, 'quota')
    assert.equal(collector.pollIntervalMs, DEFAULT_QUOTA_CACHE_TTL_MS)
    assert.equal(collector.keepAliveWhenPanelClosed, true)
    assert.equal(collector.idlePollIntervalMs, DEFAULT_QUOTA_IDLE_POLL_INTERVAL_MS)

    const result = await collector.collect({
      scope: makeScope({ agent: 'claude-code' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(result.status, 'ready')
    assert.equal(result.data?.state, 'provider')
    assert.equal(result.data?.scopeHonestyNote, 'Local active account')
    assert.equal(result.data?.activeProvider?.providerKey, 'claude')
    assert.equal(result.data?.activeProvider?.accountLabel, 'user-b@example.com')
    assert.equal(summaries.length, 1)
    assert.equal(bus.getQuotaSummary()?.provider, 'Copilot')
    assert.equal(bus.getQuotaSummary()?.remainingPercent, 15)

    // Unsupported agent returns honest unsupported state from cache in 0 ms
    const unsupported = await collector.collect({
      scope: makeScope({ agent: 'custom-unknown-agent' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(unsupported.status, 'ready')
    assert.equal(unsupported.data?.state, 'unsupported')
    assert.equal(unsupported.data?.unsupportedAgent, 'custom-unknown-agent')

    collector.dispose?.()
  })

  it('falls back to most recent workspace agent or compact local provider summary when no single thread agent is set', async () => {
    const clock = Date.UTC(2026, 11, 28, 12, 0, 0)
    const bus = new ContextBus('rt-test')

    const withAgents = createQuotaCollector({
      now: () => clock,
      fetchAccountList: async () => createSampleAccountListPayload(clock),
      listWorkspaceAgents: async () => [
        { agent: 'claude', stateStartedAt: 100 },
        { agent: 'codex', stateStartedAt: 250 },
        { agent: null, stateStartedAt: 999 }
      ]
    })

    const picked = await withAgents.collect({
      scope: makeScope({ agent: null }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(picked.status, 'ready')
    assert.equal(picked.data?.state, 'provider')
    assert.equal(picked.data?.activeProvider?.providerKey, 'codex')
    withAgents.dispose?.()

    const noAgents = createQuotaCollector({
      now: () => clock,
      fetchAccountList: async () => createSampleAccountListPayload(clock),
      listWorkspaceAgents: async () => []
    })

    const summary = await noAgents.collect({
      scope: makeScope({ agent: null }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(summary.status, 'ready')
    assert.equal(summary.data?.state, 'summary')
    const rows = summary.data?.summaryProviders ?? []
    assert.equal(rows[0]?.providerKey, 'copilot')
    assert.equal(rows[0]?.tightestRemainingPercent, 15)
    assert.ok(rows.some((r) => r.providerKey === 'deepseek' && r.summaryText === 'Balance: $12.50'))
    assert.ok(!rows.some((r) => r.providerKey === 'kimi'))
    noAgents.dispose?.()
  })

  it('returns remote-unavailable immediately in 0 ms without leaking local quota', async () => {
    const clock = Date.UTC(2026, 11, 28, 12, 0, 0)
    const bus = new ContextBus('rt-test')
    let releaseFetch: () => void = () => {}
    const fetchPromise = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })

    const collector = createQuotaCollector({
      now: () => clock,
      fetchAccountList: async () => {
        await fetchPromise
        return createSampleAccountListPayload(clock)
      }
    })

    const startedAt = Date.now()
    const res = await collector.collect({
      scope: makeScope({ isRemote: true, hostConfirmedLocal: false, hostId: 'ssh:remote-box', agent: 'claude' }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    const elapsedMs = Date.now() - startedAt

    assert.ok(elapsedMs < 50, `Expected immediate return, got ${elapsedMs}ms`)
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.state, 'remote-unavailable')
    assert.equal(res.data?.scopeHonestyNote, 'Unavailable for remote account')
    assert.equal(res.data?.activeProvider, null)
    assert.equal(res.degradedReason, undefined)

    releaseFetch()
    collector.dispose?.()
  })

  it('preserves stale cache on refresh error and deduplicates concurrent fetches (single-flight)', async () => {
    let clock = Date.UTC(2026, 11, 28, 12, 0, 0)
    const bus = new ContextBus('rt-test')
    let fetchCount = 0
    let shouldFail = false
    let notifyUpdated = 0
    let resolvePending: ((value: unknown) => void) | null = null

    const collector = createQuotaCollector({
      now: () => clock,
      cacheTtlMs: 100_000,
      onCacheUpdated: () => {
        notifyUpdated += 1
      },
      fetchAccountList: async () => {
        fetchCount += 1
        if (shouldFail) {
          throw new Error('CLI timeout')
        }
        if (resolvePending) {
          return new Promise<unknown>((resolve) => {
            resolvePending = resolve
          })
        }
        return createSampleAccountListPayload(clock)
      }
    })

    // Initial concurrent calls across scopes share a single fetch
    resolvePending = () => {}
    const p1 = collector.collect({
      scope: makeScope({ agent: 'claude', generation: 1 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    const p2 = collector.collect({
      scope: makeScope({ agent: 'codex', generation: 2 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(fetchCount, 1)
    const complete = resolvePending as (value: unknown) => void
    resolvePending = null
    complete(createSampleAccountListPayload(clock))

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 'ready')
    assert.equal(r1.data?.activeProvider?.providerKey, 'claude')
    assert.equal(r2.status, 'ready')
    assert.equal(r2.data?.activeProvider?.providerKey, 'codex')
    assert.equal(notifyUpdated, 1)

    // Advance past TTL and make refresh fail; stale cache must be preserved
    clock += 120_000
    shouldFail = true
    const staleResult = await collector.collect({
      scope: makeScope({ agent: 'claude', generation: 3 }),
      signal: new AbortController().signal,
      bus,
      manual: true
    })
    assert.equal(fetchCount, 2)
    assert.equal(staleResult.status, 'degraded')
    assert.equal(staleResult.data?.stale, true)
    assert.equal(staleResult.data?.activeProvider?.providerKey, 'claude')
    assert.equal(bus.getQuotaSummary()?.stale, true)

    // Non-manual scope switch inside failure backoff window must not hammer CLI.
    const countBeforeBackoff = fetchCount
    await collector.collect({
      scope: makeScope({ agent: 'codex', generation: 4 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(fetchCount, countBeforeBackoff)

    // Invalid { ok: false } envelope must fail and preserve stale cache instead of wiping providers.
    const badEnvelopeCollector = createQuotaCollector({
      now: () => clock,
      cacheTtlMs: 100_000,
      fetchAccountList: async () =>
        fetchCount === countBeforeBackoff
          ? ((fetchCount += 1), createSampleAccountListPayload(clock))
          : { ok: false, error: 'daemon offline' }
    })
    const goodFirst = await badEnvelopeCollector.collect({
      scope: makeScope({ agent: 'claude', generation: 1 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(goodFirst.status, 'ready')

    // Healthy periodic expiry starts background refresh WITHOUT flashing status: 'degraded'.
    let releaseBg!: (v: unknown) => void
    let bgCalls = 0
    const healthyRefreshCollector = createQuotaCollector({
      now: () => clock,
      cacheTtlMs: 100_000,
      fetchAccountList: async () => {
        bgCalls += 1
        if (bgCalls === 1) {
          return createSampleAccountListPayload(clock)
        }
        return new Promise((resolve) => {
          releaseBg = resolve
        })
      }
    })
    await healthyRefreshCollector.collect({
      scope: makeScope({ agent: 'claude', generation: 1 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    clock += 105_000
    const duringBg = await healthyRefreshCollector.collect({
      scope: makeScope({ agent: 'claude', generation: 2 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(duringBg.status, 'ready')
    assert.equal(duringBg.data?.stale, false)
    releaseBg(createSampleAccountListPayload(clock))
    await Promise.resolve()

    const afterBadEnvelope = await badEnvelopeCollector.collect({
      scope: makeScope({ agent: 'claude', generation: 2 }),
      signal: new AbortController().signal,
      bus,
      manual: true
    })
    assert.equal(afterBadEnvelope.status, 'degraded')
    assert.equal(afterBadEnvelope.data?.activeProvider?.providerKey, 'claude')

    // Metadata keys like claudeTarget inside rateLimits must be ignored by parser.
    const withMeta = parseAccountListRateLimits(
      {
        ok: true,
        result: {
          rateLimits: {
            claude: { provider: 'claude', status: 'ok', session: { usedPercent: 10, windowMinutes: 300 } },
            claudeTarget: { runtime: 'host', wslDistro: null },
            codexTarget: { runtime: 'host', wslDistro: null }
          }
        }
      },
      clock
    )
    assert.deepEqual(Object.keys(withMeta.providers), ['claude'])

    // Cold-start failure must respect errorBackoffMs across rapid non-manual scope switches.
    let coldFails = 0
    const coldFailCollector = createQuotaCollector({
      now: () => clock,
      errorBackoffMs: 15_000,
      fetchAccountList: async () => {
        coldFails += 1
        throw new Error('cold CLI error')
      }
    })
    const cf1 = await coldFailCollector.collect({
      scope: makeScope({ agent: 'claude', generation: 1 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    const cf2 = await coldFailCollector.collect({
      scope: makeScope({ agent: 'codex', generation: 2 }),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(cf1.status, 'error')
    assert.equal(cf2.status, 'error')
    assert.equal(coldFails, 1)

    coldFailCollector.dispose?.()
    healthyRefreshCollector.dispose?.()
    badEnvelopeCollector.dispose?.()
    collector.dispose?.()
  })
})

describe('Block 5: Quota view', () => {
  it('renders provider SVG icon, full email, refresh SVG icon, dual fixed-width columns, and toggles Remaining <-> Used in place', async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    const { doc, createRoot } = createFakeDocument()
    const storage = new Map<string, unknown>()
    let refreshCount = 0
    const helpers = makeHelpers({
      storage,
      onRefresh: () => {
        refreshCount += 1
      }
    })

    const view = createQuotaView({ documentRef: doc, now: () => nowMs })
    assert.equal(view.title, 'AI Provider')
    const root = createRoot()
    const parsed = parseAccountListRateLimits(createSampleAccountListPayload(nowMs), nowMs)
    const data: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: parsed.providers.codex ?? null
    }

    view.render(root as unknown as HTMLElement, makeSnapshot(data), helpers)
    await Promise.resolve()

    // Provider SVG icon (16x16 native proportion) and plain badge (no square brackets)
    const providerIcon = root.findOne((el) => el.getAttribute('data-provider-icon') === 'codex')
    assert.ok(providerIcon)
    assert.equal(providerIcon.tagName, 'SVG')
    assert.equal(providerIcon.getAttribute('width'), '16')
    assert.equal(providerIcon.getAttribute('height'), '16')
    assert.equal(providerIcon.getAttribute('stroke'), 'none')
    const badgeEl = root.findOne((el) => el.className === 'sc-quota-provider')
    assert.equal(badgeEl?.textContent, 'Codex · ProLite')
    // Account label defaults to frosted-blur state without leaking raw email in title, reveals on click, and hides on mouseleave.
    const accountEl = root.findOne((el) => el.className.includes('sc-quota-account'))
    assert.ok(accountEl)
    assert.equal(accountEl.getAttribute('data-revealed'), 'false')
    assert.equal(accountEl.getAttribute('title'), 'Click to reveal account')
    assert.equal(accountEl.textContent, 'user-c@example.com')
    accountEl.click()
    assert.equal(accountEl.getAttribute('data-revealed'), 'true')
    assert.equal(accountEl.getAttribute('title'), 'user-c@example.com')
    accountEl.dispatch('mouseleave')
    assert.equal(accountEl.getAttribute('data-revealed'), 'false')
    assert.equal(accountEl.getAttribute('title'), 'Click to reveal account')

    // Structured dual fixed-width right column
    const meterRow = root.findOne((el) => el.className.includes('sc-meter-row'))
    assert.ok(meterRow)
    const marker = meterRow.findOne((el) => el.className === 'sc-meter-marker')
    assert.ok(marker)
    const valueEl = meterRow.findOne((el) => el.className.includes('sc-meter-value-dual'))
    assert.ok(valueEl)
    assert.equal(valueEl.findOne((el) => el.getAttribute('data-slot') === 'pct')?.textContent, '97%')
    assert.equal(valueEl.findOne((el) => el.getAttribute('data-slot') === 'sep')?.textContent, '·')
    assert.equal(valueEl.findOne((el) => el.getAttribute('data-slot') === 'time')?.textContent, '6D 14H')
    const creditsEl = root.findOne((el) => el.className.includes('sc-quota-reset-credits'))
    assert.equal(creditsEl?.textContent, 'Reset credits: 2 available (expires in 12D)')

    const remainingMarker = Number(marker.getAttribute('data-marker-percent'))
    const modeBtn = root.findOne((el) => el.className.includes('sc-quota-mode-btn'))
    assert.ok(modeBtn)
    assert.ok(modeBtn.className.includes('sc-ctrl-btn'))
    assert.equal(modeBtn.textContent, 'Remaining')

    // Click to toggle instantaneously to Used mode in place (same node preserved)
    modeBtn.click()
    assert.equal(storage.get(QUOTA_DISPLAY_MODE_STORAGE_KEY), 'used')
    const updatedModeBtn = root.findOne((el) => el.className.includes('sc-quota-mode-btn'))
    assert.equal(updatedModeBtn, modeBtn)
    assert.equal(updatedModeBtn?.textContent, 'Used')
    const updatedValue = root.findOne((el) => el.className.includes('sc-meter-value-dual'))
    assert.equal(updatedValue?.findOne((el) => el.getAttribute('data-slot') === 'pct')?.textContent, '3%')
    assert.equal(updatedValue?.findOne((el) => el.getAttribute('data-slot') === 'time')?.textContent, '6D 14H')
    const updatedMarker = Number(
      root.findOne((el) => el.className === 'sc-meter-marker')?.getAttribute('data-marker-percent')
    )
    assert.equal(updatedMarker, Math.round((100 - remainingMarker) * 10) / 10)
    assert.equal(refreshCount, 0)

    // Refresh button uses Lucide SVG icon and triggers requestRefresh with debounce
    const refreshBtn = root.findOne((el) => el.className.includes('sc-quota-refresh-btn'))
    assert.ok(refreshBtn)
    assert.ok(refreshBtn.className.includes('sc-icon-btn'))
    const refreshIcon = refreshBtn.findOne((el) => el.getAttribute('data-icon') === 'refresh')
    assert.ok(refreshIcon)
    assert.equal(refreshIcon.tagName, 'SVG')
    refreshBtn.click()
    refreshBtn.click()
    assert.equal(refreshCount, 1)
  })

  it('restores saved Used mode from storage even if a newer render arrives before storage resolves', async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    const { doc, createRoot } = createFakeDocument()
    let resolveStorage: ((value: unknown) => void) | null = null
    const helpers = makeHelpers({
      getStorageImpl: async <T>() =>
        new Promise<T | null>((resolve) => {
          resolveStorage = resolve as (value: unknown) => void
        })
    })

    const view = createQuotaView({ documentRef: doc, now: () => nowMs })
    const root = createRoot()
    const parsed = parseAccountListRateLimits(createSampleAccountListPayload(nowMs), nowMs)
    const data1: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: parsed.providers.claude ?? null
    }
    const data2: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: parsed.providers.codex ?? null
    }

    view.render(root as unknown as HTMLElement, makeSnapshot(data1, { version: 1 }), helpers)
    view.render(root as unknown as HTMLElement, makeSnapshot(data2, { version: 2 }), helpers)
    assert.ok(resolveStorage)
    ;(resolveStorage as (value: unknown) => void)('used')
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(root.findOne((el) => el.className.includes('sc-quota-mode-btn'))?.textContent, 'Used')
    assert.equal(root.findOne((el) => el.className === 'sc-quota-provider')?.textContent, 'Codex · ProLite')
    assert.ok(root.findOne((el) => el.getAttribute('data-provider-icon') === 'codex'))
  })

  it('escapes untrusted text via textContent and renders quiet remote and unsupported states', async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    const { doc, createRoot } = createFakeDocument()
    const helpers = makeHelpers()
    const view = createQuotaView({ documentRef: doc, now: () => nowMs })
    const root = createRoot()

    const xssPayload = '<img src=x onerror=alert(1)>'
    const errorData: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: {
        providerKey: 'kimi',
        displayName: 'Kimi',
        planType: null,
        accountLabel: xssPayload,
        status: 'error',
        errorMessage: xssPayload,
        kind: 'empty',
        bars: [],
        summaryText: null,
        resetCredits: null,
        updatedAt: nowMs
      }
    }
    view.render(root as unknown as HTMLElement, makeSnapshot(errorData), helpers)
    // No <img> element created — strictly textContent
    assert.equal(root.findOne((el) => el.tagName === 'IMG'), null)
    assert.ok(root.textContent.includes(xssPayload))

    const remoteData: QuotaBlockData = {
      state: 'remote-unavailable',
      scopeHonestyNote: 'Unavailable for remote account',
      stale: false,
      fetchedAt: null,
      activeProvider: null
    }
    view.render(root as unknown as HTMLElement, makeSnapshot(remoteData, { status: 'ready', version: 2 }), helpers)
    const remoteLines = root.findAll((el) => el.className.includes('sc-quota-remote'))
    assert.equal(remoteLines.length, 1)
    assert.equal(remoteLines[0]?.textContent, 'Unavailable for remote account')
    assert.equal(root.findOne((el) => el.className.includes('sc-quota-refresh-btn')), null)

    const unsupportedData: QuotaBlockData = {
      state: 'unsupported',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: null,
      unsupportedAgent: 'mystery-agent'
    }
    view.render(root as unknown as HTMLElement, makeSnapshot(unsupportedData, { version: 3 }), helpers)
    assert.ok(root.textContent.includes('Quota not supported by Orca (mystery-agent)'))
  })

  it('abbreviates long provider bucket labels to uppercase 5H/7D and aligns dual slots even without countdown', () => {
    assert.equal(formatCompactQuotaLabel('Gemini Models · Five Hour'), 'Gemini 5H')
    assert.equal(formatCompactQuotaLabel('Gemini Models · Weekly'), 'Gemini 7D')
    assert.equal(formatCompactQuotaLabel('Claude and GPT models · Five Hour'), 'Claude/GPT 5H')
    assert.equal(formatCompactQuotaLabel('Claude and GPT models · Weekly'), 'Claude/GPT 7D')
    assert.equal(formatCompactQuotaLabel('Custom Bucket · Five Hour'), 'Custom Bucket 5H')
    assert.equal(formatCompactQuotaLabel('Custom Bucket · Weekly'), 'Custom Bucket 7D')
    assert.equal(formatCompactQuotaLabel('5h'), '5H')
    assert.equal(formatCompactQuotaLabel('Weekly'), '7D')
    assert.equal(formatCompactQuotaLabel('7d'), '7D')
    assert.equal(formatCompactQuotaLabel('Daily'), 'Daily')

    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    const { doc, createRoot } = createFakeDocument()
    const helpers = makeHelpers()
    const view = createQuotaView({ documentRef: doc, now: () => nowMs })
    const root = createRoot()

    const data: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: {
        providerKey: 'antigravity',
        displayName: 'Antigravity',
        planType: null,
        accountLabel: 'alice.smith@example.com',
        status: 'ok',
        errorMessage: null,
        kind: 'windows',
        bars: [
          {
            id: 'gem-5h',
            label: 'Gemini Models · Five Hour',
            usedPercent: 10,
            remainingPercent: 90,
            windowMinutes: 300,
            resetsAt: nowMs + 3 * 3600_000,
            resetDescription: null
          },
          {
            id: 'claude-gpt-7d',
            label: 'Claude and GPT models · Weekly',
            usedPercent: 25,
            remainingPercent: 75,
            windowMinutes: 10_080,
            resetsAt: nowMs + 2 * 86_400_000,
            resetDescription: null
          },
          {
            id: 'weekly-plain',
            label: 'Weekly',
            usedPercent: 0,
            remainingPercent: 100,
            windowMinutes: 10_080,
            resetsAt: null,
            resetDescription: null
          }
        ],
        summaryText: null,
        resetCredits: null,
        updatedAt: nowMs
      }
    }

    view.render(root as unknown as HTMLElement, makeSnapshot(data), helpers)
    // Colored brand provider SVG (Claude uses terracotta fill with stroke="none")
    const claudeRoot = createRoot()
    view.render(
      claudeRoot as unknown as HTMLElement,
      makeSnapshot({
        state: 'provider',
        scopeHonestyNote: 'Local active account',
        stale: false,
        fetchedAt: nowMs,
        activeProvider: {
          ...data.activeProvider!,
          providerKey: 'claude',
          displayName: 'Claude'
        }
      }, { version: 2 }),
      helpers
    )
    const claudeIcon = claudeRoot.findOne((el) => el.getAttribute('data-provider-icon') === 'claude')
    assert.ok(claudeIcon)
    assert.equal(claudeIcon.getAttribute('stroke'), 'none')
    assert.ok(claudeIcon.findOne((el) => (el.getAttribute('fill') ?? '').toUpperCase() === '#D97757'))

    const rows = root.findAll((el) => el.className.includes('sc-meter-row'))
    assert.equal(rows.length, 3)

    const row0Label = rows[0]?.findOne((el) => el.className === 'sc-meter-label')
    const row0Track = rows[0]?.findOne((el) => el.className === 'sc-meter-track')
    assert.equal(row0Label?.textContent, 'Gemini 5H')
    assert.equal(row0Track?.getAttribute('aria-label'), 'Gemini Models · Five Hour')
    assert.ok(rows[0]?.getAttribute('title')?.startsWith('Gemini Models · Five Hour · Resets: '))

    const row1Label = rows[1]?.findOne((el) => el.className === 'sc-meter-label')
    const row1Track = rows[1]?.findOne((el) => el.className === 'sc-meter-track')
    assert.equal(row1Label?.textContent, 'Claude/GPT 7D')
    assert.equal(row1Track?.getAttribute('aria-label'), 'Claude and GPT models · Weekly')
    assert.ok(rows[1]?.getAttribute('title')?.startsWith('Claude and GPT models · Weekly · Resets: '))

    const row2Label = rows[2]?.findOne((el) => el.className === 'sc-meter-label')
    const row2Track = rows[2]?.findOne((el) => el.className === 'sc-meter-track')
    assert.equal(row2Label?.textContent, '7D')
    assert.equal(row2Track?.getAttribute('aria-label'), 'Weekly')
    assert.ok(rows[2]?.getAttribute('title')?.startsWith('Weekly · Local active account'))

    // Even without countdown, row 2 still keeps dual slots for vertical alignment
    const row2Dual = rows[2]?.findOne((el) => el.className.includes('sc-meter-value-dual'))
    assert.ok(row2Dual)
    assert.equal(row2Dual.findOne((el) => el.getAttribute('data-slot') === 'pct')?.textContent, '100%')
    assert.equal(row2Dual.findOne((el) => el.getAttribute('data-slot') === 'sep')?.textContent, '')
    assert.equal(row2Dual.findOne((el) => el.getAttribute('data-slot') === 'time')?.textContent, '')
  })

  it('patches bar widths, footnote, and reset credits in place and falls back on structural changes', async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    const { doc, createRoot } = createFakeDocument()
    let refreshCalls = 0
    const helpers1 = makeHelpers({ onRefresh: () => { refreshCalls += 1 } })
    const helpers2 = makeHelpers({ onRefresh: () => { refreshCalls += 10 } })
    const view = createQuotaView({ documentRef: doc, now: () => nowMs })
    const root = createRoot()
    assert.equal(typeof view.patch, 'function')

    const parsed = parseAccountListRateLimits(createSampleAccountListPayload(nowMs), nowMs)
    const codex1 = parsed.providers.codex!
    const data1: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs,
      activeProvider: codex1
    }

    view.render(root as unknown as HTMLElement, makeSnapshot(data1, { version: 1 }), helpers1)
    const initialRoot = root.findOne((el) => el.getAttribute('data-quota-root') === 'true')
    const initialBar = root.findOne((el) => el.className.includes('sc-meter-row'))
    const initialFill = initialBar?.findOne((el) => el.className === 'sc-meter-fill')
    const initialCredits = root.findOne((el) => el.className.includes('sc-quota-reset-credits'))
    // Redundant "Local active account" footnote is omitted when not stale.
    assert.equal(root.findOne((el) => el.className.includes('sc-quota-footnote')), null)

    const updatedBar = { ...codex1.bars[0]!, usedPercent: 54, remainingPercent: 46 }
    const data2: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs + 60_000,
      activeProvider: {
        ...codex1,
        bars: [updatedBar],
        resetCredits: { availableCount: 1, nextExpiresAt: nowMs + 5 * 86_400_000 }
      }
    }

    const patched = view.patch!(root as unknown as HTMLElement, makeSnapshot(data2, { version: 2 }), helpers2)
    assert.equal(patched, true)
    assert.equal(root.findOne((el) => el.getAttribute('data-quota-root') === 'true'), initialRoot)
    assert.equal(root.findOne((el) => el.className.includes('sc-meter-row')), initialBar)
    assert.equal(initialFill?.style.width, '46%')
    assert.equal(initialBar?.findOne((el) => el.getAttribute('data-slot') === 'pct')?.textContent, '46%')
    assert.equal(initialCredits?.textContent, 'Reset credits: 1 available (expires in 5D)')
    assert.equal(root.findOne((el) => el.className.includes('sc-quota-footnote')), null)

    // Transitioning to stale adds a footnote, so patch() falls back cleanly to full render showing "Stale".
    const staleData: QuotaBlockData = { ...data2, stale: true }
    assert.equal(
      view.patch!(root as unknown as HTMLElement, makeSnapshot(staleData, { version: 2 }), helpers2),
      false
    )
    view.render(root as unknown as HTMLElement, makeSnapshot(staleData, { version: 2 }), helpers2)
    assert.equal(
      root.findOne((el) => el.className.includes('sc-quota-footnote'))?.textContent,
      'Stale'
    )

    // Refresh click after render uses updated helpers2
    const refreshBtn = root.findOne((el) => el.className.includes('sc-quota-refresh-btn'))
    refreshBtn?.click()
    assert.equal(refreshCalls, 10)

    // Provider switch forces patch() to return false
    const claudeData: QuotaBlockData = {
      state: 'provider',
      scopeHonestyNote: 'Local active account',
      stale: false,
      fetchedAt: nowMs + 70_000,
      activeProvider: parsed.providers.claude ?? null
    }
    assert.equal(
      view.patch!(root as unknown as HTMLElement, makeSnapshot(claudeData, { version: 3 }), helpers2),
      false
    )

    // State change forces patch() to return false
    const remoteData: QuotaBlockData = {
      state: 'remote-unavailable',
      scopeHonestyNote: 'Unavailable for remote account',
      stale: false,
      fetchedAt: null,
      activeProvider: null
    }
    assert.equal(
      view.patch!(root as unknown as HTMLElement, makeSnapshot(remoteData, { version: 4 }), helpers2),
      false
    )
  })

  it('keeps quota view strictly browser-safe (zero node:* imports, zero innerHTML)', async () => {
    const source = await readFile(new URL('../../src/blocks/quota/view.ts', import.meta.url), 'utf8')
    assert.ok(!/from\s+['"]node:/.test(source), 'quota/view.ts must not import node:* modules')
    assert.ok(!/\binnerHTML\b/.test(source), 'quota/view.ts must not use innerHTML')
  })
})
