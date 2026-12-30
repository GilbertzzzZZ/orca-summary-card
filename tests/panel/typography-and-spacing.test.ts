import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { BlockSnapshot, BlockViewHelpers } from '../../src/core/block-contract.ts'
import type { ContextBlockData } from '../../src/blocks/context/types.ts'
import { createContextView } from '../../src/blocks/context/view.ts'
import type { IssuesAndPrsBlockData } from '../../src/blocks/issues-and-prs/types.ts'
import { createIssuesAndPrsView } from '../../src/blocks/issues-and-prs/view.ts'
import type { MachineBlockData } from '../../src/blocks/machine/types.ts'
import { createMachineView } from '../../src/blocks/machine/view.ts'
import type { QuotaBlockData } from '../../src/blocks/quota/types.ts'
import { createQuotaView } from '../../src/blocks/quota/view.ts'
import type { TasksAndThreadsData } from '../../src/blocks/tasks-and-threads/types.ts'
import { createTasksAndThreadsView } from '../../src/blocks/tasks-and-threads/view.ts'

const STYLES_PATH = new URL('../../src/panel/styles.css', import.meta.url)

/**
 * Strips block comments and parses top-level CSS rules into a selector -> declaration map
 * (splitting comma-grouped selectors cleanly and applying cascade order while ignoring
 * nested `@media` / `@keyframes` blocks).
 */
interface ParsedCssRules {
  readonly props: Map<string, Map<string, string>>
  readonly lastOrder: Map<string, number>
}

function parseTopLevelCssRules(cssText: string): ParsedCssRules {
  const withoutComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  const props = new Map<string, Map<string, string>>()
  const lastOrder = new Map<string, number>()

  let i = 0
  let ruleSeq = 0
  const len = withoutComments.length
  while (i < len) {
    while (i < len && /\s/.test(withoutComments[i]!)) {
      i += 1
    }
    if (i >= len) {
      break
    }

    const openBrace = withoutComments.indexOf('{', i)
    if (openBrace < 0) {
      break
    }
    const header = withoutComments.slice(i, openBrace).trim()

    // Match balanced braces so @media / @keyframes blocks are skipped without corrupting top-level rules.
    let depth = 1
    let j = openBrace + 1
    while (j < len && depth > 0) {
      const ch = withoutComments[j]!
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      j += 1
    }
    const body = withoutComments.slice(openBrace + 1, j - 1)
    i = j

    if (!header || header.startsWith('@')) {
      continue
    }

    const decls: Array<[string, string]> = []
    for (const rawDecl of body.split(';')) {
      const trimmed = rawDecl.trim()
      if (!trimmed) continue
      const colonIdx = trimmed.indexOf(':')
      if (colonIdx <= 0) continue
      const prop = trimmed.slice(0, colonIdx).trim().toLowerCase()
      const val = trimmed.slice(colonIdx + 1).trim().replace(/\s+/g, ' ')
      decls.push([prop, val])
    }

    ruleSeq += 1
    for (const rawSelector of header.split(',')) {
      const selector = rawSelector.trim().replace(/\s+/g, ' ')
      if (!selector) continue
      let map = props.get(selector)
      if (!map) {
        map = new Map<string, string>()
        props.set(selector, map)
      }
      for (const [prop, val] of decls) {
        map.set(prop, val)
      }
      lastOrder.set(selector, ruleSeq)
    }
  }

  return { props, lastOrder }
}

function getProp(
  parsed: ParsedCssRules,
  selector: string,
  prop: string
): string | undefined {
  return parsed.props.get(selector)?.get(prop.toLowerCase())
}

class FakeEl {
  tagName: string
  className = ''
  textContent = ''
  hidden = false
  disabled = false
  value = ''
  style: Record<string, string> & { setProperty: (k: string, v: string) => void }
  attrs = new Map<string, string>()
  children: FakeEl[] = []
  parentNode: FakeEl | null = null
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
    const st: Record<string, string> = {}
    this.style = Object.assign(st, {
      setProperty(k: string, v: string) {
        st[k] = v
      }
    })
  }

  get firstChild(): FakeEl | null {
    return this.children[0] ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    if (name === 'class') this.className = value
    if (name === 'hidden') this.hidden = true
    if (name === 'disabled') this.disabled = true
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
    if (name === 'hidden') this.hidden = false
    if (name === 'disabled') this.disabled = false
  }

  appendChild(child: FakeEl): FakeEl {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  removeChild(child: FakeEl): FakeEl {
    const idx = this.children.indexOf(child)
    if (idx >= 0) this.children.splice(idx, 1)
    child.parentNode = null
    return child
  }

  addEventListener(type: string, fn: (...args: unknown[]) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  findAll(predicate: (el: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      if (predicate(node)) out.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return out
  }

  findOne(predicate: (el: FakeEl) => boolean): FakeEl | null {
    return this.findAll(predicate)[0] ?? null
  }
}

function makeFakeDoc(): Document {
  return {
    createElement: (tag: string) => new FakeEl(tag),
    createElementNS: (_ns: string, tag: string) => new FakeEl(tag)
  } as unknown as Document
}

function makeHelpers(): BlockViewHelpers {
  return {
    openExternal: async () => ({ opened: true }),
    requestRefresh: async () => {},
    getStorage: async () => null,
    setStorage: async () => {},
    focusTerminal: async () => ({ ok: true, focused: true }),
    resumeSession: async () => ({ ok: true }),
    resumeInNewWorktree: async () => ({ ok: true, status: 'resumed' }),
    runHostCommand: async () => ({ ok: true, ran: true })
  }
}

describe('Orca left-sidebar aligned typography, spacing, and CSS geometry', () => {
  const css = readFileSync(STYLES_PATH, 'utf8')
  const rules = parseTopLevelCssRules(css)

  it('pins 5-tier typography, muted section-title contrast token, compact spacing tokens, and 16px html root', () => {
    // 5-tier typography tokens aligned to Orca left sidebar
    assert.equal(getProp(rules, ':root', '--sc-font-section'), '0.75rem')
    assert.equal(getProp(rules, ':root', '--sc-font-entity'), '0.8125rem')
    assert.equal(getProp(rules, ':root', '--sc-font-body'), '0.75rem')
    assert.equal(getProp(rules, ':root', '--sc-font-meta'), '0.6875rem')
    assert.equal(getProp(rules, ':root', '--sc-font-micro'), '0.625rem')

    // Section title foreground maps directly to --sc-muted-fg on both themes (>= 4.5:1 fallback contrast)
    assert.equal(getProp(rules, ':root', '--sc-section-title-fg'), 'var(--sc-muted-fg)')
    assert.equal(getProp(rules, 'html.light', '--sc-section-title-fg'), 'var(--sc-muted-fg)')

    // Compact spacing tokens
    assert.equal(getProp(rules, ':root', '--sc-space-tight'), '0.125rem')
    assert.equal(getProp(rules, ':root', '--sc-space-item'), '0.25rem')
    assert.equal(getProp(rules, ':root', '--sc-space-compound-half'), '0.25rem')
    assert.equal(getProp(rules, ':root', '--sc-space-section'), '0.3125rem')
    assert.equal(getProp(rules, ':root', '--sc-space-divider'), '0.375rem')
    assert.equal(getProp(rules, ':root', '--sc-space-block-y'), '0.4375rem')
    assert.equal(getProp(rules, ':root', '--sc-space-block-x'), '0.625rem')

    // html and :root stay at native 16px root; body uses Orca app font at 12px / 1.33 (16px line box)
    assert.equal(getProp(rules, 'html', 'font-size'), undefined)
    assert.equal(getProp(rules, ':root', 'font-size'), undefined)
    assert.equal(getProp(rules, 'body', 'font-family'), 'var(--sc-font-sans)')
    assert.equal(getProp(rules, 'body', 'font-size'), 'var(--sc-font-body)')
    assert.equal(getProp(rules, 'body', 'line-height'), '1.33')

    // All UI elements inherit Orca's --orca-font-sans App Font (no --sc-font-mono / --orca-font-mono overrides)
    assert.equal(getProp(rules, ':root', '--sc-font-mono'), undefined)
    for (const [selector, decls] of rules.props.entries()) {
      const ff = decls.get('font-family')
      if (ff !== undefined) {
        assert.ok(
          !ff.includes('font-mono') && !ff.includes('monospace'),
          `Selector ${selector} must inherit Orca app font rather than overriding monospace (${ff})`
        )
      }
    }
    // <pre> fallback explicitly inherits app font rather than browser UA monospace
    assert.equal(getProp(rules, '.sc-placeholder-pre', 'font-family'), 'inherit')
    // Numeric/metric selectors keep tabular-nums alignment
    for (const sel of [
      '.sc-wr-row-bottom',
      '.sc-wr-sync',
      '.sc-wr-wt',
      '.sc-wr-pr-btn',
      '.sc-ip-num',
      '.sc-ip-meta',
      '.sc-ctx-usage-text',
      '.sc-ctx-detail-val',
      '.sc-meter-value',
      '.sc-trend-peak',
      '.sc-trend-tooltip',
      '.sc-trend-axis'
    ]) {
      assert.equal(
        getProp(rules, sel, 'font-variant-numeric'),
        'tabular-nums',
        `${sel} must keep tabular-nums`
      )
    }

    // Block header, muted section title, and body-only stale dimming (keeps muted titles readable)
    assert.equal(getProp(rules, '.sc-block-header', 'min-height'), '1rem')
    assert.equal(getProp(rules, '.sc-block-title', 'font-size'), 'var(--sc-font-section)')
    assert.equal(getProp(rules, '.sc-block-title', 'color'), 'var(--sc-section-title-fg)')
    assert.equal(getProp(rules, '.sc-block[data-stale="true"]', 'opacity'), undefined)
    assert.equal(getProp(rules, '.sc-block[data-stale="true"]', 'pointer-events'), 'none')
    assert.equal(getProp(rules, '.sc-block[data-stale="true"] > .sc-block-body', 'opacity'), '0.58')
  })

  it('pins pixel-locked 24px Thread Tree connector geometry, 13px provider icon flex-basis, and Current Task centering', () => {
    // 24px row height & 14px marker slot & 13px provider icon overriding .sc-provider-icon flex-basis
    assert.equal(getProp(rules, '.sc-tree-row', 'height'), '1.5rem')
    assert.equal(getProp(rules, '.sc-tree-row', 'min-height'), '1.5rem')
    assert.equal(getProp(rules, '.sc-tree-row', 'font-size'), 'var(--sc-font-body)')
    assert.equal(getProp(rules, '.sc-tree-completed-toggle', 'height'), '1.5rem')
    assert.equal(getProp(rules, '.sc-tree-completed-toggle', 'min-height'), '1.5rem')
    assert.equal(getProp(rules, '.sc-tree-marker-slot', 'width'), '0.875rem')
    assert.equal(getProp(rules, '.sc-tree-marker-slot', 'height'), '0.875rem')
    assert.equal(getProp(rules, '.sc-provider-icon', 'flex'), '0 0 1rem')
    assert.equal(getProp(rules, '.sc-tree-provider-icon', 'width'), '0.8125rem')
    assert.equal(getProp(rules, '.sc-tree-provider-icon', 'height'), '0.8125rem')
    assert.equal(getProp(rules, '.sc-tree-provider-icon', 'flex'), '0 0 0.8125rem')
    assert.ok(
      (rules.lastOrder.get('.sc-tree-provider-icon') ?? -1) >
        (rules.lastOrder.get('.sc-provider-icon') ?? Number.POSITIVE_INFINITY),
      '.sc-tree-provider-icon must appear after .sc-provider-icon to win equal-specificity cascade'
    )

    // Exact connector math: indent 19px (1.1875rem), marker center 7px (0.4375rem) => trunk -12px (-0.75rem)
    assert.equal(getProp(rules, '.sc-tree-children', 'padding-left'), '1.1875rem')
    assert.equal(getProp(rules, '.sc-tree-branch::before', 'left'), 'calc(-0.75rem - 0.75px)')
    assert.equal(
      getProp(rules, '.sc-tree-row + .sc-tree-children > .sc-tree-branch:first-child::before', 'top'),
      '-0.1875rem'
    )
    assert.equal(getProp(rules, '.sc-tree-branch::after', 'left'), 'calc(-0.75rem + 0.75px)')
    assert.equal(getProp(rules, '.sc-tree-branch::after', 'top'), 'calc(0.75rem - 0.75px)')
    assert.equal(getProp(rules, '.sc-tree-branch::after', 'width'), 'calc(0.4375rem - 0.75px)')
    assert.equal(
      getProp(rules, '.sc-tree-branch-last::before', 'bottom'),
      'calc(100% - 0.75rem - 0.75px)'
    )
    assert.equal(getProp(rules, '.sc-tree-ancestors', 'padding-left'), '1.1875rem')
    assert.equal(getProp(rules, '.sc-tree-ancestors::before', 'left'), 'calc(0.4375rem - 0.75px)')
    assert.equal(getProp(rules, '.sc-tree-ancestors::before', 'bottom'), '-0.5625rem')

    // Shared .sc-tt-subheading differentiation + symmetric Current Task divider centering
    assert.equal(getProp(rules, '.sc-tt-subheading', 'font-size'), 'var(--sc-font-meta)')
    assert.equal(getProp(rules, '.sc-tt-subheading', 'color'), 'var(--sc-muted-fg)')
    assert.equal(
      getProp(rules, '.sc-current-task-header .sc-tt-subheading', 'font-size'),
      'var(--sc-font-body)'
    )
    assert.equal(
      getProp(rules, '.sc-current-task-header .sc-tt-subheading', 'color'),
      'var(--sc-fg)'
    )
    assert.equal(
      getProp(rules, '.sc-divider', 'margin'),
      'var(--sc-space-divider) calc(var(--sc-space-block-x) * -1) var(--sc-space-block-y)'
    )
  })

  it('pins compact controls, badges, Issues & PRs toolbar dead-centering, and 5px meter track', () => {
    assert.equal(getProp(rules, '.sc-ip-toolbar', 'top'), 'calc(var(--sc-space-block-y) - 0.125rem)')
    assert.equal(getProp(rules, '.sc-icon-btn', 'height'), '1.25rem')
    assert.equal(getProp(rules, '.sc-ctrl-btn', 'height'), '1.25rem')
    assert.equal(getProp(rules, '.sc-row-action-btn', 'height'), '1.25rem')
    assert.equal(getProp(rules, '.sc-wr-pr-btn', 'height'), '1.125rem')
    assert.equal(getProp(rules, '.sc-wr-pr-btn', 'font-size'), 'var(--sc-font-micro)')
    assert.equal(getProp(rules, '.sc-ip-badge', 'height'), '1.125rem')
    assert.equal(getProp(rules, '.sc-ip-badge', 'font-size'), 'var(--sc-font-micro)')
    assert.equal(getProp(rules, '.sc-fork-badge', 'height'), '1rem')
    assert.equal(getProp(rules, '.sc-fork-badge', 'font-size'), 'var(--sc-font-micro)')
    assert.equal(getProp(rules, '.sc-meter-track', 'height'), '0.3125rem')
    assert.equal(getProp(rules, '.sc-trend-stage', 'height'), '68px')
  })

  it('renders proportional SVG icon sizes across Tasks & Threads, Issues & PRs, Host, Context, and AI Provider views', () => {
    const doc = makeFakeDoc()
    const helpers = makeHelpers()

    // 1. Tasks & Threads: 13px provider icon, 12px row action icons, 11px chevron & step icons
    const ttContainer = new FakeEl('div')
    const ttView = createTasksAndThreadsView(doc)
    const ttSnap: BlockSnapshot<TasksAndThreadsData> = {
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-1::s-root',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: {
        sideChats: null,
        currentTask: {
          completed: 1,
          total: 2,
          currentStepTitle: 'Verify layout',
          steps: [
            { title: 'Update CSS', status: 'done' },
            { title: 'Verify layout', status: 'in_progress' }
          ]
        },
        threadTree: {
          depth: 1,
          ancestors: [],
          current: {
            sessionId: 's-root',
            title: 'Root Thread',
            state: 'working',
            isCurrent: true,
            isOpen: true,
            kind: 'session',
            agent: 'antigravity',
            resumeSessionId: 'res-1',
            canResume: true,
            children: []
          },
          roots: [
            {
              sessionId: 's-root',
              title: 'Root Thread',
              state: 'working',
              isCurrent: true,
              isOpen: true,
              kind: 'session',
              agent: 'antigravity',
              children: [
                {
                  sessionId: 's-child',
                  title: 'Forked Child',
                  state: 'done',
                  unread: false,
                  isCurrent: false,
                  isOpen: true,
                  isFork: true,
                  kind: 'session',
                  agent: 'codex',
                  resumeSessionId: 'res-2',
                  canResume: true,
                  children: []
                }
              ]
            }
          ]
        }
      }
    }
    ttView.render(ttContainer as unknown as HTMLElement, ttSnap, helpers)
    const treeProviderIcon = ttContainer.findOne((el) =>
      el.className.includes('sc-tree-provider-icon')
    )
    assert.equal(treeProviderIcon?.getAttribute('width'), '13')
    assert.equal(treeProviderIcon?.getAttribute('height'), '13')
    const resumeIcon = ttContainer.findOne(
      (el) =>
        el.getAttribute('data-icon') === 'play' &&
        el.parentNode?.className.includes('sc-row-action-btn') === true
    )
    assert.equal(resumeIcon?.getAttribute('width'), '12')
    const worktreeIcon = ttContainer.findOne(
      (el) =>
        el.getAttribute('data-icon') === 'plus-square' &&
        el.parentNode?.className.includes('sc-row-action-btn') === true
    )
    assert.equal(worktreeIcon?.getAttribute('width'), '12')
    const taskChevron = ttContainer.findOne(
      (el) => el.getAttribute('data-icon') === 'chevron-right'
    )
    assert.equal(taskChevron?.getAttribute('width'), '11')
    const stepIcon = ttContainer.findOne(
      (el) => el.parentNode?.className.includes('sc-step-marker') === true
    )
    assert.equal(stepIcon?.getAttribute('width'), '11')

    // 2. Issues & PRs: 11px status badge & CI icons
    const ipContainer = new FakeEl('div')
    const ipView = createIssuesAndPrsView({ documentRef: doc })
    const ipSnap: BlockSnapshot<IssuesAndPrsBlockData> = {
      blockId: 'issues-and-prs',
      status: 'ready',
      scopeKey: 'local::ws-1::s-root',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: {
        issues: [],
        prs: [
          {
            id: 'pr-1',
            number: 42,
            label: '#42',
            provider: 'github',
            title: 'Compact sidebar',
            state: 'MERGED',
            ciStatus: 'OK',
            commentCount: 2,
            url: 'https://github.com/example/repo/pull/42',
            createdAt: '2026-12-30T00:00:00Z',
            updatedAt: '2026-12-30T01:00:00Z',
            inCurrentThread: true,
            githubEnriched: true
          }
        ],
        offline: false,
        offlineReason: null,
        refreshing: false
      }
    }
    ipView.render(ipContainer as unknown as HTMLElement, ipSnap, helpers)
    const ipBadgeIcon = ipContainer.findOne((el) => el.className.includes('sc-ip-icon'))
    assert.equal(ipBadgeIcon?.getAttribute('width'), '11')
    assert.equal(ipBadgeIcon?.getAttribute('height'), '11')
    const ipCiIcon = ipContainer.findOne((el) => el.className.includes('sc-ip-ci-icon'))
    assert.equal(ipCiIcon?.getAttribute('width'), '11')
    assert.equal(ipCiIcon?.getAttribute('height'), '11')

    // 3. Host: 13px bar-chart icon
    const hostContainer = new FakeEl('div')
    const hostView = createMachineView({ documentRef: doc })
    const hostSnap: BlockSnapshot<MachineBlockData> = {
      blockId: 'machine',
      status: 'ready',
      scopeKey: 'local::ws-1::s-root',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: {
        state: 'local',
        hostLabel: 'dev-host',
        supportsHistory: true,
        cpu: { available: true, percent: 24, valueText: '24%' },
        gpu: { available: true, percent: 10, valueText: '10%' },
        memory: { available: true, percent: 62, valueText: '10.0 / 16 GB', usedText: '10.0', totalText: '16', unit: 'GB' },
        disk: { available: true, percent: 55, valueText: '512 / 931 GB', usedText: '512', totalText: '931', unit: 'GB' },
        chip: { brand: 'Apple M4', summary: 'Apple M4 · 10C / 10G', detail: 'Apple M4', cpuCores: 10, perfCores: 4, effCores: 6, gpuCores: 10, arch: 'arm64' },
        history: null,
        loadAvg: [1.2, 1.1, 1.0],
        sampledAt: 1000
      }
    }
    hostView.render(hostContainer as unknown as HTMLElement, hostSnap, helpers)
    const chartIcon = hostContainer.findOne((el) => el.getAttribute('data-icon') === 'bar-chart')
    assert.equal(chartIcon?.getAttribute('width'), '13')

    // 4. Context: 11px chevron icon
    const ctxContainer = new FakeEl('div')
    const ctxView = createContextView(doc)
    const ctxSnap: BlockSnapshot<ContextBlockData> = {
      blockId: 'context',
      status: 'ready',
      scopeKey: 'local::ws-1::s-root',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: {
        mode: 'thread',
        sessionId: 's-root',
        agent: 'antigravity',
        usage: {
          usedTokens: 120_000,
          windowTokens: 512_000,
          percent: 23,
          autoCompactAtTokens: null,
          inputTokens: 100_000,
          outputTokens: 20_000,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          durationMs: null,
          model: 'gemini-4-neon',
          effort: 'high',
          categories: [],
          deferredCategories: [],
          freeSpaceTokens: 392_000,
          freeSpacePercent: 77,
          sourceKind: 'report',
          capturedAt: 1000
        }
      }
    }
    ctxView.render(ctxContainer as unknown as HTMLElement, ctxSnap, helpers)
    const ctxChevron = ctxContainer.findOne(
      (el) => el.getAttribute('data-icon') === 'chevron-right'
    )
    assert.equal(ctxChevron?.getAttribute('width'), '11')

    // 5. AI Provider: keeps 16px header provider icon
    const quotaContainer = new FakeEl('div')
    const quotaView = createQuotaView({ documentRef: doc })
    const quotaSnap: BlockSnapshot<QuotaBlockData> = {
      blockId: 'quota',
      status: 'ready',
      scopeKey: 'global',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: {
        state: 'provider',
        scopeHonestyNote: '',
        stale: false,
        fetchedAt: 1000,
        activeProvider: {
          providerKey: 'antigravity',
          displayName: 'Antigravity',
          planType: null,
          accountLabel: 'dev@example.com',
          status: 'ok',
          errorMessage: null,
          kind: 'windows',
          bars: [
            {
              id: '5h',
              label: 'Gemini 5H',
              usedPercent: 12,
              remainingPercent: 88,
              windowMinutes: 300,
              resetsAt: 2000,
              resetDescription: null
            }
          ],
          summaryText: null,
          resetCredits: null,
          updatedAt: 1000
        }
      }
    }
    quotaView.render(quotaContainer as unknown as HTMLElement, quotaSnap, helpers)
    const quotaProviderIcon = quotaContainer.findOne((el) =>
      el.className.includes('sc-provider-icon')
    )
    assert.equal(quotaProviderIcon?.getAttribute('width'), '16')
    assert.equal(quotaProviderIcon?.getAttribute('height'), '16')
  })
})
