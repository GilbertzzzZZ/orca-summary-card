/**
 * Block 6 (Host) native-DOM view reusing the shared MeterBar and TrendChart components.
 * Uses strictly textContent, supports per-row and expand-all 68px interactive trend
 * charts with 10 time ranges, and provides zero-flicker in-place `patch()` updates.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import type { HostHistoryIpcResponse } from '../../core/ipc.ts'
import { createUiIcon } from '../../panel/components/icons.ts'
import {
  renderMeterBar,
  updateMeterBar,
  type MeterBarOptions,
  type MeterTone
} from '../../panel/components/meter-bar.ts'
import { renderTrendChart, updateTrendChart } from '../../panel/components/trend-chart.ts'
import {
  HOST_TREND_RANGES,
  HOST_TREND_RANGE_SPECS,
  type HostHistoryQueryResult,
  type HostTrendRange,
  type MachineBlockData,
  type MachineMetricBar
} from './types.ts'

export const HOST_TREND_RANGE_STORAGE_KEY = 'host.trendRange'

export interface MachineViewOptions {
  readonly documentRef?: Document
}

type MetricKind = 'cpu' | 'gpu' | 'memory' | 'disk'

const METRIC_SPECS: ReadonlyArray<{
  readonly kind: MetricKind
  readonly label: string
  readonly useRatio: boolean
}> = [
  { kind: 'cpu', label: 'CPU', useRatio: false },
  { kind: 'gpu', label: 'GPU', useRatio: false },
  { kind: 'memory', label: 'Memory', useRatio: true },
  { kind: 'disk', label: 'Disk', useRatio: true }
]

const DEFAULT_TREND_RANGE: HostTrendRange = '1h'
const COPIED_FEEDBACK_MS = 1_500
const REMOTE_UNAVAILABLE_SUFFIX = 'Remote host vitals unavailable'

function isHostTrendRange(value: unknown): value is HostTrendRange {
  return typeof value === 'string' && (HOST_TREND_RANGES as readonly string[]).includes(value)
}

export function getMachineMetricTone(
  kind: MetricKind,
  percent: number | null
): MeterTone {
  if (percent === null || !Number.isFinite(percent)) {
    return 'normal'
  }
  if (kind === 'cpu') {
    if (percent >= 90) {
      return 'danger'
    }
    if (percent >= 80) {
      return 'warning'
    }
    return 'normal'
  }
  if (kind === 'gpu' || kind === 'memory') {
    if (percent >= 92) {
      return 'danger'
    }
    if (percent >= 85) {
      return 'warning'
    }
    return 'normal'
  }
  if (percent >= 95) {
    return 'danger'
  }
  if (percent >= 90) {
    return 'warning'
  }
  return 'normal'
}

function formatTimestampUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
}

function buildTooltip(data: MachineBlockData): string {
  const parts: string[] = []
  if (data.chip?.detail) {
    parts.push(data.chip.detail)
  }
  if (data.loadAvg) {
    parts.push(
      `Load: ${data.loadAvg[0].toFixed(2)} / ${data.loadAvg[1].toFixed(2)} / ${data.loadAvg[2].toFixed(2)}`
    )
  }
  parts.push(`Sampled: ${formatTimestampUtc(data.sampledAt)}`)
  return parts.join(' · ')
}

function buildHostCopyText(data: MachineBlockData): string {
  return data.chip?.summary ? `${data.hostLabel} · ${data.chip.summary}` : data.hostLabel
}

function buildHostTooltip(data: MachineBlockData): string {
  return data.chip?.detail ?? data.hostLabel
}

function findMachineRoot(container: HTMLElement): HTMLElement | null {
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i] as HTMLElement | undefined
    if (child && child.getAttribute('data-machine-root') === 'true') {
      return child
    }
  }
  return null
}

function removeExistingMachineRoot(container: HTMLElement): void {
  const toRemove: HTMLElement[] = []
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i] as HTMLElement | undefined
    if (child && child.getAttribute('data-machine-root') === 'true') {
      toRemove.push(child)
    }
  }
  for (const node of toRemove) {
    container.removeChild(node)
  }
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function populateHostIdentityButton(
  doc: Document,
  btn: HTMLElement,
  data: MachineBlockData
): void {
  if (btn.getAttribute('data-copied') !== 'true') {
    btn.setAttribute('title', buildHostTooltip(data))
  }
  clearElement(btn)

  const nameEl = doc.createElement('span')
  nameEl.className = 'sc-host-name'
  nameEl.textContent = data.hostLabel
  btn.appendChild(nameEl)

  if (data.chip?.summary) {
    const sepEl = doc.createElement('span')
    sepEl.className = 'sc-host-sep'
    sepEl.setAttribute('aria-hidden', 'true')
    sepEl.textContent = ' · '
    btn.appendChild(sepEl)

    const chipEl = doc.createElement('span')
    chipEl.className = 'sc-host-chip'
    chipEl.textContent = data.chip.summary
    btn.appendChild(chipEl)
  }
}

function buildMetricBarOptions(
  doc: Document,
  spec: { readonly kind: MetricKind; readonly label: string; readonly useRatio: boolean },
  metric: MachineMetricBar,
  tooltip: string,
  expanded: boolean,
  onClick: () => void
): MeterBarOptions {
  if (!metric.available || metric.percent === null) {
    return {
      label: spec.label,
      percent: 0,
      valueText: metric.valueText || 'N/A',
      tone: 'normal',
      tooltip,
      clickable: true,
      expanded,
      onClick,
      dataKey: spec.kind,
      documentRef: doc
    }
  }

  const structuredValue =
    spec.useRatio && metric.usedText && metric.totalText
      ? {
          kind: 'ratio' as const,
          usedText: metric.usedText,
          totalText: metric.totalText,
          unitText: metric.unit ?? 'GB'
        }
      : undefined

  return {
    label: spec.label,
    percent: metric.percent,
    valueText: metric.valueText,
    structuredValue,
    tone: getMachineMetricTone(spec.kind, metric.percent),
    tooltip,
    clickable: true,
    expanded,
    onClick,
    dataKey: spec.kind,
    documentRef: doc
  }
}

function setElementHidden(el: HTMLElement, hidden: boolean): void {
  ;(el as unknown as { hidden?: boolean }).hidden = hidden
  if (hidden) {
    el.setAttribute('hidden', '')
    el.style.display = 'none'
  } else {
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute('hidden')
    }
    el.style.display = ''
  }
}

interface MetricDomNode {
  readonly group: HTMLElement
  readonly bar: HTMLElement
  chart: HTMLElement | null
}

interface MachineActiveRefs {
  doc: Document
  root: HTMLElement
  data: MachineBlockData | null
  helpers: BlockViewHelpers
  remoteEl: HTMLElement | null
  identityBtn: HTMLElement | null
  rangeSelect: HTMLElement | null
  trendsAllBtn: HTMLElement | null
  metricNodes: Map<MetricKind, MetricDomNode>
}

export function createMachineView(options: MachineViewOptions = {}): BlockView<MachineBlockData> {
  const expandedMetrics = new Set<MetricKind>()
  let activeRefs: MachineActiveRefs | null = null
  let selectedRange: HostTrendRange = DEFAULT_TREND_RANGE
  let userChangedRange = false
  let storageLoaded = false
  let storageLoadPromise: Promise<void> | null = null
  let historyReqSeq = 0
  let cachedHistory: HostHistoryQueryResult | null = null
  let lastHistorySampledAt: number | null = null
  let lastSeenVolumeKey: string | null = null
  let historyLoading = false
  let copySeq = 0
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null

  const clearCopyFeedback = (): void => {
    copySeq += 1
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer)
      copyResetTimer = null
    }
  }

  const resetHistoryState = (): void => {
    historyReqSeq += 1
    cachedHistory = null
    lastHistorySampledAt = null
    historyLoading = false
  }

  const syncTrendsAllButton = (refs: MachineActiveRefs): void => {
    if (!refs.trendsAllBtn) {
      return
    }
    const allExpanded = expandedMetrics.size === METRIC_SPECS.length
    refs.trendsAllBtn.setAttribute('aria-expanded', allExpanded ? 'true' : 'false')
  }

  const syncRangeSelect = (refs: MachineActiveRefs): void => {
    if (!refs.rangeSelect) {
      return
    }
    setElementHidden(refs.rangeSelect, expandedMetrics.size === 0)
    ;(refs.rangeSelect as unknown as { value?: string }).value = selectedRange
    refs.rangeSelect.setAttribute('data-range', selectedRange)
  }

  const getVisibleHistory = (): HostHistoryQueryResult | null => {
    return cachedHistory && cachedHistory.range === selectedRange ? cachedHistory : null
  }

  const syncMetricChart = (
    refs: MachineActiveRefs,
    kind: MetricKind,
    data: MachineBlockData
  ): void => {
    const node = refs.metricNodes.get(kind)
    if (!node) {
      return
    }
    const isExpanded = expandedMetrics.has(kind)
    node.bar.setAttribute('aria-expanded', isExpanded ? 'true' : 'false')

    if (!isExpanded) {
      if (node.chart) {
        node.group.removeChild(node.chart)
        node.chart = null
      }
      return
    }

    const metric = data[kind]
    const tone: MeterTone = metric.available ? getMachineMetricTone(kind, metric.percent) : 'normal'
    const history = getVisibleHistory()
    const chartOptions = {
      metric: kind,
      tone,
      history,
      loading: historyLoading && !history,
      documentRef: refs.doc
    }

    if (node.chart) {
      const updated = updateTrendChart(node.chart, chartOptions)
      if (!updated) {
        const nextChart = renderTrendChart(refs.doc, chartOptions)
        node.group.removeChild(node.chart)
        node.group.appendChild(nextChart)
        node.chart = nextChart
      }
      return
    }

    const chart = renderTrendChart(refs.doc, chartOptions)
    node.group.appendChild(chart)
    node.chart = chart
  }

  const refreshAllExpandedCharts = (refs: MachineActiveRefs): void => {
    if (!refs.data || refs.data.state !== 'local') {
      return
    }
    for (const spec of METRIC_SPECS) {
      if (expandedMetrics.has(spec.kind)) {
        syncMetricChart(refs, spec.kind, refs.data)
      }
    }
  }

  const ensureStorageHydration = (helpers: BlockViewHelpers): void => {
    if (storageLoaded || storageLoadPromise) {
      return
    }
    storageLoadPromise = Promise.resolve(helpers.getStorage<unknown>(HOST_TREND_RANGE_STORAGE_KEY))
      .then((saved) => {
        storageLoaded = true
        if (!userChangedRange && isHostTrendRange(saved)) {
          selectedRange = saved
          if (activeRefs) {
            syncRangeSelect(activeRefs)
          }
        }
      })
      .catch(() => {
        storageLoaded = true
      })
  }

  const fetchHistory = async (
    refs: MachineActiveRefs,
    params: { readonly waitForStorage: boolean; readonly force: boolean }
  ): Promise<void> => {
    if (expandedMetrics.size === 0 || !refs.data || refs.data.state !== 'local') {
      resetHistoryState()
      return
    }

    if (params.waitForStorage && storageLoadPromise && !storageLoaded) {
      const preWaitSeq = ++historyReqSeq
      historyLoading = true
      refreshAllExpandedCharts(refs)
      await storageLoadPromise
      if (
        preWaitSeq !== historyReqSeq ||
        !activeRefs ||
        !activeRefs.data ||
        activeRefs.data.state !== 'local' ||
        expandedMetrics.size === 0
      ) {
        return
      }
      refs = activeRefs
    }

    const liveData = refs.data
    if (!liveData || liveData.state !== 'local' || expandedMetrics.size === 0) {
      return
    }

    const getHostHistory = refs.helpers.getHostHistory
    if (typeof getHostHistory !== 'function') {
      historyLoading = false
      refreshAllExpandedCharts(refs)
      return
    }

    const reqRange = selectedRange
    const reqSampledAt = liveData.sampledAt
    const reqVolume = liveData.diskVolumeKey ?? null

    if (
      !params.force &&
      lastHistorySampledAt === reqSampledAt &&
      cachedHistory &&
      cachedHistory.range === reqRange
    ) {
      return
    }

    const reqSeq = ++historyReqSeq
    const hadMatchingCache = cachedHistory !== null && cachedHistory.range === reqRange
    historyLoading = true
    if (!hadMatchingCache) {
      refreshAllExpandedCharts(refs)
    }

    let res: HostHistoryIpcResponse | null = null
    try {
      res = await getHostHistory(reqRange)
    } catch {
      res = null
    }

    if (reqSeq !== historyReqSeq) {
      return
    }

    const live = activeRefs
    if (!live || !live.data || live.data.state !== 'local' || expandedMetrics.size === 0) {
      historyLoading = false
      return
    }
    if (selectedRange !== reqRange) {
      return
    }

    if (res && res.ok && res.history) {
      const resVolume = res.diskVolumeKey ?? null
      const liveVolume = live.data.diskVolumeKey ?? null
      const reqVolumeMatches = reqVolume === null || resVolume === null || resVolume === reqVolume
      const liveVolumeMatches =
        liveVolume === null || resVolume === null || resVolume === liveVolume
      if (!reqVolumeMatches || !liveVolumeMatches) {
        historyLoading = false
        refreshAllExpandedCharts(live)
        return
      }
      cachedHistory = res.history
      lastHistorySampledAt = reqSampledAt
    } else if (!hadMatchingCache) {
      cachedHistory = null
    }

    historyLoading = false
    refreshAllExpandedCharts(live)
  }

  const handleVolumeTransition = (data: MachineBlockData): void => {
    const nextVolume = data.diskVolumeKey ?? null
    if (lastSeenVolumeKey !== null && nextVolume !== null && nextVolume !== lastSeenVolumeKey) {
      resetHistoryState()
    }
    if (nextVolume !== null) {
      lastSeenVolumeKey = nextVolume
    }
  }

  const maybeRefreshExpandedHistory = (refs: MachineActiveRefs, data: MachineBlockData): void => {
    if (expandedMetrics.size === 0 || data.state !== 'local') {
      return
    }
    if (
      data.sampledAt !== lastHistorySampledAt ||
      !cachedHistory ||
      cachedHistory.range !== selectedRange
    ) {
      void fetchHistory(refs, { waitForStorage: !storageLoaded, force: true })
    }
  }

  const toggleMetric = (kind: MetricKind): void => {
    if (!activeRefs || !activeRefs.data || activeRefs.data.state !== 'local') {
      return
    }
    const wasCollapsed = expandedMetrics.size === 0
    if (expandedMetrics.has(kind)) {
      expandedMetrics.delete(kind)
    } else {
      expandedMetrics.add(kind)
    }
    const nowCollapsed = expandedMetrics.size === 0
    if (nowCollapsed) {
      resetHistoryState()
    }
    syncRangeSelect(activeRefs)
    syncMetricChart(activeRefs, kind, activeRefs.data)
    syncTrendsAllButton(activeRefs)
    if (wasCollapsed && !nowCollapsed) {
      void fetchHistory(activeRefs, { waitForStorage: !storageLoaded, force: true })
    }
  }

  const toggleAllTrends = (): void => {
    if (!activeRefs || !activeRefs.data || activeRefs.data.state !== 'local') {
      return
    }
    const wasCollapsed = expandedMetrics.size === 0
    const allExpanded = expandedMetrics.size === METRIC_SPECS.length
    if (allExpanded) {
      expandedMetrics.clear()
      resetHistoryState()
    } else {
      for (const spec of METRIC_SPECS) {
        expandedMetrics.add(spec.kind)
      }
    }
    const nowCollapsed = expandedMetrics.size === 0
    syncRangeSelect(activeRefs)
    for (const spec of METRIC_SPECS) {
      syncMetricChart(activeRefs, spec.kind, activeRefs.data)
    }
    syncTrendsAllButton(activeRefs)
    if (wasCollapsed && !nowCollapsed) {
      void fetchHistory(activeRefs, { waitForStorage: !storageLoaded, force: true })
    }
  }

  return {
    id: 'machine',
    title: 'Host',

    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<MachineBlockData>,
      helpers: BlockViewHelpers
    ): void {
      const doc = options.documentRef ?? globalThis.document
      clearCopyFeedback()
      removeExistingMachineRoot(container)
      ensureStorageHydration(helpers)

      const root = doc.createElement('div')
      root.className = 'sc-machine sc-host'
      root.setAttribute('data-machine-root', 'true')

      const refs: MachineActiveRefs = {
        doc,
        root,
        data: snapshot.data,
        helpers,
        remoteEl: null,
        identityBtn: null,
        rangeSelect: null,
        trendsAllBtn: null,
        metricNodes: new Map()
      }
      activeRefs = refs

      const data = snapshot.data
      if (!data) {
        resetHistoryState()
        const empty = doc.createElement('div')
        empty.className = 'sc-placeholder-meta sc-machine-empty'
        empty.textContent = 'Waiting for host vitals…'
        root.appendChild(empty)
        container.appendChild(root)
        return
      }

      if (data.state === 'remote-unavailable') {
        resetHistoryState()
        const remote = doc.createElement('div')
        remote.className = 'sc-placeholder-meta sc-machine-remote'
        remote.textContent = `${data.hostLabel} · ${REMOTE_UNAVAILABLE_SUFFIX}`
        root.appendChild(remote)
        refs.remoteEl = remote
        container.appendChild(root)
        return
      }

      handleVolumeTransition(data)

      const header = doc.createElement('div')
      header.className = 'sc-host-header'

      const identityBtn = doc.createElement('button')
      identityBtn.className = 'sc-host-identity-btn'
      identityBtn.setAttribute('type', 'button')
      identityBtn.setAttribute('data-action', 'copy-host')
      populateHostIdentityButton(doc, identityBtn, data)
      identityBtn.addEventListener('click', () => {
        const live = activeRefs
        if (!live || !live.data || live.data.state !== 'local') {
          return
        }
        const copyText = live.helpers.copyText
        if (typeof copyText !== 'function') {
          return
        }
        const seq = ++copySeq
        void Promise.resolve(copyText(buildHostCopyText(live.data))).then(
          (ok) => {
            if (!ok || seq !== copySeq || activeRefs !== live || !live.data || live.data.state !== 'local') {
              return
            }
            identityBtn.setAttribute('data-copied', 'true')
            identityBtn.setAttribute('title', 'Copied')
            if (copyResetTimer !== null) {
              clearTimeout(copyResetTimer)
            }
            copyResetTimer = setTimeout(() => {
              copyResetTimer = null
              if (seq !== copySeq) {
                return
              }
              if (typeof identityBtn.removeAttribute === 'function') {
                identityBtn.removeAttribute('data-copied')
              } else {
                identityBtn.setAttribute('data-copied', 'false')
              }
              if (activeRefs?.data && activeRefs.data.state === 'local') {
                identityBtn.setAttribute('title', buildHostTooltip(activeRefs.data))
              }
            }, COPIED_FEEDBACK_MS)
            const timerHandle = copyResetTimer as unknown as { unref?: () => void }
            if (typeof timerHandle.unref === 'function') {
              timerHandle.unref()
            }
          },
          () => {}
        )
      })
      header.appendChild(identityBtn)
      refs.identityBtn = identityBtn

      const controls = doc.createElement('div')
      controls.className = 'sc-host-controls'

      const rangeSelect = doc.createElement('select')
      rangeSelect.className = 'sc-ctrl-select sc-host-range-select'
      rangeSelect.setAttribute('data-action', 'select-trend-range')
      rangeSelect.setAttribute('aria-label', 'Trend time range')
      for (const rangeId of HOST_TREND_RANGES) {
        const optionEl = doc.createElement('option')
        optionEl.setAttribute('value', rangeId)
        ;(optionEl as unknown as { value?: string }).value = rangeId
        optionEl.textContent = HOST_TREND_RANGE_SPECS[rangeId].label
        if (rangeId === selectedRange) {
          optionEl.setAttribute('selected', '')
        }
        rangeSelect.appendChild(optionEl)
      }
      rangeSelect.addEventListener('change', (ev?: Event) => {
        const targetVal =
          (ev?.target as { value?: unknown } | null)?.value ??
          (rangeSelect as unknown as { value?: unknown }).value
        if (!isHostTrendRange(targetVal)) {
          return
        }
        userChangedRange = true
        storageLoaded = true
        if (targetVal === selectedRange) {
          return
        }
        selectedRange = targetVal
        const live = activeRefs
        if (!live) {
          return
        }
        syncRangeSelect(live)
        void live.helpers.setStorage(HOST_TREND_RANGE_STORAGE_KEY, selectedRange).catch(() => {})
        resetHistoryState()
        if (expandedMetrics.size > 0 && live.data?.state === 'local') {
          refreshAllExpandedCharts(live)
          void fetchHistory(live, { waitForStorage: false, force: true })
        }
      })
      controls.appendChild(rangeSelect)
      refs.rangeSelect = rangeSelect
      syncRangeSelect(refs)

      const trendsAllBtn = doc.createElement('button')
      trendsAllBtn.className = 'sc-icon-btn sc-host-trends-all-btn'
      trendsAllBtn.setAttribute('type', 'button')
      trendsAllBtn.setAttribute('data-action', 'toggle-all-trends')
      trendsAllBtn.setAttribute(
        'aria-expanded',
        expandedMetrics.size === METRIC_SPECS.length ? 'true' : 'false'
      )
      trendsAllBtn.setAttribute('aria-label', 'Toggle all trend charts')
      trendsAllBtn.setAttribute('title', 'Toggle all trend charts')
      trendsAllBtn.appendChild(createUiIcon(doc, 'bar-chart', 14) as unknown as HTMLElement)
      trendsAllBtn.addEventListener('click', toggleAllTrends)
      controls.appendChild(trendsAllBtn)
      refs.trendsAllBtn = trendsAllBtn

      header.appendChild(controls)
      root.appendChild(header)

      const tooltip = buildTooltip(data)
      for (const spec of METRIC_SPECS) {
        const group = doc.createElement('div')
        group.className = 'sc-host-metric-group'
        group.setAttribute('data-metric', spec.kind)

        const isExpanded = expandedMetrics.has(spec.kind)
        const bar = renderMeterBar(
          buildMetricBarOptions(doc, spec, data[spec.kind], tooltip, isExpanded, () => {
            toggleMetric(spec.kind)
          })
        )
        group.appendChild(bar)

        const node: MetricDomNode = { group, bar, chart: null }
        refs.metricNodes.set(spec.kind, node)
        syncMetricChart(refs, spec.kind, data)
        root.appendChild(group)
      }

      container.appendChild(root)
      maybeRefreshExpandedHistory(refs, data)
    },

    patch(
      container: HTMLElement,
      snapshot: BlockSnapshot<MachineBlockData>,
      helpers: BlockViewHelpers
    ): boolean {
      const root = findMachineRoot(container)
      const data = snapshot.data
      if (!root || !activeRefs || activeRefs.root !== root || !data || !activeRefs.data) {
        return false
      }

      if (data.state === 'remote-unavailable' && activeRefs.data.state === 'remote-unavailable') {
        if (!activeRefs.remoteEl) {
          return false
        }
        resetHistoryState()
        activeRefs.remoteEl.textContent = `${data.hostLabel} · ${REMOTE_UNAVAILABLE_SUFFIX}`
        activeRefs.data = data
        activeRefs.helpers = helpers
        return true
      }

      if (data.state !== 'local' || activeRefs.data.state !== 'local') {
        return false
      }
      if (!activeRefs.identityBtn || !activeRefs.trendsAllBtn) {
        return false
      }
      if (activeRefs.metricNodes.size !== METRIC_SPECS.length) {
        return false
      }

      activeRefs.data = data
      activeRefs.helpers = helpers
      handleVolumeTransition(data)
      populateHostIdentityButton(activeRefs.doc, activeRefs.identityBtn, data)
      syncRangeSelect(activeRefs)
      syncTrendsAllButton(activeRefs)

      const tooltip = buildTooltip(data)
      for (const spec of METRIC_SPECS) {
        const node = activeRefs.metricNodes.get(spec.kind)
        if (!node) {
          return false
        }
        const ok = updateMeterBar(
          node.bar,
          buildMetricBarOptions(
            activeRefs.doc,
            spec,
            data[spec.kind],
            tooltip,
            expandedMetrics.has(spec.kind),
            () => {
              toggleMetric(spec.kind)
            }
          )
        )
        if (!ok) {
          return false
        }
        syncMetricChart(activeRefs, spec.kind, data)
      }
      maybeRefreshExpandedHistory(activeRefs, data)
      return true
    },

    onTick(snapshot: BlockSnapshot<MachineBlockData>, helpers: BlockViewHelpers): void {
      if (!activeRefs) {
        return
      }
      const data = snapshot.data
      activeRefs.helpers = helpers
      if (!data || data.state !== 'local') {
        resetHistoryState()
        activeRefs.data = data
        return
      }
      activeRefs.data = data
      handleVolumeTransition(data)
      maybeRefreshExpandedHistory(activeRefs, data)
    }
  }
}
