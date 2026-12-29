/**
 * Types for Block 4 (Tasks & Threads):
 * Stage 1 implements Side chats (same-workspace other identifiable chats)
 * and reserves clean optional slots for Batch 5 (Current Task & Thread Tree).
 */

export type AgentRawState = 'working' | 'blocked' | 'waiting' | 'done' | 'failed'

export interface AgentListEntry {
  readonly terminalId: string | null
  readonly title: string | null
  readonly agent: string | null
  readonly state: AgentRawState
  readonly stateStartedAt: number
  readonly sessionId?: string | null
  readonly task?: { readonly title: string } | null
}

export const SUPPORTED_RESUME_AGENTS = [
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes'
] as const

export type SupportedResumeAgent = (typeof SUPPORTED_RESUME_AGENTS)[number]

const SUPPORTED_RESUME_AGENT_SET: ReadonlySet<string> = new Set(SUPPORTED_RESUME_AGENTS)

export function isResumeSupportedAgent(
  agent: string | null | undefined
): agent is SupportedResumeAgent {
  if (typeof agent !== 'string') {
    return false
  }
  return SUPPORTED_RESUME_AGENT_SET.has(agent.trim().toLowerCase())
}

export type SideChatState = 'working' | 'waiting' | 'done' | 'failed'

export interface SideChatItem {
  readonly id: string
  readonly title: string
  readonly agent: string | null
  readonly state: SideChatState
  readonly stateStartedAt: number
  readonly sessionId: string | null
  readonly terminalId: string | null
  readonly isFork?: boolean
  readonly forkedFromTitle?: string | null
  readonly resumeSessionId?: string | null
  readonly canResume?: boolean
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

export interface ThreadTreeAncestor {
  readonly sessionId: string
  readonly title: string
  readonly terminalId?: string | null
  readonly agent?: string | null
  readonly model?: string | null
  readonly switchedFromAgent?: string | null
  readonly switchedFromModel?: string | null
  readonly resumeSessionId?: string | null
  readonly canResume?: boolean
}

export interface ThreadTreeNode {
  readonly sessionId: string
  readonly title: string
  readonly state: SideChatState | 'unknown'
  /** True for unread `done`, false for read `done`, omitted for non-done states. */
  readonly unread?: boolean
  readonly isCurrent?: boolean
  readonly isOpen?: boolean
  readonly isFork?: boolean
  readonly forkedFromTitle?: string | null
  readonly lastActiveAt?: number | null
  readonly kind: 'session' | 'subagent'
  readonly terminalId?: string | null
  readonly agent?: string | null
  readonly model?: string | null
  readonly switchedFromAgent?: string | null
  readonly switchedFromModel?: string | null
  readonly resumeSessionId?: string | null
  readonly canResume?: boolean
  readonly children: readonly ThreadTreeNode[]
}

export interface ThreadTreeData {
  readonly depth: number
  readonly ancestors: readonly ThreadTreeAncestor[]
  readonly current: ThreadTreeNode
  readonly roots?: readonly ThreadTreeNode[]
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
