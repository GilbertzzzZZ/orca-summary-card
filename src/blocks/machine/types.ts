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

export interface HostTrendHistory {
  readonly timestamps: readonly number[]
  readonly cpu: readonly (number | null)[]
  readonly gpu: readonly (number | null)[]
  readonly memory: readonly (number | null)[]
  readonly disk: readonly (number | null)[]
  readonly windowMinutes: number
}

export interface MachineBlockData {
  readonly state: 'local' | 'remote-unavailable'
  readonly hostLabel: string
  readonly cpu: MachineMetricBar
  readonly gpu: MachineMetricBar
  readonly memory: MachineMetricBar
  readonly disk: MachineMetricBar
  readonly chip: HostChipInfo | null
  readonly history: HostTrendHistory | null
  readonly loadAvg: readonly [number, number, number] | null
  readonly sampledAt: number
  readonly degradedNote?: string
}
