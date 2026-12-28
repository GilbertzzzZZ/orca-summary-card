/**
 * Types for Block 7: Status Bar.
 */

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface StatusBarPayload {
  readonly id: string
  readonly text: string
  readonly tooltip: string
  readonly tone: StatusBarTone
  readonly visible: boolean
}

export interface WaitingWorkspaceEntry {
  readonly workspaceId: string
  readonly name: string
  readonly count: number
  readonly truncated: boolean
}

export interface StatusBarBlockData {
  readonly text: string
  readonly tooltip: string
  readonly tone: StatusBarTone
  readonly waitingCount: number
  readonly waitingCountUncertain: boolean
  readonly waitingWorkspaces: readonly WaitingWorkspaceEntry[]
  readonly quotaPercent: number | null
  readonly quotaProvider: string | null
  readonly quotaStale: boolean
  readonly hostUpdateDisabled: boolean
}
