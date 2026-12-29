import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { GLOBAL_SCOPE_KEY, type BlockId, type BlockSnapshot, type BlockView } from '../../src/core/block-contract.ts'
import { IPC_EVENTS, IPC_METHODS } from '../../src/core/ipc.ts'
import { clampPercent, renderMeterBar } from '../../src/panel/components/meter-bar.ts'
import { PanelShell, type PanelBridge, type PanelDisposable } from '../../src/panel/index.ts'

class FakeElement {
  readonly tagName: string
  className = ''
  hidden = false
  style: Record<string, string> = {}
  children: FakeElement[] = []
  parentNode: FakeElement | null = null
  private _textContent = ''
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<() => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent
    }
    return this._textContent + this.children.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.children = []
    this._textContent = String(value)
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) {
      child.parentNode.removeChild(child)
    }
    child.parentNode = this
    this.children.push(child)
    return child
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    if (child.parentNode) {
      child.parentNode.removeChild(child)
    }
    child.parentNode = this
    if (!ref) {
      this.children.push(child)
      return child
    }
    const idx = this.children.indexOf(ref)
    if (idx === -1) {
      this.children.push(child)
    } else {
      this.children.splice(idx, 0, child)
    }
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child)
    if (idx !== -1) {
      this.children.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  click(): void {
    const list = this.listeners.get('click') ?? []
    for (const fn of list) {
      fn()
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      if (predicate(node)) {
        out.push(node)
      }
      for (const child of node.children) {
        walk(child)
      }
    }
    walk(this)
    return out
  }

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | null {
    return this.findAll(predicate)[0] ?? null
  }
}

function createFakeDocument(): { doc: Document; createRoot: () => FakeElement } {
  const doc = {
    createElement(tag: string) {
      return new FakeElement(tag)
    }
  } as unknown as Document
  return {
    doc,
    createRoot: () => new FakeElement('main')
  }
}

interface RecordedRequest {
  readonly name: string
  readonly input: unknown
  readonly signal?: AbortSignal
}

function createMockBridge(options?: {
  onRequest?: (req: RecordedRequest) => Promise<unknown>
}): {
  bridge: PanelBridge
  requests: RecordedRequest[]
  emit: (event: string, payload: unknown) => void
} {
  const requests: RecordedRequest[] = []
  const handlers = new Map<string, Set<(payload: unknown) => void>>()

  const bridge: PanelBridge = {
    request(name, input, reqOptions) {
      const req: RecordedRequest = { name, input, signal: reqOptions?.signal }
      requests.push(req)
      if (options?.onRequest) {
        return options.onRequest(req)
      }
      return Promise.resolve(null)
    },
    on(event, handler): PanelDisposable {
      let set = handlers.get(event)
      if (!set) {
        set = new Set()
        handlers.set(event, set)
      }
      set.add(handler)
      return {
        dispose() {
          set?.delete(handler)
        }
      }
    }
  }

  return {
    bridge,
    requests,
    emit(event, payload) {
      const set = handlers.get(event)
      if (!set) {
        return
      }
      for (const fn of set) {
        fn(payload)
      }
    }
  }
}

function makeSnapshot<T>(
  blockId: BlockId,
  data: T | null,
  overrides: Partial<BlockSnapshot<T>> = {}
): BlockSnapshot<T> {
  return {
    blockId,
    status: 'ready',
    scopeKey: 'local::ws-1::sess-1',
    generation: 1,
    version: 1,
    updatedAt: 1_000,
    data,
    ...overrides
  }
}

function makeTextView(id: BlockId, title: string, doc: Document): BlockView<{ text: string }> {
  return {
    id,
    title,
    render(container, snapshot) {
      const p = doc.createElement('p')
      p.className = 'test-view-text'
      p.textContent = snapshot.data?.text ?? ''
      container.appendChild(p)
    }
  }
}

describe('PanelShell error boundary & staleness guard', () => {
  it('isolates a crashing block view without affecting sibling blocks', () => {
    const { doc, createRoot } = createFakeDocument()
    const root = createRoot()
    const { bridge } = createMockBridge()

    const views: Partial<Record<BlockId, BlockView<any>>> = {
      context: {
        id: 'context',
        title: 'Context',
        render(container) {
          const partial = doc.createElement('span')
          partial.textContent = 'partial-before-crash'
          container.appendChild(partial)
          throw new Error('context boom')
        }
      },
      quota: makeTextView('quota', 'Quota', doc),
      machine: makeTextView('machine', 'Machine', doc)
    }

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views,
      documentRef: doc
    })

    const okA = shell.renderBlock('context', makeSnapshot('context', { text: 'a' }))
    const okB = shell.renderBlock('quota', makeSnapshot('quota', { text: '95% left' }))
    const okC = shell.renderBlock('machine', makeSnapshot('machine', { text: 'CPU 18%' }))

    assert.equal(okA, false)
    assert.equal(okB, true)
    assert.equal(okC, true)

    const contextSection = root.findOne((el) => el.getAttribute('data-block-id') === 'context')
    const quotaSection = root.findOne((el) => el.getAttribute('data-block-id') === 'quota')
    const machineSection = root.findOne((el) => el.getAttribute('data-block-id') === 'machine')

    assert.ok(contextSection)
    assert.equal(contextSection.hidden, false)
    assert.equal(contextSection.getAttribute('data-status'), 'error')
    assert.equal(contextSection.textContent.includes('partial-before-crash'), false)
    assert.equal(contextSection.textContent.includes('context boom'), true)
    assert.ok(contextSection.findOne((el) => el.getAttribute('data-action') === 'retry'))

    assert.ok(quotaSection)
    assert.equal(quotaSection.getAttribute('data-status'), 'ready')
    assert.equal(quotaSection.textContent.includes('95% left'), true)

    assert.ok(machineSection)
    assert.equal(machineSection.getAttribute('data-status'), 'ready')
    assert.equal(machineSection.textContent.includes('CPU 18%'), true)

    shell.dispose()
  })

  it('ignores out-of-order snapshots from older generations', () => {
    const { doc, createRoot } = createFakeDocument()
    const root = createRoot()
    const { bridge, emit } = createMockBridge()

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: {
        quota: makeTextView('quota', 'Quota', doc)
      },
      documentRef: doc
    })

    assert.equal(
      shell.renderBlock(
        'quota',
        makeSnapshot('quota', { text: 'gen-2-fresh' }, { generation: 2, version: 1 })
      ),
      true
    )

    // Older generation via direct renderBlock
    assert.equal(
      shell.renderBlock(
        'quota',
        makeSnapshot('quota', { text: 'gen-1-stale' }, { generation: 1, version: 99 })
      ),
      false
    )

    // Same generation but older version
    assert.equal(
      shell.renderBlock(
        'quota',
        makeSnapshot('quota', { text: 'gen-2-old-v' }, { generation: 2, version: 0 })
      ),
      false
    )

    const quotaSection = root.findOne((el) => el.getAttribute('data-block-id') === 'quota')
    assert.ok(quotaSection)
    assert.equal(quotaSection.textContent.includes('gen-2-fresh'), true)
    assert.equal(quotaSection.textContent.includes('gen-1-stale'), false)
    assert.equal(quotaSection.textContent.includes('gen-2-old-v'), false)

    // Also verify listener path ignores stale generation and accepts newer generation
    const sub = shell.start()
    return sub.then(() => {
      emit(IPC_EVENTS.BLOCK_UPDATED, {
        snapshot: makeSnapshot('quota', { text: 'event-stale' }, { generation: 1, version: 100 })
      })
      assert.equal(quotaSection.textContent.includes('event-stale'), false)
      assert.equal(quotaSection.textContent.includes('gen-2-fresh'), true)

      emit(IPC_EVENTS.BLOCK_UPDATED, {
        snapshot: makeSnapshot('quota', { text: 'gen-3-new' }, { generation: 3, version: 1 })
      })
      assert.equal(quotaSection.textContent.includes('gen-3-new'), true)
      shell.dispose()
    })
  })

  it('hides blocks with hidden status and triggers single-block refresh on Retry click', async () => {
    const { doc, createRoot } = createFakeDocument()
    const root = createRoot()
    const refreshCalls: unknown[] = []

    const { bridge } = createMockBridge({
      onRequest(req) {
        if (req.name === IPC_METHODS.BLOCK_REFRESH) {
          refreshCalls.push(req.input)
          return Promise.resolve({
            ok: true,
            snapshot: makeSnapshot(
              'machine',
              { text: 'recovered' },
              { generation: 1, version: 2 }
            )
          })
        }
        return Promise.resolve(null)
      }
    })

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: {
        machine: makeTextView('machine', 'Machine', doc)
      },
      documentRef: doc
    })

    shell.renderBlock(
      'issues-and-prs',
      makeSnapshot('issues-and-prs', null, { status: 'hidden', generation: 1, version: 1 })
    )
    const issuesSection = root.findOne(
      (el) => el.getAttribute('data-block-id') === 'issues-and-prs'
    )
    assert.ok(issuesSection)
    assert.equal(issuesSection.hidden, true)
    assert.equal(issuesSection.getAttribute('hidden'), '')
    assert.equal(issuesSection.getAttribute('data-status'), 'hidden')

    shell.renderBlock(
      'machine',
      makeSnapshot('machine', null, {
        status: 'degraded',
        degradedReason: 'remote host unsupported',
        generation: 1,
        version: 1
      })
    )
    const machineSection = root.findOne((el) => el.getAttribute('data-block-id') === 'machine')
    assert.ok(machineSection)
    assert.equal(machineSection.hidden, false)
    assert.equal(machineSection.getAttribute('data-status'), 'degraded')

    const retryBtn = machineSection.findOne((el) => el.getAttribute('data-action') === 'retry')
    assert.ok(retryBtn)
    retryBtn.click()
    await Promise.resolve()
    await Promise.resolve()

    assert.deepEqual(refreshCalls, [{ blockId: 'machine' }])
    assert.equal(machineSection.getAttribute('data-status'), 'ready')
    assert.equal(machineSection.textContent.includes('recovered'), true)

    shell.dispose()
  })

  it('renews ui.presence leases with incrementing leaseGeneration until dispose', async () => {
    const { doc, createRoot } = createFakeDocument()
    const root = createRoot()
    let presenceCount = 0
    const leases: Array<{ clientId: string; leaseGeneration: number; pollMs: number }> = []
    let finishSecond: (() => void) | null = null

    const { bridge } = createMockBridge({
      onRequest(req) {
        if (req.name === IPC_METHODS.SNAPSHOT_GET_ALL) {
          return Promise.resolve({
            scope: {
              workspaceId: 'ws-1',
              workspaceName: 'orca-summary-card',
              workspacePath: null,
              branch: 'main',
              hostId: 'local',
              hostLabel: 'local',
              isRemote: false,
              sessionId: null,
              sessionTitle: null,
              agent: null,
              scopeKey: 'local::ws-1::workspace',
              generation: 1
            },
            snapshots: {}
          })
        }
        if (req.name === IPC_METHODS.PRESENCE) {
          presenceCount += 1
          const body = req.input as { clientId: string; leaseGeneration: number; pollMs: number }
          leases.push(body)
          if (presenceCount === 1) {
            return Promise.resolve({
              ok: true,
              clientId: body.clientId,
              leaseGeneration: body.leaseGeneration,
              activePanels: 1
            })
          }
          return new Promise((_, reject) => {
            finishSecond = () => reject(new Error('aborted'))
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true
            })
          })
        }
        return Promise.resolve(null)
      }
    })

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      documentRef: doc,
      clientId: 'test-panel-1',
      pollMs: 18_000,
      presenceTimeoutMs: 24_000
    })

    await shell.start()
    await Promise.resolve()

    assert.equal(leases.length, 2)
    assert.deepEqual(leases[0], {
      clientId: 'test-panel-1',
      leaseGeneration: 0,
      pollMs: 18_000
    })
    assert.deepEqual(leases[1], {
      clientId: 'test-panel-1',
      leaseGeneration: 1,
      pollMs: 18_000
    })

    shell.dispose()
    const loop = shell.getPresenceLoopPromise()
    if (loop) {
      await loop
    }
    assert.equal(finishSecond !== null, true)
  })

  it('safely isolates null-prototype throws, clears stale workspace DOM on scope switch, and recovers after worker restart', async () => {
    const { doc, createRoot } = createFakeDocument()
    const root = createRoot()
    let currentRuntimeId = 'rt-1'
    let snapshotCalls = 0

    const { bridge, emit } = createMockBridge({
      onRequest(req) {
        if (req.name === IPC_METHODS.SNAPSHOT_GET_ALL) {
          snapshotCalls += 1
          return Promise.resolve({
            runtimeId: currentRuntimeId,
            scope: {
              runtimeId: currentRuntimeId,
              workspaceId: currentRuntimeId === 'rt-1' ? 'ws-a' : 'ws-fresh',
              workspaceName: currentRuntimeId === 'rt-1' ? 'alpha' : 'fresh-after-restart',
              workspacePath: null,
              branch: 'main',
              hostId: 'local',
              hostLabel: 'local',
              hostConfirmedLocal: true,
              isRemote: false,
              sessionId: null,
              sessionTitle: null,
              agent: null,
              scopeKey: currentRuntimeId === 'rt-1' ? 'local::ws-a::workspace' : 'local::ws-fresh::workspace',
              generation: currentRuntimeId === 'rt-1' ? 5 : 1
            },
            snapshots: {
              context: makeSnapshot(
                'context',
                { text: currentRuntimeId === 'rt-1' ? 'alpha-data' : 'restarted-gen1-data' },
                {
                  scopeKey: currentRuntimeId === 'rt-1' ? 'local::ws-a::workspace' : 'local::ws-fresh::workspace',
                  generation: currentRuntimeId === 'rt-1' ? 5 : 1,
                  version: 1
                }
              ),
              quota: makeSnapshot(
                'quota',
                { text: 'global-quota-89%' },
                {
                  scopeKey: GLOBAL_SCOPE_KEY,
                  generation: currentRuntimeId === 'rt-1' ? 5 : 1,
                  version: 1
                }
              )
            }
          })
        }
        if (req.name === IPC_METHODS.PRESENCE) {
          return new Promise((_resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return Promise.resolve(null)
      }
    })

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: {
        context: makeTextView('context', 'Context', doc),
        quota: makeTextView('quota', 'Quota', doc),
        machine: {
          id: 'machine',
          title: 'Machine',
          render() {
            throw Object.create(null)
          }
        }
      },
      documentRef: doc
    })

    await shell.start()

    // Null-prototype throw must not escape renderBlock.
    assert.equal(
      shell.renderBlock(
        'machine',
        makeSnapshot('machine', { text: 'x' }, { scopeKey: 'local::ws-a::workspace', generation: 5, version: 1 })
      ),
      false
    )
    const machineSection = root.findOne((el) => el.getAttribute('data-block-id') === 'machine')!
    assert.equal(machineSection.getAttribute('data-status'), 'error')

    // Switching workspace A -> B clears A's context DOM immediately while keeping global quota intact.
    const contextSection = root.findOne((el) => el.getAttribute('data-block-id') === 'context')!
    const quotaSection = root.findOne((el) => el.getAttribute('data-block-id') === 'quota')!
    assert.match(contextSection.textContent, /alpha-data/)
    assert.match(quotaSection.textContent, /global-quota-89%/)

    emit(IPC_EVENTS.SCOPE_CHANGED, {
      runtimeId: 'rt-1',
      scope: {
        runtimeId: 'rt-1',
        workspaceId: 'ws-b',
        workspaceName: 'beta',
        workspacePath: null,
        branch: 'feat',
        hostId: 'local',
        hostLabel: 'local',
        hostConfirmedLocal: true,
        isRemote: false,
        sessionId: null,
        sessionTitle: null,
        agent: null,
        scopeKey: 'local::ws-b::workspace',
        generation: 6
      }
    })
    assert.equal(contextSection.hidden, false)
    assert.equal(contextSection.getAttribute('data-stale'), 'true')
    assert.equal(contextSection.getAttribute('inert'), '')
    assert.equal(quotaSection.hidden, false)
    assert.equal(quotaSection.getAttribute('data-stale'), null)
    assert.match(quotaSection.textContent, /global-quota-89%/)

    // Worker restarts with a new runtimeId (generation resets to 1): PanelShell must reset stamps and render gen=1.
    currentRuntimeId = 'rt-2'
    emit(IPC_EVENTS.BLOCK_UPDATED, {
      runtimeId: 'rt-2',
      snapshot: makeSnapshot(
        'context',
        { text: 'restarted-gen1-data' },
        { scopeKey: 'local::ws-fresh::workspace', generation: 1, version: 1 }
      )
    })
    await Promise.resolve()
    await Promise.resolve()

    assert.ok(snapshotCalls >= 2)
    assert.equal(contextSection.hidden, false)
    assert.match(contextSection.textContent, /restarted-gen1-data/)

    // Long 296-char scopeKey snapshot is accepted verbatim without truncation mismatch.
    const longScopeKey = `local::proj::/${'nested-dir/'.repeat(24)}workspace::workspace`
    assert.ok(longScopeKey.length > 280)
    emit(IPC_EVENTS.SCOPE_CHANGED, {
      runtimeId: 'rt-2',
      scope: {
        runtimeId: 'rt-2',
        workspaceId: 'ws-long',
        workspaceName: 'deep-ws',
        workspacePath: null,
        branch: 'main',
        hostId: 'local',
        hostLabel: 'local',
        hostConfirmedLocal: true,
        isRemote: false,
        sessionId: null,
        sessionTitle: null,
        agent: null,
        scopeKey: longScopeKey,
        generation: 2
      }
    })
    emit(IPC_EVENTS.BLOCK_UPDATED, {
      runtimeId: 'rt-2',
      snapshot: makeSnapshot(
        'context',
        { text: 'deep-path-ok' },
        { scopeKey: longScopeKey, generation: 2, version: 1 }
      )
    })
    assert.equal(contextSection.hidden, false)
    assert.match(contextSection.textContent, /deep-path-ok/)

    // Late event from retired rt-1 must be ignored (never triggers false restart or wipes rt-2).
    emit(IPC_EVENTS.BLOCK_UPDATED, {
      runtimeId: 'rt-1',
      snapshot: makeSnapshot(
        'context',
        { text: 'ghost-from-rt1' },
        { scopeKey: 'local::ws-a::workspace', generation: 99, version: 99 }
      )
    })
    assert.match(contextSection.textContent, /deep-path-ok/)
    assert.equal(contextSection.textContent.includes('ghost-from-rt1'), false)
    shell.dispose()
  })

  it('ignores delayed snapshot.getAll and block.refresh responses from a retired pre-restart worker', async () => {
    const { doc, createRoot } = createFakeDocument()
    const root = createRoot()
    let resolveStaleGetAll!: (val: unknown) => void
    let resolveStaleRefresh!: (val: unknown) => void
    let getAllCount = 0

    const { bridge, emit } = createMockBridge({
      onRequest(req) {
        if (req.name === IPC_METHODS.SNAPSHOT_GET_ALL) {
          getAllCount += 1
          if (getAllCount === 1) {
            return new Promise((resolve) => {
              resolveStaleGetAll = resolve
            })
          }
          return Promise.resolve({
            runtimeId: 'rt-2',
            scope: {
              runtimeId: 'rt-2',
              workspaceId: 'ws-2',
              workspaceName: 'fresh-ws',
              workspacePath: null,
              branch: 'main',
              hostId: 'local',
              hostLabel: 'local',
              hostConfirmedLocal: true,
              isRemote: false,
              sessionId: null,
              sessionTitle: null,
              agent: null,
              scopeKey: 'local::ws-2::workspace',
              generation: 1
            },
            snapshots: {
              context: makeSnapshot(
                'context',
                { text: 'rt2-fresh' },
                { scopeKey: 'local::ws-2::workspace', generation: 1, version: 1 }
              )
            }
          })
        }
        if (req.name === IPC_METHODS.BLOCK_REFRESH) {
          return new Promise((resolve) => {
            resolveStaleRefresh = resolve
          })
        }
        if (req.name === IPC_METHODS.PRESENCE) {
          return new Promise((_resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return Promise.resolve(null)
      }
    })

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: { context: makeTextView('context', 'Context', doc) },
      documentRef: doc
    })

    // Start initial load (in flight against rt-1) and also launch a block.refresh against rt-1.
    const startPromise = shell.start()
    const refreshPromise = shell.requestBlockRefresh('context')

    // First learn rt-1 via event, then restart to rt-2 while both rt-1 requests are still in flight.
    emit(IPC_EVENTS.BLOCK_UPDATED, {
      runtimeId: 'rt-1',
      snapshot: makeSnapshot('context', { text: 'rt1-initial' }, { generation: 1, version: 1 })
    })
    emit(IPC_EVENTS.BLOCK_UPDATED, {
      runtimeId: 'rt-2',
      snapshot: makeSnapshot('context', { text: 'rt2-fresh' }, { scopeKey: 'local::ws-2::workspace', generation: 1, version: 1 })
    })
    await Promise.resolve()
    await Promise.resolve()

    // Now the stale rt-1 snapshot.getAll and block.refresh finally resolve; both MUST be ignored.
    resolveStaleGetAll({
      runtimeId: 'rt-1',
      scope: {
        runtimeId: 'rt-1',
        workspaceId: 'ws-old',
        workspaceName: 'old-ws',
        workspacePath: null,
        branch: 'main',
        hostId: 'local',
        hostLabel: 'local',
        hostConfirmedLocal: true,
        isRemote: false,
        sessionId: null,
        sessionTitle: null,
        agent: null,
        scopeKey: 'local::ws-old::workspace',
        generation: 10
      },
      snapshots: {
        context: makeSnapshot('context', { text: 'stale-getAll-rt1' }, { scopeKey: 'local::ws-old::workspace', generation: 10, version: 1 })
      }
    })
    resolveStaleRefresh({
      ok: true,
      runtimeId: 'rt-1',
      snapshot: makeSnapshot('context', { text: 'stale-refresh-rt1' }, { scopeKey: 'local::ws-old::workspace', generation: 10, version: 2 })
    })
    await Promise.all([startPromise, refreshPromise])

    const contextSection = root.findOne((el) => el.getAttribute('data-block-id') === 'context')!
    assert.match(contextSection.textContent, /rt2-fresh/)
    assert.equal(contextSection.textContent.includes('stale-getAll-rt1'), false)
    assert.equal(contextSection.textContent.includes('stale-refresh-rt1'), false)
    shell.dispose()
  })
})

describe('renderMeterBar', () => {
  it('clamps percentages, positions countdown marker, and escapes HTML via textContent', () => {
    assert.equal(clampPercent(-15), 0)
    assert.equal(clampPercent(42.5), 42.5)
    assert.equal(clampPercent(150), 100)
    assert.equal(clampPercent(Number.NaN), 0)

    const { doc } = createFakeDocument()
    const rawLabel = '<img src=x onerror=alert(1)>'
    const el = renderMeterBar({
      label: rawLabel,
      percent: 135,
      valueText: '100% · 3d 18h',
      markerPercent: -20,
      tone: 'danger',
      tooltip: 'Quota critical',
      documentRef: doc
    }) as unknown as FakeElement

    assert.equal(el.className, 'sc-meter-row sc-tone-danger')
    assert.equal(el.getAttribute('data-tone'), 'danger')
    assert.equal(el.getAttribute('title'), 'Quota critical')

    const labelEl = el.findOne((node) => node.className === 'sc-meter-label')
    assert.ok(labelEl)
    assert.equal(labelEl.textContent, rawLabel)
    assert.equal(labelEl.children.length, 0)

    const fillEl = el.findOne((node) => node.className === 'sc-meter-fill')
    assert.ok(fillEl)
    assert.equal(fillEl.style.width, '100%')

    const markerEl = el.findOne((node) => node.className === 'sc-meter-marker')
    assert.ok(markerEl)
    assert.equal(markerEl.style.left, '0%')

    const valueEl = el.findOne((node) => node.className === 'sc-meter-value')
    assert.ok(valueEl)
    assert.equal(valueEl.textContent, '100% · 3d 18h')

    const noMarker = renderMeterBar({
      label: 'CPU',
      percent: 20,
      valueText: '20%',
      documentRef: doc
    }) as unknown as FakeElement
    assert.equal(
      noMarker.findOne((node) => node.className === 'sc-meter-marker'),
      null
    )
    assert.equal(noMarker.getAttribute('data-tone'), 'normal')
    assert.equal(
      noMarker.findOne((node) => node.className === 'sc-meter-track')?.getAttribute('aria-label'),
      'CPU'
    )

    const withAriaLabel = renderMeterBar({
      label: 'Gemini 5h',
      ariaLabel: 'Gemini Models · Five Hour',
      percent: 80,
      valueText: '80%',
      documentRef: doc
    }) as unknown as FakeElement
    assert.equal(
      withAriaLabel.findOne((node) => node.className === 'sc-meter-label')?.textContent,
      'Gemini 5h'
    )
    assert.equal(
      withAriaLabel
        .findOne((node) => node.className === 'sc-meter-track')
        ?.getAttribute('aria-label'),
      'Gemini Models · Five Hour'
    )
  })
})

describe('HTML panel browser-import hygiene', () => {
  it('transitively imports zero Node built-in modules from src/panel/index.ts', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    const entryFile = path.join(repoRoot, 'src/panel/index.ts')
    const visited = new Set<string>()
    const queue = [entryFile]
    const nodeBuiltinPattern =
      /^(?:node:|fs(?:\/.*)?$|path$|os$|child_process$|crypto$|http$|https$|net$|tls$|stream$|url$|util$|worker_threads$|sqlite$)/

    // Match runtime static imports / re-exports (skipping `import type` / `export type`).
    const specifierPattern =
      /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/g

    const offenders: string[] = []

    while (queue.length > 0) {
      const current = queue.pop()!
      if (visited.has(current)) {
        continue
      }
      visited.add(current)

      const source = readFileSync(current, 'utf8')
      for (const match of source.matchAll(specifierPattern)) {
        const spec = match[1]
        if (!spec) {
          continue
        }
        if (nodeBuiltinPattern.test(spec)) {
          offenders.push(`${path.relative(repoRoot, current)} -> ${spec}`)
          continue
        }
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(current), spec)
          if (resolved.endsWith('.ts') || resolved.endsWith('.js')) {
            queue.push(resolved)
          }
        }
      }
    }

    assert.ok(visited.size >= 5, `Expected to traverse panel module graph, visited ${visited.size}`)
    assert.deepEqual(
      offenders,
      [],
      `Browser panel bundle must not import Node built-ins:\n${offenders.join('\n')}`
    )
  })
})
