import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { BlockCollector } from '../../src/core/block-contract.ts'
import { HostHistoryStore } from '../../src/blocks/machine/history-store.ts'
import { RemoteHostHistoryRegistry } from '../../src/blocks/machine/collector.ts'
import { parseHostBeaconLine, encodeHostBeacon } from '../../src/blocks/machine/beacon.ts'
import { LiveStateTracker } from '../../src/blocks/tasks-and-threads/live-state-tracker.ts'
import type { TasksAndThreadsData } from '../../src/blocks/tasks-and-threads/types.ts'
import { IPC_EVENTS, IPC_METHODS, parseRunCommandRequest, type BlockUpdatedEvent, type HostHistoryIpcResponse, type SnapshotGetAllResponse } from '../../src/core/ipc.ts'
import { PanelShell, type PanelBridge } from '../../src/panel/index.ts'
import { createRemoteEnvironmentResolver, createWorkerRuntime } from '../../src/worker/index.ts'

class FakeNode {
  tagName: string
  children: FakeNode[] = []
  parent: FakeNode | null = null
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  className = ''
  hidden = false
  type = ''
  private _text = ''
  private listeners = new Map<string, Array<() => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._text
    }
    return this.children.map((c) => c.textContent).join('')
  }

  set textContent(value: string) {
    this._text = value
    this.children = []
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this
    this.children.push(child)
    return child
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.children.indexOf(child)
    if (idx >= 0) {
      this.children.splice(idx, 1)
      child.parent = null
    }
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  addEventListener(event: string, fn: () => void): void {
    const arr = this.listeners.get(event) ?? []
    arr.push(fn)
    this.listeners.set(event, arr)
  }

  click(): void {
    for (const fn of this.listeners.get('click') ?? []) {
      fn()
    }
  }

  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const hits: FakeNode[] = []
    if (predicate(this)) {
      hits.push(this)
    }
    for (const child of this.children) {
      hits.push(...child.findAll(predicate))
    }
    return hits
  }
}

function createFakeDocument(): Document {
  const head = new FakeNode('head')
  const body = new FakeNode('body')
  return {
    head,
    body,
    createElement: (tag: string) => new FakeNode(tag),
    querySelector: () => null
  } as unknown as Document
}

function createMockOrcaEnvironment() {
  const handlers = new Map<
    string,
    (input: JsonValue | undefined, ctx: PanelRequestContext) => unknown
  >()
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>()
  const panelListeners = new Map<string, Set<(payload: unknown) => void>>()
  const statusBarUpdates: unknown[] = []
  let currentWorkspace: { workspaceId: string; branch: string; displayName: string } | null = {
    workspaceId: 'proj::/tmp/demo-repo',
    branch: 'main',
    displayName: 'demo-repo'
  }

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read', 'agent:read', 'storage:own'],
    log: () => undefined,
    commands: { register: () => ({ dispose: () => undefined }) },
    hooks: { on: () => ({ dispose: () => undefined }) },
    events: {
      on(event: string, handler: (payload: unknown) => void) {
        const set = eventListeners.get(event) ?? new Set()
        set.add(handler)
        eventListeners.set(event, set)
        return { dispose: () => set.delete(handler) }
      }
    },
    host: {
      has: () => true,
      async call(method: string, params?: unknown) {
        if (method === 'workspace.readContext') {
          return currentWorkspace
        }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'proj::/tmp/demo-repo',
                kind: 'worktree',
                name: 'demo-repo',
                path: '/tmp/demo-repo',
                branch: 'main',
                hostId: 'local'
              },
              {
                id: 'proj::/tmp/other-repo',
                kind: 'worktree',
                name: 'other-repo',
                path: '/tmp/other-repo',
                branch: 'feat/next',
                hostId: 'local'
              }
            ],
            truncated: false
          }
        }
        if (method === 'statusBar.update') {
          statusBarUpdates.push(params)
          return { ok: true }
        }
        return null
      }
    },
    panels: {
      handle(
        name: string,
        handler: (input: JsonValue | undefined, ctx: PanelRequestContext) => unknown
      ) {
        handlers.set(name, handler)
        return { dispose: () => handlers.delete(name) }
      },
      post(event: string, payload?: JsonValue) {
        for (const fn of panelListeners.get(event) ?? []) {
          fn(payload)
        }
      }
    }
  } as unknown as OrcaWorkerApi

  const bridge: PanelBridge = {
    async request(name, input, options) {
      const handler = handlers.get(name)
      if (!handler) {
        throw Object.assign(new Error(`Unknown method ${name}`), { code: 'unknown_method' })
      }
      const controller = new AbortController()
      if (options?.signal) {
        if (options.signal.aborted) {
          controller.abort()
        } else {
          options.signal.addEventListener('abort', () => controller.abort(), { once: true })
        }
      }
      return await handler(input, {
        panel: { id: 'panel-1', surface: 'panel', contributionId: 'summary-card' },
        signal: controller.signal
      })
    },
    on(event, handler) {
      const set = panelListeners.get(event) ?? new Set()
      set.add(handler)
      panelListeners.set(event, set)
      return { dispose: () => set.delete(handler) }
    }
  }

  return {
    orca,
    bridge,
    statusBarUpdates,
    emitWorkspaceChanged(next: { workspaceId: string; branch: string; displayName: string } | null) {
      currentWorkspace = next
      for (const fn of eventListeners.get('workspace.changed') ?? []) {
        fn({ context: next })
      }
    }
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('Worker <-> Panel IPC integration', () => {
  it('wakes on panel presence, isolates a failing block, recovers on Retry, and sleeps on close', async () => {
    const env = createMockOrcaEnvironment()
    let failQuota = true
    let contextRuns = 0

    const collectors: BlockCollector[] = [
      {
        id: 'context',
        pollIntervalMs: 1_000,
        refreshOnScopeChange: true,
        async collect({ scope }) {
          contextRuns += 1
          return {
            status: 'ready',
            data: { workspace: scope.workspaceName, host: scope.hostLabel, gen: scope.generation }
          }
        }
      },
      {
        id: 'quota',
        refreshOnScopeChange: true,
        async collect() {
          if (failQuota) {
            throw new Error('Quota CLI unavailable')
          }
          return { status: 'ready', data: { provider: 'claude', remaining: 88 } }
        }
      }
    ]

    const runtime = await createWorkerRuntime(env.orca, {
      collectors,
      schedulerOptions: { defaultPollMs: 200, presenceTtlMs: 800 }
    })

    let shell: PanelShell | null = null
    try {
      // Before any panel opens, worker stays asleep and non-keepAlive blocks do not collect.
      assert.equal(runtime.scheduler.isPanelActive(), false)
      assert.equal(contextRuns, 0)
      assert.equal(env.statusBarUpdates.length, 1)

      // snapshot.getAll is strictly in-memory and immediate.
      const initial = (await env.bridge.request(IPC_METHODS.SNAPSHOT_GET_ALL)) as SnapshotGetAllResponse
      assert.equal(initial.scope.workspaceName, 'demo-repo')
      assert.equal(initial.runtimeId, runtime.bus.runtimeId)

      // Mount PanelShell -> presence probe wakes scheduler and pushes both blocks.
      const doc = createFakeDocument()
      const root = doc.createElement('div') as unknown as FakeNode
      shell = new PanelShell({
        rootElement: root as unknown as HTMLElement,
        bridge: env.bridge,
        documentRef: doc,
        blockIds: ['context', 'quota'],
        pollMs: 250,
        presenceTimeoutMs: 5_000
      })

      await shell.start()
      await flushMicrotasks()

      assert.equal(runtime.scheduler.isPanelActive(), true)
      assert.ok(contextRuns >= 1)

      // Context renders normally while Quota renders isolated error + Retry button.
      const contextSection = root.findAll((n) => n.getAttribute('data-block-id') === 'context')[0]!
      const quotaSection = root.findAll((n) => n.getAttribute('data-block-id') === 'quota')[0]!
      assert.match(contextSection.textContent, /demo-repo/)
      assert.match(quotaSection.textContent, /Quota CLI unavailable/)

      // Clicking Retry on Quota recovers it via block.refresh IPC without affecting Context.
      failQuota = false
      const retryBtn = quotaSection.findAll((n) => n.tagName === 'BUTTON')[0]!
      retryBtn.click()
      await flushMicrotasks()
      assert.match(quotaSection.textContent, /claude/)

      // Switching workspace increments generation and updates Context via IPC.
      env.emitWorkspaceChanged({
        workspaceId: 'proj::/tmp/other-repo',
        branch: 'feat/next',
        displayName: 'other-repo'
      })
      await flushMicrotasks()
      assert.match(contextSection.textContent, /other-repo/)

      // Closing panel disposes PanelShell -> aborts ui.presence -> scheduler immediately sleeps.
      shell.dispose()
      await flushMicrotasks()
      assert.equal(runtime.scheduler.isPanelActive(), false)
    } finally {
      shell?.dispose()
      await runtime.dispose()
    }
  })

  it('enforces generation/workspace ownership on action IPC handlers and handles worktree resume edge cases', async () => {
    const hostCalls: Array<{ method: string; params: unknown }> = []
    let failNextResume = false
    let runningAgents: Array<{ sessionId?: string; terminalId?: string }> = []
    let workspacesList: Array<{
      id: string
      kind: 'worktree' | 'folder'
      name: string
      projectId: string | null
      path: string
      branch: string | null
      hostId: string | null
    }> = [
      {
        id: 'proj::/tmp/demo-repo',
        kind: 'worktree',
        name: 'demo-repo',
        projectId: 'proj-1',
        path: '/tmp/demo-repo',
        branch: 'main',
        hostId: null
      }
    ]
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>()
    const mockOrca = {
      api: { major: 1, minor: 10 },
      log() {},
      events: { on: () => ({ dispose() {} }) },
      panels: {
        handle(name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        },
        post() {}
      },
      host: {
        has: () => true,
        async call(method: string, params?: unknown) {
          hostCalls.push({ method, params })
          if (method === 'workspace.readContext') {
            return { workspaceId: 'proj::/tmp/demo-repo', branch: 'main', displayName: 'demo-repo', terminals: [] }
          }
          if (method === 'workspace.list') {
            return { workspaces: workspacesList, truncated: false }
          }
          if (method === 'terminal.list') {
            return { terminals: [{ id: 'term-owned' }], truncated: false }
          }
          if (method === 'agents.list') {
            return { agents: runningAgents }
          }
          if (method === 'terminal.focus') {
            return { focused: true }
          }
          if (method === 'workspace.create') {
            return { workspaceId: 'proj::/tmp/new-wt' }
          }
          if (method === 'agent.resume') {
            if (failNextResume) {
              throw new Error('resume denied')
            }
            return { terminalId: 'term-resumed', started: true }
          }
          if (method === 'commands.run') {
            return { ran: true }
          }
          if (method === 'statusBar.update') {
            return { ok: true }
          }
          return null
        }
      }
    } as unknown as OrcaWorkerApi

    const runtime = await createWorkerRuntime(mockOrca, { collectors: [] })
    try {
      const gen = runtime.bus.getScope().generation

      // Rejects stale generation with conflict.
      await assert.rejects(
        async () =>
          handlers.get(IPC_METHODS.ACTION_RUN_COMMAND)!({
            expectedGeneration: gen + 99,
            targetWorkspaceId: 'proj::/tmp/demo-repo',
            action: 'view.tasks'
          }, {}),
        (err: { code?: string }) => err.code === 'conflict'
      )

      // Rejects terminal outside target workspace.
      await assert.rejects(
        async () =>
          handlers.get(IPC_METHODS.ACTION_FOCUS_TERMINAL)!({
            expectedGeneration: gen,
            targetWorkspaceId: 'proj::/tmp/demo-repo',
            terminalId: 'term-foreign'
          }, {}),
        (err: { code?: string }) => err.code === 'conflict'
      )

      // Focuses owned terminal.
      const focusRes = (await handlers.get(IPC_METHODS.ACTION_FOCUS_TERMINAL)!({
        expectedGeneration: gen,
        targetWorkspaceId: 'proj::/tmp/demo-repo',
        terminalId: 'term-owned'
      }, {})) as { ok: boolean; focused: boolean }
      assert.equal(focusRes.ok, true)
      assert.equal(focusRes.focused, true)

      // Runs allowlisted command.
      const cmdRes = (await handlers.get(IPC_METHODS.ACTION_RUN_COMMAND)!({
        expectedGeneration: gen,
        targetWorkspaceId: 'proj::/tmp/demo-repo',
        action: 'view.tasks'
      }, {})) as { ok: boolean; ran: boolean }
      assert.equal(cmdRes.ok, true)
      assert.equal(cmdRes.ran, true)

      // Short-circuits already-running session instead of creating an orphan worktree.
      runningAgents = [{ sessionId: 'native-1', terminalId: 'term-owned' }]
      const alreadyRes = (await handlers.get(IPC_METHODS.ACTION_RESUME_IN_WORKTREE)!({
        expectedGeneration: gen,
        targetWorkspaceId: 'proj::/tmp/demo-repo',
        agent: 'claude',
        resumeSessionId: 'native-1'
      }, {})) as { ok: boolean; status: string }
      assert.equal(alreadyRes.ok, true)
      assert.equal(alreadyRes.status, 'already-running')
      assert.equal(hostCalls.some((c) => c.method === 'workspace.create'), false)

      // Reports partial-workspace-created when create succeeds but resume throws, omitting null hostId.
      runningAgents = []
      failNextResume = true
      const partialRes = (await handlers.get(IPC_METHODS.ACTION_RESUME_IN_WORKTREE)!({
        expectedGeneration: gen,
        targetWorkspaceId: 'proj::/tmp/demo-repo',
        agent: 'claude',
        resumeSessionId: 'native-2',
        title: 'Fix Bug'
      }, {})) as { ok: boolean; status: string; workspaceId?: string }
      assert.equal(partialRes.ok, false)
      assert.equal(partialRes.status, 'partial-workspace-created')
      assert.equal(partialRes.workspaceId, 'proj::/tmp/new-wt')
      const createCall = hostCalls.find((c) => c.method === 'workspace.create')
      assert.ok(createCall)
      assert.equal('hostId' in (createCall.params as Record<string, unknown>), false)

      // Rejects folder workspace without calling workspace.create.
      workspacesList = [
        {
          id: 'proj::/tmp/demo-repo',
          kind: 'folder',
          name: 'demo-repo',
          projectId: null,
          path: '/tmp/demo-repo',
          branch: null,
          hostId: null
        }
      ]
      const folderRes = (await handlers.get(IPC_METHODS.ACTION_RESUME_IN_WORKTREE)!({
        expectedGeneration: gen,
        targetWorkspaceId: 'proj::/tmp/demo-repo',
        agent: 'claude',
        resumeSessionId: 'native-3'
      }, {})) as { ok: boolean; status: string }
      assert.equal(folderRes.ok, false)
      assert.equal(folderRes.status, 'failed')
    } finally {
      await runtime.dispose()
    }
  })

  it('passes --json to environment list, short-backs off on errors, enforces strict targetWorkspaceId, and prevents TOCTOU side effects on workspace switch', async () => {
    // 1. createRemoteEnvironmentResolver passes --json and retries quickly after errors.
    const recordedArgs: Array<readonly string[]> = []
    let now = 1_000_000
    let failFirst = true
    const resolveEnv = createRemoteEnvironmentResolver(
      (async (args: readonly string[]) => {
        recordedArgs.push(args)
        if (failFirst) {
          failFirst = false
          throw new Error('transient CLI error')
        }
        return {
          result: {
            environments: [{ id: 'env-1', runtimeId: 'rt-remote', name: 'RemoteMac' }]
          }
        }
      }) as never,
      () => now
    )

    assert.equal(await resolveEnv('env-1'), null)
    assert.deepEqual(recordedArgs[0], ['environment', 'list', '--json'])
    // Within 10s failure backoff, does not spam CLI.
    now += 5_000
    assert.equal(await resolveEnv('env-1'), null)
    assert.equal(recordedArgs.length, 1)
    // After 10s failure backoff (well under 5m TTL), retries and resolves canonical { envId, name }.
    now += 6_000
    assert.deepEqual(await resolveEnv('env-1'), { envId: 'env-1', name: 'RemoteMac' })
    assert.deepEqual(await resolveEnv('rt-remote'), { envId: 'env-1', name: 'RemoteMac' })
    assert.equal(recordedArgs.length, 2)

    // 2. parseRunCommandRequest rejects omitted targetWorkspaceId.
    assert.equal(
      parseRunCommandRequest({ expectedGeneration: 1, action: 'view.tasks' }),
      null
    )
    assert.notEqual(
      parseRunCommandRequest({ expectedGeneration: 1, targetWorkspaceId: null, action: 'view.tasks' }),
      null
    )

    // 3. TOCTOU: switching workspace A -> B during agents.list blocks workspace.create and terminal.focus with conflict.
    const hostCalls: Array<{ method: string; params: unknown }> = []
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>()
    const eventListeners = new Map<string, Array<(payload: unknown) => void>>()
    let switchDuringAgentsList = false
    let switchDuringCreate = false

    const mockOrca = {
      api: { major: 1, minor: 10 },
      log() {},
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const list = eventListeners.get(name) ?? []
          list.push(fn)
          eventListeners.set(name, list)
          return { dispose() {} }
        }
      },
      panels: {
        handle(name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        },
        post() {}
      },
      host: {
        has: () => true,
        async call(method: string, params?: unknown) {
          hostCalls.push({ method, params })
          if (method === 'workspace.readContext') {
            return { workspaceId: 'proj::/tmp/ws-a', branch: 'main', displayName: 'ws-a', terminals: [] }
          }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                {
                  id: 'proj::/tmp/ws-a',
                  kind: 'worktree',
                  name: 'ws-a',
                  projectId: 'proj',
                  path: '/tmp/ws-a',
                  branch: 'main',
                  hostId: null
                },
                {
                  id: 'proj::/tmp/ws-b',
                  kind: 'worktree',
                  name: 'ws-b',
                  projectId: 'proj',
                  path: '/tmp/ws-b',
                  branch: 'main',
                  hostId: null
                }
              ],
              truncated: false
            }
          }
          if (method === 'agents.list') {
            if (switchDuringAgentsList) {
              for (const fn of eventListeners.get('workspace.changed') ?? []) {
                fn({
                  context: {
                    workspaceId: 'proj::/tmp/ws-b',
                    branch: 'main',
                    displayName: 'ws-b',
                    terminals: []
                  }
                })
              }
            }
            return { agents: [] }
          }
          if (method === 'workspace.create') {
            if (switchDuringCreate) {
              for (const fn of eventListeners.get('workspace.changed') ?? []) {
                fn({
                  context: {
                    workspaceId: 'proj::/tmp/ws-new',
                    branch: 'main',
                    displayName: 'ws-new',
                    terminals: []
                  }
                })
              }
            }
            return { workspaceId: 'proj::/tmp/ws-new' }
          }
          if (method === 'agent.resume') {
            return { terminalId: 'term-new', started: true }
          }
          if (method === 'terminal.focus') {
            return { focused: true }
          }
          if (method === 'statusBar.update') {
            return { ok: true }
          }
          return null
        }
      }
    } as unknown as OrcaWorkerApi

    const runtime = await createWorkerRuntime(mockOrca, { collectors: [] })
    try {
      const genA = runtime.bus.getScope().generation

      // Rejects targetWorkspaceId: null when active workspace is non-null.
      await assert.rejects(
        async () =>
          handlers.get(IPC_METHODS.ACTION_RUN_COMMAND)!({
            expectedGeneration: genA,
            targetWorkspaceId: null,
            action: 'view.tasks'
          }, {}),
        (err: { code?: string }) => err.code === 'conflict'
      )

      // Switching A -> B mid-agents.list rejects with conflict and NEVER creates A's worktree.
      switchDuringAgentsList = true
      await assert.rejects(
        async () =>
          handlers.get(IPC_METHODS.ACTION_RESUME_IN_WORKTREE)!({
            expectedGeneration: genA,
            targetWorkspaceId: 'proj::/tmp/ws-a',
            agent: 'claude',
            resumeSessionId: 'native-toctou'
          }, {}),
        (err: { code?: string }) => err.code === 'conflict'
      )
      assert.equal(hostCalls.some((c) => c.method === 'workspace.create'), false)

      // Expected workspace switch triggered by workspace.create({ open: true }) still completes resume & focus.
      switchDuringAgentsList = false
      switchDuringCreate = true
      const genB = runtime.bus.getScope().generation
      const okRes = (await handlers.get(IPC_METHODS.ACTION_RESUME_IN_WORKTREE)!({
        expectedGeneration: genB,
        targetWorkspaceId: 'proj::/tmp/ws-b',
        agent: 'claude',
        resumeSessionId: 'native-ok'
      }, {})) as { ok: boolean; status: string; workspaceId?: string; focused?: boolean }
      assert.equal(okRes.ok, true)
      assert.equal(okRes.status, 'resumed')
      assert.equal(okRes.workspaceId, 'proj::/tmp/ws-new')
      assert.equal(okRes.focused, true)
    } finally {
      await runtime.dispose()
    }
  })

  it('handles host.getHistory for local/remote scopes and aborts in-flight collects before flushing dirty history on async dispose', async () => {
    const storageMap = new Map<string, unknown>()
    const setCalls: string[] = []
    let isRemote = false
    let collectAborted = false
    let abortObservedBeforeFlush = false
    let releaseCollect: (() => void) | null = null

    const historyStore = new HostHistoryStore()
    historyStore.record({
      sampledAt: 1_700_000_000_000,
      cpu: 25,
      gpu: 10,
      memory: 50,
      disk: 60,
      memTotalBytes: 16 * 1024 ** 3,
      diskTotalBytes: 512 * 1024 ** 3,
      diskVolumeKey: 'dev:42'
    })

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>()
    const eventListeners = new Map<string, Array<(payload: unknown) => void>>()
    const mockOrca = {
      api: { major: 1, minor: 10 },
      log() {},
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const list = eventListeners.get(name) ?? []
          list.push(fn)
          eventListeners.set(name, list)
          return { dispose() {} }
        }
      },
      panels: {
        handle(name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        },
        post() {}
      },
      host: {
        has: () => true,
        async call(method: string, params?: unknown) {
          if (method === 'workspace.readContext') {
            return {
              workspaceId: isRemote ? 'ssh::/remote/repo' : 'proj::/tmp/local-repo',
              branch: 'main',
              displayName: isRemote ? 'remote-repo' : 'local-repo'
            }
          }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                {
                  id: 'proj::/tmp/local-repo',
                  kind: 'worktree',
                  name: 'local-repo',
                  path: '/tmp/local-repo',
                  branch: 'main',
                  hostId: 'local'
                },
                {
                  id: 'ssh::/remote/repo',
                  kind: 'worktree',
                  name: 'remote-repo',
                  path: '/remote/repo',
                  branch: 'main',
                  hostId: 'ssh:remote-host'
                }
              ],
              truncated: false
            }
          }
          if (method === 'storage.get') {
            const key = (params as { key: string }).key
            return { value: storageMap.get(key) ?? null }
          }
          if (method === 'storage.set') {
            const { key, value } = params as { key: string; value: unknown }
            if (collectAborted) {
              abortObservedBeforeFlush = true
            }
            setCalls.push(key)
            storageMap.set(key, value)
            return { ok: true }
          }
          if (method === 'statusBar.update') {
            return { ok: true }
          }
          return null
        }
      }
    } as unknown as OrcaWorkerApi

    const runtime = await createWorkerRuntime(mockOrca, {
      historyStore,
      collectors: [
        {
          id: 'machine',
          keepAliveWhenPanelClosed: true,
          pollIntervalMs: 60_000,
          async collect({ signal }) {
            return new Promise((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  collectAborted = true
                  resolve({ status: 'hidden', data: null })
                },
                { once: true }
              )
              releaseCollect = () => resolve({ status: 'ready', data: {} })
            })
          }
        }
      ]
    })

    // Local scope returns history payload.
    const localRes = (await handlers.get(IPC_METHODS.HOST_GET_HISTORY)!({ range: '1h' }, {})) as HostHistoryIpcResponse
    assert.equal(localRes.ok, true)
    assert.equal(localRes.runtimeId, runtime.bus.runtimeId)
    assert.equal(localRes.diskVolumeKey, 'dev:42')
    assert.ok(localRes.history)
    assert.equal(localRes.history.range, '1h')

    // Invalid range throws invalid_params.
    await assert.rejects(
      async () => handlers.get(IPC_METHODS.HOST_GET_HISTORY)!({ range: '999y' }, {}),
      (err: { code?: string }) => err.code === 'invalid_params'
    )

    // Remote scope NEVER leaks local host history.
    isRemote = true
    for (const fn of eventListeners.get('workspace.changed') ?? []) {
      fn({
        context: {
          workspaceId: 'ssh::/remote/repo',
          branch: 'main',
          displayName: 'remote-repo'
        }
      })
    }
    const remoteRes = (await handlers.get(IPC_METHODS.HOST_GET_HISTORY)!({ range: '1h' }, {})) as HostHistoryIpcResponse
    assert.equal(remoteRes.ok, true)
    assert.equal(remoteRes.diskVolumeKey, null)
    assert.equal(remoteRes.history, null)

    // Start an in-flight collect and verify async dispose() aborts it BEFORE flushing dirty shards.
    const pendingCollect = runtime.isolator.collect('machine')
    await flushMicrotasks(2)
    await runtime.dispose()
    await pendingCollect
    if (releaseCollect) {
      ;(releaseCollect as () => void)()
    }

    assert.equal(collectAborted, true)
    assert.equal(abortObservedBeforeFlush, true)
    assert.ok(setCalls.includes('host.history.v1.m1'))
    assert.ok(setCalls.some((k) => k.startsWith('host.history.v1.m15.')))
    assert.equal(historyStore.hasDirtyShards(), false)
  })

  it('wires 0ms optimistic status push, failure outcome, single-vs-trailing 50ms reconcile, instant markRead on tab switch/focus, 150ms context refresh, and remote Full vs Basic history guard', async () => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>()
    const eventListeners = new Map<string, Array<(payload: unknown) => void>>()
    const postedEvents: Array<{ name: string; payload: unknown }> = []

    const liveStateTracker = new LiveStateTracker()
    const remoteHistoryRegistry = new RemoteHostHistoryRegistry()
    const recentTs = Date.now() - 5_000
    const beaconLine = encodeHostBeacon({
      ts: recentTs,
      iv: 5_000,
      cpu: { available: true, percent: 24, valueText: '24%' },
      memory: {
        available: true,
        percent: 55,
        valueText: '8.8 / 16 GB',
        usedBytes: 8.8 * 1024 ** 3,
        totalBytes: 16 * 1024 ** 3
      }
    })
    assert.ok(beaconLine)
    const parsedBeacon = parseHostBeaconLine(beaconLine)
    assert.ok(parsedBeacon)
    remoteHistoryRegistry.ingest('env-remote-1', [parsedBeacon])

    let tasksCollects = 0
    let contextCollects = 0
    let holdTasksCollect: (() => void) | null = null
    let remoteSupportsHistory = true
    let focusShouldSucceed = true

    const makeTreeData = (currentSessionId: string | null): TasksAndThreadsData => {
      const mainNode = {
        title: 'Main chat',
        kind: 'session' as const,
        state: 'done' as const,
        sessionId: 'orca-main',
        resumeSessionId: 'native-main',
        terminalId: 'term-main',
        isCurrent: currentSessionId === 'orca-main',
        isOpen: true,
        children: []
      }
      const bgNode = {
        title: 'Background worker',
        kind: 'session' as const,
        state: 'working' as const,
        sessionId: 'orca-bg',
        resumeSessionId: 'native-bg',
        terminalId: 'term-bg',
        isCurrent: currentSessionId === 'orca-bg',
        isOpen: true,
        children: []
      }
      const base: TasksAndThreadsData = {
        currentTask: null,
        sideChats: null,
        threadTree: {
          current: currentSessionId === 'orca-bg' ? bgNode : mainNode,
          roots: [mainNode, bgNode],
          ancestors: [],
          depth: 1,
          truncated: false
        }
      }
      return liveStateTracker.applyToData(base, currentSessionId) ?? base
    }

    const mockOrca = {
      api: { major: 1, minor: 10 },
      log() {},
      events: {
        on(name: string, fn: (payload: unknown) => void) {
          const list = eventListeners.get(name) ?? []
          list.push(fn)
          eventListeners.set(name, list)
          return { dispose() {} }
        }
      },
      panels: {
        handle(name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) {
          handlers.set(name, fn)
          return { dispose: () => handlers.delete(name) }
        },
        post(name: string, payload: unknown) {
          postedEvents.push({ name, payload })
        }
      },
      host: {
        has: () => true,
        async call(method: string) {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'identity:wt2:local:ws1', branch: 'main', displayName: 'ws1', terminals: [] }
          }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                {
                  id: 'identity:wt2:local:ws1',
                  kind: 'worktree',
                  name: 'ws1',
                  path: '/tmp/ws1',
                  branch: 'main',
                  hostId: 'local'
                },
                {
                  id: 'identity:wt2:runtime:env-remote-1:wsr',
                  kind: 'worktree',
                  name: 'wsr',
                  path: '/srv/wsr',
                  branch: 'main',
                  hostId: 'runtime:env-remote-1'
                }
              ],
              truncated: false
            }
          }
          if (method === 'terminal.list') {
            return { terminals: [{ id: 'term-main' }, { id: 'term-bg' }] }
          }
          if (method === 'terminal.focus') {
            return { focused: focusShouldSucceed }
          }
          if (method === 'statusBar.update') {
            return { ok: true }
          }
          return null
        }
      }
    } as unknown as OrcaWorkerApi

    const runtime = await createWorkerRuntime(mockOrca, {
      liveStateTracker,
      remoteHistoryRegistry,
      collectors: [
        {
          id: 'context',
          refreshOnScopeChange: true,
          async collect() {
            contextCollects += 1
            return { status: 'ready', data: { ok: true } }
          }
        },
        {
          id: 'tasks-and-threads',
          refreshOnScopeChange: true,
          async collect({ scope }) {
            tasksCollects += 1
            if (holdTasksCollect) {
              await new Promise<void>((resolve) => {
                holdTasksCollect = resolve
              })
            }
            return { status: 'ready', data: makeTreeData(scope.sessionId) }
          }
        },
        {
          id: 'machine',
          refreshOnScopeChange: true,
          async collect({ scope }) {
            return {
              status: 'ready',
              data: {
                state: 'local',
                hostLabel: scope.hostLabel,
                isRemoteHost: scope.isRemote,
                remoteTier: scope.isRemote ? (remoteSupportsHistory ? 'full' : 'basic') : undefined,
                supportsHistory: scope.isRemote ? remoteSupportsHistory : true,
                sampledAt: 1_798_500_000_000
              }
            }
          }
        }
      ]
    })

    const ac = new AbortController()
    try {
      // Establish active panel presence and initial thread identity.
      const presencePromise = handlers.get(IPC_METHODS.PRESENCE)!(
        { clientId: 'panel-int', leaseGeneration: 1, pollMs: 5_000 },
        { signal: ac.signal, panel: { id: 'panel-int' } }
      )
      await flushMicrotasks(6)
      runtime.bus.updateThreadIdentity('identity:wt2:local:ws1', runtime.bus.getScope().generation, {
        sessionId: 'orca-main',
        sessionTitle: 'Main chat',
        agent: 'claude'
      })
      await flushMicrotasks(6)

      // 1. agent.status.changed using legacy repoId::/tmp/ws1 path + native sessionId pushes 0ms optimistic unread done.
      const eventsBefore = postedEvents.length
      const tasksBefore = tasksCollects
      const ctxBefore = contextCollects
      const emitStatus = (p: Record<string, unknown>) => {
        for (const fn of eventListeners.get('agent.status.changed') ?? []) {
          fn(p)
        }
      }
      // First record working on native-bg so transition to done becomes unread.
      emitStatus({
        workspaceId: 'repo-uuid::/tmp/ws1',
        paneKey: 'pane-bg',
        terminalId: 'term-bg',
        sessionId: 'native-bg',
        state: 'working',
        receivedAt: 1_000
      })
      emitStatus({
        workspaceId: 'repo-uuid::/tmp/ws1',
        paneKey: 'pane-bg',
        terminalId: 'term-bg',
        sessionId: 'native-bg',
        state: 'done',
        receivedAt: 2_000
      })

      // 0ms optimistic patch MUST already be posted synchronously before 50ms timer fires!
      const optimisticUpdates = postedEvents
        .slice(eventsBefore)
        .filter((e) => e.name === IPC_EVENTS.BLOCK_UPDATED)
        .map((e) => (e.payload as BlockUpdatedEvent).snapshot)
        .filter((s) => s.blockId === 'tasks-and-threads')
      assert.ok(optimisticUpdates.length >= 1, 'expected synchronous 0ms optimistic block.updated push')
      const lastOptimistic = optimisticUpdates[optimisticUpdates.length - 1]!.data as TasksAndThreadsData
      const bgAfterDone = lastOptimistic.threadTree?.roots?.find((r) => r.sessionId === 'orca-bg')
      assert.equal(bgAfterDone?.state, 'done')
      assert.equal(bgAfterDone?.unread, true)

      // Wait ~200ms: single 50ms reconcile (exactly +1 tasks collect when idle) AND 150ms context refresh (+1).
      await new Promise((r) => setTimeout(r, 220))
      assert.equal(tasksCollects, tasksBefore + 1)
      assert.equal(contextCollects, ctxBefore + 1)

      // 2a. action.focusTerminal returning { focused: false } MUST preserve unread: true!
      focusShouldSucceed = false
      const failedFocusRes = (await handlers.get(IPC_METHODS.ACTION_FOCUS_TERMINAL)!(
        {
          expectedGeneration: runtime.bus.getScope().generation,
          targetWorkspaceId: 'identity:wt2:local:ws1',
          terminalId: 'term-bg'
        },
        {}
      )) as { ok: boolean; focused?: boolean }
      assert.equal(failedFocusRes.ok, true)
      assert.equal(failedFocusRes.focused, false)
      const bgAfterFailedFocus = (
        runtime.isolator.getSnapshot('tasks-and-threads')?.data as TasksAndThreadsData
      ).threadTree?.roots?.find((r) => r.sessionId === 'orca-bg')
      assert.equal(bgAfterFailedFocus?.unread, true)

      // 2b. action.focusTerminal returning { focused: true } on term-bg clears unread immediately in 0ms!
      focusShouldSucceed = true
      const focusEventsBefore = postedEvents.length
      const focusRes = (await handlers.get(IPC_METHODS.ACTION_FOCUS_TERMINAL)!(
        {
          expectedGeneration: runtime.bus.getScope().generation,
          targetWorkspaceId: 'identity:wt2:local:ws1',
          terminalId: 'term-bg'
        },
        {}
      )) as { ok: boolean; focused?: boolean }
      assert.equal(focusRes.ok, true)
      const focusUpdates = postedEvents
        .slice(focusEventsBefore)
        .filter((e) => e.name === IPC_EVENTS.BLOCK_UPDATED)
        .map((e) => (e.payload as BlockUpdatedEvent).snapshot)
        .filter((s) => s.blockId === 'tasks-and-threads')
      assert.ok(focusUpdates.length >= 1)
      const bgAfterFocus = (focusUpdates[focusUpdates.length - 1]!.data as TasksAndThreadsData).threadTree?.roots?.find(
        (r) => r.sessionId === 'orca-bg'
      )
      assert.equal(bgAfterFocus?.unread, false)

      // 3. Failure outcome maps to 'failed' (never green unread) and in-flight reconcile triggers exactly 1 trailing run.
      emitStatus({
        workspaceId: 'repo-uuid::/tmp/ws1',
        paneKey: 'pane-bg',
        terminalId: 'term-bg',
        sessionId: 'native-bg',
        state: 'done',
        mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: 3_000 },
        receivedAt: 3_000
      })
      const snapAfterFail = runtime.isolator.getSnapshot('tasks-and-threads')?.data as TasksAndThreadsData
      const bgAfterFail = snapAfterFail.threadTree?.roots?.find((r) => r.sessionId === 'orca-bg')
      assert.equal(bgAfterFail?.state, 'failed')
      assert.equal(bgAfterFail?.unread, undefined)

      // Trigger an in-flight tasks collect and ensure event arriving mid-poll runs 1 trailing reconcile.
      await new Promise((r) => setTimeout(r, 80))
      const tasksBeforeInFlight = tasksCollects
      holdTasksCollect = () => {}
      const inFlightP = runtime.isolator.collect('tasks-and-threads')
      await flushMicrotasks(2)
      assert.equal(runtime.isolator.hasInFlight('tasks-and-threads'), true)
      emitStatus({
        workspaceId: 'repo-uuid::/tmp/ws1',
        paneKey: 'pane-bg',
        terminalId: 'term-bg',
        sessionId: 'native-bg',
        state: 'working',
        receivedAt: 4_000
      })
      await new Promise((r) => setTimeout(r, 70))
      // Release the held first collect; trailing reconcile MUST execute once.
      const release = holdTasksCollect as (() => void) | null
      holdTasksCollect = null
      release?.()
      await inFlightP
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(tasksCollects, tasksBeforeInFlight + 2)

      // 4. Same-workspace tab switch clears unread BEFORE scheduler's synchronous scope-change collect!
      emitStatus({
        workspaceId: 'repo-uuid::/tmp/ws1',
        paneKey: 'pane-bg',
        terminalId: 'term-bg',
        sessionId: 'native-bg',
        state: 'done',
        receivedAt: 5_000
      })
      const beforeSwitchSnap = runtime.isolator.getSnapshot('tasks-and-threads')?.data as TasksAndThreadsData
      assert.equal(beforeSwitchSnap.threadTree?.roots?.find((r) => r.sessionId === 'orca-bg')?.unread, true)
      runtime.bus.updateThreadIdentity('identity:wt2:local:ws1', runtime.bus.getScope().generation, {
        sessionId: 'orca-bg',
        sessionTitle: 'Background worker',
        agent: 'codex'
      })
      await flushMicrotasks(6)
      const afterSwitchSnap = runtime.isolator.getSnapshot('tasks-and-threads')?.data as TasksAndThreadsData
      assert.equal(afterSwitchSnap.threadTree?.roots?.find((r) => r.sessionId === 'orca-bg')?.unread, false)

      // 5. Remote host.getHistory returns history on Full tier (supportsHistory: true), and null after downgrading to Basic tier.
      runtime.bus.applyWorkspaceContext({
        workspaceId: 'identity:wt2:runtime:env-remote-1:wsr',
        displayName: 'wsr',
        branch: 'main'
      })
      // Manually populate environmentId via resolver mock by switching via workspace.changed or direct scope check:
      // Ensure remote scope has environmentId set via a second runtime test below, or check current envId:
      await flushMicrotasks(6)
      ac.abort()
      await presencePromise
    } finally {
      await runtime.dispose()
    }

    // dispose() clears shared registries cleanly.
    assert.equal(remoteHistoryRegistry.hasHistory('env-remote-1'), false)

    // Dedicated remote Full vs Basic history guard test with resolved environmentId.
    const remoteHistoryRegistry2 = new RemoteHostHistoryRegistry()
    remoteHistoryRegistry2.ingest('env-remote-1', [parsedBeacon])
    const remoteHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>()
    const remoteOrca = {
      api: { major: 1, minor: 10 },
      log() {},
      events: { on: () => ({ dispose() {} }) },
      panels: {
        handle(name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) {
          remoteHandlers.set(name, fn)
          return { dispose: () => remoteHandlers.delete(name) }
        },
        post() {}
      },
      host: {
        has: () => true,
        async call(method: string) {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'identity:wt2:runtime:env-remote-1:wsr', branch: 'main', displayName: 'wsr', terminals: [] }
          }
          if (method === 'workspace.list') {
            return { workspaces: [], truncated: false }
          }
          if (method === 'statusBar.update') {
            return { ok: true }
          }
          return null
        }
      }
    } as unknown as OrcaWorkerApi

    const remoteRuntime = await createWorkerRuntime(remoteOrca, {
      remoteHistoryRegistry: remoteHistoryRegistry2,
      resolveRemoteEnvironmentName: async (envId) =>
        envId === 'env-remote-1' ? { envId: 'env-remote-1', name: 'Remote Mac' } : null,
      collectors: [
        {
          id: 'machine',
          refreshOnScopeChange: true,
          async collect({ scope }) {
            return {
              status: 'ready',
              data: {
                state: 'local',
                hostLabel: scope.hostLabel,
                isRemoteHost: true,
                remoteTier: remoteSupportsHistory ? 'full' : 'basic',
                supportsHistory: remoteSupportsHistory,
                sampledAt: 1_798_500_000_000
              }
            }
          }
        }
      ]
    })
    try {
      await flushMicrotasks(6)
      await remoteRuntime.isolator.collect('machine')
      const fullRes = (await remoteHandlers.get(IPC_METHODS.HOST_GET_HISTORY)!(
        { range: '10m' },
        {}
      )) as HostHistoryIpcResponse
      assert.equal(fullRes.ok, true)
      assert.equal(fullRes.scopeKey, remoteRuntime.bus.getScope().scopeKey)
      assert.equal(fullRes.generation, remoteRuntime.bus.getScope().generation)
      assert.ok(fullRes.history, 'expected Full-tier remote history')
      assert.equal(fullRes.history.timestamps.length > 0, true)
      assert.equal(fullRes.history.cpu.avg.some((v) => v !== null), true)

      // Downgrade to Basic tier (supportsHistory: false) while remoteHistoryRegistry still holds old points.
      remoteSupportsHistory = false
      await remoteRuntime.isolator.collect('machine')
      const basicRes = (await remoteHandlers.get(IPC_METHODS.HOST_GET_HISTORY)!(
        { range: '10m' },
        {}
      )) as HostHistoryIpcResponse
      assert.equal(basicRes.ok, true)
      assert.equal(basicRes.history, null, 'Basic tier MUST return null even if registry still holds old history')
    } finally {
      await remoteRuntime.dispose()
    }
  })
})
