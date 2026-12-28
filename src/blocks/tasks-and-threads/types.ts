/**
 * Types for Block 4 (Tasks & Threads):
 * Stage 1 implements Side chats (same-workspace other identifiable chats)
 * and reserves clean optional slots for Batch 5 (Current Task & Thread Tree).
 */

export type AgentRawState = 'working' | 'blocked' | 'waiting' | 'done'

export interface AgentListEntry {
  readonly terminalId: string | null
  readonly title: string | null
  readonly agent: string | null
  readonly state: AgentRawState
  readonly stateStartedAt: number
  readonly sessionId?: string | null
  readonly task?: { readonly title: string } | null
}

export type SideChatState = 'working' | 'waiting' | 'done'

export interface SideChatItem {
  readonly id: string
  readonly title: string
  readonly agent: string | null
  readonly state: SideChatState
  readonly stateStartedAt: number
  readonly sessionId: string | null
  readonly terminalId: string | null
}

export interface SideChatsData {
  readonly items: readonly SideChatItem[]
  readonly totalCount: number
  readonly truncated: boolean
  readonly scopeNote?: string
}

export interface CurrentTaskStep {
  readonly title: string
  readonly status: 'done' | 'in_progress' | 'pending' | 'skipped' | 'failed'
}

export interface CurrentTaskData {
  readonly completed: number
  readonly total: number
  readonly currentStepTitle: string | null
  readonly steps: readonly CurrentTaskStep[]
  readonly truncated?: boolean
  readonly incompleteReason?: string
}

export interface ThreadTreeNode {
  readonly sessionId: string
  readonly title: string
  readonly state: SideChatState | 'unknown'
  readonly isCurrent?: boolean
  readonly kind: 'session' | 'subagent'
  readonly children: readonly ThreadTreeNode[]
}

export interface ThreadTreeData {
  readonly depth: number
  readonly ancestors: readonly { readonly sessionId: string; readonly title: string }[]
  readonly current: ThreadTreeNode
  readonly truncated?: boolean
  readonly incompleteReason?: string
}

export type TasksAndThreadsSubSection = 'currentTask' | 'sideChats' | 'threadTree'

export interface TasksAndThreadsData {
  readonly currentTask: CurrentTaskData | null
  readonly sideChats: SideChatsData | null
  readonly threadTree: ThreadTreeData | null
  readonly subErrors?: Partial<Record<TasksAndThreadsSubSection, string>>
}
