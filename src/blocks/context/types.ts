/**
 * Data types for Block 1 (Context): host, workspace, and active chat thread identity.
 */

export type ContextScopeMode =
  | 'thread'
  | 'workspace-local'
  | 'workspace-remote'
  | 'no-workspace'
  | 'no-active-chat'

export interface ContextBlockData {
  readonly hostLabel: string
  readonly workspaceName: string | null
  readonly branch: string | null
  readonly mode: ContextScopeMode
  readonly chatTitle: string | null
  readonly sessionId: string | null
  readonly agent: string | null
  readonly tabKind: string | null
  readonly degradedNote?: string
}
