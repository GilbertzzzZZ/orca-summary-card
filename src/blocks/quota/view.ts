/**
 * Block 5 (Quota) native-DOM view reusing MeterBar and vector icons.
 * Persists Remaining / Used mode in plugin storage, toggles instantaneously,
 * and supports zero-flicker in-place `patch()` updates.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import { createProviderIcon, createUiIcon } from '../../panel/components/icons.ts'
import {
  renderMeterBar,
  updateMeterBar,
  type MeterBarOptions,
  type MeterTone
} from '../../panel/components/meter-bar.ts'
import {
  computeTimeRemainingPercent,
  formatCompactQuotaWindowLabel,
  formatCountdown
} from './rate-limits-parser.ts'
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

function findQuotaRoot(container: HTMLElement): HTMLElement | null {
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i] as HTMLElement | undefined
    if (child && child.getAttribute('data-quota-root') === 'true') {
      return child
    }
  }
  return null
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
  return formatCompactQuotaWindowLabel(label)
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

function formatFootnoteText(data: QuotaBlockData): string | null {
  const note = data.scopeHonestyNote.trim()
  const isRedundantLocal = note.length === 0 || note === 'Local active account'
  if (data.stale) {
    return isRedundantLocal ? 'Stale' : `${note} · stale`
  }
  return isRedundantLocal ? null : note
}

interface QuotaActiveRefs {
  doc: Document
  root: HTMLElement
  data: QuotaBlockData | null
  helpers: BlockViewHelpers
  onToggle: () => void
  modeBtn: HTMLElement | null
  badgeEl: HTMLElement | null
  accountEl: HTMLElement | null
  accountTextEl: HTMLElement | null
  remoteEl: HTMLElement | null
  statusMsgEl: HTMLElement | null
  summaryTextEl: HTMLElement | null
  resetCreditsEl: HTMLElement | null
  footnoteEl: HTMLElement | null
  barNodes: HTMLElement[]
  summaryRows: Array<{ readonly kind: 'meter' | 'text'; readonly el: HTMLElement }>
}

export function createQuotaView(options: QuotaViewOptions = {}): BlockView<QuotaBlockData> {
  const now = options.now ?? (() => Date.now())
  let displayMode: QuotaDisplayMode = 'remaining'
  let storageLoaded = false
  let storageLoadInFlight: Promise<void> | null = null
  let userToggled = false
  let renderSeq = 0
  let lastRefreshClickAt = -REFRESH_DEBOUNCE_MS
  let activeRender: QuotaActiveRefs | null = null

  const createModeButton = (
    doc: Document,
    currentMode: QuotaDisplayMode,
    onToggle: () => void
  ): HTMLElement => {
    const btn = doc.createElement('button')
    btn.className = 'sc-ctrl-btn sc-quota-mode-btn'
    btn.setAttribute('type', 'button')
    btn.setAttribute('data-quota-mode', currentMode)
    btn.setAttribute('aria-label', 'Toggle remaining or used display mode')
    btn.textContent = currentMode === 'remaining' ? 'Remaining' : 'Used'
    btn.addEventListener('click', onToggle)
    return btn
  }

  const createRefreshButton = (doc: Document): HTMLElement => {
    const btn = doc.createElement('button')
    btn.className = 'sc-icon-btn sc-quota-refresh-btn'
    btn.setAttribute('type', 'button')
    btn.setAttribute('aria-label', 'Refresh quota')
    btn.setAttribute('title', 'Refresh quota')
    btn.appendChild(createUiIcon(doc, 'refresh', 12) as unknown as HTMLElement)
    btn.addEventListener('click', () => {
      const clickAt = now()
      if (clickAt - lastRefreshClickAt < REFRESH_DEBOUNCE_MS) {
        return
      }
      lastRefreshClickAt = clickAt
      const currentHelpers = activeRender?.helpers
      if (currentHelpers) {
        void currentHelpers.requestRefresh('quota').catch(() => {})
      }
    })
    return btn
  }

  const buildWindowBarOptions = (
    doc: Document,
    bar: QuotaWindowBar,
    mode: QuotaDisplayMode,
    data: QuotaBlockData,
    updatedAt: number | null,
    nowMs: number
  ): MeterBarOptions => {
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

    return {
      label: formatCompactQuotaLabel(bar.label),
      ariaLabel: bar.label,
      percent,
      valueText,
      structuredValue: {
        kind: 'dual',
        percentText: pctText,
        countdownText: countdown
      },
      markerPercent,
      tone: toneForRemaining(bar.remainingPercent),
      tooltip: buildBarTooltip(bar, data, updatedAt),
      dataKey: bar.id,
      documentRef: doc
    }
  }

  const buildSummaryBarOptions = (
    doc: Document,
    row: QuotaSummaryProviderRow,
    mode: QuotaDisplayMode,
    data: QuotaBlockData,
    nowMs: number
  ): MeterBarOptions => {
    const remaining = row.tightestRemainingPercent ?? 0
    const percent =
      mode === 'remaining' ? remaining : Math.round((100 - remaining) * 10) / 10
    const countdown = formatCountdown(row.resetsAt, nowMs)
    const pctText = formatPercentValue(percent)
    const valueText = countdown ? `${pctText} · ${countdown}` : pctText
    const tooltipParts: string[] = []
    if (row.resetsAt !== null) {
      tooltipParts.push(`Resets: ${formatIsoTimestamp(row.resetsAt)}`)
    }
    tooltipParts.push(data.scopeHonestyNote)

    return {
      label: row.displayName,
      percent,
      valueText,
      structuredValue: {
        kind: 'dual',
        percentText: pctText,
        countdownText: countdown
      },
      tone: toneForRemaining(remaining),
      tooltip: tooltipParts.join(' · '),
      dataKey: row.providerKey,
      documentRef: doc
    }
  }

  const syncModeButton = (refs: QuotaActiveRefs): void => {
    if (!refs.modeBtn) {
      return
    }
    refs.modeBtn.setAttribute('data-quota-mode', displayMode)
    refs.modeBtn.textContent = displayMode === 'remaining' ? 'Remaining' : 'Used'
  }

  const tryPatchActive = (
    refs: QuotaActiveRefs,
    nextData: QuotaBlockData,
    nextHelpers: BlockViewHelpers
  ): boolean => {
    const prevData = refs.data
    if (!prevData || prevData.state !== nextData.state) {
      return false
    }
    const nowMs = now()

    if (nextData.state === 'remote-unavailable') {
      if (!refs.remoteEl) {
        return false
      }
      refs.remoteEl.textContent = nextData.scopeHonestyNote || 'Unavailable for remote account'
      refs.data = nextData
      refs.helpers = nextHelpers
      return true
    }

    if (nextData.state === 'summary') {
      const prevRows = prevData.summaryProviders ?? []
      const nextRows = nextData.summaryProviders ?? []
      if (
        prevRows.length !== nextRows.length ||
        refs.summaryRows.length !== nextRows.length
      ) {
        return false
      }
      for (let i = 0; i < nextRows.length; i += 1) {
        const nextRow = nextRows[i]!
        const slot = refs.summaryRows[i]!
        const nextKind: 'meter' | 'text' =
          nextRow.tightestRemainingPercent !== null ? 'meter' : 'text'
        if (slot.kind !== nextKind) {
          return false
        }
      }
      for (let i = 0; i < nextRows.length; i += 1) {
        const nextRow = nextRows[i]!
        const slot = refs.summaryRows[i]!
        if (slot.kind === 'meter') {
          const ok = updateMeterBar(
            slot.el,
            buildSummaryBarOptions(refs.doc, nextRow, displayMode, nextData, nowMs)
          )
          if (!ok) {
            return false
          }
        } else {
          slot.el.textContent = nextRow.summaryText
            ? `${nextRow.displayName}: ${nextRow.summaryText}`
            : nextRow.displayName
        }
      }
      const nextFootnote = formatFootnoteText(nextData)
      if (Boolean(refs.footnoteEl) !== Boolean(nextFootnote)) {
        return false
      }
      if (refs.footnoteEl && nextFootnote) {
        refs.footnoteEl.textContent = nextFootnote
      }
      syncModeButton(refs)
      refs.data = nextData
      refs.helpers = nextHelpers
      return true
    }

    if (nextData.state !== 'provider') {
      return false
    }

    const prevProvider = prevData.activeProvider
    const nextProvider = nextData.activeProvider
    if (!prevProvider || !nextProvider) {
      return false
    }
    if (prevProvider.providerKey !== nextProvider.providerKey) {
      return false
    }
    if (prevProvider.status !== nextProvider.status) {
      return false
    }

    const prevHasAccount = Boolean(prevProvider.accountLabel)
    const nextHasAccount = Boolean(nextProvider.accountLabel)
    if (prevHasAccount !== nextHasAccount) {
      return false
    }

    const prevUnavailableEmpty =
      prevProvider.status === 'unavailable' &&
      prevProvider.bars.length === 0 &&
      !prevProvider.summaryText
    const nextUnavailableEmpty =
      nextProvider.status === 'unavailable' &&
      nextProvider.bars.length === 0 &&
      !nextProvider.summaryText
    if (prevUnavailableEmpty !== nextUnavailableEmpty) {
      return false
    }

    if (prevProvider.status !== 'error' && !prevUnavailableEmpty) {
      if (
        prevProvider.bars.length !== nextProvider.bars.length ||
        refs.barNodes.length !== nextProvider.bars.length
      ) {
        return false
      }
      if (Boolean(prevProvider.summaryText) !== Boolean(nextProvider.summaryText)) {
        return false
      }
      const prevEmpty = prevProvider.bars.length === 0 && !prevProvider.summaryText
      const nextEmpty = nextProvider.bars.length === 0 && !nextProvider.summaryText
      if (prevEmpty !== nextEmpty) {
        return false
      }
    }

    const prevHasCredits = Boolean(
      prevProvider.resetCredits && prevProvider.resetCredits.availableCount > 0
    )
    const nextHasCredits = Boolean(
      nextProvider.resetCredits && nextProvider.resetCredits.availableCount > 0
    )
    if (prevHasCredits !== nextHasCredits) {
      return false
    }

    const nextFootnote = formatFootnoteText(nextData)
    if (Boolean(refs.footnoteEl) !== Boolean(nextFootnote)) {
      return false
    }

    // All structural invariants match — update every node in place.
    if (refs.badgeEl) {
      refs.badgeEl.textContent = buildProviderBadgeText(nextProvider)
    }
    if (refs.accountEl && refs.accountTextEl && nextProvider.accountLabel) {
      const revealed = refs.accountEl.getAttribute('data-revealed') === 'true'
      refs.accountEl.setAttribute('data-account-label', nextProvider.accountLabel)
      refs.accountEl.setAttribute(
        'title',
        revealed ? nextProvider.accountLabel : 'Click to reveal account'
      )
      refs.accountTextEl.textContent = nextProvider.accountLabel
    }

    if (nextProvider.status === 'error') {
      if (refs.statusMsgEl) {
        refs.statusMsgEl.textContent = nextProvider.errorMessage ?? 'Provider quota error'
      }
    } else if (nextUnavailableEmpty) {
      if (refs.statusMsgEl) {
        refs.statusMsgEl.textContent = nextProvider.errorMessage ?? 'Quota unavailable'
      }
    } else {
      const updatedAt = nextProvider.updatedAt ?? nextData.fetchedAt
      for (let i = 0; i < nextProvider.bars.length; i += 1) {
        const ok = updateMeterBar(
          refs.barNodes[i]!,
          buildWindowBarOptions(
            refs.doc,
            nextProvider.bars[i]!,
            displayMode,
            nextData,
            updatedAt,
            nowMs
          )
        )
        if (!ok) {
          return false
        }
      }
      if (refs.summaryTextEl && nextProvider.summaryText) {
        refs.summaryTextEl.setAttribute('data-quota-kind', nextProvider.kind)
        refs.summaryTextEl.textContent = nextProvider.summaryText
      }
    }

    if (refs.resetCreditsEl && nextProvider.resetCredits && nextProvider.resetCredits.availableCount > 0) {
      refs.resetCreditsEl.textContent = buildResetCreditsText(
        nextProvider.resetCredits.availableCount,
        nextProvider.resetCredits.nextExpiresAt,
        nowMs
      )
    }

    if (refs.footnoteEl && nextFootnote) {
      refs.footnoteEl.textContent = nextFootnote
    }

    syncModeButton(refs)
    refs.data = nextData
    refs.helpers = nextHelpers
    return true
  }

  const paintRoot = (refs: QuotaActiveRefs): void => {
    const { doc, root, data, onToggle } = refs
    clearElement(root)
    refs.modeBtn = null
    refs.badgeEl = null
    refs.accountEl = null
    refs.accountTextEl = null
    refs.remoteEl = null
    refs.statusMsgEl = null
    refs.summaryTextEl = null
    refs.resetCreditsEl = null
    refs.footnoteEl = null
    refs.barNodes = []
    refs.summaryRows = []

    const nowMs = now()

    if (!data || data.state === 'loading') {
      root.setAttribute('data-quota-state', 'loading')
      const loading = doc.createElement('div')
      loading.className = 'sc-placeholder-meta sc-quota-loading'
      loading.textContent = 'Loading quota…'
      root.appendChild(loading)
      return
    }

    root.setAttribute('data-quota-state', data.state)

    if (data.state === 'remote-unavailable') {
      const remoteNote = doc.createElement('div')
      remoteNote.className = 'sc-placeholder-meta sc-quota-remote'
      remoteNote.textContent = data.scopeHonestyNote || 'Unavailable for remote account'
      root.appendChild(remoteNote)
      refs.remoteEl = remoteNote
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
      row.appendChild(createRefreshButton(doc))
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
        const modeBtn = createModeButton(doc, displayMode, onToggle)
        actions.appendChild(modeBtn)
        refs.modeBtn = modeBtn
      }
      actions.appendChild(createRefreshButton(doc))
      header.appendChild(actions)
      root.appendChild(header)

      if (rows.length === 0) {
        const empty = doc.createElement('div')
        empty.className = 'sc-placeholder-meta sc-quota-empty'
        empty.textContent = 'No local provider quota data available'
        root.appendChild(empty)
      } else {
        for (const item of rows) {
          if (item.tightestRemainingPercent !== null) {
            const barEl = renderMeterBar(
              buildSummaryBarOptions(doc, item, displayMode, data, nowMs)
            )
            root.appendChild(barEl)
            refs.summaryRows.push({ kind: 'meter', el: barEl })
          } else {
            const line = doc.createElement('div')
            line.className = 'sc-placeholder-meta sc-quota-summary-row'
            line.textContent = item.summaryText
              ? `${item.displayName}: ${item.summaryText}`
              : item.displayName
            root.appendChild(line)
            refs.summaryRows.push({ kind: 'text', el: line })
          }
        }
      }

      const footnoteText = formatFootnoteText(data)
      if (footnoteText) {
        const foot = doc.createElement('div')
        foot.className = 'sc-placeholder-meta sc-quota-footnote'
        foot.textContent = footnoteText
        root.appendChild(foot)
        refs.footnoteEl = foot
      }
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

    root.setAttribute('data-quota-provider', provider.providerKey)

    const header = doc.createElement('div')
    header.className = 'sc-block-header sc-quota-header'

    const identity = doc.createElement('div')
    identity.className = 'sc-quota-identity'

    identity.appendChild(createProviderIcon(doc, provider.providerKey, 16) as unknown as HTMLElement)

    const badge = doc.createElement('span')
    badge.className = 'sc-quota-provider'
    badge.textContent = buildProviderBadgeText(provider)
    identity.appendChild(badge)
    refs.badgeEl = badge

    if (provider.accountLabel) {
      const accountBtn = doc.createElement('button')
      accountBtn.className = 'sc-placeholder-meta sc-quota-account'
      accountBtn.setAttribute('type', 'button')
      accountBtn.setAttribute('data-revealed', 'false')
      accountBtn.setAttribute('data-account-label', provider.accountLabel)
      accountBtn.setAttribute('title', 'Click to reveal account')
      accountBtn.setAttribute('aria-label', 'Click to reveal account')

      const accountText = doc.createElement('span')
      accountText.className = 'sc-quota-account-text'
      accountText.textContent = provider.accountLabel
      accountBtn.appendChild(accountText)

      const revealAccount = (): void => {
        const currentLabel = accountBtn.getAttribute('data-account-label') ?? provider.accountLabel ?? ''
        accountBtn.setAttribute('data-revealed', 'true')
        accountBtn.setAttribute('title', currentLabel)
      }
      const hideAccount = (): void => {
        if (accountBtn.getAttribute('data-revealed') !== 'false') {
          accountBtn.setAttribute('data-revealed', 'false')
          accountBtn.setAttribute('title', 'Click to reveal account')
        }
      }

      accountBtn.addEventListener('click', revealAccount)
      accountBtn.addEventListener('mouseleave', hideAccount)
      accountBtn.addEventListener('blur', hideAccount)

      identity.appendChild(accountBtn)
      refs.accountEl = accountBtn
      refs.accountTextEl = accountText
    }
    header.appendChild(identity)

    const actions = doc.createElement('div')
    actions.className = 'sc-block-actions sc-quota-actions'
    if (provider.bars.length > 0) {
      const modeBtn = createModeButton(doc, displayMode, onToggle)
      actions.appendChild(modeBtn)
      refs.modeBtn = modeBtn
    }
    actions.appendChild(createRefreshButton(doc))
    header.appendChild(actions)
    root.appendChild(header)

    if (provider.status === 'error') {
      const errEl = doc.createElement('div')
      errEl.className = 'sc-placeholder-meta sc-quota-error'
      errEl.textContent = provider.errorMessage ?? 'Provider quota error'
      root.appendChild(errEl)
      refs.statusMsgEl = errEl
    } else if (
      provider.status === 'unavailable' &&
      provider.bars.length === 0 &&
      !provider.summaryText
    ) {
      const unavailEl = doc.createElement('div')
      unavailEl.className = 'sc-placeholder-meta sc-quota-unavailable'
      unavailEl.textContent = provider.errorMessage ?? 'Quota unavailable'
      root.appendChild(unavailEl)
      refs.statusMsgEl = unavailEl
    } else {
      const updatedAt = provider.updatedAt ?? data.fetchedAt
      for (const bar of provider.bars) {
        const barEl = renderMeterBar(
          buildWindowBarOptions(doc, bar, displayMode, data, updatedAt, nowMs)
        )
        root.appendChild(barEl)
        refs.barNodes.push(barEl)
      }

      if (provider.summaryText) {
        const summaryEl = doc.createElement('div')
        summaryEl.className = 'sc-placeholder-meta sc-quota-summary-text'
        summaryEl.setAttribute('data-quota-kind', provider.kind)
        summaryEl.textContent = provider.summaryText
        root.appendChild(summaryEl)
        refs.summaryTextEl = summaryEl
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
      refs.resetCreditsEl = creditsEl
    }

    const footnoteText = formatFootnoteText(data)
    if (footnoteText) {
      const footnote = doc.createElement('div')
      footnote.className = 'sc-placeholder-meta sc-quota-footnote'
      footnote.textContent = footnoteText
      root.appendChild(footnote)
      refs.footnoteEl = footnote
    }
  }

  return {
    id: 'quota',
    title: 'AI Provider',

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
        if (seq !== renderSeq || !activeRender) {
          return
        }
        userToggled = true
        storageLoaded = true
        displayMode = displayMode === 'remaining' ? 'used' : 'remaining'
        const currentData = activeRender.data
        const currentHelpers = activeRender.helpers
        if (!currentData || !tryPatchActive(activeRender, currentData, currentHelpers)) {
          paintRoot(activeRender)
        }
        void currentHelpers.setStorage(QUOTA_DISPLAY_MODE_STORAGE_KEY, displayMode).catch(() => {})
      }

      const refs: QuotaActiveRefs = {
        doc,
        root,
        data: snapshot.data,
        helpers,
        onToggle,
        modeBtn: null,
        badgeEl: null,
        accountEl: null,
        accountTextEl: null,
        remoteEl: null,
        statusMsgEl: null,
        summaryTextEl: null,
        resetCreditsEl: null,
        footnoteEl: null,
        barNodes: [],
        summaryRows: []
      }
      activeRender = refs

      paintRoot(refs)

      if (!storageLoaded && !storageLoadInFlight) {
        storageLoadInFlight = Promise.resolve(
          helpers.getStorage<unknown>(QUOTA_DISPLAY_MODE_STORAGE_KEY)
        )
          .then((saved) => {
            storageLoaded = true
            if (!userToggled && (saved === 'remaining' || saved === 'used') && saved !== displayMode) {
              displayMode = saved
              if (activeRender) {
                const currentData = activeRender.data
                if (!currentData || !tryPatchActive(activeRender, currentData, activeRender.helpers)) {
                  paintRoot(activeRender)
                }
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
    },

    patch(
      container: HTMLElement,
      snapshot: BlockSnapshot<QuotaBlockData>,
      helpers: BlockViewHelpers
    ): boolean {
      const root = findQuotaRoot(container)
      if (!root || !activeRender || activeRender.root !== root || !snapshot.data) {
        return false
      }
      return tryPatchActive(activeRender, snapshot.data, helpers)
    }
  }
}
