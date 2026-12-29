/**
 * Block 6 (Host) native-DOM view reusing the shared MeterBar and Sparkline components.
 * Uses strictly textContent, supports per-row and expand-all trend
 * charts, and provides zero-flicker in-place `patch()` updates.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import { createUiIcon } from '../../panel/components/icons.ts'
import {
  renderMeterBar,
  renderSparkline,
  updateMeterBar,
  updateSparkline,
  type MeterBarOptions,
  type MeterTone
} from '../../panel/components/meter-bar.ts'
import type { HostTrendHistory, MachineBlockData, MachineMetricBar } from './types.ts'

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

const REMOTE_UNAVAILABLE_SUFFIX = 'Remote host vitals unavailable'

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
  btn.setAttribute('title', buildHostTooltip(data))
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

function getSparklineSeries(
  history: HostTrendHistory | null,
  kind: MetricKind
): readonly (number | null)[] {
  return history ? history[kind] : []
}

function getSparklineCaption(
  history: HostTrendHistory | null,
  kind: MetricKind
): string | undefined {
  if (!history) {
    return undefined
  }
  const hasValid = history[kind].some((v) => typeof v === 'number' && Number.isFinite(v))
  return hasValid ? `~${history.windowMinutes}m` : undefined
}

interface MetricDomNode {
  readonly group: HTMLElement
  readonly bar: HTMLElement
  sparkline: HTMLElement | null
}

interface MachineActiveRefs {
  doc: Document
  root: HTMLElement
  data: MachineBlockData | null
  helpers: BlockViewHelpers
  remoteEl: HTMLElement | null
  identityBtn: HTMLElement | null
  trendsAllBtn: HTMLElement | null
  metricNodes: Map<MetricKind, MetricDomNode>
}

export function createMachineView(options: MachineViewOptions = {}): BlockView<MachineBlockData> {
  const expandedMetrics = new Set<MetricKind>()
  let activeRefs: MachineActiveRefs | null = null

  const syncTrendsAllButton = (refs: MachineActiveRefs): void => {
    if (!refs.trendsAllBtn) {
      return
    }
    const allExpanded = expandedMetrics.size === METRIC_SPECS.length
    refs.trendsAllBtn.setAttribute('aria-expanded', allExpanded ? 'true' : 'false')
  }

  const syncMetricSparkline = (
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
      if (node.sparkline) {
        node.group.removeChild(node.sparkline)
        node.sparkline = null
      }
      return
    }

    const metric = data[kind]
    const tone: MeterTone = metric.available ? getMachineMetricTone(kind, metric.percent) : 'normal'
    const series = getSparklineSeries(data.history, kind)
    const caption = getSparklineCaption(data.history, kind)

    if (node.sparkline) {
      const updated = updateSparkline(node.sparkline, series, tone, caption)
      if (!updated) {
        const nextSpark = renderSparkline(refs.doc, series, tone, caption)
        node.group.removeChild(node.sparkline)
        node.group.appendChild(nextSpark)
        node.sparkline = nextSpark
      }
      return
    }

    const spark = renderSparkline(refs.doc, series, tone, caption)
    node.group.appendChild(spark)
    node.sparkline = spark
  }

  const toggleMetric = (kind: MetricKind): void => {
    if (!activeRefs || !activeRefs.data || activeRefs.data.state !== 'local') {
      return
    }
    if (expandedMetrics.has(kind)) {
      expandedMetrics.delete(kind)
    } else {
      expandedMetrics.add(kind)
    }
    syncMetricSparkline(activeRefs, kind, activeRefs.data)
    syncTrendsAllButton(activeRefs)
  }

  const toggleAllTrends = (): void => {
    if (!activeRefs || !activeRefs.data || activeRefs.data.state !== 'local') {
      return
    }
    const allExpanded = expandedMetrics.size === METRIC_SPECS.length
    if (allExpanded) {
      expandedMetrics.clear()
    } else {
      for (const spec of METRIC_SPECS) {
        expandedMetrics.add(spec.kind)
      }
    }
    for (const spec of METRIC_SPECS) {
      syncMetricSparkline(activeRefs, spec.kind, activeRefs.data)
    }
    syncTrendsAllButton(activeRefs)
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
      removeExistingMachineRoot(container)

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
        trendsAllBtn: null,
        metricNodes: new Map()
      }
      activeRefs = refs

      const data = snapshot.data
      if (!data) {
        const empty = doc.createElement('div')
        empty.className = 'sc-placeholder-meta sc-machine-empty'
        empty.textContent = 'Waiting for host vitals…'
        root.appendChild(empty)
        container.appendChild(root)
        return
      }

      if (data.state === 'remote-unavailable') {
        const remote = doc.createElement('div')
        remote.className = 'sc-placeholder-meta sc-machine-remote'
        remote.textContent = `${data.hostLabel} · ${REMOTE_UNAVAILABLE_SUFFIX}`
        root.appendChild(remote)
        refs.remoteEl = remote
        container.appendChild(root)
        return
      }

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
        if (typeof copyText === 'function') {
          void copyText(buildHostCopyText(live.data)).catch(() => {})
        }
      })
      header.appendChild(identityBtn)
      refs.identityBtn = identityBtn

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
      trendsAllBtn.appendChild(createUiIcon(doc, 'trending-up', 12) as unknown as HTMLElement)
      trendsAllBtn.addEventListener('click', toggleAllTrends)
      header.appendChild(trendsAllBtn)
      refs.trendsAllBtn = trendsAllBtn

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

        const node: MetricDomNode = { group, bar, sparkline: null }
        refs.metricNodes.set(spec.kind, node)
        syncMetricSparkline(refs, spec.kind, data)
        root.appendChild(group)
      }

      container.appendChild(root)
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
      populateHostIdentityButton(activeRefs.doc, activeRefs.identityBtn, data)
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
        syncMetricSparkline(activeRefs, spec.kind, data)
      }
      return true
    }
  }
}
