/**
 * Shared native-DOM progress/meter bar and lightweight SVG sparkline used by
 * Quota, Host, and Context blocks. Supports structured fixed-width right columns
 * and zero-flicker in-place DOM updates (`updateMeterBar`, `updateSparkline`).
 */

const SVG_NS = 'http://www.w3.org/2000/svg'

export type MeterTone = 'normal' | 'warning' | 'danger'

export interface MeterDualValue {
  readonly kind: 'dual'
  readonly percentText: string
  readonly countdownText?: string | null
}

export interface MeterRatioValue {
  readonly kind: 'ratio'
  readonly usedText: string
  readonly totalText: string
  readonly unitText?: string | null
}

export type MeterStructuredValue = MeterDualValue | MeterRatioValue

export interface MeterBarOptions {
  readonly label: string
  /** Optional accessible label for the progressbar track when `label` is abbreviated. */
  readonly ariaLabel?: string
  readonly percent: number
  readonly valueText: string
  /** Optional structured fixed-width right column (Quota dual or Host ratio). */
  readonly structuredValue?: MeterStructuredValue
  /** Optional 0-100 position for the vertical cycle-countdown or auto-compact marker (`|`). */
  readonly markerPercent?: number
  readonly tone?: MeterTone
  readonly tooltip?: string
  readonly clickable?: boolean
  readonly expanded?: boolean
  readonly onClick?: () => void
  readonly dataKey?: string
  /** Optional Document injection for Node unit tests. */
  readonly documentRef?: Document
}

export function clampPercent(value: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return 0
  }
  if (value <= 0) {
    return 0
  }
  if (value >= 100) {
    return 100
  }
  return value
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function populateValueCell(
  doc: Document,
  valueEl: HTMLElement,
  valueText: string,
  structured?: MeterStructuredValue
): void {
  if (!structured) {
    if (valueEl.children.length > 0) {
      clearElement(valueEl)
    }
    valueEl.className = 'sc-meter-value'
    valueEl.textContent = valueText
    return
  }

  if (structured.kind === 'dual') {
    valueEl.className = 'sc-meter-value sc-meter-value-dual'
    const hasCountdown = Boolean(structured.countdownText)
    let pctEl = valueEl.children[0] as HTMLElement | undefined
    let sepEl = valueEl.children[1] as HTMLElement | undefined
    let timeEl = valueEl.children[2] as HTMLElement | undefined

    if (
      !pctEl ||
      !sepEl ||
      !timeEl ||
      pctEl.getAttribute('data-slot') !== 'pct' ||
      sepEl.getAttribute('data-slot') !== 'sep' ||
      timeEl.getAttribute('data-slot') !== 'time'
    ) {
      clearElement(valueEl)
      pctEl = doc.createElement('span')
      pctEl.className = 'sc-meter-val-pct'
      pctEl.setAttribute('data-slot', 'pct')

      sepEl = doc.createElement('span')
      sepEl.className = 'sc-meter-val-sep'
      sepEl.setAttribute('data-slot', 'sep')
      sepEl.setAttribute('aria-hidden', 'true')

      timeEl = doc.createElement('span')
      timeEl.className = 'sc-meter-val-time'
      timeEl.setAttribute('data-slot', 'time')

      valueEl.appendChild(pctEl)
      valueEl.appendChild(sepEl)
      valueEl.appendChild(timeEl)
    }

    pctEl.textContent = structured.percentText
    sepEl.textContent = hasCountdown ? '·' : ''
    timeEl.textContent = structured.countdownText ?? ''
    return
  }

  // ratio: used / total unit
  valueEl.className = 'sc-meter-value sc-meter-value-ratio'
  let usedEl = valueEl.children[0] as HTMLElement | undefined
  let slashEl = valueEl.children[1] as HTMLElement | undefined
  let totalEl = valueEl.children[2] as HTMLElement | undefined
  let unitEl = valueEl.children[3] as HTMLElement | undefined

  if (
    !usedEl ||
    !slashEl ||
    !totalEl ||
    !unitEl ||
    usedEl.getAttribute('data-slot') !== 'used' ||
    slashEl.getAttribute('data-slot') !== 'slash' ||
    totalEl.getAttribute('data-slot') !== 'total' ||
    unitEl.getAttribute('data-slot') !== 'unit'
  ) {
    clearElement(valueEl)
    usedEl = doc.createElement('span')
    usedEl.className = 'sc-meter-val-used'
    usedEl.setAttribute('data-slot', 'used')

    slashEl = doc.createElement('span')
    slashEl.className = 'sc-meter-val-slash'
    slashEl.setAttribute('data-slot', 'slash')
    slashEl.textContent = ' / '

    totalEl = doc.createElement('span')
    totalEl.className = 'sc-meter-val-total'
    totalEl.setAttribute('data-slot', 'total')

    unitEl = doc.createElement('span')
    unitEl.className = 'sc-meter-val-unit'
    unitEl.setAttribute('data-slot', 'unit')

    valueEl.appendChild(usedEl)
    valueEl.appendChild(slashEl)
    valueEl.appendChild(totalEl)
    valueEl.appendChild(unitEl)
  }

  usedEl.textContent = structured.usedText
  slashEl.textContent = ' / '
  totalEl.textContent = structured.totalText
  unitEl.textContent = structured.unitText ? ` ${structured.unitText}` : ''
}

export function renderMeterBar(options: MeterBarOptions): HTMLElement {
  const doc = options.documentRef ?? globalThis.document
  const tone: MeterTone = options.tone ?? 'normal'
  const percent = clampPercent(options.percent)

  const row = doc.createElement(options.clickable ? 'button' : 'div')
  row.className = options.clickable
    ? `sc-meter-row sc-meter-clickable sc-tone-${tone}`
    : `sc-meter-row sc-tone-${tone}`
  row.setAttribute('data-tone', tone)
  if (options.dataKey) {
    row.setAttribute('data-meter-key', options.dataKey)
  }
  if (options.clickable) {
    row.setAttribute('type', 'button')
    if (options.expanded !== undefined) {
      row.setAttribute('aria-expanded', options.expanded ? 'true' : 'false')
    }
    if (options.onClick) {
      row.addEventListener('click', options.onClick)
    }
  }
  if (options.tooltip) {
    row.setAttribute('title', options.tooltip)
  }

  const labelEl = doc.createElement('span')
  labelEl.className = 'sc-meter-label'
  labelEl.setAttribute('data-meter-part', 'label')
  labelEl.textContent = options.label

  const trackEl = doc.createElement('div')
  trackEl.className = 'sc-meter-track'
  trackEl.setAttribute('data-meter-part', 'track')
  trackEl.setAttribute('role', 'progressbar')
  trackEl.setAttribute('aria-label', options.ariaLabel ?? options.label)
  trackEl.setAttribute('aria-valuemin', '0')
  trackEl.setAttribute('aria-valuemax', '100')
  trackEl.setAttribute('aria-valuenow', String(Math.round(percent)))

  const fillEl = doc.createElement('div')
  fillEl.className = 'sc-meter-fill'
  fillEl.setAttribute('data-meter-part', 'fill')
  fillEl.style.width = `${percent}%`
  trackEl.appendChild(fillEl)

  if (options.markerPercent !== undefined && !Number.isNaN(options.markerPercent)) {
    const marker = clampPercent(options.markerPercent)
    const markerEl = doc.createElement('div')
    markerEl.className = 'sc-meter-marker'
    markerEl.setAttribute('data-meter-part', 'marker')
    markerEl.setAttribute('aria-hidden', 'true')
    markerEl.setAttribute('data-marker-percent', String(marker))
    markerEl.style.left = `${marker}%`
    trackEl.appendChild(markerEl)
  }

  const valueEl = doc.createElement('span')
  valueEl.className = 'sc-meter-value'
  valueEl.setAttribute('data-meter-part', 'value')
  populateValueCell(doc, valueEl, options.valueText, options.structuredValue)

  row.appendChild(labelEl)
  row.appendChild(trackEl)
  row.appendChild(valueEl)

  return row
}

/**
 * Updates an existing MeterBar DOM row in place without removing or recreating
 * its child nodes so CSS width transitions stay smooth and focus/hover are preserved.
 */
export function updateMeterBar(rowEl: HTMLElement, options: MeterBarOptions): boolean {
  const doc = options.documentRef ?? globalThis.document
  const labelEl = rowEl.children[0] as HTMLElement | undefined
  const trackEl = rowEl.children[1] as HTMLElement | undefined
  const valueEl = rowEl.children[2] as HTMLElement | undefined
  if (
    !labelEl ||
    !trackEl ||
    !valueEl ||
    labelEl.getAttribute('data-meter-part') !== 'label' ||
    trackEl.getAttribute('data-meter-part') !== 'track' ||
    valueEl.getAttribute('data-meter-part') !== 'value'
  ) {
    return false
  }

  const fillEl = trackEl.children[0] as HTMLElement | undefined
  if (!fillEl || fillEl.getAttribute('data-meter-part') !== 'fill') {
    return false
  }

  const tone: MeterTone = options.tone ?? 'normal'
  const percent = clampPercent(options.percent)
  const clickable = Boolean(options.clickable)

  rowEl.className = clickable
    ? `sc-meter-row sc-meter-clickable sc-tone-${tone}`
    : `sc-meter-row sc-tone-${tone}`
  rowEl.setAttribute('data-tone', tone)
  if (clickable && options.expanded !== undefined) {
    rowEl.setAttribute('aria-expanded', options.expanded ? 'true' : 'false')
  }
  if (options.tooltip) {
    rowEl.setAttribute('title', options.tooltip)
  }

  labelEl.textContent = options.label
  trackEl.setAttribute('aria-label', options.ariaLabel ?? options.label)
  trackEl.setAttribute('aria-valuenow', String(Math.round(percent)))
  fillEl.style.width = `${percent}%`

  let markerEl = trackEl.children[1] as HTMLElement | undefined
  if (markerEl && markerEl.getAttribute('data-meter-part') !== 'marker') {
    markerEl = undefined
  }
  if (options.markerPercent !== undefined && !Number.isNaN(options.markerPercent)) {
    const marker = clampPercent(options.markerPercent)
    if (!markerEl) {
      markerEl = doc.createElement('div')
      markerEl.className = 'sc-meter-marker'
      markerEl.setAttribute('data-meter-part', 'marker')
      markerEl.setAttribute('aria-hidden', 'true')
      trackEl.appendChild(markerEl)
    }
    markerEl.setAttribute('data-marker-percent', String(marker))
    markerEl.style.left = `${marker}%`
  } else if (markerEl && typeof trackEl.removeChild === 'function') {
    trackEl.removeChild(markerEl)
  }

  populateValueCell(doc, valueEl, options.valueText, options.structuredValue)
  return true
}

const SPARKLINE_WIDTH = 180
const SPARKLINE_HEIGHT = 28
const SPARKLINE_PAD_Y = 3

function buildSparklineCoords(values: readonly (number | null)[]): {
  readonly linePoints: string
  readonly areaPoints: string
  readonly validCount: number
} {
  const usableHeight = SPARKLINE_HEIGHT - SPARKLINE_PAD_Y * 2
  const count = values.length
  const coords: Array<{ x: number; y: number }> = []

  for (let i = 0; i < count; i += 1) {
    const v = values[i]
    if (v === null || v === undefined || !Number.isFinite(v)) {
      continue
    }
    const clamped = clampPercent(v)
    const x = count <= 1 ? SPARKLINE_WIDTH : (i / (count - 1)) * SPARKLINE_WIDTH
    const y = SPARKLINE_PAD_Y + usableHeight * (1 - clamped / 100)
    coords.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 })
  }

  if (coords.length === 0) {
    return { linePoints: '', areaPoints: '', validCount: 0 }
  }
  if (coords.length === 1) {
    const p = coords[0]!
    const linePoints = `0,${p.y} ${SPARKLINE_WIDTH},${p.y}`
    const areaPoints = `0,${SPARKLINE_HEIGHT} ${linePoints} ${SPARKLINE_WIDTH},${SPARKLINE_HEIGHT}`
    return { linePoints, areaPoints, validCount: 1 }
  }

  const linePoints = coords.map((p) => `${p.x},${p.y}`).join(' ')
  const first = coords[0]!
  const last = coords[coords.length - 1]!
  const areaPoints = `${first.x},${SPARKLINE_HEIGHT} ${linePoints} ${last.x},${SPARKLINE_HEIGHT}`
  return { linePoints, areaPoints, validCount: coords.length }
}

export function renderSparkline(
  doc: Document,
  values: readonly (number | null)[],
  tone: MeterTone = 'normal',
  caption?: string
): HTMLElement {
  const wrap = doc.createElement('div')
  wrap.className = `sc-sparkline sc-tone-${tone}`
  wrap.setAttribute('data-sparkline', 'true')
  wrap.setAttribute('data-tone', tone)

  const { linePoints, areaPoints, validCount } = buildSparklineCoords(values)

  if (validCount === 0) {
    const empty = doc.createElement('span')
    empty.className = 'sc-sparkline-empty'
    empty.textContent = 'Collecting samples...'
    wrap.appendChild(empty)
  } else if (typeof doc.createElementNS === 'function') {
    const svg = doc.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', 'sc-sparkline-svg')
    svg.setAttribute('viewBox', `0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}`)
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.setAttribute('aria-hidden', 'true')

    const area = doc.createElementNS(SVG_NS, 'polygon')
    area.setAttribute('class', 'sc-sparkline-area')
    area.setAttribute('data-spark-part', 'area')
    area.setAttribute('points', areaPoints)

    const line = doc.createElementNS(SVG_NS, 'polyline')
    line.setAttribute('class', 'sc-sparkline-line')
    line.setAttribute('data-spark-part', 'line')
    line.setAttribute('fill', 'none')
    line.setAttribute('points', linePoints)

    svg.appendChild(area)
    svg.appendChild(line)
    wrap.appendChild(svg as unknown as HTMLElement)
  } else {
    const fallback = doc.createElement('span')
    fallback.className = 'sc-sparkline-fallback'
    fallback.setAttribute('data-spark-part', 'fallback')
    const validNums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const latest = validNums[validNums.length - 1]
    fallback.textContent = `${validNums.length} pts${latest !== undefined ? ` (${Math.round(latest)}%)` : ''}`
    wrap.appendChild(fallback)
  }

  if (caption) {
    const cap = doc.createElement('span')
    cap.className = 'sc-sparkline-caption'
    cap.setAttribute('data-spark-part', 'caption')
    cap.textContent = caption
    wrap.appendChild(cap)
  }

  return wrap
}

export function updateSparkline(
  wrap: HTMLElement,
  values: readonly (number | null)[],
  tone: MeterTone = 'normal',
  caption?: string
): boolean {
  if (wrap.getAttribute('data-sparkline') !== 'true') {
    return false
  }
  const { linePoints, areaPoints, validCount } = buildSparklineCoords(values)
  if (validCount === 0) {
    return false
  }
  wrap.className = `sc-sparkline sc-tone-${tone}`
  wrap.setAttribute('data-tone', tone)

  const first = wrap.children[0] as HTMLElement | undefined
  if (!first) {
    return false
  }
  if (first.getAttribute('data-spark-part') === 'fallback') {
    const validNums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const latest = validNums[validNums.length - 1]
    first.textContent = `${validNums.length} pts${latest !== undefined ? ` (${Math.round(latest)}%)` : ''}`
  } else {
    const area = first.children[0] as Element | undefined
    const line = first.children[1] as Element | undefined
    if (
      !area ||
      !line ||
      area.getAttribute('data-spark-part') !== 'area' ||
      line.getAttribute('data-spark-part') !== 'line'
    ) {
      return false
    }
    area.setAttribute('points', areaPoints)
    line.setAttribute('points', linePoints)
  }

  const capEl = wrap.children[1] as HTMLElement | undefined
  if (caption && capEl && capEl.getAttribute('data-spark-part') === 'caption') {
    capEl.textContent = caption
  }
  return true
}
