/**
 * Data contract for Block 6 (Host — local CPU / GPU / Memory / Disk vitals).
 */

export interface MachineMetricBar {
  readonly available: boolean
  readonly percent: number | null
  readonly valueText: string
  readonly usedBytes?: number | null
  readonly totalBytes?: number | null
  readonly usedText?: string | null
  readonly totalText?: string | null
  readonly unit?: string | null
}

export interface HostChipInfo {
  readonly brand: string | null
  readonly summary: string
  readonly detail: string
  readonly cpuCores: number | null
  readonly perfCores: number | null
  readonly effCores: number | null
  readonly gpuCores: number | null
  readonly arch: string
}

export const HOST_TREND_RANGES = [
  '10m',
  '1h',
  '3h',
  '6h',
  '12h',
  '1d',
  '3d',
  '7d',
  '14d',
  '28d'
] as const

export type HostTrendRange = (typeof HOST_TREND_RANGES)[number]

export type HostTrendHoverFormat = 'HH:MM:SS' | 'HH:MM' | 'MM-DD HH:MM' | 'MM-DD HH:00'

export interface HostTrendRangeSpec {
  readonly id: HostTrendRange
  readonly label: string
  readonly windowSec: number
  readonly stepSec: number
  readonly tickIntervalSec: number
  readonly hoverFormat: HostTrendHoverFormat
}

export const HOST_TREND_RANGE_SPECS: Readonly<Record<HostTrendRange, HostTrendRangeSpec>> = {
  '10m': {
    id: '10m',
    label: '10 Minutes',
    windowSec: 600,
    stepSec: 5,
    tickIntervalSec: 300,
    hoverFormat: 'HH:MM:SS'
  },
  '1h': {
    id: '1h',
    label: '1 Hour',
    windowSec: 3_600,
    stepSec: 60,
    tickIntervalSec: 900,
    hoverFormat: 'HH:MM'
  },
  '3h': {
    id: '3h',
    label: '3 Hours',
    windowSec: 10_800,
    stepSec: 120,
    tickIntervalSec: 3_600,
    hoverFormat: 'HH:MM'
  },
  '6h': {
    id: '6h',
    label: '6 Hours',
    windowSec: 21_600,
    stepSec: 300,
    tickIntervalSec: 7_200,
    hoverFormat: 'HH:MM'
  },
  '12h': {
    id: '12h',
    label: '12 Hours',
    windowSec: 43_200,
    stepSec: 600,
    tickIntervalSec: 10_800,
    hoverFormat: 'HH:MM'
  },
  '1d': {
    id: '1d',
    label: '1 Day',
    windowSec: 86_400,
    stepSec: 900,
    tickIntervalSec: 21_600,
    hoverFormat: 'MM-DD HH:MM'
  },
  '3d': {
    id: '3d',
    label: '3 Days',
    windowSec: 259_200,
    stepSec: 3_600,
    tickIntervalSec: 86_400,
    hoverFormat: 'MM-DD HH:00'
  },
  '7d': {
    id: '7d',
    label: '7 Days',
    windowSec: 604_800,
    stepSec: 7_200,
    tickIntervalSec: 172_800,
    hoverFormat: 'MM-DD HH:00'
  },
  '14d': {
    id: '14d',
    label: '14 Days',
    windowSec: 1_209_600,
    stepSec: 14_400,
    tickIntervalSec: 345_600,
    hoverFormat: 'MM-DD HH:00'
  },
  '28d': {
    id: '28d',
    label: '28 Days',
    windowSec: 2_419_200,
    stepSec: 21_600,
    tickIntervalSec: 604_800,
    hoverFormat: 'MM-DD HH:00'
  }
}

export interface HostHistoryMetricSeries {
  readonly avg: readonly (number | null)[]
  readonly max: readonly (number | null)[]
}

export interface HostHistoryQueryResult {
  readonly range: HostTrendRange
  readonly stepSec: number
  readonly windowSec: number
  readonly startMs: number
  readonly endMs: number
  readonly recordedSec: number
  readonly diskVolumeKey: string | null
  readonly memTotalBytes: number | null
  readonly diskTotalBytes: number | null
  readonly timestamps: readonly number[]
  readonly cpu: HostHistoryMetricSeries
  readonly gpu: HostHistoryMetricSeries
  readonly memory: HostHistoryMetricSeries
  readonly disk: HostHistoryMetricSeries
}

export interface MachineBlockData {
  readonly state: 'local' | 'remote-unavailable'
  readonly hostLabel: string
  /** True when metrics come from a paired remote Orca server (`diagnostics memory --environment`). */
  readonly isRemoteHost?: boolean
  /** Remote capability tier: `full` (SC_HOST1 beacon), `basic` (diagnostics memory), or `unavailable`. */
  readonly remoteTier?: 'full' | 'basic' | 'unavailable'
  /** False when local 3-tier trend history is not available for this host (hides trend controls). */
  readonly supportsHistory?: boolean
  readonly cpu: MachineMetricBar
  readonly gpu: MachineMetricBar
  readonly memory: MachineMetricBar
  readonly disk: MachineMetricBar
  readonly chip: HostChipInfo | null
  readonly history: null
  readonly diskVolumeKey?: string | null
  readonly loadAvg: readonly [number, number, number] | readonly [number] | null
  readonly sampledAt: number
  readonly degradedNote?: string
}
