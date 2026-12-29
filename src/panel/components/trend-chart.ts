/**
 * Browser-safe 68px interactive host resource trend chart component.
 * Zero node:* imports, zero innerHTML, zero external URLs, zero emoji.
 *
 * Strictly projects every sample's X coordinate by real timestamp within
 * [startMs, endMs], breaks paths across null/non-finite gaps, marks isolated
 * single points visibly, and keeps hover overlays as HTML nodes so
 * `preserveAspectRatio="none"` never distorts dots, lines, or text.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const CHART_WIDTH = 240
const CHART_HEIGHT = 68
const PLOT_PAD_TOP = 6
const PLOT_PAD_BOTTOM = 6
const PLOT_HEIGHT = CHART_HEIGHT - PLOT_PAD_TOP - PLOT_PAD_BOTTOM
const BASELINE_Y = CHART_HEIGHT - PLOT_PAD_BOTTOM
const BYTES_PER_GIB = 1024 ** 3
const GRID_LEVELS: readonly number[] = [75, 50, 25]

export type TrendChartRange = '10m' | '1h' | '3h' | '6h' | '12h' | '1d' | '3d' | '7d' | '14d' | '28d'
export type TrendChartMetricKind = 'cpu' | 'gpu' | 'memory' | 'disk'
export type TrendChartTone = 'normal' | 'warning' | 'danger'

export interface TrendChartMetricSeries {
  readonly avg: readonly (number | null)[]
  readonly max: readonly (number | null)[]
}

export interface TrendChartHistoryInput {
  readonly range: TrendChartRange
  readonly stepSec: number
  readonly windowSec: number
  readonly startMs: number
  readonly endMs: number
  readonly recordedSec: number
  readonly memTotalBytes: number | null
  readonly diskTotalBytes: number | null
  readonly timestamps: readonly number[]
  readonly cpu: TrendChartMetricSeries
  readonly gpu: TrendChartMetricSeries
  readonly memory: TrendChartMetricSeries
  readonly disk: TrendChartMetricSeries
}

export interface TrendChartOptions {
  readonly metric: TrendChartMetricKind
  readonly tone?: TrendChartTone
  readonly history: TrendChartHistoryInput | null
  readonly loading?: boolean
  readonly documentRef?: Document
}

interface ValidPoint {
  readonly index: number
  readonly ts: number
  readonly x: number
  readonly y: number
  readonly avg: number
  readonly max: number | null
}

interface BuiltSeriesGeometry {
  readonly points: ValidPoint[]
  readonly singlePoints: ValidPoint[]
  readonly linePath: string
  readonly areaPath: string
  readonly peakPct: number | null
}

interface TrendChartState {
  options: TrendChartOptions
  doc: Document
  points: ValidPoint[]
  headRecordedEl: HTMLElement
  headPeakEl: HTMLElement
  stageEl: HTMLElement
  axisEl: HTMLElement
  svgEl: Element | null
  areaEl: Element | null
  lineEl: Element | null
  singleDotEls: Element[]
  crosshairEl: HTMLElement | null
  dotEl: HTMLElement | null
  tooltipEl: HTMLElement | null
  emptyEl: HTMLElement | null
  lastHoverRatio: number | null
}

const CHART_STATES = new WeakMap<HTMLElement, TrendChartState>()

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (value <= min) return min
  if (value >= max) return max
  return value
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clearElement(el: Element): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function setHidden(el: HTMLElement, hidden: boolean): void {
  el.hidden = hidden
  if (hidden) {
    el.setAttribute('hidden', '')
  } else {
    el.removeAttribute('hidden')
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatAxisTick(tsMs: number, range: TrendChartRange): string {
  const d = new Date(tsMs)
  const hh = pad2(d.getHours())
  const mm = pad2(d.getMinutes())
  const mo = pad2(d.getMonth() + 1)
  const da = pad2(d.getDate())
  if (
    range === '10m' ||
    range === '1h' ||
    range === '3h' ||
    range === '6h' ||
    range === '12h' ||
    range === '1d'
  ) {
    return `${hh}:${mm}`
  }
  return `${mo}-${da}`
}

function formatHoverTime(tsMs: number, range: TrendChartRange): string {
  const d = new Date(tsMs)
  const hh = pad2(d.getHours())
  const mm = pad2(d.getMinutes())
  const ss = pad2(d.getSeconds())
  const mo = pad2(d.getMonth() + 1)
  const da = pad2(d.getDate())
  if (range === '10m') {
    return `${hh}:${mm}:${ss}`
  }
  if (range === '1h' || range === '3h' || range === '6h' || range === '12h') {
    return `${hh}:${mm}`
  }
  if (range === '1d') {
    return `${mo}-${da} ${hh}:${mm}`
  }
  return `${mo}-${da} ${hh}:00`
}

function getTickCount(range: TrendChartRange): number {
  switch (range) {
    case '10m':
      return 3
    case '3h':
    case '6h':
    case '3d':
    case '7d':
    case '14d':
      return 4
    case '1h':
    case '12h':
    case '1d':
    case '28d':
      return 5
  }
}

function formatRecordedLabel(recordedSec: number, windowSec: number): string {
  if (
    !Number.isFinite(recordedSec) ||
    !Number.isFinite(windowSec) ||
    recordedSec <= 0 ||
    windowSec <= 0 ||
    recordedSec >= windowSec * 0.9
  ) {
    return ''
  }
  if (recordedSec < 60) {
    return `${Math.max(1, Math.round(recordedSec))}s recorded`
  }
  if (recordedSec < 3600) {
    return `${Math.max(1, Math.round(recordedSec / 60))}m recorded`
  }
  if (recordedSec < 86400) {
    const hours = recordedSec / 3600
    const formatted = hours < 10 ? hours.toFixed(1).replace(/\.0$/, '') : String(Math.round(hours))
    return `${formatted}h recorded`
  }
  const days = recordedSec / 86400
  const formatted = days < 10 ? days.toFixed(1).replace(/\.0$/, '') : String(Math.round(days))
  return `${formatted}d recorded`
}

function formatGib(value: number): string {
  if (value >= 100) return String(Math.round(value))
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function formatPercent(value: number): string {
  return `${Math.round(clamp(value, 0, 100))}%`
}

function formatTooltipText(
  point: ValidPoint,
  metric: TrendChartMetricKind,
  history: TrendChartHistoryInput
): string {
  const timeText = formatHoverTime(point.ts, history.range)
  const hasDistinctPeak =
    point.max !== null &&
    (Math.abs(point.max - point.avg) >= 0.5 ||
      Math.round(clamp(point.max, 0, 100)) !== Math.round(clamp(point.avg, 0, 100)))
  const totalBytes =
    metric === 'memory'
      ? history.memTotalBytes
      : metric === 'disk'
        ? history.diskTotalBytes
        : null

  if ((metric === 'memory' || metric === 'disk') && totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
    const totalGib = totalBytes / BYTES_PER_GIB
    const usedGib = (clamp(point.avg, 0, 100) / 100) * totalGib
    const base = `${timeText} · ${formatGib(usedGib)} / ${formatGib(totalGib)} GB (${formatPercent(point.avg)})`
    return hasDistinctPeak && point.max !== null ? `${base} · Peak ${formatPercent(point.max)}` : base
  }

  if (hasDistinctPeak && point.max !== null) {
    return `${timeText} · Avg ${formatPercent(point.avg)} · Peak ${formatPercent(point.max)}`
  }
  return `${timeText} · ${formatPercent(point.avg)}`
}

function buildGeometry(history: TrendChartHistoryInput | null, metric: TrendChartMetricKind): BuiltSeriesGeometry {
  if (!history) {
    return { points: [], singlePoints: [], linePath: '', areaPath: '', peakPct: null }
  }
  const series = history[metric]
  const count = Math.min(history.timestamps.length, series.avg.length)
  const spanMs = Math.max(1, history.endMs - history.startMs)
  const segments: ValidPoint[][] = []
  let current: ValidPoint[] = []
  const allPoints: ValidPoint[] = []
  let peakPct: number | null = null

  for (let i = 0; i < count; i += 1) {
    const ts = history.timestamps[i]
    const rawAvg = series.avg[i]
    if (
      ts === undefined ||
      !Number.isFinite(ts) ||
      rawAvg === null ||
      rawAvg === undefined ||
      !Number.isFinite(rawAvg)
    ) {
      if (current.length > 0) {
        segments.push(current)
        current = []
      }
      continue
    }
    const rawMax = series.max[i]
    const avg = clamp(rawAvg, 0, 100)
    const max =
      rawMax !== null && rawMax !== undefined && Number.isFinite(rawMax)
        ? clamp(rawMax, 0, 100)
        : null
    const x = round1(clamp(((ts - history.startMs) / spanMs) * CHART_WIDTH, 0, CHART_WIDTH))
    const y = round1(PLOT_PAD_TOP + PLOT_HEIGHT * (1 - avg / 100))
    const pt: ValidPoint = { index: i, ts, x, y, avg, max }
    current.push(pt)
    allPoints.push(pt)

    const candidatePeak = max !== null ? Math.max(avg, max) : avg
    if (peakPct === null || candidatePeak > peakPct) {
      peakPct = candidatePeak
    }
  }
  if (current.length > 0) {
    segments.push(current)
  }

  const lineParts: string[] = []
  const areaParts: string[] = []
  const singlePoints: ValidPoint[] = []

  for (const seg of segments) {
    if (seg.length === 1) {
      singlePoints.push(seg[0]!)
      continue
    }
    const first = seg[0]!
    const last = seg[seg.length - 1]!
    const coords = seg.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ')
    lineParts.push(coords)
    areaParts.push(`M${first.x} ${BASELINE_Y} ${seg.map((p) => `L${p.x} ${p.y}`).join(' ')} L${last.x} ${BASELINE_Y} Z`)
  }

  return {
    points: allPoints,
    singlePoints,
    linePath: lineParts.join(' '),
    areaPath: areaParts.join(' '),
    peakPct
  }
}

function hideOverlays(state: TrendChartState): void {
  if (state.crosshairEl) setHidden(state.crosshairEl, true)
  if (state.dotEl) setHidden(state.dotEl, true)
  if (state.tooltipEl) setHidden(state.tooltipEl, true)
}

function applyHoverAtRatio(state: TrendChartState, ratio: number): void {
  const { history, metric } = state.options
  if (
    !history ||
    state.points.length === 0 ||
    !state.crosshairEl ||
    !state.dotEl ||
    !state.tooltipEl
  ) {
    hideOverlays(state)
    return
  }
  const spanMs = Math.max(1, history.endMs - history.startMs)
  const hoverMs = history.startMs + clamp(ratio, 0, 1) * spanMs
  const maxSnapMs = Math.max(history.stepSec * 1.5, history.windowSec * 0.04) * 1000

  let nearest: ValidPoint | null = null
  let nearestDist = Infinity
  for (const pt of state.points) {
    const dist = Math.abs(pt.ts - hoverMs)
    if (dist < nearestDist) {
      nearestDist = dist
      nearest = pt
    }
  }

  if (!nearest || nearestDist > maxSnapMs) {
    hideOverlays(state)
    return
  }

  const xPct = (nearest.x / CHART_WIDTH) * 100
  const yPct = (nearest.y / CHART_HEIGHT) * 100

  state.crosshairEl.style.left = `${round1(xPct)}%`
  setHidden(state.crosshairEl, false)

  state.dotEl.style.left = `${round1(xPct)}%`
  state.dotEl.style.top = `${round1(yPct)}%`
  setHidden(state.dotEl, false)

  state.tooltipEl.textContent = formatTooltipText(nearest, metric, history)
  state.tooltipEl.className = 'sc-trend-tooltip'
  state.tooltipEl.style.right = 'auto'
  setHidden(state.tooltipEl, false)

  const stageRect =
    typeof state.stageEl.getBoundingClientRect === 'function'
      ? state.stageEl.getBoundingClientRect()
      : null
  const stageWidth =
    stageRect && Number.isFinite(stageRect.width) && stageRect.width > 0 ? stageRect.width : 0
  const tipRect =
    typeof state.tooltipEl.getBoundingClientRect === 'function'
      ? state.tooltipEl.getBoundingClientRect()
      : null
  const tipWidth =
    (tipRect && Number.isFinite(tipRect.width) && tipRect.width > 0 ? tipRect.width : 0) ||
    (typeof (state.tooltipEl as unknown as { offsetWidth?: number }).offsetWidth === 'number'
      ? (state.tooltipEl as unknown as { offsetWidth: number }).offsetWidth
      : 0)

  if (stageWidth > 0 && tipWidth > 0) {
    const anchorPx = (xPct / 100) * stageWidth
    const maxLeft = Math.max(0, stageWidth - tipWidth)
    const clampedLeft = clamp(anchorPx - tipWidth / 2, 0, maxLeft)
    state.tooltipEl.style.left = `${Math.round(clampedLeft)}px`
    state.tooltipEl.setAttribute('data-align', xPct > 58 ? 'left' : 'right')
  } else if (xPct > 58) {
    state.tooltipEl.setAttribute('data-align', 'left')
    state.tooltipEl.style.left = 'auto'
    state.tooltipEl.style.right = '0px'
  } else {
    state.tooltipEl.setAttribute('data-align', 'right')
    state.tooltipEl.style.left = `${round1(xPct)}%`
    state.tooltipEl.style.right = 'auto'
  }
}

function handlePointerMove(state: TrendChartState, event: Event): void {
  if (!state.options.history || state.points.length === 0) {
    hideOverlays(state)
    return
  }
  const rect =
    typeof state.stageEl.getBoundingClientRect === 'function'
      ? state.stageEl.getBoundingClientRect()
      : null
  const clientX = (event as MouseEvent).clientX
  if (!rect || !Number.isFinite(rect.width) || rect.width <= 0 || !Number.isFinite(clientX)) {
    return
  }
  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
  state.lastHoverRatio = ratio
  applyHoverAtRatio(state, ratio)
}

function handlePointerLeave(state: TrendChartState): void {
  state.lastHoverRatio = null
  hideOverlays(state)
}

function syncAxis(state: TrendChartState): void {
  const { history } = state.options
  clearElement(state.axisEl)
  if (!history || !Number.isFinite(history.startMs) || !Number.isFinite(history.endMs)) {
    return
  }
  const count = getTickCount(history.range)
  const spanMs = Math.max(0, history.endMs - history.startMs)
  for (let i = 0; i < count; i += 1) {
    const ratio = count <= 1 ? 0 : i / (count - 1)
    const tickMs = history.startMs + spanMs * ratio
    const tick = state.doc.createElement('span')
    tick.className = 'sc-trend-tick'
    tick.textContent = formatAxisTick(tickMs, history.range)
    state.axisEl.appendChild(tick)
  }
}

function syncSingleDots(state: TrendChartState, singlePoints: readonly ValidPoint[]): void {
  if (!state.svgEl || typeof state.doc.createElementNS !== 'function') {
    state.singleDotEls = []
    return
  }
  while (state.singleDotEls.length > singlePoints.length) {
    const old = state.singleDotEls.pop()!
    if (old.parentNode === state.svgEl) {
      state.svgEl.removeChild(old)
    }
  }
  for (let i = 0; i < singlePoints.length; i += 1) {
    const pt = singlePoints[i]!
    let dot = state.singleDotEls[i]
    if (!dot) {
      dot = state.doc.createElementNS(SVG_NS, 'circle')
      dot.setAttribute('class', 'sc-trend-single-dot')
      dot.setAttribute('data-trend-part', 'single-dot')
      dot.setAttribute('r', '2.2')
      state.svgEl.appendChild(dot)
      state.singleDotEls.push(dot)
    }
    dot.setAttribute('cx', String(pt.x))
    dot.setAttribute('cy', String(pt.y))
  }
}

function mountEmptyStage(state: TrendChartState, message: string): void {
  clearElement(state.stageEl)
  state.svgEl = null
  state.areaEl = null
  state.lineEl = null
  state.singleDotEls = []
  state.crosshairEl = null
  state.dotEl = null
  state.tooltipEl = null

  const emptyEl = state.doc.createElement('div')
  emptyEl.className = 'sc-trend-empty'
  emptyEl.setAttribute('data-trend-part', 'empty')
  emptyEl.textContent = message
  state.stageEl.appendChild(emptyEl)
  state.emptyEl = emptyEl
}

function mountPlotStage(state: TrendChartState, geometry: BuiltSeriesGeometry): void {
  clearElement(state.stageEl)
  state.emptyEl = null

  if (typeof state.doc.createElementNS === 'function') {
    const svg = state.doc.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', 'sc-trend-svg')
    svg.setAttribute('data-trend-part', 'svg')
    svg.setAttribute('viewBox', `0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`)
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.setAttribute('aria-hidden', 'true')

    for (const level of GRID_LEVELS) {
      const y = round1(PLOT_PAD_TOP + PLOT_HEIGHT * (1 - level / 100))
      const grid = state.doc.createElementNS(SVG_NS, 'line')
      grid.setAttribute('class', 'sc-trend-grid')
      grid.setAttribute('data-trend-part', 'grid')
      grid.setAttribute('data-level', String(level))
      grid.setAttribute('x1', '0')
      grid.setAttribute('x2', String(CHART_WIDTH))
      grid.setAttribute('y1', String(y))
      grid.setAttribute('y2', String(y))
      svg.appendChild(grid)
    }

    const area = state.doc.createElementNS(SVG_NS, 'path')
    area.setAttribute('class', 'sc-trend-area')
    area.setAttribute('data-trend-part', 'area')
    area.setAttribute('d', geometry.areaPath)
    svg.appendChild(area)

    const line = state.doc.createElementNS(SVG_NS, 'path')
    line.setAttribute('class', 'sc-trend-line')
    line.setAttribute('data-trend-part', 'line')
    line.setAttribute('fill', 'none')
    line.setAttribute('d', geometry.linePath)
    svg.appendChild(line)

    state.svgEl = svg
    state.areaEl = area
    state.lineEl = line
    state.singleDotEls = []
    syncSingleDots(state, geometry.singlePoints)
    state.stageEl.appendChild(svg as unknown as HTMLElement)
  } else {
    state.svgEl = null
    state.areaEl = null
    state.lineEl = null
    state.singleDotEls = []
    const fallback = state.doc.createElement('div')
    fallback.className = 'sc-trend-empty'
    fallback.setAttribute('data-trend-part', 'fallback')
    const latest = geometry.points[geometry.points.length - 1]
    fallback.textContent = `${geometry.points.length} pts${latest ? ` (${formatPercent(latest.avg)})` : ''}`
    state.stageEl.appendChild(fallback)
  }

  const crosshair = state.doc.createElement('div')
  crosshair.className = 'sc-trend-crosshair'
  crosshair.setAttribute('data-trend-part', 'crosshair')
  crosshair.setAttribute('aria-hidden', 'true')
  setHidden(crosshair, true)

  const dot = state.doc.createElement('div')
  dot.className = 'sc-trend-dot'
  dot.setAttribute('data-trend-part', 'dot')
  dot.setAttribute('aria-hidden', 'true')
  setHidden(dot, true)

  const tooltip = state.doc.createElement('div')
  tooltip.className = 'sc-trend-tooltip sc-trend-tooltip-right'
  tooltip.setAttribute('data-trend-part', 'tooltip')
  tooltip.setAttribute('role', 'tooltip')
  setHidden(tooltip, true)

  state.stageEl.appendChild(crosshair)
  state.stageEl.appendChild(dot)
  state.stageEl.appendChild(tooltip)
  state.crosshairEl = crosshair
  state.dotEl = dot
  state.tooltipEl = tooltip
}

function syncChart(root: HTMLElement, state: TrendChartState): void {
  const { metric, history, loading } = state.options
  const tone: TrendChartTone = state.options.tone ?? 'normal'

  root.className = `sc-trend-chart sc-tone-${tone}`
  root.setAttribute('data-trend-chart', 'true')
  root.setAttribute('data-metric', metric)
  root.setAttribute('data-tone', tone)

  const geometry = buildGeometry(history, metric)
  state.points = geometry.points

  const recordedText = history ? formatRecordedLabel(history.recordedSec, history.windowSec) : ''
  state.headRecordedEl.textContent = recordedText
  state.headPeakEl.textContent =
    geometry.peakPct !== null ? `Peak ${formatPercent(geometry.peakPct)}` : ''

  if (geometry.points.length === 0) {
    const emptyText = !history && loading ? 'Loading history…' : 'Collecting samples…'
    if (state.emptyEl) {
      state.emptyEl.textContent = emptyText
    } else {
      mountEmptyStage(state, emptyText)
    }
  } else if (state.svgEl && state.areaEl && state.lineEl) {
    state.areaEl.setAttribute('d', geometry.areaPath)
    state.lineEl.setAttribute('d', geometry.linePath)
    syncSingleDots(state, geometry.singlePoints)
  } else {
    mountPlotStage(state, geometry)
  }

  syncAxis(state)

  if (state.lastHoverRatio !== null && geometry.points.length > 0) {
    applyHoverAtRatio(state, state.lastHoverRatio)
  } else {
    hideOverlays(state)
  }
}

export function renderTrendChart(doc: Document, options: TrendChartOptions): HTMLElement {
  const root = doc.createElement('div')
  root.setAttribute('data-trend-chart', 'true')

  const head = doc.createElement('div')
  head.className = 'sc-trend-head'
  head.setAttribute('data-trend-part', 'head')

  const recordedEl = doc.createElement('span')
  recordedEl.className = 'sc-trend-recorded'
  recordedEl.setAttribute('data-trend-part', 'recorded')

  const peakEl = doc.createElement('span')
  peakEl.className = 'sc-trend-peak'
  peakEl.setAttribute('data-trend-part', 'peak')

  head.appendChild(recordedEl)
  head.appendChild(peakEl)

  const stageEl = doc.createElement('div')
  stageEl.className = 'sc-trend-stage'
  stageEl.setAttribute('data-trend-part', 'stage')

  const axisEl = doc.createElement('div')
  axisEl.className = 'sc-trend-axis'
  axisEl.setAttribute('data-trend-part', 'axis')

  root.appendChild(head)
  root.appendChild(stageEl)
  root.appendChild(axisEl)

  const state: TrendChartState = {
    options,
    doc,
    points: [],
    headRecordedEl: recordedEl,
    headPeakEl: peakEl,
    stageEl,
    axisEl,
    svgEl: null,
    areaEl: null,
    lineEl: null,
    singleDotEls: [],
    crosshairEl: null,
    dotEl: null,
    tooltipEl: null,
    emptyEl: null,
    lastHoverRatio: null
  }

  stageEl.addEventListener('mousemove', (ev) => handlePointerMove(state, ev))
  stageEl.addEventListener('pointermove', (ev) => handlePointerMove(state, ev))
  stageEl.addEventListener('mouseleave', () => handlePointerLeave(state))
  stageEl.addEventListener('pointerleave', () => handlePointerLeave(state))

  CHART_STATES.set(root, state)
  syncChart(root, state)
  return root
}

export function updateTrendChart(el: HTMLElement, options: TrendChartOptions): boolean {
  const state = CHART_STATES.get(el)
  if (!state || el.getAttribute('data-trend-chart') !== 'true') {
    return false
  }
  state.options = options
  if (options.documentRef) {
    state.doc = options.documentRef
  }
  syncChart(el, state)
  return true
}
