/**
 * Block 6 (Machine) collector.
 * Samples local CPU / Memory / Disk every 8 s while the panel is active and sleeps
 * immediately when closed. Remote or unconfirmed hosts return degraded in 0 ms
 * without running any local commands.
 */

import type {
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import {
  DEFAULT_VITAL_COMMAND_TIMEOUT_MS,
  sampleLocalVitals,
  UNAVAILABLE_METRIC,
  type CpuTimesSample,
  type LocalVitalsDeps,
  type LocalVitalsSample,
  type MachineMetricKind,
  type SampleLocalVitalsOptions
} from './local-vitals.ts'
import type { MachineBlockData } from './types.ts'

export const MACHINE_POLL_INTERVAL_MS = 8_000
export const MACHINE_COLLECTOR_TIMEOUT_MS = 3_000
export const REMOTE_UNAVAILABLE_MESSAGE = 'Remote machine vitals unavailable'

export interface MachineCollectorOptions {
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly commandTimeoutMs?: number
  readonly deps?: LocalVitalsDeps
  readonly sampleVitals?: (options: SampleLocalVitalsOptions) => Promise<LocalVitalsSample>
  readonly now?: () => number
}

function formatMetricLabel(kind: MachineMetricKind): string {
  if (kind === 'cpu') {
    return 'CPU'
  }
  if (kind === 'memory') {
    return 'Memory'
  }
  return 'Disk'
}

export function createMachineCollector(
  options: MachineCollectorOptions = {}
): BlockCollector<MachineBlockData> {
  const sampleVitals = options.sampleVitals ?? sampleLocalVitals
  const now = options.now ?? options.deps?.now ?? Date.now
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_VITAL_COMMAND_TIMEOUT_MS
  let prevCpuSample: CpuTimesSample | null = null

  return {
    id: 'machine',
    pollIntervalMs: options.pollIntervalMs ?? MACHINE_POLL_INTERVAL_MS,
    keepAliveWhenPanelClosed: false,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? MACHINE_COLLECTOR_TIMEOUT_MS,

    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<MachineBlockData>> {
      if (ctx.scope.isRemote || !ctx.scope.hostConfirmedLocal) {
        return {
          status: 'degraded',
          data: {
            state: 'remote-unavailable',
            hostLabel: ctx.scope.hostLabel,
            cpu: UNAVAILABLE_METRIC,
            memory: UNAVAILABLE_METRIC,
            disk: UNAVAILABLE_METRIC,
            loadAvg: null,
            sampledAt: now()
          },
          degradedReason: REMOTE_UNAVAILABLE_MESSAGE
        }
      }

      const sample = await sampleVitals({
        targetPath: ctx.scope.workspacePath,
        signal: ctx.signal,
        prevCpuSample,
        onCpuSample: (next) => {
          prevCpuSample = next
        },
        commandTimeoutMs,
        deps: options.deps
      })

      if (sample.cpuSample) {
        prevCpuSample = sample.cpuSample
      }

      const baseData: MachineBlockData = {
        state: 'local',
        hostLabel: ctx.scope.hostLabel,
        cpu: sample.cpu,
        memory: sample.memory,
        disk: sample.disk,
        loadAvg: sample.loadAvg,
        sampledAt: sample.sampledAt
      }

      if (sample.failedMetrics.length === 3) {
        return {
          status: 'error',
          data: {
            ...baseData,
            degradedNote: 'All local machine vitals unavailable'
          },
          errorMessage: 'Unable to collect local machine vitals'
        }
      }

      if (sample.failedMetrics.length > 0) {
        const degradedNote = `${sample.failedMetrics.map(formatMetricLabel).join(', ')} unavailable`
        return {
          status: 'degraded',
          data: {
            ...baseData,
            degradedNote
          },
          degradedReason: degradedNote
        }
      }

      return {
        status: 'ready',
        data: baseData
      }
    },

    dispose(): void {
      prevCpuSample = null
    }
  }
}
