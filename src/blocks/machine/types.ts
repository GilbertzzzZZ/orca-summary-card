/**
 * Data contract for Block 6 (Machine — local CPU / Memory / Disk vitals).
 */

export interface MachineMetricBar {
  readonly available: boolean
  readonly percent: number | null
  readonly valueText: string
  readonly usedBytes?: number | null
  readonly totalBytes?: number | null
}

export interface MachineBlockData {
  readonly state: 'local' | 'remote-unavailable'
  readonly hostLabel: string
  readonly cpu: MachineMetricBar
  readonly memory: MachineMetricBar
  readonly disk: MachineMetricBar
  readonly loadAvg: readonly [number, number, number] | null
  readonly sampledAt: number
  readonly degradedNote?: string
}
