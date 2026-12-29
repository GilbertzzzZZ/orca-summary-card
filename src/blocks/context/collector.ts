/**
 * Collector for Block 1 (Context): updates authoritative thread identity via
 * `profile-state.db` and reads active session context window usage from
 * `agent-session-domain.db`.
 */

import type {
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import type { SqliteDriverLoader } from '../../core/sqlite-readonly.ts'
import { ContextUsageReader } from './context-usage-reader.ts'
import { ProfileStateReader } from './profile-state-reader.ts'
import type { ContextBlockData } from './types.ts'

export const DEFAULT_CONTEXT_POLL_INTERVAL_MS = 5_000
export const DEFAULT_CONTEXT_TIMEOUT_MS = 2_000

export interface ContextCollectorOptions {
  readonly reader?: ProfileStateReader
  readonly usageReader?: ContextUsageReader
  readonly userDataDir?: string
  readonly dbPath?: string
  readonly sessionDbPath?: string
  readonly localHostname?: string | (() => string)
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly forceRecheckMs?: number
  readonly now?: () => number
  readonly sqliteLoader?: SqliteDriverLoader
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

  const usageReader =
    options.usageReader ??
    new ContextUsageReader({
      userDataDir: options.userDataDir,
      dbPath: options.sessionDbPath,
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

      try {
        if (!scope.workspaceId || !isConfirmedLocal) {
          if (lastWorkspaceId !== null) {
            reader.invalidate()
            usageReader.invalidate()
            lastWorkspaceId = null
          }
          return { status: 'hidden', data: null }
        }

        if (lastWorkspaceId !== scope.workspaceId) {
          reader.invalidate()
          usageReader.invalidate()
          lastWorkspaceId = scope.workspaceId
        }

        const resolution = await reader.resolveActiveThread({
          workspaceId: scope.workspaceId,
          workspacePath: scope.workspacePath
        })

        if (signal.aborted) {
          return { status: 'hidden', data: null }
        }

        if (resolution.status === 'thread') {
          if (scope.sessionId !== resolution.sessionId) {
            bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
              sessionId: resolution.sessionId,
              sessionTitle: resolution.sessionTitle,
              agent: resolution.agent
            })
            // Skip DB read when the active thread itself changed; the synchronously
            // triggered next generation will perform the single DB read.
            return { status: 'hidden', data: null }
          }

          const usage = await usageReader.read(resolution.sessionId)
          if (signal.aborted) {
            return { status: 'hidden', data: null }
          }

          const meta =
            typeof usageReader.getLastSessionMeta === 'function'
              ? usageReader.getLastSessionMeta(resolution.sessionId)
              : null
          const effectiveAgent = meta?.provider ?? resolution.agent
          const effectiveTitle = resolution.hasCustomLabel
            ? resolution.sessionTitle
            : (meta?.title ?? resolution.sessionTitle)

          if (scope.agent !== effectiveAgent || scope.sessionTitle !== effectiveTitle) {
            const updated = bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
              sessionId: resolution.sessionId,
              sessionTitle: effectiveTitle,
              agent: effectiveAgent
            })
            if (updated || signal.aborted) {
              return { status: 'hidden', data: null }
            }
          }

          if (signal.aborted || usage === null) {
            return { status: 'hidden', data: null }
          }

          return {
            status: 'ready',
            data: {
              mode: 'thread',
              sessionId: resolution.sessionId,
              agent: effectiveAgent,
              usage
            }
          }
        }

        const hasStaleIdentity =
          scope.sessionId !== null || scope.sessionTitle !== null || scope.agent !== null
        if (hasStaleIdentity) {
          bus.updateThreadIdentity(scope.workspaceId, scope.generation, {
            sessionId: null,
            sessionTitle: null,
            agent: null
          })
        }
        return { status: 'hidden', data: null }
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
          data: null
        }
      }
    },

    dispose(): void {
      reader.invalidate()
      usageReader.invalidate()
      lastWorkspaceId = null
    }
  }
}
