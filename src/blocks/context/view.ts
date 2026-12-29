/**
 * Native-DOM view for Block 1 (Context): displays active thread context window
 * usage, auto-compact threshold marker, expandable breakdown, and high-usage
 * `/compact` quick copy. Strictly browser-safe (uses DOM APIs and textContent only).
 */

import type {
  BlockSnapshot,
  BlockView,
  BlockViewHelpers
} from '../../core/block-contract.ts'
import { createUiIcon } from '../../panel/components/icons.ts'
import {
  clampPercent,
  renderMeterBar,
  updateMeterBar,
  type MeterBarOptions,
  type MeterTone
} from '../../panel/components/meter-bar.ts'
import type {
  ContextBlockData,
  ContextWindowUsage
} from './types.ts'

const COMPACT_PERCENT_THRESHOLD = 80
const WARNING_PERCENT_THRESHOLD = 75
const DANGER_PERCENT_THRESHOLD = 88
const AUTO_COMPACT_PROXIMITY_RATIO = 0.92
const COPIED_RESET_MS = 1_500

interface ContextViewState {
  scopeKey: string | null
  expanded: boolean
  copied: boolean
  copiedTimer: ReturnType<typeof setTimeout> | null
  activeData: ContextBlockData | null
  activeHelpers: BlockViewHelpers | null
}

interface MountedContextDom {
  readonly root: HTMLElement
  readonly headBtn: HTMLElement
  readonly modelEl: HTMLElement
  readonly usageTextEl: HTMLElement
  readonly chevronEl: HTMLElement
  readonly barWrap: HTMLElement
  meterRow: HTMLElement
  readonly summaryRow: HTMLElement
  readonly summaryTextEl: HTMLElement
  compactBtn: HTMLElement | null
  breakdownEl: HTMLElement | null
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function findChildByAttr(
  parent: HTMLElement,
  attr: string,
  value: string
): HTMLElement | null {
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children[i] as HTMLElement | undefined
    if (child && child.getAttribute(attr) === value) {
      return child
    }
  }
  return null
}

export function formatCompactTokens(tokens: number | null): string {
  if (tokens === null || !Number.isFinite(tokens) || tokens < 0) {
    return '--'
  }
  if (tokens >= 1_000_000) {
    const val = Math.round((tokens / 1_000_000) * 10) / 10
    return `${val % 1 === 0 ? val.toFixed(0) : val.toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    const val = Math.round((tokens / 1_000) * 10) / 10
    return `${val % 1 === 0 ? val.toFixed(0) : val.toFixed(1)}k`
  }
  return String(Math.round(tokens))
}

function formatPercentDetail(percent: number): string {
  const rounded = Math.round(percent * 10) / 10
  return rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)
}

function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return '--'
  }
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)}ms`
  }
  const totalSec = durationMs / 1_000
  if (totalSec < 60) {
    const rounded = Math.round(totalSec * 10) / 10
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}s`
  }
  const mins = Math.floor(totalSec / 60)
  const secs = Math.round(totalSec % 60)
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

function formatEffort(effort: string | null): string | null {
  if (!effort) {
    return null
  }
  const trimmed = effort.trim()
  if (!trimmed) {
    return null
  }
  return trimmed.slice(0, 1).toUpperCase() + trimmed.slice(1)
}

function formatModelBadge(usage: ContextWindowUsage, agent: string | null): string {
  const rawModel = usage.model?.trim()
  const baseName =
    rawModel && rawModel.toLowerCase() !== 'unknown'
      ? rawModel
      : agent?.trim() || 'Context'
  const effort = formatEffort(usage.effort)
  return effort ? `${baseName} · ${effort}` : baseName
}

function computeUsagePercent(usage: ContextWindowUsage): number {
  if (usage.percent !== null && Number.isFinite(usage.percent)) {
    return clampPercent(usage.percent)
  }
  if (
    usage.usedTokens !== null &&
    usage.windowTokens !== null &&
    usage.windowTokens > 0
  ) {
    return clampPercent((usage.usedTokens / usage.windowTokens) * 100)
  }
  return 0
}

function isNearAutoCompact(usage: ContextWindowUsage): boolean {
  return (
    usage.autoCompactAtTokens !== null &&
    usage.autoCompactAtTokens > 0 &&
    usage.usedTokens !== null &&
    usage.usedTokens >= usage.autoCompactAtTokens * AUTO_COMPACT_PROXIMITY_RATIO
  )
}

function shouldShowCompactButton(usage: ContextWindowUsage): boolean {
  return computeUsagePercent(usage) >= COMPACT_PERCENT_THRESHOLD || isNearAutoCompact(usage)
}

function computeMeterTone(usage: ContextWindowUsage, percent: number): MeterTone {
  if (percent >= DANGER_PERCENT_THRESHOLD) {
    return 'danger'
  }
  if (percent >= WARNING_PERCENT_THRESHOLD || isNearAutoCompact(usage)) {
    return 'warning'
  }
  return 'normal'
}

function computeMarkerPercent(usage: ContextWindowUsage): number | undefined {
  if (
    usage.autoCompactAtTokens === null ||
    usage.windowTokens === null ||
    usage.windowTokens <= 0
  ) {
    return undefined
  }
  return clampPercent((usage.autoCompactAtTokens / usage.windowTokens) * 100)
}

function formatHeaderUsageText(usage: ContextWindowUsage, percent: number): string {
  if (
    usage.usedTokens !== null &&
    usage.windowTokens !== null &&
    usage.windowTokens > 0
  ) {
    return `${formatCompactTokens(usage.usedTokens)} / ${formatCompactTokens(usage.windowTokens)} (${Math.round(percent)}%)`
  }
  if (usage.usedTokens !== null) {
    return `${formatCompactTokens(usage.usedTokens)} tokens`
  }
  return '--'
}

function hasNonZeroSplitTokens(usage: ContextWindowUsage): boolean {
  return (
    (usage.outputTokens ?? 0) > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.cacheCreationTokens ?? 0) > 0
  )
}

function formatSummaryText(usage: ContextWindowUsage): string {
  const parts: string[] = []
  if (usage.categories.length === 0 && hasNonZeroSplitTokens(usage)) {
    if (usage.inputTokens !== null && usage.inputTokens > 0) {
      parts.push(`Input ${formatCompactTokens(usage.inputTokens)}`)
    }
    if (usage.outputTokens !== null && usage.outputTokens > 0) {
      parts.push(`Output ${formatCompactTokens(usage.outputTokens)}`)
    }
    const cacheTotal = (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0)
    if (cacheTotal > 0) {
      parts.push(`Cache ${formatCompactTokens(cacheTotal)}`)
    }
    if (usage.durationMs !== null && Number.isFinite(usage.durationMs)) {
      parts.push(`Duration ${formatDuration(usage.durationMs)}`)
    }
    return parts.join(' · ')
  }

  if (usage.categories.length === 0 && usage.usedTokens !== null && Number.isFinite(usage.usedTokens)) {
    parts.push(`Used ${formatCompactTokens(usage.usedTokens)}`)
  }
  if (usage.freeSpacePercent !== null && Number.isFinite(usage.freeSpacePercent)) {
    parts.push(`Free ${formatPercentDetail(usage.freeSpacePercent)}%`)
  }
  if (usage.durationMs !== null && Number.isFinite(usage.durationMs)) {
    parts.push(`Duration ${formatDuration(usage.durationMs)}`)
  }
  return parts.join(' · ')
}

function buildMeterOptions(
  doc: Document,
  usage: ContextWindowUsage,
  expanded: boolean,
  onClick: () => void
): MeterBarOptions {
  const percent = computeUsagePercent(usage)
  const tone = computeMeterTone(usage, percent)
  const markerPercent = computeMarkerPercent(usage)
  const tooltip =
    usage.autoCompactAtTokens !== null
      ? `Auto-compact at ${formatCompactTokens(usage.autoCompactAtTokens)}`
      : 'Click to toggle context breakdown'
  return {
    label: '',
    ariaLabel: 'Context window usage',
    percent,
    valueText: '',
    markerPercent,
    tone,
    tooltip,
    clickable: true,
    expanded,
    onClick,
    dataKey: 'context-usage',
    documentRef: doc
  }
}

function appendDetailRow(
  doc: Document,
  parent: HTMLElement,
  label: string,
  value: string,
  options?: { readonly deferred?: boolean; readonly categoryId?: string; readonly metricKey?: string }
): void {
  const row = doc.createElement('div')
  row.className = options?.deferred
    ? 'sc-ctx-detail-row sc-ctx-detail-deferred'
    : 'sc-ctx-detail-row'
  if (options?.categoryId) {
    row.setAttribute('data-category-id', options.categoryId)
  }
  if (options?.metricKey) {
    row.setAttribute('data-metric-key', options.metricKey)
  }

  const nameEl = doc.createElement('span')
  nameEl.className = 'sc-ctx-detail-name'
  nameEl.textContent = label

  const valEl = doc.createElement('span')
  valEl.className = 'sc-ctx-detail-val'
  valEl.textContent = value

  row.appendChild(nameEl)
  row.appendChild(valEl)
  parent.appendChild(row)
}

function populateBreakdown(
  doc: Document,
  breakdownEl: HTMLElement,
  usage: ContextWindowUsage
): void {
  clearElement(breakdownEl)

  if (usage.categories.length > 0) {
    for (const cat of usage.categories) {
      const valueText =
        cat.percent !== null && Number.isFinite(cat.percent)
          ? `${formatPercentDetail(cat.percent)}%`
          : formatCompactTokens(cat.tokens)
      appendDetailRow(doc, breakdownEl, cat.name, valueText, { categoryId: cat.id })
    }

    if (usage.deferredCategories.length > 0) {
      const divider = doc.createElement('hr')
      divider.className = 'sc-ctx-divider'
      breakdownEl.appendChild(divider)

      const caption = doc.createElement('div')
      caption.className = 'sc-ctx-deferred-caption'
      caption.textContent = 'Loaded on demand'
      breakdownEl.appendChild(caption)

      for (const cat of usage.deferredCategories) {
        appendDetailRow(doc, breakdownEl, cat.name, formatCompactTokens(cat.tokens), {
          deferred: true,
          categoryId: cat.id
        })
      }
    }
    return
  }

  if (hasNonZeroSplitTokens(usage)) {
    if (usage.inputTokens !== null && usage.inputTokens > 0) {
      appendDetailRow(doc, breakdownEl, 'Input', formatCompactTokens(usage.inputTokens), {
        metricKey: 'input'
      })
    }
    if (usage.cacheReadTokens !== null && usage.cacheReadTokens > 0) {
      appendDetailRow(doc, breakdownEl, 'Cache read', formatCompactTokens(usage.cacheReadTokens), {
        metricKey: 'cache-read'
      })
    }
    if (usage.cacheCreationTokens !== null && usage.cacheCreationTokens > 0) {
      appendDetailRow(
        doc,
        breakdownEl,
        'Cache write',
        formatCompactTokens(usage.cacheCreationTokens),
        { metricKey: 'cache-write' }
      )
    }
    if (usage.outputTokens !== null && usage.outputTokens > 0) {
      appendDetailRow(doc, breakdownEl, 'Output', formatCompactTokens(usage.outputTokens), {
        metricKey: 'output'
      })
    }
  } else if (usage.usedTokens !== null && Number.isFinite(usage.usedTokens)) {
    appendDetailRow(doc, breakdownEl, 'Used', formatCompactTokens(usage.usedTokens), {
      metricKey: 'used'
    })
  }
  if (usage.freeSpaceTokens !== null) {
    const freeLabel =
      usage.freeSpacePercent !== null && Number.isFinite(usage.freeSpacePercent)
        ? `${formatCompactTokens(usage.freeSpaceTokens)} (${formatPercentDetail(usage.freeSpacePercent)}%)`
        : formatCompactTokens(usage.freeSpaceTokens)
    appendDetailRow(doc, breakdownEl, 'Free space', freeLabel, {
      metricKey: 'free-space'
    })
  }
  if (usage.durationMs !== null && Number.isFinite(usage.durationMs)) {
    appendDetailRow(doc, breakdownEl, 'Last turn', formatDuration(usage.durationMs), {
      metricKey: 'duration'
    })
  }
}

function renderChevron(doc: Document, chevronEl: HTMLElement, expanded: boolean): void {
  clearElement(chevronEl)
  chevronEl.setAttribute('data-expanded', expanded ? 'true' : 'false')
  chevronEl.appendChild(
    createUiIcon(doc, expanded ? 'chevron-down' : 'chevron-right', 12) as unknown as HTMLElement
  )
}

function renderCompactButton(
  doc: Document,
  copied: boolean,
  onCopy: () => void
): HTMLElement {
  const btn = doc.createElement('button')
  btn.className = 'sc-ctrl-btn sc-ctx-compact-btn'
  btn.setAttribute('type', 'button')
  btn.setAttribute('data-action', 'copy-compact')
  btn.setAttribute('title', 'Copy /compact command')
  btn.setAttribute('aria-label', 'Copy /compact command')
  if (copied) {
    btn.setAttribute('data-copied', 'true')
  }
  btn.appendChild(createUiIcon(doc, copied ? 'check' : 'copy', 11) as unknown as HTMLElement)
  const label = doc.createElement('span')
  label.textContent = copied ? 'Copied' : '/compact'
  btn.appendChild(label)
  btn.addEventListener('click', onCopy)
  return btn
}

function updateCompactButton(doc: Document, btn: HTMLElement, copied: boolean): void {
  if (copied) {
    btn.setAttribute('data-copied', 'true')
  } else if (typeof btn.removeAttribute === 'function') {
    btn.removeAttribute('data-copied')
  }
  clearElement(btn)
  btn.appendChild(createUiIcon(doc, copied ? 'check' : 'copy', 11) as unknown as HTMLElement)
  const label = doc.createElement('span')
  label.textContent = copied ? 'Copied' : '/compact'
  btn.appendChild(label)
}

export function createContextView(documentRef?: Document): BlockView<ContextBlockData> {
  const state: ContextViewState = {
    scopeKey: null,
    expanded: false,
    copied: false,
    copiedTimer: null,
    activeData: null,
    activeHelpers: null
  }
  let mounted: MountedContextDom | null = null

  const clearCopiedTimer = (): void => {
    if (state.copiedTimer !== null) {
      clearTimeout(state.copiedTimer)
      state.copiedTimer = null
    }
  }

  const syncDomFromState = (doc: Document): void => {
    const dom = mounted
    const data = state.activeData
    const usage = data?.usage
    if (!dom || !data || !usage) {
      return
    }

    const percent = computeUsagePercent(usage)
    dom.headBtn.setAttribute('aria-expanded', state.expanded ? 'true' : 'false')
    dom.modelEl.textContent = formatModelBadge(usage, data.agent)
    dom.modelEl.setAttribute('title', dom.modelEl.textContent)
    dom.usageTextEl.textContent = formatHeaderUsageText(usage, percent)
    renderChevron(doc, dom.chevronEl, state.expanded)

    const meterOptions = buildMeterOptions(doc, usage, state.expanded, handleToggle)
    const updated = updateMeterBar(dom.meterRow, meterOptions)
    if (!updated) {
      clearElement(dom.barWrap)
      const nextRow = renderMeterBar(meterOptions)
      dom.meterRow = nextRow
      dom.barWrap.appendChild(nextRow)
    }

    dom.summaryTextEl.textContent = formatSummaryText(usage)

    const showCompact = shouldShowCompactButton(usage)
    if (showCompact && !dom.compactBtn) {
      dom.compactBtn = renderCompactButton(doc, state.copied, handleCopyCompact)
      dom.summaryRow.appendChild(dom.compactBtn)
    } else if (showCompact && dom.compactBtn) {
      updateCompactButton(doc, dom.compactBtn, state.copied)
    } else if (!showCompact && dom.compactBtn) {
      if (typeof dom.summaryRow.removeChild === 'function') {
        dom.summaryRow.removeChild(dom.compactBtn)
      }
      dom.compactBtn = null
    }

    if (state.expanded) {
      if (!dom.breakdownEl) {
        dom.breakdownEl = doc.createElement('div')
        dom.breakdownEl.className = 'sc-ctx-breakdown'
        dom.breakdownEl.setAttribute('data-ctx-part', 'breakdown')
        dom.root.appendChild(dom.breakdownEl)
      }
      populateBreakdown(doc, dom.breakdownEl, usage)
    } else if (dom.breakdownEl) {
      if (typeof dom.root.removeChild === 'function') {
        dom.root.removeChild(dom.breakdownEl)
      }
      dom.breakdownEl = null
    }
  }

  const handleToggle = (): void => {
    const doc = documentRef ?? globalThis.document
    state.expanded = !state.expanded
    syncDomFromState(doc)
  }

  const handleCopyCompact = (): void => {
    const helpers = state.activeHelpers
    const doc = documentRef ?? globalThis.document
    const triggerScope = state.scopeKey
    const copyFn = helpers?.copyText
    if (typeof copyFn !== 'function') {
      return
    }
    void Promise.resolve(copyFn('/compact')).then((ok) => {
      if (!ok || state.scopeKey !== triggerScope) {
        return
      }
      state.copied = true
      clearCopiedTimer()
      if (mounted?.compactBtn) {
        updateCompactButton(doc, mounted.compactBtn, true)
      }
      state.copiedTimer = setTimeout(() => {
        state.copiedTimer = null
        if (state.scopeKey !== triggerScope) {
          return
        }
        state.copied = false
        if (mounted?.compactBtn) {
          updateCompactButton(doc, mounted.compactBtn, false)
        }
      }, COPIED_RESET_MS)
    })
  }

  return {
    id: 'context',
    title: 'Context',

    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<ContextBlockData>,
      helpers: BlockViewHelpers
    ): void {
      const doc = documentRef ?? globalThis.document

      // Preserve any PanelShell degraded banners by removing only our own root wrapper.
      const staleNodes: HTMLElement[] = []
      for (let i = 0; i < container.children.length; i += 1) {
        const child = container.children[i] as HTMLElement | undefined
        if (child && child.getAttribute('data-context-root') === 'true') {
          staleNodes.push(child)
        }
      }
      for (const node of staleNodes) {
        if (typeof container.removeChild === 'function') {
          container.removeChild(node)
        }
      }

      if (state.scopeKey !== snapshot.scopeKey) {
        clearCopiedTimer()
        state.scopeKey = snapshot.scopeKey
        state.expanded = false
        state.copied = false
      }

      const data = snapshot.data
      state.activeData = data
      state.activeHelpers = helpers

      const root = doc.createElement('div')
      root.className = 'sc-ctx-root'
      root.setAttribute('data-context-root', 'true')
      container.appendChild(root)

      const usage = data?.usage ?? null
      if (!data || !usage) {
        mounted = null
        const empty = doc.createElement('div')
        empty.className = 'sc-ctx-empty sc-muted'
        empty.textContent = data?.degradedNote ?? 'No context usage yet'
        root.appendChild(empty)
        return
      }

      const headBtn = doc.createElement('button')
      headBtn.className = 'sc-ctx-head'
      headBtn.setAttribute('type', 'button')
      headBtn.setAttribute('data-ctx-part', 'head')
      headBtn.setAttribute('data-action', 'toggle-ctx-breakdown')
      headBtn.setAttribute('aria-expanded', state.expanded ? 'true' : 'false')
      headBtn.addEventListener('click', handleToggle)

      const modelEl = doc.createElement('span')
      modelEl.className = 'sc-ctx-model'
      modelEl.textContent = formatModelBadge(usage, data.agent)
      modelEl.setAttribute('title', modelEl.textContent)
      headBtn.appendChild(modelEl)

      const headRight = doc.createElement('span')
      headRight.className = 'sc-ctx-head-right'

      const percent = computeUsagePercent(usage)
      const usageTextEl = doc.createElement('span')
      usageTextEl.className = 'sc-ctx-usage-text'
      usageTextEl.textContent = formatHeaderUsageText(usage, percent)
      headRight.appendChild(usageTextEl)

      const chevronEl = doc.createElement('span')
      chevronEl.className = 'sc-ctx-chevron'
      chevronEl.setAttribute('aria-hidden', 'true')
      renderChevron(doc, chevronEl, state.expanded)
      headRight.appendChild(chevronEl)

      headBtn.appendChild(headRight)
      root.appendChild(headBtn)

      const barWrap = doc.createElement('div')
      barWrap.className = 'sc-ctx-bar'
      barWrap.setAttribute('data-ctx-part', 'bar')
      const meterRow = renderMeterBar(buildMeterOptions(doc, usage, state.expanded, handleToggle))
      barWrap.appendChild(meterRow)
      root.appendChild(barWrap)

      const summaryRow = doc.createElement('div')
      summaryRow.className = 'sc-ctx-summary'
      summaryRow.setAttribute('data-ctx-part', 'summary')

      const summaryTextEl = doc.createElement('span')
      summaryTextEl.className = 'sc-ctx-summary-text'
      summaryTextEl.textContent = formatSummaryText(usage)
      summaryRow.appendChild(summaryTextEl)

      let compactBtn: HTMLElement | null = null
      if (shouldShowCompactButton(usage)) {
        compactBtn = renderCompactButton(doc, state.copied, handleCopyCompact)
        summaryRow.appendChild(compactBtn)
      }
      root.appendChild(summaryRow)

      let breakdownEl: HTMLElement | null = null
      if (state.expanded) {
        breakdownEl = doc.createElement('div')
        breakdownEl.className = 'sc-ctx-breakdown'
        breakdownEl.setAttribute('data-ctx-part', 'breakdown')
        populateBreakdown(doc, breakdownEl, usage)
        root.appendChild(breakdownEl)
      }

      mounted = {
        root,
        headBtn,
        modelEl,
        usageTextEl,
        chevronEl,
        barWrap,
        meterRow,
        summaryRow,
        summaryTextEl,
        compactBtn,
        breakdownEl
      }
    },

    patch(
      container: HTMLElement,
      snapshot: BlockSnapshot<ContextBlockData>,
      helpers: BlockViewHelpers
    ): boolean {
      const data = snapshot.data
      const usage = data?.usage ?? null
      if (!data || !usage || !mounted) {
        return false
      }
      if (state.scopeKey !== snapshot.scopeKey) {
        return false
      }
      const existingRoot = findChildByAttr(container, 'data-context-root', 'true')
      if (!existingRoot || existingRoot !== mounted.root) {
        return false
      }

      const doc = documentRef ?? globalThis.document
      state.activeData = data
      state.activeHelpers = helpers

      const percent = computeUsagePercent(usage)
      mounted.headBtn.setAttribute('aria-expanded', state.expanded ? 'true' : 'false')
      const nextModel = formatModelBadge(usage, data.agent)
      mounted.modelEl.textContent = nextModel
      mounted.modelEl.setAttribute('title', nextModel)
      mounted.usageTextEl.textContent = formatHeaderUsageText(usage, percent)

      const meterOptions = buildMeterOptions(doc, usage, state.expanded, handleToggle)
      const meterPatched = updateMeterBar(mounted.meterRow, meterOptions)
      if (!meterPatched) {
        return false
      }

      mounted.summaryTextEl.textContent = formatSummaryText(usage)

      const showCompact = shouldShowCompactButton(usage)
      if (showCompact && !mounted.compactBtn) {
        mounted.compactBtn = renderCompactButton(doc, state.copied, handleCopyCompact)
        mounted.summaryRow.appendChild(mounted.compactBtn)
      } else if (showCompact && mounted.compactBtn) {
        updateCompactButton(doc, mounted.compactBtn, state.copied)
      } else if (!showCompact && mounted.compactBtn) {
        if (typeof mounted.summaryRow.removeChild === 'function') {
          mounted.summaryRow.removeChild(mounted.compactBtn)
        }
        mounted.compactBtn = null
      }

      if (state.expanded) {
        if (!mounted.breakdownEl) {
          mounted.breakdownEl = doc.createElement('div')
          mounted.breakdownEl.className = 'sc-ctx-breakdown'
          mounted.breakdownEl.setAttribute('data-ctx-part', 'breakdown')
          mounted.root.appendChild(mounted.breakdownEl)
        }
        populateBreakdown(doc, mounted.breakdownEl, usage)
      } else if (mounted.breakdownEl) {
        if (typeof mounted.root.removeChild === 'function') {
          mounted.root.removeChild(mounted.breakdownEl)
        }
        mounted.breakdownEl = null
      }

      return true
    }
  }
}
