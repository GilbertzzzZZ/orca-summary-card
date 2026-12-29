/**
 * Data types for Block 1 (Context): active thread context window usage and token metrics.
 * Browser-safe: must not import any `node:*` module.
 */

export type ContextScopeMode =
  | 'thread'
  | 'workspace-local'
  | 'workspace-remote'
  | 'no-workspace'
  | 'no-active-chat'

export type ContextUsageSourceKind = 'report' | 'estimate'

export interface ContextCategoryItem {
  readonly id: string
  readonly name: string
  readonly tokens: number
  readonly percent: number | null
  readonly deferred: boolean
}

export interface ContextWindowUsage {
  readonly usedTokens: number | null
  readonly windowTokens: number | null
  readonly percent: number | null
  readonly autoCompactAtTokens: number | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cacheReadTokens: number | null
  readonly cacheCreationTokens: number | null
  readonly durationMs: number | null
  readonly model: string | null
  readonly effort: string | null
  readonly categories: readonly ContextCategoryItem[]
  readonly deferredCategories: readonly ContextCategoryItem[]
  readonly freeSpaceTokens: number | null
  readonly freeSpacePercent: number | null
  readonly sourceKind: ContextUsageSourceKind
  readonly capturedAt: number | null
}

export interface ContextBlockData {
  readonly mode: ContextScopeMode
  readonly sessionId: string | null
  readonly agent: string | null
  readonly usage: ContextWindowUsage | null
  readonly degradedNote?: string
}
