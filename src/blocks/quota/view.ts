/**
 * Block 5 (Quota) native-DOM view reusing MeterBar.
 * Persists Remaining / Used mode in plugin storage and toggles instantaneously
 * in the DOM without any worker or network round-trip.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import { renderMeterBar, type MeterTone } from '../../panel/components/meter-bar.ts'
import { computeTimeRemainingPercent, formatCountdown } from './rate-limits-parser.ts'
import type {
  QuotaBlockData,
  QuotaDisplayMode,
  QuotaProviderQuota,
  QuotaSummaryProviderRow,
  QuotaWindowBar
} from './types.ts'

export const QUOTA_DISPLAY_MODE_STORAGE_KEY = 'quota.displayMode'
const REFRESH_DEBOUNCE_MS = 1_500

export interface QuotaViewOptions {
  readonly documentRef?: Document
  readonly now?: () => number
}

function formatPercentValue(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

function formatIsoTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

function toneForRemaining(remainingPercent: number): MeterTone {
  if (remainingPercent <= 10) {
    return 'danger'
  }
  if (remainingPercent <= 20) {
    return 'warning'
  }
  return 'normal'
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function removeExistingQuotaRoot(container: HTMLElement): void {
  const toRemove: HTMLElement[] = []
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i] as HTMLElement | undefined
    if (child && child.getAttribute('data-quota-root') === 'true') {
      toRemove.push(child)
    }
  }
  for (const node of toRemove) {
    container.removeChild(node)
  }
}

export function formatCompactQuotaLabel(label: string): string {
  const compact = label
    .replace(/\s*·\s*Five Hour$/i, ' 5h')
    .replace(/\s*·\s*Weekly$/i, ' 7d')
    .replace(/\s+models\b/gi, '')
    .replace(/\s+and\s+/gi, '/')
    .replace(/\s+/g, ' ')
    .trim()
  return compact || label.trim()
}

function buildBarTooltip(
  bar: QuotaWindowBar,
  data: QuotaBlockData,
  updatedAt: number | null
): string {
  const parts: string[] = [bar.label]
  if (bar.resetsAt !== null) {
    parts.push(`Resets: ${formatIsoTimestamp(bar.resetsAt)}`)
  } else if (bar.resetDescription) {
    parts.push(`Resets: ${bar.resetDescription}`)
  }
  parts.push(data.scopeHonestyNote)
  if (updatedAt !== null) {
    parts.push(`Updated: ${formatIsoTimestamp(updatedAt)}`)
  }
  if (data.stale) {
    parts.push('Stale cache')
  }
  return parts.join(' · ')
}

function buildProviderBadgeText(provider: QuotaProviderQuota): string {
  return provider.planType
    ? `${provider.displayName} · ${provider.planType}`
    : provider.displayName
}

function buildResetCreditsText(
  availableCount: number,
  nextExpiresAt: number | null,
  nowMs: number
): string {
  const base = `Reset credits: ${availableCount} available`
  const countdown = formatCountdown(nextExpiresAt, nowMs)
  return countdown ? `${base} (expires in ${countdown})` : base
}

export function createQuotaView(options: QuotaViewOptions = {}): BlockView<QuotaBlockData> {
  const now = options.now ?? (() => Date.now())
  let displayMode: QuotaDisplayMode = 'remaining'
  let storageLoaded = false
  let storageLoadInFlight: Promise<void> | null = null
  let userToggled = false
  let renderSeq = 0
  let lastRefreshClickAt = -REFRESH_DEBOUNCE_MS
  let activeRender: {
    readonly doc: Document
    readonly root: HTMLElement
    readonly data: QuotaBlockData | null
    readonly helpers: BlockViewHelpers
    readonly onToggle: () => void
  } | null = null

  const createModeButton = (
    doc: Document,
    currentMode: QuotaDisplayMode,
    onToggle: () => void
  ): HTMLElement => {
    const btn = doc.createElement('button')
    btn.className = 'sc-retry-btn sc-quota-mode-btn'
    btn.setAttribute('type', 'button')
    btn.setAttribute('data-quota-mode', currentMode)
    btn.setAttribute('aria-label', 'Toggle remaining or used display mode')
    btn.textContent = currentMode === 'remaining' ? 'Remaining' : 'Used'
    btn.addEventListener('click', onToggle)
    return btn
  }

  const createRefreshButton = (doc: Document, helpers: BlockViewHelpers): HTMLElement => {
    const btn = doc.createElement('button')
    btn.className = 'sc-retry-btn sc-quota-refresh-btn'
    btn.setAttribute('type', 'button')
    btn.setAttribute('aria-label', 'Refresh quota')
    btn.setAttribute('title', 'Refresh quota')
    btn.textContent = '↻'
    btn.addEventListener('click', () => {
      const clickAt = now()
      if (clickAt - lastRefreshClickAt < REFRESH_DEBOUNCE_MS) {
        return
      }
      lastRefreshClickAt = clickAt
      void helpers.requestRefresh('quota').catch(() => {})
    })
    return btn
  }

  const renderWindowBar = (
    doc: Document,
    bar: QuotaWindowBar,
    mode: QuotaDisplayMode,
    data: QuotaBlockData,
    updatedAt: number | null,
    nowMs: number
  ): HTMLElement => {
    const percent = mode === 'remaining' ? bar.remainingPercent : bar.usedPercent
    const timeRemaining = computeTimeRemainingPercent(bar.resetsAt, bar.windowMinutes, nowMs)
    const markerPercent =
      timeRemaining === null
        ? undefined
        : mode === 'remaining'
          ? timeRemaining
          : Math.round((100 - timeRemaining) * 10) / 10
    const countdown = formatCountdown(bar.resetsAt, nowMs)
    const pctText = formatPercentValue(percent)
    const valueText = countdown ? `${pctText} · ${countdown}` : pctText

    return renderMeterBar({
      label: formatCompactQuotaLabel(bar.label),
      ariaLabel: bar.label,
      percent,
      valueText,
      markerPercent,
      tone: toneForRemaining(bar.remainingPercent),
      tooltip: buildBarTooltip(bar, data, updatedAt),
      documentRef: doc
    })
  }

  const renderSummaryRow = (
    doc: Document,
    row: QuotaSummaryProviderRow,
    mode: QuotaDisplayMode,
    data: QuotaBlockData,
    nowMs: number
  ): HTMLElement => {
    if (row.tightestRemainingPercent !== null) {
      const percent =
        mode === 'remaining'
          ? row.tightestRemainingPercent
          : Math.round((100 - row.tightestRemainingPercent) * 10) / 10
      const countdown = formatCountdown(row.resetsAt, nowMs)
      const pctText = formatPercentValue(percent)
      const valueText = countdown ? `${pctText} · ${countdown}` : pctText
      const tooltipParts: string[] = []
      if (row.resetsAt !== null) {
        tooltipParts.push(`Resets: ${formatIsoTimestamp(row.resetsAt)}`)
      }
      tooltipParts.push(data.scopeHonestyNote)
      return renderMeterBar({
        label: row.displayName,
        percent,
        valueText,
        tone: toneForRemaining(row.tightestRemainingPercent),
        tooltip: tooltipParts.join(' · '),
        documentRef: doc
      })
    }

    const line = doc.createElement('div')
    line.className = 'sc-placeholder-meta sc-quota-summary-row'
    line.textContent = row.summaryText ? `${row.displayName}: ${row.summaryText}` : row.displayName
    return line
  }

  const paintRoot = (
    doc: Document,
    root: HTMLElement,
    data: QuotaBlockData | null,
    helpers: BlockViewHelpers,
    onToggle: () => void
  ): void => {
    clearElement(root)
    const nowMs = now()

    if (!data || data.state === 'loading') {
      const loading = doc.createElement('div')
      loading.className = 'sc-placeholder-meta sc-quota-loading'
      loading.textContent = 'Loading quota…'
      root.appendChild(loading)
      return
    }

    if (data.state === 'remote-unavailable') {
      const remoteNote = doc.createElement('div')
      remoteNote.className = 'sc-placeholder-meta sc-quota-remote'
      remoteNote.textContent = data.scopeHonestyNote || 'Unavailable for remote account'
      root.appendChild(remoteNote)
      return
    }

    if (data.state === 'unsupported') {
      const row = doc.createElement('div')
      row.className = 'sc-block-header sc-quota-header'
      const msg = doc.createElement('span')
      msg.className = 'sc-placeholder-meta sc-quota-unsupported'
      msg.textContent = data.unsupportedAgent
        ? `Quota not supported by Orca (${data.unsupportedAgent})`
        : 'Quota not supported by Orca'
      row.appendChild(msg)
      row.appendChild(createRefreshButton(doc, helpers))
      root.appendChild(row)
      return
    }

    if (data.state === 'summary') {
      const header = doc.createElement('div')
      header.className = 'sc-block-header sc-quota-header'

      const left = doc.createElement('span')
      left.className = 'sc-placeholder-meta sc-quota-provider'
      left.textContent = 'All local providers'
      header.appendChild(left)

      const actions = doc.createElement('div')
      actions.className = 'sc-block-actions sc-quota-actions'
      const rows = data.summaryProviders ?? []
      if (rows.some((item) => item.tightestRemainingPercent !== null)) {
        actions.appendChild(createModeButton(doc, displayMode, onToggle))
      }
      actions.appendChild(createRefreshButton(doc, helpers))
      header.appendChild(actions)
      root.appendChild(header)

      if (rows.length === 0) {
        const empty = doc.createElement('div')
        empty.className = 'sc-placeholder-meta sc-quota-empty'
        empty.textContent = 'No local provider quota data available'
        root.appendChild(empty)
      } else {
        for (const item of rows) {
          root.appendChild(renderSummaryRow(doc, item, displayMode, data, nowMs))
        }
      }

      const foot = doc.createElement('div')
      foot.className = 'sc-placeholder-meta sc-quota-footnote'
      foot.textContent = data.stale ? `${data.scopeHonestyNote} · stale` : data.scopeHonestyNote
      root.appendChild(foot)
      return
    }

    // state === 'provider'
    const provider = data.activeProvider
    if (!provider) {
      const empty = doc.createElement('div')
      empty.className = 'sc-placeholder-meta sc-quota-empty'
      empty.textContent = 'No provider quota data available'
      root.appendChild(empty)
      return
    }

    const header = doc.createElement('div')
    header.className = 'sc-block-header sc-quota-header'

    const identity = doc.createElement('div')
    identity.className = 'sc-quota-identity'

    const badge = doc.createElement('span')
    badge.className = 'sc-quota-provider'
    badge.textContent = `[${buildProviderBadgeText(provider)}]`
    identity.appendChild(badge)

    if (provider.accountLabel) {
      const accountEl = doc.createElement('span')
      accountEl.className = 'sc-placeholder-meta sc-quota-account'
      accountEl.textContent = ` ${provider.accountLabel}`
      identity.appendChild(accountEl)
    }
    header.appendChild(identity)

    const actions = doc.createElement('div')
    actions.className = 'sc-block-actions sc-quota-actions'
    if (provider.bars.length > 0) {
      actions.appendChild(createModeButton(doc, displayMode, onToggle))
    }
    actions.appendChild(createRefreshButton(doc, helpers))
    header.appendChild(actions)
    root.appendChild(header)

    if (provider.status === 'error') {
      const errEl = doc.createElement('div')
      errEl.className = 'sc-placeholder-meta sc-quota-error'
      errEl.textContent = provider.errorMessage ?? 'Provider quota error'
      root.appendChild(errEl)
    } else if (provider.status === 'unavailable' && provider.bars.length === 0 && !provider.summaryText) {
      const unavailEl = doc.createElement('div')
      unavailEl.className = 'sc-placeholder-meta sc-quota-unavailable'
      unavailEl.textContent = provider.errorMessage ?? 'Quota unavailable'
      root.appendChild(unavailEl)
    } else {
      const updatedAt = provider.updatedAt ?? data.fetchedAt
      for (const bar of provider.bars) {
        root.appendChild(renderWindowBar(doc, bar, displayMode, data, updatedAt, nowMs))
      }

      if (provider.summaryText) {
        const summaryEl = doc.createElement('div')
        summaryEl.className = 'sc-placeholder-meta sc-quota-summary-text'
        summaryEl.setAttribute('data-quota-kind', provider.kind)
        summaryEl.textContent = provider.summaryText
        root.appendChild(summaryEl)
      }

      if (provider.bars.length === 0 && !provider.summaryText) {
        const emptyEl = doc.createElement('div')
        emptyEl.className = 'sc-placeholder-meta sc-quota-empty'
        emptyEl.textContent = 'No quota metrics available'
        root.appendChild(emptyEl)
      }
    }

    if (provider.resetCredits && provider.resetCredits.availableCount > 0) {
      const creditsEl = doc.createElement('div')
      creditsEl.className = 'sc-placeholder-meta sc-quota-reset-credits'
      creditsEl.textContent = buildResetCreditsText(
        provider.resetCredits.availableCount,
        provider.resetCredits.nextExpiresAt,
        nowMs
      )
      root.appendChild(creditsEl)
    }

    const footnote = doc.createElement('div')
    footnote.className = 'sc-placeholder-meta sc-quota-footnote'
    footnote.textContent = data.stale ? `${data.scopeHonestyNote} · stale` : data.scopeHonestyNote
    root.appendChild(footnote)
  }

  return {
    id: 'quota',
    title: 'Quota',

    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<QuotaBlockData>,
      helpers: BlockViewHelpers
    ): void {
      const doc = options.documentRef ?? globalThis.document
      const seq = ++renderSeq
      removeExistingQuotaRoot(container)

      const root = doc.createElement('div')
      root.className = 'sc-quota'
      root.setAttribute('data-quota-root', 'true')
      container.appendChild(root)

      const onToggle = (): void => {
        if (seq !== renderSeq) {
          return
        }
        userToggled = true
        storageLoaded = true
        displayMode = displayMode === 'remaining' ? 'used' : 'remaining'
        paintRoot(doc, root, snapshot.data, helpers, onToggle)
        void helpers.setStorage(QUOTA_DISPLAY_MODE_STORAGE_KEY, displayMode).catch(() => {})
      }

      activeRender = {
        doc,
        root,
        data: snapshot.data,
        helpers,
        onToggle
      }

      paintRoot(doc, root, snapshot.data, helpers, onToggle)

      if (!storageLoaded && !storageLoadInFlight) {
        storageLoadInFlight = Promise.resolve(
          helpers.getStorage<unknown>(QUOTA_DISPLAY_MODE_STORAGE_KEY)
        )
          .then((saved) => {
            storageLoaded = true
            if (!userToggled && (saved === 'remaining' || saved === 'used') && saved !== displayMode) {
              displayMode = saved
              if (activeRender) {
                paintRoot(
                  activeRender.doc,
                  activeRender.root,
                  activeRender.data,
                  activeRender.helpers,
                  activeRender.onToggle
                )
              }
            }
          })
          .catch(() => {
            storageLoaded = true
          })
          .finally(() => {
            storageLoadInFlight = null
          })
      }
    }
  }
}
