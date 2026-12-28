/**
 * Block 6 (Machine) native-DOM view reusing the shared MeterBar component.
 * Uses strictly textContent (never innerHTML) and preserves PanelShell banners
 * by replacing only its own [data-machine-root="true"] wrapper node.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import { renderMeterBar, type MeterTone } from '../../panel/components/meter-bar.ts'
import type { MachineBlockData, MachineMetricBar } from './types.ts'

export interface MachineViewOptions {
  readonly documentRef?: Document
}

const REMOTE_UNAVAILABLE_TEXT = 'Remote machine vitals unavailable'

export function getMachineMetricTone(
  kind: 'cpu' | 'memory' | 'disk',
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
  if (kind === 'memory') {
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
  if (data.loadAvg) {
    parts.push(
      `Load: ${data.loadAvg[0].toFixed(2)} / ${data.loadAvg[1].toFixed(2)} / ${data.loadAvg[2].toFixed(2)}`
    )
  }
  parts.push(`Sampled: ${formatTimestampUtc(data.sampledAt)}`)
  return parts.join(' · ')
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

function renderRow(
  doc: Document,
  kind: 'cpu' | 'memory' | 'disk',
  label: string,
  metric: MachineMetricBar,
  tooltip: string
): HTMLElement {
  if (!metric.available || metric.percent === null) {
    return renderMeterBar({
      label,
      percent: 0,
      valueText: metric.valueText || 'N/A',
      tone: 'normal',
      tooltip,
      documentRef: doc
    })
  }

  return renderMeterBar({
    label,
    percent: metric.percent,
    valueText: metric.valueText,
    tone: getMachineMetricTone(kind, metric.percent),
    tooltip,
    documentRef: doc
  })
}

export function createMachineView(options: MachineViewOptions = {}): BlockView<MachineBlockData> {
  return {
    id: 'machine',
    title: 'Machine',

    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<MachineBlockData>,
      _helpers: BlockViewHelpers
    ): void {
      const doc = options.documentRef ?? globalThis.document
      removeExistingMachineRoot(container)

      const root = doc.createElement('div')
      root.className = 'sc-machine'
      root.setAttribute('data-machine-root', 'true')

      const data = snapshot.data
      if (!data) {
        const empty = doc.createElement('div')
        empty.className = 'sc-placeholder-meta sc-machine-empty'
        empty.textContent = 'Waiting for machine vitals…'
        root.appendChild(empty)
        container.appendChild(root)
        return
      }

      if (data.state === 'remote-unavailable') {
        const remote = doc.createElement('div')
        remote.className = 'sc-placeholder-meta sc-machine-remote'
        remote.textContent = REMOTE_UNAVAILABLE_TEXT
        root.appendChild(remote)
        container.appendChild(root)
        return
      }

      const tooltip = buildTooltip(data)
      root.appendChild(renderRow(doc, 'cpu', 'CPU', data.cpu, tooltip))
      root.appendChild(renderRow(doc, 'memory', 'Memory', data.memory, tooltip))
      root.appendChild(renderRow(doc, 'disk', 'Disk', data.disk, tooltip))
      container.appendChild(root)
    }
  }
}
