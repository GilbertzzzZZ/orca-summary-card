import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createProviderIcon, createUiIcon } from '../../src/panel/components/icons.ts'
import {
  renderTrendChart,
  updateTrendChart,
  type TrendChartHistoryInput
} from '../../src/panel/components/trend-chart.ts'

class FakeEl {
  tagName: string
  rawTag: string
  className = ''
  textContent = ''
  hidden = false
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeEl[] = []
  parentNode: FakeEl | null = null
  listeners = new Map<string, Array<(ev: unknown) => void>>()
  rect = { left: 0, top: 0, width: 240, height: 68 }

  constructor(tag: string) {
    this.rawTag = tag
    this.tagName = tag.toUpperCase()
  }

  get firstChild(): FakeEl | null {
    return this.children[0] ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    if (name === 'class') this.className = value
    if (name === 'hidden') this.hidden = true
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
    if (name === 'hidden') this.hidden = false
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

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event)
    }
  }

  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return this.rect
  }
}

function makeDoc(withSvg = true): Document {
  const doc: Record<string, unknown> = {
    createElement: (tag: string) => new FakeEl(tag)
  }
  if (withSvg) {
    doc.createElementNS = (_ns: string, tag: string) => new FakeEl(tag)
  }
  return doc as unknown as Document
}

function findByPart(root: FakeEl, part: string): FakeEl | null {
  for (const child of root.children) {
    if (child.getAttribute('data-trend-part') === part) return child
    const nested = findByPart(child, part)
    if (nested) return nested
  }
  return null
}

function findAllByPart(root: FakeEl, part: string, out: FakeEl[] = []): FakeEl[] {
  for (const child of root.children) {
    if (child.getAttribute('data-trend-part') === part) out.push(child)
    findAllByPart(child, part, out)
  }
  return out
}

function findByRawTag(root: FakeEl, rawTag: string): FakeEl | null {
  for (const child of root.children) {
    if (child.rawTag === rawTag) return child
    const nested = findByRawTag(child, rawTag)
    if (nested) return nested
  }
  return null
}

function makeHistory(overrides: Partial<TrendChartHistoryInput> = {}): TrendChartHistoryInput {
  const startMs = Date.UTC(2026, 11, 29, 3, 0, 0)
  const endMs = startMs + 600_000
  return {
    range: '10m',
    stepSec: 8,
    windowSec: 600,
    startMs,
    endMs,
    recordedSec: 600,
    memTotalBytes: 24 * 1024 ** 3,
    diskTotalBytes: 512 * 1024 ** 3,
    timestamps: [startMs, startMs + 150_000, startMs + 300_000, endMs],
    cpu: { avg: [10, 40, 25, 64], max: [12, 42, 25, 68] },
    gpu: { avg: [null, null, null, null], max: [null, null, null, null] },
    memory: { avg: [50, 77, 77, 77], max: [50, 77, 77, 79] },
    disk: { avg: [40, 40, 41, 41], max: [40, 40, 41, 41] },
    ...overrides
  }
}

describe('Colored native-style provider SVGs and bar-chart icon', () => {
  it('renders bar-chart alongside trending-up with crisp SVG paths and zero emoji', () => {
    const doc = makeDoc(true)
    const barChart = createUiIcon(doc, 'bar-chart', 14) as unknown as FakeEl
    assert.equal(barChart.tagName, 'SVG')
    assert.equal(barChart.getAttribute('data-icon'), 'bar-chart')
    assert.ok(barChart.children.length >= 4)
    assert.equal(barChart.children[0]!.getAttribute('d'), 'M2.5 2.5v11h11')

    const trending = createUiIcon(doc, 'trending-up', 14) as unknown as FakeEl
    assert.equal(trending.getAttribute('data-icon'), 'trending-up')

    const fallback = createUiIcon(makeDoc(false), 'bar-chart') as unknown as FakeEl
    assert.equal(fallback.tagName, 'SPAN')
    assert.equal(fallback.textContent, '=')
  })

  it('creates colored brand SVGs for all 14 providers with stroke="none" on root and unique camelCase linearGradient IDs', () => {
    const doc = makeDoc(true)
    const providers = [
      'antigravity',
      'claude',
      'gemini',
      'codex',
      'deepseek',
      'mistralVibe',
      'copilot',
      'cursor',
      'opencodeGo',
      'kimi',
      'minimax',
      'grok',
      'zcode',
      'muse'
    ]
    for (const key of providers) {
      const svg = createProviderIcon(doc, key, 14) as unknown as FakeEl
      assert.equal(svg.tagName, 'SVG', `${key} should render SVG`)
      assert.equal(svg.getAttribute('stroke'), 'none', `${key} root svg must set stroke="none"`)
      assert.equal(svg.getAttribute('data-provider-icon'), key)
      assert.ok(svg.className.includes(`sc-provider-${key}`))
    }

    const ag1 = createProviderIcon(doc, 'antigravity', 14) as unknown as FakeEl
    const ag2 = createProviderIcon(doc, 'antigravity', 14) as unknown as FakeEl
    const grad1 = findByRawTag(ag1, 'linearGradient')
    const grad2 = findByRawTag(ag2, 'linearGradient')
    assert.ok(grad1, 'antigravity must use camelCase linearGradient element')
    assert.ok(grad2, 'second antigravity must use camelCase linearGradient element')
    const id1 = grad1.getAttribute('id')
    const id2 = grad2.getAttribute('id')
    assert.ok(id1 && id2 && id1 !== id2, 'gradient IDs must be unique across calls')
    const path1 = findByRawTag(ag1, 'path')
    assert.equal(path1?.getAttribute('fill'), `url(#${id1})`)

    const stopColors = grad1.children.map((s) => s.getAttribute('stop-color'))
    assert.deepEqual(stopColors, ['#EA4335', '#FBBC04', '#34A853', '#4285F4'])

    const claude = createProviderIcon(doc, 'claude', 14) as unknown as FakeEl
    assert.equal(claude.children[0]?.getAttribute('fill'), '#D97757')

    const gem = createProviderIcon(doc, 'gemini', 14) as unknown as FakeEl
    assert.ok(findByRawTag(gem, 'linearGradient'))

    const mistral = createProviderIcon(doc, 'mistralVibe', 14) as unknown as FakeEl
    const mistralFills = new Set(mistral.children.map((c) => c.getAttribute('fill')))
    assert.ok(mistralFills.has('#FFD800'))
    assert.ok(mistralFills.has('#FF8205'))
    assert.ok(mistralFills.has('#F54E42'))

    const fallbackSpan = createProviderIcon(makeDoc(false), 'antigravity', 14) as unknown as FakeEl
    assert.equal(fallbackSpan.tagName, 'SPAN')
    assert.equal(fallbackSpan.getAttribute('data-provider-icon'), 'antigravity')
  })
})

describe('Interactive 68px trend chart', () => {
  it('projects X coordinates strictly by real timestamp instead of array index', () => {
    const doc = makeDoc(true)
    const startMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    // Non-uniform timestamps: index 1 sits at 10% of the window (not 33%), index 2 at 90%
    const history = makeHistory({
      startMs,
      endMs: startMs + 600_000,
      timestamps: [startMs, startMs + 60_000, startMs + 540_000, startMs + 600_000],
      cpu: { avg: [0, 50, 50, 100], max: [0, 50, 50, 100] }
    })

    const chart = renderTrendChart(doc, { metric: 'cpu', history }) as unknown as FakeEl
    const line = findByPart(chart, 'line')
    assert.ok(line)
    const d = line.getAttribute('d') ?? ''
    assert.match(d, /^M0 62 L24 34 L216 34 L240 6$/)

    const gridLines = findAllByPart(chart, 'grid')
    assert.equal(gridLines.length, 3)

    const peak = findByPart(chart, 'peak')
    assert.equal(peak?.textContent, 'Peak 100%')

    const axis = findByPart(chart, 'axis')
    assert.ok(axis && axis.children.length >= 3 && axis.children.length <= 5)
  })

  it('breaks line and area paths cleanly across null gaps into separate M subpaths', () => {
    const doc = makeDoc(true)
    const startMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    const history = makeHistory({
      startMs,
      endMs: startMs + 600_000,
      timestamps: [
        startMs,
        startMs + 60_000,
        startMs + 300_000,
        startMs + 540_000,
        startMs + 600_000
      ],
      cpu: { avg: [20, 40, null, 30, 50], max: [20, 40, null, 30, 50] }
    })

    const chart = renderTrendChart(doc, { metric: 'cpu', history }) as unknown as FakeEl
    const lineD = findByPart(chart, 'line')?.getAttribute('d') ?? ''
    const areaD = findByPart(chart, 'area')?.getAttribute('d') ?? ''
    assert.equal((lineD.match(/M/g) ?? []).length, 2)
    assert.equal((areaD.match(/M/g) ?? []).length, 2)
  })

  it('renders a visible single-dot marker for an isolated valid point', () => {
    const doc = makeDoc(true)
    const startMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    const history = makeHistory({
      startMs,
      endMs: startMs + 600_000,
      timestamps: [startMs + 300_000],
      cpu: { avg: [50], max: [50] }
    })

    const chart = renderTrendChart(doc, { metric: 'cpu', history }) as unknown as FakeEl
    const dots = findAllByPart(chart, 'single-dot')
    assert.equal(dots.length, 1)
    assert.equal(dots[0]!.getAttribute('cx'), '120')
    assert.equal(dots[0]!.getAttribute('cy'), '34')
    assert.equal(findByPart(chart, 'line')?.getAttribute('d'), '')
  })

  it('renders recorded duration only when below 90% of window and never outputs ~32m', () => {
    const doc = makeDoc(true)
    const partial = makeHistory({ windowSec: 3600, recordedSec: 1920 })
    const chartPartial = renderTrendChart(doc, { metric: 'cpu', history: partial }) as unknown as FakeEl
    const recordedEl = findByPart(chartPartial, 'recorded')
    assert.equal(recordedEl?.textContent, '32m recorded')
    assert.ok(!recordedEl?.textContent.includes('~'))

    const nearFull = makeHistory({ windowSec: 3600, recordedSec: 3300 })
    const chartFull = renderTrendChart(doc, { metric: 'cpu', history: nearFull }) as unknown as FakeEl
    assert.equal(findByPart(chartFull, 'recorded')?.textContent, '')

    const hours = makeHistory({ windowSec: 86400, recordedSec: 9000 })
    const chartHours = renderTrendChart(doc, { metric: 'cpu', history: hours }) as unknown as FakeEl
    assert.equal(findByPart(chartHours, 'recorded')?.textContent, '2.5h recorded')
  })

  it('shows loading and collecting states cleanly and ignores hover on empty series', () => {
    const doc = makeDoc(true)
    const loadingChart = renderTrendChart(doc, {
      metric: 'cpu',
      history: null,
      loading: true
    }) as unknown as FakeEl
    assert.equal(findByPart(loadingChart, 'empty')?.textContent, 'Loading history…')
    const loadingStage = findByPart(loadingChart, 'stage')!
    assert.doesNotThrow(() => loadingStage.dispatch('mousemove', { clientX: 120 }))

    const emptyChart = renderTrendChart(doc, {
      metric: 'gpu',
      history: makeHistory()
    }) as unknown as FakeEl
    assert.equal(findByPart(emptyChart, 'empty')?.textContent, 'Collecting samples…')
    const emptyStage = findByPart(emptyChart, 'stage')!
    assert.doesNotThrow(() => emptyStage.dispatch('pointermove', { clientX: 60 }))
  })

  it('shows crosshair, dot, avg+peak readout, binary GiB ratio, flips left on right half, and hides over sleep gaps', () => {
    const doc = makeDoc(true)
    const startMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    const history = makeHistory({
      range: '1h',
      stepSec: 60,
      windowSec: 3600,
      startMs,
      endMs: startMs + 3_600_000,
      memTotalBytes: 24 * 1024 ** 3,
      timestamps: [startMs + 300_000, startMs + 3_300_000],
      cpu: { avg: [20, 60], max: [20, 74] },
      memory: { avg: [50, 77], max: [50, 77] }
    })

    const cpuChart = renderTrendChart(doc, { metric: 'cpu', history }) as unknown as FakeEl
    const stage = findByPart(cpuChart, 'stage')!
    const crosshair = findByPart(cpuChart, 'crosshair')!
    const dot = findByPart(cpuChart, 'dot')!
    const tooltip = findByPart(cpuChart, 'tooltip')!

    // Hover near right point (~91.7% of width -> clientX 220/240)
    stage.dispatch('mousemove', { clientX: 220 })
    assert.equal(crosshair.hidden, false)
    assert.equal(dot.hidden, false)
    assert.equal(tooltip.hidden, false)
    assert.equal(tooltip.getAttribute('data-align'), 'left')
    assert.ok(tooltip.textContent.includes('Avg 60% · Peak 74%'), tooltip.textContent)

    // Hover in the middle sleep gap (clientX 120 -> 50% of window = 30m away from either point)
    stage.dispatch('mousemove', { clientX: 120 })
    assert.equal(crosshair.hidden, true)
    assert.equal(dot.hidden, true)
    assert.equal(tooltip.hidden, true)

    // Hover over left point (~8.3% -> clientX 20) where avg == max
    stage.dispatch('mousemove', { clientX: 20 })
    assert.equal(tooltip.hidden, false)
    assert.equal(tooltip.getAttribute('data-align'), 'right')
    assert.ok(!tooltip.textContent.includes('Avg'), tooltip.textContent)
    assert.ok(tooltip.textContent.includes('20%'), tooltip.textContent)

    // Pointer leave hides overlays
    stage.dispatch('mouseleave')
    assert.equal(crosshair.hidden, true)
    assert.equal(dot.hidden, true)
    assert.equal(tooltip.hidden, true)

    // Memory chart formats binary GiB (1024^3) ratio
    const memChart = renderTrendChart(doc, { metric: 'memory', history }) as unknown as FakeEl
    const memStage = findByPart(memChart, 'stage')!
    const memTooltip = findByPart(memChart, 'tooltip')!
    memStage.dispatch('mousemove', { clientX: 220 })
    assert.ok(memTooltip.textContent.includes('18.5 / 24 GB (77%)'), memTooltip.textContent)
  })

  it('updates chart in place via updateTrendChart while preserving root and refreshing active hover', () => {
    const doc = makeDoc(true)
    const startMs = Date.UTC(2026, 11, 29, 3, 0, 0)
    const h1 = makeHistory({
      startMs,
      endMs: startMs + 600_000,
      timestamps: [startMs, startMs + 300_000, startMs + 600_000],
      cpu: { avg: [10, 20, 30], max: [10, 20, 30] }
    })

    const root = renderTrendChart(doc, { metric: 'cpu', history: h1, tone: 'normal' }) as unknown as FakeEl
    const stage = findByPart(root, 'stage')!
    const lineBefore = findByPart(root, 'line')!
    stage.dispatch('mousemove', { clientX: 120 })
    assert.ok(findByPart(root, 'tooltip')!.textContent.includes('20%'))

    const h2 = makeHistory({
      startMs,
      endMs: startMs + 600_000,
      timestamps: [startMs, startMs + 300_000, startMs + 600_000],
      cpu: { avg: [10, 80, 90], max: [10, 80, 95] }
    })

    const updated = updateTrendChart(root as unknown as HTMLElement, {
      metric: 'cpu',
      history: h2,
      tone: 'danger'
    })
    assert.equal(updated, true)
    assert.strictEqual(findByPart(root, 'line'), lineBefore)
    assert.equal(root.getAttribute('data-tone'), 'danger')
    assert.equal(findByPart(root, 'peak')?.textContent, 'Peak 95%')
    assert.ok(findByPart(root, 'tooltip')!.textContent.includes('80%'))
    assert.ok(findByPart(root, 'tooltip')!.textContent.includes('95%') === false) // avg==max at middle point

    // Also verifies transition from loading empty state to plotted SVG
    const loadingRoot = renderTrendChart(doc, { metric: 'cpu', history: null, loading: true }) as unknown as FakeEl
    assert.equal(findByPart(loadingRoot, 'empty')?.textContent, 'Loading history…')
    assert.equal(updateTrendChart(loadingRoot as unknown as HTMLElement, { metric: 'cpu', history: h2 }), true)
    assert.ok(findByPart(loadingRoot, 'line'))
    assert.equal(findByPart(loadingRoot, 'empty'), null)
  })

  it('clamps floating tooltip inside stage bounds, shows small peak rounding diffs, and keeps 1d ticks compact', () => {
    const doc = makeDoc(true)
    const startMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    const history = makeHistory({
      range: '1d',
      stepSec: 900,
      windowSec: 86_400,
      startMs,
      endMs: startMs + 86_400_000,
      recordedSec: 86_400,
      timestamps: [startMs + 1_800_000, startMs + 43_200_000, startMs + 85_500_000],
      cpu: { avg: [10.4, 25, 42], max: [10.6, 25, 42] }
    })

    const root = renderTrendChart(doc, { metric: 'cpu', history }) as unknown as FakeEl
    const axis = findByPart(root, 'axis')!
    // 1d ticks should be compact HH:MM (5 chars), never 11-char MM-DD HH:MM
    for (const tick of axis.children) {
      assert.match(tick.textContent, /^\d{2}:\d{2}$/)
    }

    const stage = findByPart(root, 'stage')!
    const tooltip = findByPart(root, 'tooltip')!
    // Mock measured tooltip width (140px inside 240px stage)
    tooltip.getBoundingClientRect = () => ({ left: 0, width: 140, top: 0, height: 22 })

    // Near right edge (~99% -> anchor 237px): clamped left must be stageWidth - tipWidth = 100px
    stage.dispatch('mousemove', { clientX: 237 })
    assert.equal(tooltip.hidden, false)
    assert.equal(tooltip.style.left, '100px')
    assert.equal(tooltip.style.right, 'auto')

    // Near left edge (~2% -> anchor 5px): clamped left must be 0px, and 10.4 vs 10.6 shows Avg 10% · Peak 11%
    stage.dispatch('mousemove', { clientX: 5 })
    assert.equal(tooltip.hidden, false)
    assert.equal(tooltip.style.left, '0px')
    assert.ok(tooltip.textContent.includes('Avg 10% · Peak 11%'), tooltip.textContent)
  })
})
