import type { Disposable, JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { BlockCollector, BlockSnapshot } from '../core/block-contract.ts'
import { ContextBus, type ContextBusHostAdapter, type WorkspaceContextInput, type WorkspaceListEntryInput } from '../core/context-bus.ts'
import { FaultIsolator, type FaultIsolatorOptions } from '../core/fault-isolator.ts'
import {
  IPC_EVENTS,
  IPC_METHODS,
  parseBlockRefreshRequest,
  parsePresenceRequest,
  sanitizeSnapshotMapForIpc,
  type BlockRefreshResponse,
  type BlockUpdatedEvent,
  type ScopeChangedEvent,
  type SnapshotGetAllResponse
} from '../core/ipc.ts'
import { BlockScheduler, type BlockSchedulerOptions } from '../core/scheduler.ts'

export interface WorkerRuntimeOptions {
  readonly collectors?: readonly BlockCollector[]
  readonly isolatorOptions?: FaultIsolatorOptions
  readonly schedulerOptions?: BlockSchedulerOptions
}

export interface WorkerRuntime {
  readonly bus: ContextBus
  readonly isolator: FaultIsolator
  readonly scheduler: BlockScheduler
  dispose(): void
}

function createHostAdapter(orca: OrcaWorkerApi): ContextBusHostAdapter {
  return {
    async readContext(): Promise<WorkspaceContextInput | null> {
      const res = await orca.host.call('workspace.readContext')
      return (res as WorkspaceContextInput | null) ?? null
    },
    async listWorkspaces(): Promise<readonly WorkspaceListEntryInput[]> {
      const res = (await orca.host.call('workspace.list')) as {
        workspaces?: readonly WorkspaceListEntryInput[]
      } | null
      return Array.isArray(res?.workspaces) ? res.workspaces : []
    },
    onWorkspaceChanged(listener) {
      const sub = orca.events.on('workspace.changed', (payload) => {
        listener((payload?.context as WorkspaceContextInput | null) ?? null)
      })
      return () => sub.dispose()
    },
    onWorkspaceRemoved(listener) {
      const sub = orca.events.on('workspace.removed', (payload) => {
        listener({
          workspaceId: payload?.workspaceId,
          workspaceListId: payload?.workspaceListId
        })
      })
      return () => sub.dispose()
    }
  }
}

/**
 * Minimal Batch 1 foundation self-check collector mounted on `context` until
 * Batch 2 delivers the real Context, Quota, Status Bar, and Side Chats blocks.
 */
function createFoundationProbeCollector(): BlockCollector<{
  readonly host: string
  readonly workspace: string
  readonly scope: string
  readonly status: string
}> {
  return {
    id: 'context',
    refreshOnScopeChange: true,
    async collect({ scope }) {
      return {
        status: 'ready',
        data: {
          host: scope.hostLabel,
          workspace: scope.workspaceName ?? 'No active workspace',
          scope: scope.isRemote ? 'Workspace view (remote)' : scope.branch ?? 'local',
          status: 'Foundation active'
        }
      }
    }
  }
}

function makeInvalidParamsError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

export async function createWorkerRuntime(
  orca: OrcaWorkerApi,
  options: WorkerRuntimeOptions = {}
): Promise<WorkerRuntime> {
  const disposables: Disposable[] = []
  const bus = new ContextBus()
  const isolator = new FaultIsolator(bus, options.isolatorOptions)
  const scheduler = new BlockScheduler(bus, isolator, options.schedulerOptions)

  const collectors = options.collectors ?? [createFoundationProbeCollector()]
  for (const collector of collectors) {
    scheduler.register(collector)
  }

  const pushSnapshot = (snapshot: BlockSnapshot) => {
    if (!scheduler.isPanelActive()) {
      return
    }
    try {
      const payload: BlockUpdatedEvent = { runtimeId: bus.runtimeId, snapshot }
      orca.panels.post(IPC_EVENTS.BLOCK_UPDATED, payload as unknown as JsonValue)
    } catch {
      // Never let a transient panel post failure crash the worker.
    }
  }

  const unsubSnapshot = isolator.onSnapshot(pushSnapshot)
  disposables.push({ dispose: unsubSnapshot })

  const unsubScope = bus.onScopeChange((scope) => {
    if (!scheduler.isPanelActive()) {
      return
    }
    try {
      const payload: ScopeChangedEvent = { runtimeId: bus.runtimeId, scope }
      orca.panels.post(IPC_EVENTS.SCOPE_CHANGED, payload as unknown as JsonValue)
    } catch {
      // Best-effort scope notification.
    }
  })
  disposables.push({ dispose: unsubScope })

  disposables.push(
    orca.events.on('agent.status.changed', () => {
      scheduler.recordActivity()
    })
  )

  disposables.push(
    orca.panels.handle(
      IPC_METHODS.PRESENCE,
      async (input: JsonValue | undefined, context: PanelRequestContext) => {
        const parsed = parsePresenceRequest(input)
        if (!parsed) {
          throw makeInvalidParamsError('Invalid ui.presence request payload')
        }
        const callerId = context.panel?.id || parsed.clientId
        return (await scheduler.handlePresence(
          parsed,
          callerId,
          context.signal
        )) as unknown as JsonValue
      }
    )
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.SNAPSHOT_GET_ALL, () => {
      const response: SnapshotGetAllResponse = {
        runtimeId: bus.runtimeId,
        scope: bus.getScope(),
        snapshots: sanitizeSnapshotMapForIpc(isolator.getAllSnapshots())
      }
      return response as unknown as JsonValue
    })
  )

  disposables.push(
    orca.panels.handle(IPC_METHODS.BLOCK_REFRESH, async (input: JsonValue | undefined) => {
      const parsed = parseBlockRefreshRequest(input)
      if (!parsed) {
        throw makeInvalidParamsError('Invalid block.refresh request payload')
      }
      const snapshot = await isolator.retry(parsed.blockId)
      const response: BlockRefreshResponse = {
        ok: snapshot !== null,
        runtimeId: bus.runtimeId,
        snapshot
      }
      return response as unknown as JsonValue
    })
  )

  await bus.start(createHostAdapter(orca))
  scheduler.start()

  // Softly initialize status bar text; ignore in headless/non-desktop environments.
  try {
    await orca.host.call('statusBar.update', {
      id: 'summary-card-status',
      text: 'Summary Card',
      tooltip: 'Summary Card foundation ready',
      tone: 'neutral',
      visible: true
    })
  } catch {
    // Non-fatal outside desktop UI.
  }

  let disposed = false
  return {
    bus,
    isolator,
    scheduler,
    dispose() {
      if (disposed) {
        return
      }
      disposed = true
      scheduler.dispose()
      isolator.dispose()
      bus.dispose()
      while (disposables.length > 0) {
        try {
          disposables.pop()?.dispose()
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}

let activeRuntime: WorkerRuntime | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
  activeRuntime = await createWorkerRuntime(orca)
  orca.log('summary-card worker activated (foundation)')
}

export function deactivate(): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
}
