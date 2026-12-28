import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { BlockCollector } from '../../src/core/block-contract.ts'
import { IPC_METHODS, type SnapshotGetAllResponse } from '../../src/core/ipc.ts'
import { PanelShell, type PanelBridge } from '../../src/panel/index.ts'
import { createWorkerRuntime } from '../../src/worker/index.ts'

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
      runtime.dispose()
    }
  })
})
