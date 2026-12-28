/**
 * Collector for Block 1 (Context): reads authoritative host/workspace scope from
 * the core context bus and follows the active local chat thread via `profile-state.db`.
 */

import { hostname as osHostname } from 'node:os'
import type {
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import type { SqliteDriverLoader } from '../../core/sqlite-readonly.ts'
import { ProfileStateReader } from './profile-state-reader.ts'
import type { ContextBlockData } from './types.ts'

export const DEFAULT_CONTEXT_POLL_INTERVAL_MS = 1_800
export const DEFAULT_CONTEXT_TIMEOUT_MS = 2_000

export interface ContextCollectorOptions {
  readonly reader?: ProfileStateReader
  readonly userDataDir?: string
  readonly dbPath?: string
  readonly localHostname?: string | (() => string)
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly forceRecheckMs?: number
  readonly now?: () => number
  readonly sqliteLoader?: SqliteDriverLoader
}

function resolveLocalHostLabel(source?: string | (() => string)): string {
  let raw = ''
  try {
    if (typeof source === 'function') {
      raw = source()
    } else if (typeof source === 'string') {
      raw = source
    } else {
      raw = osHostname()
    }
  } catch {
    raw = ''
  }
  const cleaned = raw.trim().replace(/\.local$/i, '')
  return cleaned.length > 0 ? cleaned : 'local'
}

export function createContextCollector(
  options: ContextCollectorOptions = {}
): BlockCollector<ContextBlockData> {
  const reader =
    options.reader ??
    new ProfileStateReader({
      userDataDir: options.userDataDir,
      dbPath: options.dbPath,
      forceRecheckMs: options.forceRecheckMs,
      now: options.now,
      sqliteLoader: options.sqliteLoader
    })

  let lastWorkspaceId: string | null = null

  return {
    id: 'context',
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_CONTEXT_POLL_INTERVAL_MS,
    keepAliveWhenPanelClosed: false,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? DEFAULT_CONTEXT_TIMEOUT_MS,

    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<ContextBlockData>> {
      const { scope, bus, signal } = ctx
      const isConfirmedLocal = scope.hostConfirmedLocal && !scope.isRemote
      const hostLabel = isConfirmedLocal
        ? resolveLocalHostLabel(options.localHostname)
        : scope.hostLabel.trim() || 'unknown'

      try {
        if (!scope.workspaceId) {
          if (lastWorkspaceId !== null) {
            reader.invalidate()
            lastWorkspaceId = null
          }
          return {
            status: 'ready',
            data: {
              hostLabel,
              workspaceName: null,
              branch: null,
              mode: 'no-workspace',
              chatTitle: null,
              sessionId: null,
              agent: null,
              tabKind: null
            }
          }
        }

        if (!isConfirmedLocal) {
          if (lastWorkspaceId !== null) {
            reader.invalidate()
            lastWorkspaceId = null
          }
          return {
            status: 'ready',
            data: {
              hostLabel,
              workspaceName: scope.workspaceName,
              branch: scope.branch,
              mode: 'workspace-remote',
              chatTitle: null,
              sessionId: null,
              agent: null,
              tabKind: null
            }
          }
        }

        if (lastWorkspaceId !== scope.workspaceId) {
          reader.invalidate()
          lastWorkspaceId = scope.workspaceId
        }

        const resolution = await reader.resolveActiveThread({
          workspaceId: scope.workspaceId,
          workspacePath: scope.workspacePath
        })

        if (resolution.status === 'thread') {
          const identityChanged =
            scope.sessionId !== resolution.sessionId ||
            scope.sessionTitle !== resolution.sessionTitle ||
            scope.agent !== resolution.agent
          if (identityChanged && !signal.aborted) {
            bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
              sessionId: resolution.sessionId,
              sessionTitle: resolution.sessionTitle,
              agent: resolution.agent
            })
          }
          return {
            status: 'ready',
            data: {
              hostLabel,
              workspaceName: scope.workspaceName,
              branch: scope.branch,
              mode: 'thread',
              chatTitle: resolution.sessionTitle,
              sessionId: resolution.sessionId,
              agent: resolution.agent,
              tabKind: resolution.tabKind
            }
          }
        }

        if (resolution.status === 'no-active-chat') {
          const shouldClear =
            scope.sessionId !== null || scope.sessionTitle !== null || scope.agent !== null
          if (shouldClear && !signal.aborted) {
            bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
              sessionId: null,
              sessionTitle: null,
              agent: null
            })
          }
          return {
            status: 'ready',
            data: {
              hostLabel,
              workspaceName: scope.workspaceName,
              branch: scope.branch,
              mode: 'no-active-chat',
              chatTitle: null,
              sessionId: null,
              agent: resolution.agent,
              tabKind: resolution.tabKind,
              ...(resolution.degradedNote ? { degradedNote: resolution.degradedNote } : {})
            }
          }
        }

        const clearStaleIdentity = (): void => {
          const hasStaleIdentity =
            scope.sessionId !== null || scope.sessionTitle !== null || scope.agent !== null
          if (hasStaleIdentity && !signal.aborted) {
            bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
              sessionId: null,
              sessionTitle: null,
              agent: null
            })
          }
        }

        clearStaleIdentity()

        return {
          status: 'ready',
          data: {
            hostLabel,
            workspaceName: scope.workspaceName,
            branch: scope.branch,
            mode: 'workspace-local',
            chatTitle: null,
            sessionId: null,
            agent: null,
            tabKind: null,
            degradedNote: resolution.degradedNote
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (
          isConfirmedLocal &&
          scope.workspaceId &&
          !signal.aborted &&
          (scope.sessionId !== null || scope.sessionTitle !== null || scope.agent !== null)
        ) {
          bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
            sessionId: null,
            sessionTitle: null,
            agent: null
          })
        }
        return {
          status: 'degraded',
          degradedReason: message,
          data: {
            hostLabel,
            workspaceName: scope.workspaceName,
            branch: scope.branch,
            mode: scope.workspaceId ? 'workspace-local' : 'no-workspace',
            chatTitle: null,
            sessionId: null,
            agent: null,
            tabKind: null,
            degradedNote: message
          }
        }
      }
    },

    dispose(): void {
      reader.invalidate()
      lastWorkspaceId = null
    }
  }
}
