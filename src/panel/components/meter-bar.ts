/**
 * Shared native-DOM progress/meter bar used by Quota (with countdown marker)
 * and Machine resource blocks. Always writes user-facing text via textContent.
 */

export type MeterTone = 'normal' | 'warning' | 'danger'

export interface MeterBarOptions {
  readonly label: string
  /** Optional accessible label for the progressbar track when `label` is abbreviated. */
  readonly ariaLabel?: string
  readonly percent: number
  readonly valueText: string
  /** Optional 0-100 position for the vertical cycle-countdown marker (`|`). */
  readonly markerPercent?: number
  readonly tone?: MeterTone
  readonly tooltip?: string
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

export function renderMeterBar(options: MeterBarOptions): HTMLElement {
  const doc = options.documentRef ?? globalThis.document
  const tone: MeterTone = options.tone ?? 'normal'
  const percent = clampPercent(options.percent)

  const row = doc.createElement('div')
  row.className = `sc-meter-row sc-tone-${tone}`
  row.setAttribute('data-tone', tone)
  if (options.tooltip) {
    row.setAttribute('title', options.tooltip)
  }

  const labelEl = doc.createElement('span')
  labelEl.className = 'sc-meter-label'
  labelEl.textContent = options.label

  const trackEl = doc.createElement('div')
  trackEl.className = 'sc-meter-track'
  trackEl.setAttribute('role', 'progressbar')
  trackEl.setAttribute('aria-label', options.ariaLabel ?? options.label)
  trackEl.setAttribute('aria-valuemin', '0')
  trackEl.setAttribute('aria-valuemax', '100')
  trackEl.setAttribute('aria-valuenow', String(Math.round(percent)))

  const fillEl = doc.createElement('div')
  fillEl.className = 'sc-meter-fill'
  fillEl.style.width = `${percent}%`
  trackEl.appendChild(fillEl)

  if (options.markerPercent !== undefined && !Number.isNaN(options.markerPercent)) {
    const marker = clampPercent(options.markerPercent)
    const markerEl = doc.createElement('div')
    markerEl.className = 'sc-meter-marker'
    markerEl.setAttribute('aria-hidden', 'true')
    markerEl.setAttribute('data-marker-percent', String(marker))
    markerEl.style.left = `${marker}%`
    trackEl.appendChild(markerEl)
  }

  const valueEl = doc.createElement('span')
  valueEl.className = 'sc-meter-value'
  valueEl.textContent = options.valueText

  row.appendChild(labelEl)
  row.appendChild(trackEl)
  row.appendChild(valueEl)

  return row
}
