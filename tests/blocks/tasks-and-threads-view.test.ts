import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import {
  buildScopeKey,
  PANEL_BLOCK_IDS,
  type ActiveScope,
  type BlockCollectContext,
  type BlockCollector,
  type BlockId,
  type BlockSnapshot,
  type SharedReadBus
} from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import { FaultIsolator } from '../../src/core/fault-isolator.ts'
import { createTasksAndThreadsCollector } from '../../src/blocks/tasks-and-threads/collector.ts'
import { OrchestrationDbReader } from '../../src/blocks/tasks-and-threads/orchestration-db.ts'
import { SessionDbReader } from '../../src/blocks/tasks-and-threads/session-db.ts'
import { ForkReverseIndexCache } from '../../src/blocks/tasks-and-threads/thread-tree-collector.ts'
import type {
  AgentListEntry,
  TasksAndThreadsData
} from '../../src/blocks/tasks-and-threads/types.ts'
import { createTasksAndThreadsView } from '../../src/blocks/tasks-and-threads/view.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

class FakeElement {
  readonly tagName: string
  className = ''
  style: Record<string, string> = {}
  children: FakeElement[] = []
  private _textContent = ''
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<() => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent
    }
    return this._textContent + this.children.map((c) => c.textContent).join('')
  }

  set textContent(value: string) {
    this.children = []
    this._textContent = String(value)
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
    this.children.push(child)
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child)
    if (idx !== -1) {
      this.children.splice(idx, 1)
    }
    return child
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) {
      listener()
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const results: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      if (predicate(node)) {
        results.push(node)
      }
      for (const child of node.children) {
        walk(child)
      }
    }
    walk(this)
    return results
  }

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | null {
    return this.findAll(predicate)[0] ?? null
  }
}

function makeFakeDocument(): Document {
  return {
    createElement: (tag: string) => new FakeElement(tag) as unknown as HTMLElement,
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag) as unknown as HTMLElement
  } as unknown as Document
}

function makeScope(overrides: Partial<ActiveScope> = {}): ActiveScope {
  const hostId = overrides.hostId ?? 'local'
  const workspaceId = overrides.workspaceId === undefined ? 'ws-1' : overrides.workspaceId
  const sessionId = overrides.sessionId === undefined ? 'sess-cur' : overrides.sessionId
  return {
    runtimeId: 'rt-test',
    workspaceId,
    workspaceName: 'acme-app',
    workspacePath: '/tmp/acme-app',
    branch: 'main',
    hostId,
    hostLabel: 'local',
    isRemote: false,
    hostConfirmedLocal: true,
    sessionId,
    sessionTitle: 'Current chat',
    agent: 'antigravity',
    scopeKey: buildScopeKey({ hostId, workspaceId, sessionId }),
    generation: 1,
    ...overrides
  }
}

function makeFakeBus(scope: ActiveScope): SharedReadBus {
  return {
    getScope: () => scope,
    onScopeChange: () => () => {},
    updateThreadIdentity: () => false,
    getQuotaSummary: () => null,
    setQuotaSummary: () => {},
    onQuotaSummaryChange: () => () => {}
  }
}

function makeCtx(scope: ActiveScope, manual = false): BlockCollectContext {
  return {
    scope,
    signal: new AbortController().signal,
    bus: makeFakeBus(scope),
    manual
  }
}

function createFullSessionDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT,
      epoch TEXT,
      last_sequence INTEGER,
      context_boundary INTEGER
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      sequence_index INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      root INTEGER NOT NULL DEFAULT 1,
      kind TEXT,
      producer_agent_id TEXT,
      producer_parent_ref TEXT,
      lifecycle_state TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX journal_items_status_tool
      ON journal_items(session_id, epoch, sequence, sequence_index, ordinal)
      WHERE hidden = 0 AND root = 1 AND kind IN ('tool-call', 'diff');
    CREATE INDEX journal_items_root_position
      ON journal_items(session_id, epoch, sequence, sequence_index, ordinal)
      WHERE hidden = 0 AND root = 1;
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE journal_item_subagent_names (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      subagent_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      sequence_index INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX journal_item_subagent_names_visible
      ON journal_item_subagent_names(session_id, epoch, subagent_id, sequence, sequence_index, ordinal)
      WHERE hidden = 0;
  `)
  return db
}

describe('Block 4 (Batch 5.3): Tasks & Threads integration, view & 7-block fault injection', () => {
  it('shares one SessionDbReader cycle, filters lineage from Side chats for strict siblings, overlays live states, and skips DB on remote workspaces', async () => {
    const dir = makeTempDir('tt-integrated-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createFullSessionDb(dbPath)
    try {
      writer
        .prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
        .run('sess-cur', 'ws-1', 'epoch-uuid-1', 10, 0)
      writer
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, sequence, sequence_index, hidden, root, kind, payload_json) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)'
        )
        .run(
          'sess-cur',
          'epoch-uuid-1',
          'item-1',
          1,
          2,
          0,
          'tool-call',
          JSON.stringify({
            body: {
              kind: 'tool-call',
              name: 'update_steps',
              state: 'completed',
              input: {
                steps: [
                  { title: 'Build session DB adapter', status: 'done' },
                  { title: 'Wire Thread Tree & Side chats', status: 'in_progress' }
                ]
              }
            }
          })
        )
      writer
        .prepare('INSERT INTO agent_session_records VALUES (?, ?)')
        .run(
          'sess-root',
          JSON.stringify({
            sessionId: 'sess-root',
            conversationName: 'Root Leader',
            location: { workspaceId: 'ws-1' }
          })
        )
      writer
        .prepare('INSERT INTO agent_session_records VALUES (?, ?)')
        .run(
          'sess-cur',
          JSON.stringify({
            sessionId: 'sess-cur',
            conversationName: 'Current Worker',
            location: { workspaceId: 'ws-1' },
            forkedFrom: { sessionId: 'sess-root', plainName: 'Root Leader' }
          })
        )
      writer
        .prepare('INSERT INTO agent_session_records VALUES (?, ?)')
        .run(
          'sess-child',
          JSON.stringify({
            sessionId: 'sess-child',
            conversationName: 'Child Subworker',
            location: { workspaceId: 'ws-1' },
            forkedFrom: { sessionId: 'sess-cur', plainName: 'Current Worker' }
          })
        )

      const agents: AgentListEntry[] = [
        { terminalId: 't-root', title: 'Root Leader', agent: 'antigravity', state: 'waiting', stateStartedAt: 100, sessionId: 'sess-root' },
        { terminalId: 't-cur', title: 'Current Worker', agent: 'antigravity', state: 'working', stateStartedAt: 200, sessionId: 'sess-cur' },
        { terminalId: 't-child', title: 'Child Subworker', agent: 'antigravity', state: 'working', stateStartedAt: 300, sessionId: 'sess-child' },
        { terminalId: 't-sib', title: 'Sibling Docs Chat', agent: 'codex', state: 'done', stateStartedAt: 400, sessionId: 'sess-sibling' }
      ]

      let fingerprintChecks = 0
      const sessionDbReader = new SessionDbReader({
        dbPath,
        fingerprintFn: () => {
          fingerprintChecks += 1
          return 'stable-fp'
        }
      })
      const forkIndexCache = new ForkReverseIndexCache()

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: { listAgents: async () => agents },
        sessionDbReader,
        forkIndexCache
      })

      const res = await collector.collect(makeCtx(makeScope({ sessionId: 'sess-cur' })))
      assert.equal(res.status, 'ready')
      // Only 1 fingerprint check for BOTH Current Task & Thread Tree in one shared cycle!
      assert.equal(fingerprintChecks, 1)
      assert.equal(res.data?.currentTask?.completed, 1)
      assert.equal(res.data?.currentTask?.total, 2)
      assert.equal(res.data?.currentTask?.currentStepTitle, 'Wire Thread Tree & Side chats')

      // Option A unified workspace Thread Tree: forked chats sit under their parent inside Thread Tree
      // (anchored at L1 root `sess-root`), independent sibling chats sit as sibling L1 roots, and sideChats is null.
      assert.equal(res.data?.sideChats, null)
      assert.ok(res.data?.threadTree)
      assert.equal(res.data.threadTree.depth, 2)
      assert.equal(res.data.threadTree.ancestors.length, 0)
      assert.equal(res.data.threadTree.current.sessionId, 'sess-root')
      const curNode = res.data.threadTree.current.children.find((c) => c.sessionId === 'sess-cur')
      assert.ok(curNode)
      assert.equal(curNode.isCurrent, true)
      assert.equal(curNode.isFork, true)
      const childNode = curNode.children.find((c) => c.sessionId === 'sess-child')
      assert.ok(childNode)
      assert.equal(childNode.isFork, true)
      assert.equal(childNode.state, 'working')
      const rootIds = (res.data.threadTree.roots ?? []).map((r) => r.sessionId).sort()
      assert.deepEqual(rootIds, ['sess-root', 'sess-sibling'])

      // Remote workspace skips local DB completely (no extra fingerprint check) and surfaces remote chats as roots.
      fingerprintChecks = 0
      const remoteRes = await collector.collect(
        makeCtx(makeScope({ isRemote: true, hostConfirmedLocal: false, sessionId: 'sess-cur' }))
      )
      assert.equal(fingerprintChecks, 0)
      assert.equal(remoteRes.status, 'ready')
      assert.equal(remoteRes.data?.currentTask, null)
      assert.equal(remoteRes.data?.sideChats, null)
      assert.ok((remoteRes.data?.threadTree?.roots?.length ?? 0) >= 1)

      collector.dispose?.()
    } finally {
      writer.close()
    }
  })

  it('isolates failures independently across currentTask, sideChats, and threadTree', async () => {
    const collector = createTasksAndThreadsCollector({
      sideChatsHost: {
        listAgents: async () => [
          { terminalId: 't-1', title: 'Sibling Chat', agent: 'codex', state: 'working', stateStartedAt: 100, sessionId: 'sess-sib' }
        ]
      },
      collectCurrentTask: async () => {
        throw new Error('current task failed')
      },
      collectThreadTree: async () => ({
        depth: 2,
        ancestors: [{ sessionId: 'root', title: 'Root' }],
        current: {
          sessionId: 'sess-cur',
          title: 'Current',
          state: 'working',
          isCurrent: true,
          kind: 'session',
          children: []
        }
      })
    })

    const res = await collector.collect(makeCtx(makeScope()))
    assert.equal(res.status, 'degraded')
    assert.equal(res.degradedReason, 'Current Task unavailable')
    assert.equal(res.data?.currentTask, null)
    assert.equal(res.data?.sideChats, null)
    assert.equal(res.data?.threadTree?.depth, 2)
    assert.ok(res.data?.threadTree?.roots?.some((r) => r.sessionId === 'sess-sib'))
  })

  it('renders divider only when both groups exist, expands Current Task, folds L5 ancestors per Plan A, and preserves PanelShell banners', () => {
    const doc = makeFakeDocument()
    const view = createTasksAndThreadsView(doc)
    const container = new FakeElement('div')

    const shellBanner = new FakeElement('div')
    shellBanner.className = 'sc-block-degraded'
    shellBanner.textContent = 'Partial warning'
    container.appendChild(shellBanner)

    const l5Data: TasksAndThreadsData = {
      currentTask: {
        completed: 1,
        total: 3,
        currentStepTitle: 'Verify fault isolation',
        steps: [
          { title: 'Step 1', status: 'done' },
          { title: 'Verify fault isolation', status: 'in_progress' },
          { title: 'Failed check', status: 'failed' }
        ]
      },
      sideChats: {
        items: [
          {
            id: 'sib-1',
            title: 'docs-sync',
            agent: 'codex',
            state: 'done',
            stateStartedAt: 10,
            sessionId: 'sib-1',
            terminalId: 't1'
          }
        ],
        totalCount: 1,
        truncated: false
      },
      threadTree: {
        depth: 5,
        ancestors: [
          { sessionId: 'l1', title: 'L1 Root' },
          { sessionId: 'l2', title: 'L2 Mid A' },
          { sessionId: 'l3', title: 'L3 Mid B' },
          { sessionId: 'l4', title: 'L4 Parent' }
        ],
        current: {
          sessionId: 'l5',
          title: 'L5 Current',
          state: 'working',
          isCurrent: true,
          kind: 'session',
          children: [
            {
              sessionId: 'sub-1',
              title: 'research-agent',
              state: 'waiting',
              kind: 'subagent',
              children: []
            }
          ]
        }
      }
    }

    const snap: BlockSnapshot<TasksAndThreadsData> = {
      blockId: 'tasks-and-threads',
      status: 'degraded',
      scopeKey: 'local::ws-1::l5',
      generation: 1,
      version: 1,
      updatedAt: Date.now(),
      data: l5Data,
      degradedReason: 'Partial warning'
    }

    const helpers = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }

    view.render(container as unknown as HTMLElement, snap, helpers)

    // PanelShell banner preserved and divider rendered between upper & lower groups.
    assert.ok(container.findOne((el) => el.className.includes('sc-block-degraded')))
    assert.ok(container.findOne((el) => el.className === 'sc-divider'))

    // Plan A folding on L5: shows L1 Root, folded toggle "... (2 ancestors, click to expand)", and L4 Parent.
    const foldBtn = container.findOne((el) => el.getAttribute('data-action') === 'toggle-ancestors')
    assert.ok(foldBtn)
    assert.equal(foldBtn.textContent, '... (2 ancestors, click to expand)')
    assert.equal(container.findAll((el) => el.className === 'sc-tree-ancestor-row').length, 2)

    // Clicking expand unfolds all 4 ancestors.
    foldBtn.click()
    assert.equal(container.findAll((el) => el.className === 'sc-tree-ancestor-row').length, 4)

    // Current Task is collapsed by default, previewing ONLY the active in_progress step.
    const collapsedSteps = container.findAll(
      (el) => el.tagName === 'LI' && el.className.includes('sc-current-task-step')
    )
    assert.equal(collapsedSteps.length, 1)
    assert.equal(collapsedSteps[0]?.getAttribute('data-status'), 'in_progress')
    assert.equal(collapsedSteps[0]?.findOne((el) => el.getAttribute('data-icon') === 'play')?.tagName, 'SVG')

    // Expanding Current Task reveals all 3 steps with SVG icons (no [x]/[ ]/[!] text markers).
    const taskToggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-current-task')
    assert.ok(taskToggle)
    taskToggle.click()
    const expandedSteps = container.findAll(
      (el) => el.tagName === 'LI' && el.className.includes('sc-current-task-step')
    )
    assert.equal(expandedSteps.length, 3)
    assert.equal(container.findOne((el) => el.className === 'sc-current-task-subtitle'), null)
    assert.equal(expandedSteps[0]?.findOne((el) => el.getAttribute('data-icon') === 'check')?.tagName, 'SVG')
    assert.equal(expandedSteps[1]?.findOne((el) => el.getAttribute('data-icon') === 'play')?.tagName, 'SVG')
    assert.equal(expandedSteps[2]?.findOne((el) => el.getAttribute('data-icon') === 'alert')?.tagName, 'SVG')
    assert.equal(expandedSteps[2]?.textContent.includes('[!]'), false)

    // Collapsing again returns to the 1-row active in_progress step preview.
    taskToggle.click()
    assert.equal(
      container.findAll((el) => el.tagName === 'LI' && el.className.includes('sc-current-task-step')).length,
      1
    )

    // When only lower group (Thread Tree) exists, divider is omitted.
    view.render(
      container as unknown as HTMLElement,
      {
        ...snap,
        version: 2,
        data: { currentTask: null, sideChats: null, threadTree: l5Data.threadTree }
      },
      helpers
    )
    assert.equal(container.findOne((el) => el.className === 'sc-divider'), null)
    // Re-render replaced only our own root and still preserved PanelShell banner.
    assert.equal(container.findAll((el) => el.getAttribute('data-tasks-and-threads-root') === 'true').length, 1)
    assert.ok(container.findOne((el) => el.className.includes('sc-block-degraded')))
  })

  it('7-block fault-injection: throwing, timing-out, or oversized block never degrades sibling blocks', async () => {
    const bus = new ContextBus('rt-7block')
    const isolator = new FaultIsolator(bus)
    const allSevenIds: readonly BlockId[] = [...PANEL_BLOCK_IDS, 'status-bar']
    assert.equal(allSevenIds.length, 7)

    // Fault inject 3 different failure modes across 3 blocks while keeping 4 blocks healthy.
    for (const id of allSevenIds) {
      const collector: BlockCollector = {
        id,
        timeoutMs: id === 'machine' ? 30 : 1_000,
        async collect() {
          if (id === 'issues-and-prs') {
            throw new Error('injected throw')
          }
          if (id === 'machine') {
            await new Promise((resolve) => setTimeout(resolve, 150))
            return { status: 'ready', data: { late: true } }
          }
          if (id === 'workspace-repos') {
            return { status: 'ready', data: { giant: 'x'.repeat(40_000) } }
          }
          return { status: 'ready', data: { ok: id } }
        }
      }
      isolator.register(collector)
    }

    await Promise.all(allSevenIds.map((id) => isolator.collect(id)))

    assert.equal(isolator.getSnapshot('issues-and-prs')?.status, 'error')
    assert.equal(isolator.getSnapshot('machine')?.status, 'error')
    assert.equal(isolator.getSnapshot('workspace-repos')?.status, 'degraded')
    assert.equal(isolator.getSnapshot('workspace-repos')?.truncated, true)

    // All 4 remaining blocks remain completely healthy and unaffected.
    for (const healthyId of ['context', 'tasks-and-threads', 'quota', 'status-bar'] as const) {
      const snap = isolator.getSnapshot(healthyId)
      assert.equal(snap?.status, 'ready', `Expected ${healthyId} to remain ready`)
      assert.deepEqual(snap?.data, { ok: healthyId })
    }

    isolator.dispose()
    bus.dispose()
  })

  it('excludes deep/out-of-window descendants from Side chats via PK walk, isolates oversized Thread Tree before IPC, and avoids All done on truncated tasks', async () => {
    const dir = makeTempDir('tt-pk-lineage-ipc-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createFullSessionDb(dbPath)
    try {
      // Create a 16-level deep descendant chain under sess-cur AND push sess-old-child out of ForkReverseIndexCache(maxForkRows=2).
      writer
        .prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
        .run('sess-cur', 'ws-1', 'epoch-deep', 5, 0)
      writer
        .prepare('INSERT INTO agent_session_records VALUES (?, ?)')
        .run(
          'sess-cur',
          JSON.stringify({ conversationName: 'Root Current', location: { workspaceId: 'ws-1' } })
        )
      writer
        .prepare('INSERT INTO agent_session_records VALUES (?, ?)')
        .run(
          'sess-old-child',
          JSON.stringify({
            conversationName: 'Old Forked Child',
            location: { workspaceId: 'ws-1' },
            forkedFrom: { sessionId: 'sess-cur' }
          })
        )
      let prev = 'sess-cur'
      for (let d = 1; d <= 15; d += 1) {
        const sid = `sess-depth-${d}`
        writer
          .prepare('INSERT INTO agent_session_records VALUES (?, ?)')
          .run(
            sid,
            JSON.stringify({
              conversationName: `Depth ${d}`,
              location: { workspaceId: 'ws-1' },
              forkedFrom: { sessionId: prev }
            })
          )
        prev = sid
      }

      const reader = new SessionDbReader({ dbPath })
      // Fork index capped at 2 rows so sess-old-child is NOT in the display tree!
      const tinyForkCache = new ForkReverseIndexCache({ maxForkRows: 2 })
      const collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            { terminalId: 't-old', title: 'Old Forked Child', agent: 'codex', state: 'working', stateStartedAt: 10, sessionId: 'sess-old-child' },
            { terminalId: 't-deep', title: 'Depth 15', agent: 'codex', state: 'working', stateStartedAt: 20, sessionId: 'sess-depth-15' },
            { terminalId: 't-sib', title: 'True Sibling', agent: 'codex', state: 'done', stateStartedAt: 30, sessionId: 'sess-true-sibling' }
          ]
        },
        sessionDbReader: reader,
        forkIndexCache: tinyForkCache
      })

      const res = await collector.collect(makeCtx(makeScope({ sessionId: 'sess-cur' })))
      assert.equal(res.status, 'ready')
      // Unified workspace Thread Tree keeps sideChats null and surfaces out-of-window / sibling sessions as roots.
      assert.equal(res.data?.sideChats, null)
      const rootIds = (res.data?.threadTree?.roots ?? []).map((r) => r.sessionId).sort()
      assert.ok(rootIds.includes('sess-cur'))
      assert.ok(rootIds.includes('sess-true-sibling'))
      assert.ok(rootIds.includes('sess-old-child'))
      assert.ok(rootIds.includes('sess-depth-15'))
      assert.equal(
        res.data?.threadTree?.roots?.find((r) => r.sessionId === 'sess-old-child')?.isFork,
        true
      )
      assert.equal(
        res.data?.threadTree?.roots?.find((r) => r.sessionId === 'sess-depth-15')?.isFork,
        true
      )
      assert.equal(
        res.data?.threadTree?.roots?.find((r) => r.sessionId === 'sess-true-sibling')?.isFork,
        undefined
      )
      collector.dispose?.()
    } finally {
      writer.close()
    }

    // Truncated Current Task collapsed shows "Summary incomplete", NOT "All done".
    const doc = makeFakeDocument()
    const view = createTasksAndThreadsView(doc)
    const container = new FakeElement('div')
    view.render(
      container as unknown as HTMLElement,
      {
        blockId: 'tasks-and-threads',
        status: 'ready',
        scopeKey: 'local::ws-1::trunc',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: {
          currentTask: {
            completed: 1,
            total: 1,
            currentStepTitle: null,
            steps: [{ title: 'Done step', status: 'done' }],
            truncated: true,
            incompleteReason: 'Task history exceeded read budget'
          },
          sideChats: null,
          threadTree: null
        }
      },
      {
        openExternal: async () => ({ opened: true }),
        requestRefresh: async () => {},
        getStorage: async () => null,
        setStorage: async () => {}
      }
    )
    // Already collapsed by default with no active step -> shows Summary incomplete immediately.
    assert.equal(
      container.findOne((el) => el.className === 'sc-current-task-subtitle')?.textContent,
      'Summary incomplete'
    )

    // Pre-IPC selective eviction: oversized Current Task is dropped while small healthy Thread Tree survives!
    const selectiveCollector = createTasksAndThreadsCollector({
      sideChatsHost: { listAgents: async () => [] },
      collectCurrentTask: async () => ({
        completed: 0,
        total: 30,
        currentStepTitle: 'Huge task',
        steps: Array.from({ length: 30 }, (_, idx) => ({
          title: `Step ${idx}: ${'Z'.repeat(1_200)}`,
          status: 'pending' as const
        }))
      }),
      collectThreadTree: async () => ({
        depth: 2,
        ancestors: [{ sessionId: 'root', title: 'Root' }],
        current: {
          sessionId: 'cur',
          title: 'Small Healthy Tree',
          state: 'working',
          isCurrent: true,
          kind: 'session',
          children: []
        }
      })
    })
    const selectiveRes = await selectiveCollector.collect(makeCtx(makeScope()))
    assert.equal(selectiveRes.status, 'degraded')
    assert.equal(selectiveRes.data?.currentTask, null)
    assert.equal(selectiveRes.data?.threadTree?.current.title, 'Small Healthy Tree')
  })

  it('maps Orca provider native session IDs via adopted_native_id to exclude self/lineage, enrich sibling titles, and overlay Thread Tree live states', async () => {
    const dir = makeTempDir('tt-native-id-map-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = new DatabaseSync(dbPath)
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE journal_chat_state (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT,
          epoch TEXT,
          last_sequence INTEGER,
          context_boundary INTEGER
        );
        CREATE TABLE journal_items (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          item_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0,
          root INTEGER NOT NULL DEFAULT 1,
          kind TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL,
          adopted_native_id TEXT GENERATED ALWAYS AS (
            CASE WHEN json_valid(record_json) THEN COALESCE(
              json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'),
              json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
              json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')) END
          ) VIRTUAL
        );
        CREATE INDEX agent_session_records_adopted_native
          ON agent_session_records(adopted_native_id);
        CREATE TABLE journal_item_subagent_names (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          subagent_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          ordinal INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0
        );
      `)

      writer
        .prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
        .run('orca-cur', 'ws-1', 'epoch-1', 10, 0)
      writer
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'orca-cur',
          JSON.stringify({
            conversationName: 'Current Active Chat',
            location: { workspaceId: 'ws-1' },
            providerHandleChain: [{ handle: { nativeId: 'native-cur-123' } }]
          })
        )
      writer
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'orca-child',
          JSON.stringify({
            conversationName: 'Forked Child Chat',
            location: { workspaceId: 'ws-1' },
            forkedFrom: { sessionId: 'orca-cur' },
            providerHandleChain: [{ handle: { nativeId: 'native-child-456' } }]
          })
        )
      writer
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'orca-sibling',
          JSON.stringify({
            conversationName: 'Real Sibling Chat',
            location: { workspaceId: 'ws-1' },
            providerHandleChain: [{ handle: { nativeId: 'native-sibling-789' } }]
          })
        )

      const reader = new SessionDbReader({ dbPath })
      const collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          // Orca host `agents.list` sends `title: null` and provider native IDs in `sessionId` for chat tabs.
          listAgents: async () => [
            {
              terminalId: null,
              title: null,
              agent: 'antigravity',
              state: 'working',
              stateStartedAt: 300,
              sessionId: 'native-cur-123'
            },
            {
              terminalId: null,
              title: null,
              agent: 'codex',
              state: 'blocked',
              stateStartedAt: 200,
              sessionId: 'native-child-456'
            },
            {
              terminalId: null,
              title: null,
              agent: 'claude',
              state: 'done',
              stateStartedAt: 100,
              sessionId: 'native-sibling-789'
            }
          ]
        },
        sessionDbReader: reader
      })

      const res = await collector.collect(makeCtx(makeScope({ sessionId: 'orca-cur' })))
      assert.equal(res.status, 'ready')
      // Forked child hangs under current node inside unified Thread Tree; sibling sits as a second L1 root.
      assert.equal(res.data?.sideChats, null)
      assert.ok(res.data?.threadTree)
      assert.equal(res.data.threadTree.current.sessionId, 'orca-cur')
      assert.equal(res.data.threadTree.current.state, 'working')
      const forkedNode = res.data.threadTree.current.children.find((c) => c.sessionId === 'orca-child')
      assert.ok(forkedNode)
      assert.equal(forkedNode.title, 'Forked Child Chat')
      assert.equal(forkedNode.isFork, true)
      assert.equal(forkedNode.resumeSessionId, 'native-child-456')
      assert.equal(forkedNode.canResume, true)
      assert.equal(forkedNode.state, 'waiting')

      const siblingRoot = res.data.threadTree.roots?.find((r) => r.sessionId === 'orca-sibling')
      assert.ok(siblingRoot)
      assert.equal(siblingRoot.title, 'Real Sibling Chat')
      assert.equal(siblingRoot.isFork, undefined)
      assert.equal(siblingRoot.resumeSessionId, 'native-sibling-789')
      assert.equal(siblingRoot.canResume, true)

      // Single-chat workspace with ONLY the active chat returns status: 'hidden' (no bogus Side chat row).
      const soloCollector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            {
              terminalId: null,
              title: null,
              agent: 'antigravity',
              state: 'working',
              stateStartedAt: 300,
              sessionId: 'native-cur-123'
            }
          ]
        },
        sessionDbReader: new SessionDbReader({ dbPath })
      })
      // Remove forked child so session has no tree and no other chats.
      writer.prepare('DELETE FROM agent_session_records WHERE session_id = ?').run('orca-child')
      const soloRes = await soloCollector.collect(makeCtx(makeScope({ sessionId: 'orca-cur' })))
      assert.equal(soloRes.status, 'hidden')
      assert.equal(soloRes.data, null)
      collector.dispose?.()
      soloCollector.dispose?.()
    } finally {
      writer.close()
    }
  })

  it('guards against missing adopted_native index, duplicate native IDs regardless of row order, and rotated historical handles on forked children', async () => {
    const dir = makeTempDir('tt-native-edge-cases-')
    const dbNoIdxPath = path.join(dir, 'no-index.db')
    const dbNoIdx = new DatabaseSync(dbNoIdxPath)
    try {
      // Virtual adopted_native_id column exists WITHOUT the supporting index -> must NOT scan!
      dbNoIdx.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE journal_chat_state (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT,
          epoch TEXT,
          last_sequence INTEGER,
          context_boundary INTEGER
        );
        CREATE TABLE journal_items (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          item_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0,
          root INTEGER NOT NULL DEFAULT 1,
          kind TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL,
          adopted_native_id TEXT GENERATED ALWAYS AS (
            CASE WHEN json_valid(record_json) THEN json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId') END
          ) VIRTUAL
        );
        CREATE TABLE journal_item_subagent_names (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          subagent_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          ordinal INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0
        );
      `)
      const noIdxReader = new SessionDbReader({ dbPath: dbNoIdxPath })
      const schemaProbe = await noIdxReader.readSessionCycle('any', (ctx) => ctx.schema, { force: true })
      assert.equal(schemaProbe.ok, true)
      if (schemaProbe.ok) {
        assert.equal(schemaProbe.value.hasAdoptedNativeId, true)
        assert.equal(schemaProbe.value.hasAdoptedNativeIndex, false)
      }
    } finally {
      dbNoIdx.close()
    }

    // Duplicate non-unique adopted_native_id + rotated historical handle on a forked child
    const dbDupPath = path.join(dir, 'dup-and-rotated.db')
    const dbDup = new DatabaseSync(dbDupPath)
    try {
      dbDup.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE journal_chat_state (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT,
          epoch TEXT,
          last_sequence INTEGER,
          context_boundary INTEGER
        );
        CREATE TABLE journal_items (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          item_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0,
          root INTEGER NOT NULL DEFAULT 1,
          kind TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL,
          adopted_native_id TEXT GENERATED ALWAYS AS (
            CASE WHEN json_valid(record_json) THEN json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId') END
          ) VIRTUAL
        );
        CREATE INDEX agent_session_records_adopted_native
          ON agent_session_records(adopted_native_id);
        CREATE TABLE journal_item_subagent_names (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          subagent_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          ordinal INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0
        );
      `)
      dbDup
        .prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
        .run('orca-root', 'ws-1', 'epoch-1', 5, 0)
      dbDup
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run('orca-root', JSON.stringify({ conversationName: 'Root', location: { workspaceId: 'ws-1' } }))
      // Forked child has BOTH a historical handle ('native-old') and a latest handle ('native-shared')
      dbDup
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'orca-forked-child',
          JSON.stringify({
            conversationName: 'Forked Child',
            location: { workspaceId: 'ws-1' },
            forkedFrom: { sessionId: 'orca-root' },
            providerHandleChain: [
              { handle: { nativeId: 'native-old' } },
              { handle: { nativeId: 'native-shared' } }
            ]
          })
        )
      // Unrelated session inserted AFTER forked child shares the same latest adopted_native_id ('native-shared')!
      dbDup
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'orca-unrelated',
          JSON.stringify({
            conversationName: 'Unrelated Collision',
            location: { workspaceId: 'ws-1' },
            providerHandleChain: [{ handle: { nativeId: 'native-shared' } }]
          })
        )

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            { terminalId: null, title: null, agent: 'codex', state: 'working', stateStartedAt: 20, sessionId: 'native-shared' },
            { terminalId: null, title: null, agent: 'codex', state: 'waiting', stateStartedAt: 15, sessionId: 'native-old' }
          ]
        },
        sessionDbReader: new SessionDbReader({ dbPath: dbDupPath })
      })

      const res = await collector.collect(makeCtx(makeScope({ sessionId: 'orca-root' })))
      assert.equal(res.status, 'ready')
      // Forked child hangs cleanly under orca-root inside unified Thread Tree; duplicate/rotated handles never duplicate it.
      assert.equal(res.data?.sideChats, null)
      assert.ok(res.data?.threadTree)
      assert.equal(
        res.data.threadTree.current.children.some((c) => c.sessionId === 'orca-forked-child' && c.isFork === true),
        true
      )
      collector.dispose?.()
    } finally {
      dbDup.close()
    }
  })

  it('invalidates combined cache immediately on orchestration.db WAL-only changes, excludes >40 lineage members from Side chats, and skips orchestration.db on remote scopes', async () => {
    const dir = makeTempDir('tt-dual-wal-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createFullSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE INDEX idx_dispatch_active_creator_orca_session
          ON dispatch_contexts(creator_orca_session_id)
          WHERE status IN ('pending', 'dispatched');
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(
        'sess-lead',
        'ws-1',
        'epoch-1',
        10,
        0
      )
      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-lead',
        JSON.stringify({ conversationName: 'Leader', location: { workspaceId: 'ws-1' } })
      )

      // Seed 50 completed children (> 40 display cap) plus 1 conflict child.
      odb.exec('BEGIN')
      for (let i = 1; i <= 50; i += 1) {
        odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run(`t-done-${i}`, `Done ${i}`, `Done Worker ${i}`)
        odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
          `d-done-${i}`,
          `t-done-${i}`,
          'sess-lead',
          `sess-done-${i}`,
          'succeeded'
        )
        odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
          `d-done-${i}`,
          'ws-1',
          'stopped'
        )
      }
      odb.exec('COMMIT')

      // Conflict child: wd.worktree_id === 'ws-1', missing record location, journal_chat_state.workspace_id === 'ws-other'.
      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-conflict',
        JSON.stringify({ conversationName: 'Other Workspace Child' })
      )
      sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(
        'sess-conflict',
        'ws-other',
        'epoch-1',
        5,
        0
      )
      odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run('t-conf', 'Conflict', 'Conflict Worker')
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-conf',
        't-conf',
        'sess-lead',
        'sess-conflict',
        'dispatched'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run('d-conf', 'ws-1', 'ready')

      const agents: AgentListEntry[] = [
        { terminalId: 't-1', title: 'Done 1', agent: 'codex', state: 'done', stateStartedAt: 10, sessionId: 'sess-done-1' },
        { terminalId: 't-2', title: 'Late Active', agent: 'codex', state: 'working', stateStartedAt: 20, sessionId: 'sess-wal-child' },
        { terminalId: 't-3', title: 'True Sibling', agent: 'codex', state: 'done', stateStartedAt: 30, sessionId: 'sess-sibling' }
      ]

      let orchFpChecks = 0
      const orchReader = new OrchestrationDbReader({
        dbPath: orchDbPath,
        fingerprintFn: (p) => {
          orchFpChecks += 1
          return `${orchFpChecks > 0 ? p : ''}:${odb.prepare('SELECT COUNT(*) AS c FROM dispatch_contexts').iterate().next().value?.c ?? 0}`
        }
      })
      const sessionReader = new SessionDbReader({
        dbPath: sessionDbPath,
        fingerprintFn: () => 'session-db-unchanged'
      })

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: { listAgents: async () => agents },
        sessionDbReader: sessionReader,
        orchestrationDbReader: orchReader
      })

      // First collect: sess-wal-child is NOT yet dispatched -> appears as sibling root in Thread Tree!
      // sess-done-1 IS beyond the 40-node cap -> MUST NOT duplicate as a sibling root!
      // sess-conflict MUST NOT appear in Thread Tree!
      const r1 = await collector.collect(makeCtx(makeScope({ sessionId: 'sess-lead' })))
      assert.equal(r1.status, 'ready')
      assert.equal(r1.data?.sideChats, null)
      assert.equal(r1.data?.threadTree?.truncated, true)
      assert.equal((r1.data?.threadTree?.current.children.length ?? 0) <= 39, true)
      assert.equal(
        r1.data?.threadTree?.current.children.some((c) => c.sessionId === 'sess-conflict'),
        false
      )
      assert.deepEqual(
        (r1.data?.threadTree?.roots ?? [])
          .filter((r) => r.sessionId !== 'sess-lead')
          .map((r) => r.sessionId)
          .sort(),
        ['sess-sibling', 'sess-wal-child']
      )

      // WAL-only commit on orchestration.db while agent-session-domain.db fingerprint is COMPLETELY UNCHANGED!
      odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run('t-wal', 'WAL Active', 'WAL Worker')
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-wal',
        't-wal',
        'sess-lead',
        'sess-wal-child',
        'dispatched'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run('d-wal', 'ws-1', 'ready')

      const r2 = await collector.collect(makeCtx(makeScope({ sessionId: 'sess-lead' })))
      assert.equal(r2.status, 'ready')
      // Active child appears at TOP of Thread Tree immediately (zero 30s stale lag)!
      assert.equal(r2.data?.threadTree?.current.children[0]?.sessionId, 'sess-wal-child')
      assert.equal(r2.data?.threadTree?.current.children[0]?.state, 'working')
      // AND sibling roots immediately exclude sess-wal-child!
      assert.deepEqual(
        (r2.data?.threadTree?.roots ?? [])
          .filter((r) => r.sessionId !== 'sess-lead')
          .map((r) => r.sessionId),
        ['sess-sibling']
      )

      // Remote workspace MUST make zero orchestration.db fingerprint checks or reads!
      const checksBeforeRemote = orchFpChecks
      const rRemote = await collector.collect(
        makeCtx(makeScope({ sessionId: 'sess-lead', isRemote: true, hostConfirmedLocal: false }))
      )
      assert.equal(orchFpChecks, checksBeforeRemote)
      assert.equal(rRemote.data?.sideChats, null)

      collector.dispose?.()
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('folds completed children behind Show N completed while keeping active children (and parents with active descendants) expanded, and renders crisp ▾/▸ arrows', () => {
    const doc = makeFakeDocument()
    const view = createTasksAndThreadsView(doc)
    const container = new FakeElement('div')

    const data: TasksAndThreadsData = {
      currentTask: {
        completed: 0,
        total: 1,
        currentStepTitle: 'Ship tree',
        steps: [{ title: 'Ship tree', status: 'in_progress' }]
      },
      sideChats: null,
      threadTree: {
        depth: 1,
        ancestors: [],
        current: {
          sessionId: 'cur-1',
          title: 'Current Leader',
          state: 'working',
          isCurrent: true,
          kind: 'session',
          children: [
            {
              sessionId: 'child-working',
              title: 'Working Child',
              state: 'working',
              kind: 'session',
              children: []
            },
            {
              sessionId: 'child-done-with-active-grandchild',
              title: 'Done Parent With Active Grandchild',
              state: 'done',
              kind: 'session',
              children: [
                {
                  sessionId: 'grandchild-waiting',
                  title: 'Waiting Grandchild',
                  state: 'waiting',
                  kind: 'session',
                  children: []
                },
                {
                  sessionId: 'grandchild-done',
                  title: 'Done Grandchild',
                  state: 'done',
                  kind: 'session',
                  children: []
                }
              ]
            },
            {
              sessionId: 'child-done-1',
              title: 'Completed Child 1',
              state: 'done',
              kind: 'session',
              children: []
            },
            {
              sessionId: 'child-done-2',
              title: 'Completed Child 2',
              state: 'done',
              kind: 'session',
              children: []
            }
          ]
        }
      }
    }

    const snap: BlockSnapshot<TasksAndThreadsData> = {
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-1::cur-1',
      generation: 1,
      version: 1,
      updatedAt: Date.now(),
      data
    }

    const helpers = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }

    view.render(container as unknown as HTMLElement, snap, helpers)

    // Current Task defaults to collapsed (chevron-right SVG); clicking expands to chevron-down SVG.
    const arrowIcon = () =>
      container.findOne((el) => el.className === 'sc-current-task-arrow')?.children[0]
    assert.equal(arrowIcon()?.getAttribute('data-icon'), 'chevron-right')
    container.findOne((el) => el.getAttribute('data-action') === 'toggle-current-task')?.click()
    assert.equal(arrowIcon()?.getAttribute('data-icon'), 'chevron-down')

    // Active child & parent with active grandchild render immediately; purely done children are folded!
    assert.ok(container.findOne((el) => el.getAttribute('data-session-id') === 'child-working'))
    assert.ok(
      container.findOne((el) => el.getAttribute('data-session-id') === 'child-done-with-active-grandchild')
    )
    assert.ok(container.findOne((el) => el.getAttribute('data-session-id') === 'grandchild-waiting'))
    assert.equal(container.findOne((el) => el.getAttribute('data-session-id') === 'child-done-1'), null)
    assert.equal(container.findOne((el) => el.getAttribute('data-session-id') === 'child-done-2'), null)
    assert.equal(container.findOne((el) => el.getAttribute('data-session-id') === 'grandchild-done'), null)

    // Expand root closed toggle -> shows 2 closed children and button flips to Hide closed.
    const rootToggle = container.findOne(
      (el) =>
        el.getAttribute('data-action') === 'toggle-completed-children' &&
        el.getAttribute('data-parent-session-id') === 'cur-1'
    )
    assert.ok(rootToggle)
    assert.equal(rootToggle.textContent, 'Show 2 closed')
    rootToggle.click()

    assert.ok(container.findOne((el) => el.getAttribute('data-session-id') === 'child-done-1'))
    assert.ok(container.findOne((el) => el.getAttribute('data-session-id') === 'child-done-2'))
    // Grandchild closed toggle is still independent & collapsed.
    assert.equal(container.findOne((el) => el.getAttribute('data-session-id') === 'grandchild-done'), null)

    const rootToggleExpanded = container.findOne(
      (el) =>
        el.getAttribute('data-action') === 'toggle-completed-children' &&
        el.getAttribute('data-parent-session-id') === 'cur-1'
    )
    assert.equal(rootToggleExpanded?.textContent, 'Hide closed')

    // Open completed node (`state: 'done', isOpen: true`) stays visible while closed node (`isOpen: false`) folds.
    const openDoneTree: TasksAndThreadsData = {
      currentTask: null,
      sideChats: null,
      threadTree: {
        depth: 1,
        ancestors: [],
        current: {
          sessionId: 'cur-open-check',
          title: 'Leader',
          state: 'working',
          isCurrent: true,
          isOpen: true,
          kind: 'session',
          children: [
            {
              sessionId: 'done-but-open',
              title: 'Done But Open Tab',
              state: 'done',
              isOpen: true,
              kind: 'session',
              children: []
            },
            {
              sessionId: 'closed-tab',
              title: 'Closed Tab',
              state: 'done',
              isOpen: false,
              kind: 'session',
              children: []
            }
          ]
        }
      }
    }
    const openSnap: BlockSnapshot<TasksAndThreadsData> = {
      ...snap,
      scopeKey: 'local::ws-1::cur-open-check',
      version: 3,
      data: openDoneTree
    }
    view.render(container as unknown as HTMLElement, openSnap, helpers)
    assert.ok(container.findOne((el) => el.getAttribute('data-session-id') === 'done-but-open'))
    assert.equal(container.findOne((el) => el.getAttribute('data-session-id') === 'closed-tab'), null)
    assert.equal(
      container.findOne((el) => el.getAttribute('data-action') === 'toggle-completed-children')?.textContent,
      'Show 1 closed'
    )

    // Changing scopeKey resets expandedCompletedParentIds!
    view.render(
      container as unknown as HTMLElement,
      { ...snap, scopeKey: 'local::ws-1::cur-2', version: 2 },
      helpers
    )
    assert.equal(container.findOne((el) => el.getAttribute('data-session-id') === 'child-done-1'), null)
  })

  it('invalidates inner orchestration cache on session-DB conflict, preserves waiting oldest child among 50, traverses mixed dispatch/fork chains, excludes >100 & depth-11 dispatches, and supports workspacePath suffix fallback', async () => {
    const dir = makeTempDir('tt-review-r1-regressions-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createFullSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE INDEX idx_dispatch_active_creator_orca_session
          ON dispatch_contexts(creator_orca_session_id)
          WHERE status IN ('pending', 'dispatched');
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      const canonicalWs = 'github:acme/app::/tmp/acme-app'
      const insTask = odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)')
      const insDc = odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)')
      const insWd = odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)')
      const insRec = sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
      const insChat = sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')

      // 1. Current session has NO workspaceId in session DB -> must resolve via exact ::workspacePath suffix fallback!
      insRec.run('sess-lead', JSON.stringify({ conversationName: 'Leader NoWs' }))

      // 2. Seed 120 historical completed dispatches so #1 is beyond LIMIT 100 AND beyond 40-node display cap,
      // and #80 is within LIMIT 100 but older than 40 displayed children -> marked 'waiting' in agents.list!
      odb.exec('BEGIN')
      for (let i = 1; i <= 120; i += 1) {
        insTask.run(`t-h-${i}`, `Hist ${i}`, `Hist ${i}`)
        insDc.run(`d-h-${i}`, `t-h-${i}`, 'sess-lead', `sess-h-${i}`, 'succeeded')
        insWd.run(`d-h-${i}`, canonicalWs, 'stopped')
      }
      odb.exec('COMMIT')

      // 3. Depth-11 orchestration chain under sess-lead (depth 11 exceeds MAX_DESCENDANT_NEST_DEPTH=10).
      let deepParent = 'sess-lead'
      for (let d = 1; d <= 11; d += 1) {
        const sid = `sess-d-${d}`
        insTask.run(`t-d-${d}`, `Deep ${d}`, `Deep ${d}`)
        insDc.run(`d-d-${d}`, `t-d-${d}`, deepParent, sid, 'succeeded')
        insWd.run(`d-d-${d}`, canonicalWs, 'stopped')
        deepParent = sid
      }

      // 4. Mixed downward chains:
      //    (a) current --dispatched--> sess-disp-a --forked--> sess-disp-fork-grand
      //    (b) current --forked--> sess-fork-b --dispatched--> sess-fork-disp-grand
      insTask.run('t-da', 'Disp A', 'Disp A')
      insDc.run('d-da', 't-da', 'sess-lead', 'sess-disp-a', 'dispatched')
      insWd.run('d-da', canonicalWs, 'ready')
      insRec.run(
        'sess-disp-fork-grand',
        JSON.stringify({
          conversationName: 'Disp->Fork Grand',
          location: { workspaceId: canonicalWs },
          forkedFrom: { sessionId: 'sess-disp-a' }
        })
      )

      insRec.run(
        'sess-fork-b',
        JSON.stringify({
          conversationName: 'Fork B',
          location: { workspaceId: canonicalWs },
          forkedFrom: { sessionId: 'sess-lead' }
        })
      )
      insTask.run('t-fd', 'Fork->Disp Grand', 'Fork->Disp Grand')
      insDc.run('d-fd', 't-fd', 'sess-fork-b', 'sess-fork-disp-grand', 'dispatched')
      insWd.run('d-fd', canonicalWs, 'ready')

      // 5. Child that initially has no session-DB conflict (accepted on poll 1), then gets ws-other on poll 2!
      insTask.run('t-flip', 'Flip Child', 'Flip Child')
      insDc.run('d-flip', 't-flip', 'sess-lead', 'sess-flip-conflict', 'dispatched')
      insWd.run('d-flip', canonicalWs, 'ready')

      let sessionFp = 'sess-fp-1'
      const sessionReader = new SessionDbReader({
        dbPath: sessionDbPath,
        fingerprintFn: () => sessionFp
      })
      const orchReader = new OrchestrationDbReader({
        dbPath: orchDbPath,
        fingerprintFn: () => 'orch-fp-constant'
      })

      let agentsList: AgentListEntry[] = [
        // Oldest within LIMIT 100 (#71, older than 40 newest) is waiting -> MUST appear in Thread Tree!
        { terminalId: 't-wait', title: 'Hist 71', agent: 'codex', state: 'waiting', stateStartedAt: 10, sessionId: 'sess-h-71' },
        // #1 is beyond LIMIT 100 AND live waiting -> MUST be spliced into Thread Tree AND excluded from Side chats (never vanish from both!)
        { terminalId: 't-h1', title: 'Hist 1 Oldest', agent: 'codex', state: 'waiting', stateStartedAt: 11, sessionId: 'sess-h-1' },
        // Depth 11 descendant -> MUST STILL be excluded from Side chats!
        { terminalId: 't-d11', title: 'Deep 11', agent: 'codex', state: 'done', stateStartedAt: 12, sessionId: 'sess-d-11' },
        // Mixed grandchildren -> MUST be in Thread Tree AND excluded from Side chats!
        { terminalId: 't-df', title: 'Disp->Fork Grand', agent: 'codex', state: 'working', stateStartedAt: 13, sessionId: 'sess-disp-fork-grand' },
        { terminalId: 't-fd', title: 'Fork->Disp Grand', agent: 'codex', state: 'working', stateStartedAt: 14, sessionId: 'sess-fork-disp-grand' },
        // True sibling -> MUST remain in Side chats!
        { terminalId: 't-sib', title: 'True Sibling', agent: 'codex', state: 'done', stateStartedAt: 15, sessionId: 'sess-true-sib' }
      ]

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: { listAgents: async () => agentsList },
        sessionDbReader: sessionReader,
        orchestrationDbReader: orchReader
      })

      const scope = makeScope({
        sessionId: 'sess-lead',
        workspacePath: '/tmp/acme-app'
      })

      // Poll 1:
      const r1 = await collector.collect(makeCtx(scope, false))
      assert.equal(r1.status, 'ready')
      assert.ok(r1.data?.threadTree)
      const topChildren1 = r1.data.threadTree.current.children

      // High #3 & R2 High #1: BOTH waiting older child sess-h-71 AND beyond-LIMIT-100 waiting sess-h-1
      // MUST be present in Thread Tree (never dropped from both Thread Tree and Side chats)!
      const waiting71 = topChildren1.find((c) => c.sessionId === 'sess-h-71')
      assert.ok(waiting71)
      assert.equal(waiting71.state, 'waiting')
      const waiting1 = topChildren1.find((c) => c.sessionId === 'sess-h-1')
      assert.ok(waiting1)
      assert.equal(waiting1.state, 'waiting')
      assert.equal(waiting1.title, 'Hist 1 Oldest')

      // Mixed dispatch -> fork and fork -> dispatch chains are traversed inside unified Thread Tree!
      const dispA = topChildren1.find((c) => c.sessionId === 'sess-disp-a')
      assert.ok(dispA)
      assert.equal(
        dispA.children.some((c) => c.sessionId === 'sess-disp-fork-grand' && c.isFork === true),
        true
      )
      const forkB = topChildren1.find((c) => c.sessionId === 'sess-fork-b')
      assert.ok(forkB)
      assert.equal(forkB.isFork, true)
      assert.equal(
        forkB.children.some((c) => c.sessionId === 'sess-fork-disp-grand'),
        true
      )

      // True sibling appears as an independent L1 root in threadTree.roots; sideChats is null.
      assert.equal(r1.data.sideChats, null)
      assert.deepEqual(
        (r1.data.threadTree.roots ?? [])
          .filter((r) => r.sessionId !== 'sess-lead')
          .map((r) => r.sessionId),
        ['sess-true-sib']
      )

      // Initially sess-flip-conflict is accepted (no session-DB conflict yet).
      assert.equal(
        topChildren1.some((c) => c.sessionId === 'sess-flip-conflict'),
        true
      )

      // High #1: Now write a conflicting workspace B record ONLY into agent-session-domain.db
      // while orchestration.db fingerprint remains COMPLETELY UNCHANGED, and run a NORMAL poll (manual=false)!
      insChat.run('sess-flip-conflict', 'github:other/repo::/tmp/other', 'epoch-1', 1, 0)
      sessionFp = 'sess-fp-2'

      const r2 = await collector.collect(makeCtx(scope, false))
      assert.equal(r2.status, 'ready')
      assert.equal(
        r2.data?.threadTree?.current.children.some((c) => c.sessionId === 'sess-flip-conflict'),
        false
      )

      // High #3 cache-hit transition: with NO DB changes at all, sess-h-72 flips to 'waiting' in agents.list
      // and must IMMEDIATELY appear in Thread Tree without waiting for cache expiry!
      agentsList = [
        ...agentsList,
        { terminalId: 't-wait-72', title: 'Hist 72', agent: 'codex', state: 'waiting', stateStartedAt: 20, sessionId: 'sess-h-72' }
      ]
      const r3 = await collector.collect(makeCtx(scope, false))
      assert.equal(
        r3.data?.threadTree?.current.children.some(
          (c) => c.sessionId === 'sess-h-72' && c.state === 'waiting'
        ),
        true
      )

      collector.dispose?.()
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('rejects ambiguous same-assignee path-suffix matches, preserves exact 10th descendant level, and rejects conflicting multi-round parent dispatches regardless of order', async () => {
    const dir = makeTempDir('tt-review-r2-regressions-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createFullSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      // Case 1 (R2 High #2): Same assignee dispatched twice with A::/tmp/a and B::/tmp/a while session DB has NO workspaceId.
      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-ambig',
        JSON.stringify({ conversationName: 'Ambiguous Leader' })
      )
      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-ambig-fork',
        JSON.stringify({
          conversationName: 'Should Not Appear',
          location: { workspaceId: 'repo-B::/tmp/a' },
          forkedFrom: { sessionId: 'sess-ambig' }
        })
      )
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ambig-1',
        null,
        'sess-ambig',
        'sess-same-worker',
        'succeeded'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ambig-1',
        'repo-A::/tmp/a',
        'stopped'
      )
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ambig-2',
        null,
        'sess-ambig',
        'sess-same-worker',
        'dispatched'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ambig-2',
        'repo-B::/tmp/a',
        'ready'
      )

      const ambigCollector = createTasksAndThreadsCollector({
        sideChatsHost: { listAgents: async () => [] },
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: new OrchestrationDbReader({ dbPath: orchDbPath })
      })
      const ambigRes = await ambigCollector.collect(
        makeCtx(makeScope({ sessionId: 'sess-ambig', workspacePath: '/tmp/a' }))
      )
      // Must NOT misidentify repo-B::/tmp/a as unique and must NOT show forked child!
      assert.equal(ambigRes.data?.threadTree ?? null, null)
      ambigCollector.dispose?.()

      // Case 2 (R2 Medium #1): 10-level deep active chain must retain exact 10th level!
      const ws10 = 'repo-X::/tmp/depth10'
      sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(
        'root-10',
        ws10,
        'ep-1',
        1,
        0
      )
      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'root-10',
        JSON.stringify({ conversationName: 'Root 10', location: { workspaceId: ws10 } })
      )
      let prev10 = 'root-10'
      for (let level = 1; level <= 10; level += 1) {
        const sid = `lvl-${level}`
        odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
          `d-lvl-${level}`,
          null,
          prev10,
          sid,
          'dispatched'
        )
        odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
          `d-lvl-${level}`,
          ws10,
          'ready'
        )
        prev10 = sid
      }

      // Case 3 (R2 Medium #2): Conflicting multi-round dispatches (ws-other then ws10, AND ws10 then ws-other)
      // must BOTH be rejected consistently in upward lineage exclusion!
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ba-1',
        null,
        'root-10',
        'sess-conflict-ba',
        'succeeded'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ba-1',
        'repo-OTHER::/tmp/other',
        'stopped'
      )
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ba-2',
        null,
        'root-10',
        'sess-conflict-ba',
        'succeeded'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ba-2',
        ws10,
        'stopped'
      )

      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ab-1',
        null,
        'root-10',
        'sess-conflict-ab',
        'succeeded'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ab-1',
        ws10,
        'stopped'
      )
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ab-2',
        null,
        'root-10',
        'sess-conflict-ab',
        'succeeded'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ab-2',
        'repo-OTHER::/tmp/other',
        'stopped'
      )

      const depth10Collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            { terminalId: 't-ba', title: 'Conflict BA', agent: 'codex', state: 'done', stateStartedAt: 10, sessionId: 'sess-conflict-ba' },
            { terminalId: 't-ab', title: 'Conflict AB', agent: 'codex', state: 'done', stateStartedAt: 11, sessionId: 'sess-conflict-ab' }
          ]
        },
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: new OrchestrationDbReader({ dbPath: orchDbPath })
      })
      const depth10Res = await depth10Collector.collect(
        makeCtx(makeScope({ sessionId: 'root-10', workspacePath: '/tmp/depth10' }))
      )
      assert.equal(depth10Res.status, 'ready')
      // Walk down 10 levels from current -> lvl-1 -> ... -> lvl-10!
      let cursor = depth10Res.data?.threadTree?.current
      for (let level = 1; level <= 10; level += 1) {
        cursor = cursor?.children.find((c) => c.sessionId === `lvl-${level}`)
        assert.ok(cursor, `expected level ${level} node to be present in Thread Tree`)
      }
      // Both conflicting multi-round sessions remain independent roots (never merged into root-10 tree) regardless of row order!
      assert.equal(depth10Res.data?.sideChats, null)
      assert.deepEqual(
        (depth10Res.data?.threadTree?.roots ?? [])
          .filter((r) => r.sessionId !== 'root-10')
          .map((r) => r.sessionId)
          .sort(),
        ['sess-conflict-ab', 'sess-conflict-ba']
      )
      depth10Collector.dispose?.()
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('populates distinct sessionId vs provider native resumeSessionId, terminalId, agent, and canResume on ThreadTreeNode and ancestors', async () => {
    const dir = makeTempDir('tt-resume-meta-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = new DatabaseSync(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      sdb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE journal_chat_state (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT,
          epoch TEXT,
          last_sequence INTEGER,
          context_boundary INTEGER
        );
        CREATE TABLE journal_items (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          item_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0,
          root INTEGER NOT NULL DEFAULT 1,
          kind TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL,
          adopted_native_id TEXT GENERATED ALWAYS AS (
            CASE WHEN json_valid(record_json) THEN COALESCE(
              json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'),
              json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
              json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')) END
          ) VIRTUAL
        );
        CREATE INDEX agent_session_records_adopted_native
          ON agent_session_records(adopted_native_id);
        CREATE TABLE journal_item_subagent_names (
          session_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          subagent_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          sequence_index INTEGER NOT NULL,
          ordinal INTEGER NOT NULL,
          hidden INTEGER NOT NULL DEFAULT 0
        );
      `)
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      const wsId = 'ws-meta'
      const insChat = sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
      const insRec = sdb.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      const insDc = odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)')
      const insWd = odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)')

      insChat.run('orca-parent', wsId, 'ep-1', 1, 0)
      insChat.run('orca-cur', wsId, 'ep-1', 1, 0)
      insChat.run('orca-child-ok', wsId, 'ep-1', 1, 0)
      insChat.run('orca-child-unsupported', wsId, 'ep-1', 1, 0)
      insChat.run('orca-child-no-native', wsId, 'ep-1', 1, 0)

      insRec.run(
        'orca-parent',
        JSON.stringify({
          conversationName: 'Parent Leader',
          provider: 'claude',
          location: { workspaceId: wsId },
          providerHandleChain: [{ handle: { nativeId: 'native-parent-001' } }]
        })
      )
      insRec.run(
        'orca-cur',
        JSON.stringify({
          conversationName: 'Current Worker',
          provider: 'codex',
          location: { workspaceId: wsId },
          providerHandleChain: [{ handle: { nativeId: 'native-cur-002' } }]
        })
      )
      insRec.run(
        'orca-child-ok',
        JSON.stringify({
          conversationName: 'Child Supported',
          provider: 'gemini',
          location: { workspaceId: wsId },
          providerHandleChain: [{ handle: { nativeId: 'native-child-003' } }]
        })
      )
      insRec.run(
        'orca-child-unsupported',
        JSON.stringify({
          conversationName: 'Child Unsupported',
          provider: 'custom-unsupported-agent',
          location: { workspaceId: wsId },
          providerHandleChain: [{ handle: { nativeId: 'native-child-004' } }]
        })
      )
      insRec.run(
        'orca-child-no-native',
        JSON.stringify({
          conversationName: 'Child Without Native ID',
          provider: 'codex',
          location: { workspaceId: wsId }
        })
      )

      insDc.run('d-p', null, 'orca-parent', 'orca-cur', 'dispatched')
      insWd.run('d-p', wsId, 'ready')
      insDc.run('d-c1', null, 'orca-cur', 'orca-child-ok', 'dispatched')
      insWd.run('d-c1', wsId, 'ready')
      insDc.run('d-c2', null, 'orca-cur', 'orca-child-unsupported', 'dispatched')
      insWd.run('d-c2', wsId, 'ready')
      insDc.run('d-c3', null, 'orca-cur', 'orca-child-no-native', 'dispatched')
      insWd.run('d-c3', wsId, 'ready')

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            { terminalId: 'term-parent', title: null, agent: 'claude', state: 'waiting', stateStartedAt: 1, sessionId: 'native-parent-001' },
            { terminalId: 'term-cur', title: null, agent: 'codex', state: 'working', stateStartedAt: 2, sessionId: 'native-cur-002' },
            { terminalId: 'term-child', title: null, agent: 'gemini', state: 'working', stateStartedAt: 3, sessionId: 'native-child-003' },
            // Matching direct Orca ID without native handle MUST NOT leak internal session_id into resumeSessionId!
            { terminalId: 'term-no-native', title: null, agent: 'codex', state: 'working', stateStartedAt: 4, sessionId: 'orca-child-no-native' }
          ]
        },
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: new OrchestrationDbReader({ dbPath: orchDbPath })
      })

      const res = await collector.collect(makeCtx(makeScope({ sessionId: 'orca-cur', agent: 'codex' })))
      assert.equal(res.status, 'ready')
      assert.ok(res.data?.threadTree)

      // L1 root (orca-parent) enrichment in full root-anchored tree
      assert.equal(res.data.threadTree.depth, 2)
      assert.equal(res.data.threadTree.ancestors.length, 0)
      const rootNode = res.data.threadTree.current
      assert.equal(rootNode.sessionId, 'orca-parent')
      assert.equal(rootNode.resumeSessionId, 'native-parent-001')
      assert.equal(rootNode.terminalId, 'term-parent')
      assert.equal(rootNode.agent, 'claude')
      assert.equal(rootNode.canResume, true)

      // Current node (L2 child) enrichment with isCurrent=true
      const cur = rootNode.children.find((c) => c.sessionId === 'orca-cur')
      assert.ok(cur)
      assert.equal(cur.sessionId, 'orca-cur')
      assert.equal(cur.isCurrent, true)
      assert.equal(cur.resumeSessionId, 'native-cur-002')
      assert.equal(cur.terminalId, 'term-cur')
      assert.equal(cur.agent, 'codex')
      assert.equal(cur.canResume, true)

      // Supported child
      const cOk = cur.children.find((c) => c.sessionId === 'orca-child-ok')
      assert.equal(cOk?.resumeSessionId, 'native-child-003')
      assert.equal(cOk?.terminalId, 'term-child')
      assert.equal(cOk?.agent, 'gemini')
      assert.equal(cOk?.canResume, true)

      // Unsupported agent child
      const cUnsupported = cur.children.find((c) => c.sessionId === 'orca-child-unsupported')
      assert.equal(cUnsupported?.resumeSessionId, 'native-child-004')
      assert.equal(cUnsupported?.agent, 'custom-unsupported-agent')
      assert.equal(cUnsupported?.canResume, false)

      // Child with no native ID MUST NOT leak Orca internal session_id into resumeSessionId
      const cNoNative = cur.children.find((c) => c.sessionId === 'orca-child-no-native')
      assert.equal(cNoNative?.resumeSessionId, null)
      assert.equal(cNoNative?.terminalId, 'term-no-native')
      assert.equal(cNoNative?.canResume, false)

      // Remote workspace selector_not_found fallback hides quietly with zero error box
      const remoteRes = await createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async (wid) => {
            if (wid) {
              throw Object.assign(new Error('not indexed'), { code: 'selector_not_found' })
            }
            return []
          }
        },
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: new OrchestrationDbReader({ dbPath: orchDbPath })
      }).collect(makeCtx(makeScope({ isRemote: true, hostConfirmedLocal: false, sessionId: 'orca-cur' })))
      assert.deepEqual(remoteRes, { status: 'hidden', data: null })

      collector.dispose?.()
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('supports Stage 2B-2 view interactions: view.tasks button, SVG step icons, Fork badge, focus/Resume/worktree buttons with native resumeSessionId, tree branches, and partial feedback', async () => {
    const viewSource = readFileSync(
      path.join(process.cwd(), 'src/blocks/tasks-and-threads/view.ts'),
      'utf8'
    )
    assert.doesNotMatch(viewSource, /['"]node:/)
    assert.doesNotMatch(viewSource, /\binnerHTML\b/)

    const doc = makeFakeDocument()
    const view = createTasksAndThreadsView(doc)
    const container = new FakeElement('div')

    const commands: string[] = []
    const focused: string[] = []
    const resumed: Array<{ agent: string; resumeSessionId: string }> = []
    const worktreeResumed: Array<{ agent: string; resumeSessionId: string; title?: string | null }> = []

    const helpers = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {},
      runHostCommand: async (action: 'view.tasks' | 'sidebar.sourceControl.toggle' | 'sidebar.checks.toggle') => {
        commands.push(action)
        return { ok: true, ran: true }
      },
      focusTerminal: async (terminalId: string) => {
        focused.push(terminalId)
        return { ok: true, focused: true }
      },
      resumeSession: async (params: { agent: string; resumeSessionId: string }) => {
        resumed.push(params)
        return { ok: true, terminalId: 't-new', started: true }
      },
      resumeInNewWorktree: async (params: { agent: string; resumeSessionId: string; title?: string | null }) => {
        worktreeResumed.push(params)
        return {
          ok: false,
          status: 'partial-workspace-created' as const,
          workspaceId: 'ws-created',
          error: 'agent failed to start'
        }
      }
    }

    const snap: BlockSnapshot<TasksAndThreadsData> = {
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-1::s-cur',
      generation: 1,
      version: 1,
      updatedAt: Date.now(),
      data: {
        currentTask: {
          completed: 1,
          total: 5,
          currentStepTitle: 'In flight step',
          steps: [
            { title: 'Done step', status: 'done' },
            { title: 'In flight step', status: 'in_progress' },
            { title: 'Pending step', status: 'pending' },
            { title: 'Skipped step', status: 'skipped' },
            { title: 'Failed step', status: 'failed' }
          ]
        },
        sideChats: {
          items: [
            {
              id: 'sc-live',
              title: 'Forked Live Chat',
              agent: 'codex',
              state: 'working',
              stateStartedAt: 100,
              sessionId: 'orca-sc-live',
              terminalId: 'term-sc-live',
              isFork: true,
              forkedFromTitle: 'Main Leader'
            },
            {
              id: 'sc-closed',
              title: 'Closed Chat',
              agent: 'claude',
              state: 'done',
              stateStartedAt: 50,
              sessionId: 'orca-sc-closed',
              terminalId: null,
              resumeSessionId: 'native-closed-chat',
              canResume: true
            }
          ],
          totalCount: 2,
          truncated: false
        },
        threadTree: {
          depth: 2,
          ancestors: [
            {
              sessionId: 'orca-parent',
              title: 'Parent Leader',
              terminalId: 'term-parent',
              agent: 'claude',
              resumeSessionId: 'native-parent',
              canResume: true
            }
          ],
          current: {
            sessionId: 'orca-cur',
            title: 'Current Worker',
            state: 'working',
            isCurrent: true,
            kind: 'session',
            children: [
              {
                sessionId: 'orca-child-live',
                title: 'Live Child',
                state: 'waiting',
                isFork: true,
                forkedFromTitle: 'Main Leader',
                kind: 'session',
                terminalId: 'term-child-live',
                agent: 'codex',
                resumeSessionId: 'native-child-live',
                canResume: true,
                children: []
              },
              {
                sessionId: 'orca-child-done',
                title: 'Done Child',
                state: 'done',
                kind: 'session',
                terminalId: null,
                agent: 'gemini',
                resumeSessionId: 'native-child-done',
                canResume: true,
                children: []
              }
            ]
          }
        }
      }
    }

    view.render(container as unknown as HTMLElement, snap, helpers)

    // Current Task defaults to collapsed, showing ONLY the active in_progress step preview.
    const collapsedStepIcons = container
      .findAll((el) => el.className === 'sc-step-marker')
      .map((el) => el.children[0]?.getAttribute('data-icon'))
    assert.deepEqual(collapsedStepIcons, ['play'])

    // Unrelated Orca native Tasks launcher button is removed; expanding shows all 5 SVG step icons.
    const openTasksBtn = container.findOne((el) => el.getAttribute('data-action') === 'open-native-tasks')
    assert.equal(openTasksBtn, null)
    const toggleCurrentTaskBtn = container.findOne((el) => el.getAttribute('data-action') === 'toggle-current-task')
    assert.ok(toggleCurrentTaskBtn)
    toggleCurrentTaskBtn.click()
    const expandedStepIcons = container
      .findAll((el) => el.className === 'sc-step-marker')
      .map((el) => el.children[0]?.getAttribute('data-icon'))
    assert.deepEqual(expandedStepIcons, ['check', 'play', 'circle', 'minus', 'alert'])
    assert.deepEqual(commands, [])

    // Current page thread uses full-row highlight (sc-tree-current) + unified status dot (no arrow, no redundant (Now) or right-side state labels).
    const currentRow = container.findOne((el) => el.className.includes('sc-tree-current'))
    assert.ok(currentRow)
    const currentDot = currentRow.findOne((el) => el.className.includes('sc-dot-working'))
    assert.ok(currentDot)
    assert.equal(currentDot.getAttribute('aria-label'), 'Working')
    assert.ok(currentRow.getAttribute('title')?.includes('Working'))
    assert.equal(container.findOne((el) => el.className.includes('sc-tree-current-arrow')), null)
    assert.equal(container.findOne((el) => el.className === 'sc-tree-state'), null)
    assert.equal(
      container.findOne((el) => el.getAttribute('data-action') === 'resume-thread')?.getAttribute('title'),
      'Resume in New Terminal'
    )
    assert.equal(
      container.findOne((el) => el.getAttribute('data-action') === 'resume-worktree')?.getAttribute('title'),
      'Resume in New Worktree'
    )

    // Forked thread node displays git-fork SVG + Fork label + source tooltip inside Thread Tree.
    const forkBadge = container.findOne((el) => el.className === 'sc-fork-badge')
    assert.ok(forkBadge)
    assert.equal(forkBadge.getAttribute('title'), 'Forked from Main Leader')
    assert.equal(forkBadge.children[0]?.getAttribute('data-icon'), 'git-fork')
    assert.equal(forkBadge.textContent, 'Fork')

    // Side chats section is removed.
    assert.equal(container.findOne((el) => el.getAttribute('data-section') === 'side-chats'), null)

    // Thread Tree branch connector classes: active child + completed toggle => last gets sc-tree-branch-last.
    const branches = container.findAll((el) => el.className.includes('sc-tree-branch'))
    assert.equal(branches.length, 2)
    assert.equal(branches[0]?.className, 'sc-tree-branch')
    assert.equal(branches[1]?.className, 'sc-tree-branch sc-tree-branch-last')

    // Ancestor and active child title buttons focus terminals.
    const focusThreadBtns = container.findAll((el) => el.getAttribute('data-action') === 'focus-thread')
    assert.equal(focusThreadBtns.length, 2)
    focusThreadBtns[0]?.click()
    focusThreadBtns[1]?.click()
    assert.deepEqual(focused, ['term-parent', 'term-child-live'])

    // Thread node Resume & Resume in new worktree pass native resumeSessionId (NOT internal sessionId) and guard double-click.
    const childNode = container.findOne((el) => el.getAttribute('data-session-id') === 'orca-child-live')
    assert.ok(childNode)
    const resumeThreadBtn = childNode.findOne((el) => el.getAttribute('data-action') === 'resume-thread')
    const resumeWorktreeBtn = childNode.findOne((el) => el.getAttribute('data-action') === 'resume-worktree')
    assert.ok(resumeThreadBtn)
    assert.ok(resumeWorktreeBtn)
    assert.equal(resumeWorktreeBtn.children[0]?.getAttribute('data-icon'), 'plus-square')

    resumeThreadBtn.click()
    resumeThreadBtn.click()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(resumed.length, 1)
    assert.deepEqual(resumed[0], { agent: 'codex', resumeSessionId: 'native-child-live' })

    resumeWorktreeBtn.click()
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(worktreeResumed[0], {
      agent: 'codex',
      resumeSessionId: 'native-child-live',
      title: 'Live Child'
    })

    // Partial workspace creation surfaces feedback badge with status attribute.
    const feedbackBadge = container.findOne((el) => el.className === 'sc-tree-action-feedback')
    assert.ok(feedbackBadge)
    assert.equal(feedbackBadge.getAttribute('data-feedback'), 'partial-workspace-created')
    assert.match(feedbackBadge.textContent, /agent failed to start/)
  })

  it('unlocks buttons and renders feedback on the latest DOM when a poll re-renders during an in-flight resume action', async () => {
    const doc = makeFakeDocument()
    const container = new FakeElement('div')
    const view = createTasksAndThreadsView(doc)

    let resolveAction: ((res: { ok: boolean; status: 'failed'; error: string }) => void) | undefined
    const helpers: Parameters<typeof view.render>[2] = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {},
      resumeInNewWorktree: async () =>
        new Promise((resolve) => {
          resolveAction = resolve
        })
    }

    const makeSnap = (version: number): BlockSnapshot<TasksAndThreadsData> => ({
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-1::lead',
      generation: 1,
      version,
      updatedAt: 1000 + version * 1000,
      data: {
        currentTask: null,
        sideChats: null,
        threadTree: {
          depth: 1,
          truncated: false,
          ancestors: [],
          current: {
            sessionId: 'lead',
            title: 'Lead',
            state: 'working',
            kind: 'session',
            isCurrent: true,
            children: [
              {
                sessionId: 'child-1',
                resumeSessionId: 'native-child-1',
                agent: 'codex',
                canResume: true,
                title: 'Child',
                state: 'working',
                kind: 'session',
                isCurrent: false,
                children: []
              }
            ]
          }
        }
      }
    })

    view.render(container as unknown as HTMLElement, makeSnap(1), helpers)
    const btn1 = container.findOne((el) => el.getAttribute('data-action') === 'resume-worktree')!
    btn1.click()

    // Simulate a poll re-rendering the same scopeKey while the action is still in flight.
    view.render(container as unknown as HTMLElement, makeSnap(2), helpers)
    const btn2WhileBusy = container.findOne((el) => el.getAttribute('data-action') === 'resume-worktree')!
    assert.equal(btn2WhileBusy.getAttribute('disabled'), 'true')

    // Action settles with failure -> latest rendered DOM unlocks button and surfaces feedback badge.
    resolveAction!({ ok: false, status: 'failed', error: 'Worktree denied' })
    await new Promise((r) => setTimeout(r, 10))

    const btn2After = container.findOne((el) => el.getAttribute('data-action') === 'resume-worktree')!
    assert.equal(btn2After.getAttribute('disabled'), null)
    const feedback = container.findOne((el) => el.className === 'sc-tree-action-feedback')
    assert.ok(feedback)
    assert.equal(feedback.textContent, 'Worktree denied')
  })

  it('applies unified sc-inline-toggle and sc-icon-btn classes to fold toggles and row action buttons', () => {
    const doc = makeFakeDocument()
    const container = new FakeElement('div')
    const view = createTasksAndThreadsView(doc)
    const helpers: Parameters<typeof view.render>[2] = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }

    const sideItems = Array.from({ length: 6 }, (_, i) => ({
      id: `chat-${i}`,
      title: `Chat ${i}`,
      agent: 'codex',
      state: 'done' as const,
      stateStartedAt: i,
      sessionId: `chat-${i}`,
      terminalId: null,
      canResume: true,
      resumeSessionId: `native-chat-${i}`
    }))

    view.render(
      container as unknown as HTMLElement,
      {
        blockId: 'tasks-and-threads',
        status: 'ready',
        scopeKey: 'local::ws-1::classes',
        generation: 1,
        version: 1,
        updatedAt: 1000,
        data: {
          currentTask: null,
          sideChats: { items: sideItems, totalCount: 6, truncated: false },
          threadTree: {
            depth: 4,
            ancestors: [
              { sessionId: 'a1', title: 'A1' },
              { sessionId: 'a2', title: 'A2' },
              { sessionId: 'a3', title: 'A3' }
            ],
            current: {
              sessionId: 'cur',
              title: 'Current',
              state: 'working',
              kind: 'session',
              isCurrent: true,
              children: [
                {
                  sessionId: 'done-child',
                  resumeSessionId: 'native-done-child',
                  agent: 'codex',
                  canResume: true,
                  title: 'Done Child',
                  state: 'done',
                  kind: 'session',
                  isCurrent: false,
                  children: []
                }
              ]
            }
          }
        }
      },
      helpers
    )

    const ancestorsToggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-ancestors')!
    const completedToggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-completed-children')!
    assert.ok(ancestorsToggle.className.includes('sc-inline-toggle'))
    assert.ok(completedToggle.className.includes('sc-inline-toggle'))

    completedToggle.click()
    const rowActionBtns = container.findAll((el) => el.className.includes('sc-row-action-btn'))
    assert.ok(rowActionBtns.length > 0)
    for (const btn of rowActionBtns) {
      assert.ok(btn.className.includes('sc-icon-btn'))
    }
  })

  it('keeps full L1->L4 tree structure intact when viewing an L3 leaf page with siblings and cousins (zero Side chats)', async () => {
    const dir = makeTempDir('tt-l3-full-tree-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createFullSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)
      const wsId = 'ws-tree-demo'
      const insChat = sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
      const insRec = sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
      const insTask = odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)')
      const insDc = odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)')
      const insWd = odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)')

      for (const [sid, title] of [
        ['sess-l1', 'Team Leader'],
        ['sess-l2-a', 'Subthread L2-A'],
        ['sess-l2-b', 'Subthread L2-B'],
        ['sess-l3-a1', 'Subthread L3-A1'],
        ['sess-l3-a2', 'Subthread L3-A2'],
        ['sess-l4-a1a', 'Subthread L4-A1a']
      ] as const) {
        insChat.run(sid, wsId, 'ep-1', 1, 0)
        insRec.run(sid, JSON.stringify({ conversationName: title, location: { workspaceId: wsId } }))
      }

      const edges = [
        ['d-2a', 'sess-l1', 'sess-l2-a', 'Subthread L2-A'],
        ['d-2b', 'sess-l1', 'sess-l2-b', 'Subthread L2-B'],
        ['d-3a1', 'sess-l2-a', 'sess-l3-a1', 'Subthread L3-A1'],
        ['d-3a2', 'sess-l2-a', 'sess-l3-a2', 'Subthread L3-A2'],
        ['d-4a1a', 'sess-l3-a1', 'sess-l4-a1a', 'Subthread L4-A1a']
      ] as const
      for (const [did, parent, child, title] of edges) {
        insTask.run(`t-${did}`, title, title)
        insDc.run(did, `t-${did}`, parent, child, 'dispatched')
        insWd.run(did, wsId, 'ready')
      }

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            { terminalId: null, title: 'Subthread L2-B', agent: 'antigravity', state: 'done', stateStartedAt: 10, sessionId: 'sess-l2-b' },
            { terminalId: null, title: 'Subthread L3-A1', agent: 'antigravity', state: 'done', stateStartedAt: 20, sessionId: 'sess-l3-a1' },
            { terminalId: null, title: 'Subthread L4-A1a', agent: 'antigravity', state: 'done', stateStartedAt: 30, sessionId: 'sess-l4-a1a' }
          ]
        },
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: new OrchestrationDbReader({ dbPath: orchDbPath })
      })

      // Viewing the L3 leaf page `sess-l3-a2` MUST still anchor the tree at L1 `sess-l1`
      // with L2-A, L2-B, L3-A1, L3-A2 (isCurrent=true), and L4-A1a intact and sideChats=null!
      const res = await collector.collect(makeCtx(makeScope({ sessionId: 'sess-l3-a2', sessionTitle: 'Subthread L3-A2' })))
      assert.equal(res.status, 'ready')
      assert.equal(res.data?.sideChats, null)
      const tree = res.data?.threadTree
      assert.ok(tree)
      assert.equal(tree.depth, 3)
      assert.equal(tree.ancestors.length, 0)
      assert.equal(tree.roots?.length, 1)
      assert.equal(tree.current.sessionId, 'sess-l1')
      assert.equal(tree.current.isCurrent, undefined)

      const l2a = tree.current.children.find((c) => c.sessionId === 'sess-l2-a')
      const l2b = tree.current.children.find((c) => c.sessionId === 'sess-l2-b')
      assert.ok(l2a)
      assert.ok(l2b)
      const l3a1 = l2a.children.find((c) => c.sessionId === 'sess-l3-a1')
      const l3a2 = l2a.children.find((c) => c.sessionId === 'sess-l3-a2')
      assert.ok(l3a1)
      assert.ok(l3a2)
      assert.equal(l3a2.isCurrent, true)
      assert.ok(l3a1.children.find((c) => c.sessionId === 'sess-l4-a1a'))
      collector.dispose?.()
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('extracts current model and last provider switch from session records and inherits parent agent on subagents', async () => {
    const dir = makeTempDir('tt-provider-meta-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const sdb = createFullSessionDb(sessionDbPath)
    try {
      const wsId = 'ws-meta-1'
      sdb
        .prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
        .run('sess-main', wsId, 'ep-1', 5, 0)
      sdb
        .prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)')
        .run('sess-fork', wsId, 'ep-1', 3, 0)

      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-main',
        JSON.stringify({
          conversationName: 'Main Review',
          provider: 'antigravity',
          options: { model: 'gemini-4-neon' },
          providerSwitchDivider: {
            fromAgent: 'codex',
            toAgent: 'antigravity',
            fromModel: 'gpt-6.1-sol',
            toModel: 'gemini-4-neon',
            fromModelLabel: 'GPT-6.1-Sol',
            toModelLabel: 'Gemini 4 Neon'
          },
          location: { workspaceId: wsId }
        })
      )
      sdb.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-fork',
        JSON.stringify({
          conversationName: 'Side Fork',
          provider: 'claude',
          options: { model: 'claude-opus-5-6' },
          forkedFrom: { sessionId: 'sess-main', plainName: 'Main Review' },
          location: { workspaceId: wsId }
        })
      )
      sdb
        .prepare(
          'INSERT INTO journal_item_subagent_names (session_id, epoch, subagent_id, item_id, sequence, sequence_index, ordinal, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, 0)'
        )
        .run('sess-main', 'ep-1', 'sub-1', 'item-sub-1', 2, 0, 1)
      sdb
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, sequence, sequence_index, hidden, root, kind, payload_json) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)'
        )
        .run(
          'sess-main',
          'ep-1',
          'item-sub-1',
          1,
          2,
          0,
          'tool-call',
          JSON.stringify({
            body: {
              blocks: [{ type: 'subagent', id: 'sub-1', title: 'Research helper', status: 'running' }]
            }
          })
        )

      const collector = createTasksAndThreadsCollector({
        sideChatsHost: {
          listAgents: async () => [
            {
              terminalId: 'term-main',
              title: 'Main Review',
              agent: 'antigravity',
              state: 'working',
              stateStartedAt: 100,
              sessionId: 'sess-main'
            },
            {
              terminalId: 'term-fork',
              title: 'Side Fork',
              agent: 'claude',
              state: 'done',
              stateStartedAt: 90,
              sessionId: 'sess-fork'
            }
          ]
        },
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath })
      })

      const res = await collector.collect(
        makeCtx(makeScope({ sessionId: 'sess-main', sessionTitle: 'Main Review', agent: 'antigravity' }))
      )
      assert.equal(res.status, 'ready')
      const root = res.data?.threadTree?.current
      assert.ok(root)
      assert.equal(root.agent, 'antigravity')
      assert.equal(root.model, 'gemini-4-neon')
      assert.equal(root.switchedFromAgent, 'codex')
      assert.equal(root.switchedFromModel, 'GPT-6.1-Sol')

      const forkChild = root.children.find((c) => c.sessionId === 'sess-fork')
      assert.ok(forkChild)
      assert.equal(forkChild.agent, 'claude')
      assert.equal(forkChild.model, 'claude-opus-5-6')
      assert.equal(forkChild.switchedFromAgent, undefined)

      const subagentChild = root.children.find((c) => c.kind === 'subagent')
      assert.ok(subagentChild)
      assert.equal(subagentChild.agent, 'antigravity')
      collector.dispose?.()
    } finally {
      sdb.close()
    }
  })

  it('renders fused provider icon with corner status dot and model/switch hover tooltip, with dot-only fallback when agent is absent', () => {
    const doc = makeFakeDocument()
    const container = doc.createElement('div') as unknown as FakeElement
    const view = createTasksAndThreadsView(doc)

    const snapshot: BlockSnapshot<TasksAndThreadsData> = {
      blockId: 'tasks-and-threads',
      scopeKey: 'local::ws-1::sess-root',
      generation: 1,
      version: 1,
      status: 'ready',
      updatedAt: Date.now(),
      data: {
        currentTask: null,
        sideChats: null,
        threadTree: {
          depth: 1,
          ancestors: [],
          current: {
            sessionId: 'sess-root',
            title: 'App Market Hub',
            state: 'working',
            isCurrent: true,
            isOpen: true,
            kind: 'session',
            agent: 'antigravity',
            model: 'gemini-4-neon',
            switchedFromAgent: 'codex',
            switchedFromModel: 'GPT-6.1-Sol',
            children: [
              {
                sessionId: 'sess-codex',
                title: 'Code Review Round 2/2',
                state: 'done',
                isOpen: true,
                kind: 'session',
                terminalId: 'term-codex',
                agent: 'codex',
                model: 'gpt-6.3-astra',
                children: []
              },
              {
                sessionId: 'sess-opencode',
                title: 'Alias Check',
                state: 'waiting',
                isOpen: true,
                kind: 'session',
                agent: 'opencode2',
                children: []
              },
              {
                sessionId: 'sess-unknown',
                title: 'Legacy No Provider',
                state: 'done',
                isOpen: true,
                kind: 'session',
                agent: null,
                children: []
              }
            ]
          }
        }
      }
    }

    view.render(container as unknown as HTMLElement, snapshot, {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    })

    const rootNode = container.findOne((el) => el.getAttribute('data-session-id') === 'sess-root')
    assert.ok(rootNode)
    const rootRow = rootNode.findOne((el) => el.className.includes('sc-tree-row'))
    assert.ok(rootRow)
    const rootSlot = rootRow.findOne((el) => el.className.includes('sc-tree-marker-badged'))
    assert.ok(rootSlot)
    assert.ok(rootSlot.findOne((el) => el.getAttribute('data-provider-icon') === 'antigravity'))
    const rootCornerDot = rootSlot.findOne((el) => el.className.includes('sc-tree-corner-dot'))
    assert.ok(rootCornerDot)
    assert.ok(rootCornerDot.className.includes('sc-dot-working'))
    assert.equal(rootCornerDot.getAttribute('title'), null)
    assert.equal(
      rootRow.getAttribute('title'),
      'App Market Hub\nAntigravity · gemini-4-neon · Working\nSwitched from Codex · GPT-6.1-Sol'
    )

    const codexNode = container.findOne((el) => el.getAttribute('data-session-id') === 'sess-codex')
    assert.ok(codexNode)
    const codexBtn = codexNode.findOne((el) => el.className === 'sc-tree-title-btn')
    assert.ok(codexBtn)
    // Clickable row wraps BOTH provider icon and title inside the same focus-thread button
    assert.ok(codexBtn.findOne((el) => el.getAttribute('data-provider-icon') === 'codex'))
    assert.equal(codexBtn.findOne((el) => el.className === 'sc-tree-title')?.textContent, 'Code Review Round 2/2')
    assert.equal(
      codexBtn.getAttribute('title'),
      'Code Review Round 2/2\nCodex · gpt-6.3-astra · Done'
    )

    const opencodeNode = container.findOne(
      (el) => el.getAttribute('data-session-id') === 'sess-opencode'
    )
    assert.ok(opencodeNode)
    assert.ok(opencodeNode.findOne((el) => el.getAttribute('data-provider-icon') === 'opencodeGo'))

    const unknownNode = container.findOne(
      (el) => el.getAttribute('data-session-id') === 'sess-unknown'
    )
    assert.ok(unknownNode)
    assert.equal(
      unknownNode.findOne((el) => el.className.includes('sc-tree-marker-badged')),
      null
    )
    assert.ok(unknownNode.findOne((el) => el.className.includes('sc-dot-done')))
  })

  it('renders Orca-native status classes, unread attributes, and tooltips for all Thread Tree states', () => {
    const doc = makeFakeDocument()
    const container = new FakeElement('div')
    const view = createTasksAndThreadsView(doc)

    const snapshot: BlockSnapshot<TasksAndThreadsData> = {
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-1::status-lang',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: {
        currentTask: null,
        sideChats: null,
        threadTree: {
          depth: 1,
          ancestors: [],
          current: {
            sessionId: 's-working',
            title: 'Working Node',
            state: 'working',
            isCurrent: true,
            isOpen: true,
            kind: 'session',
            agent: 'codex',
            children: [
              {
                sessionId: 's-waiting',
                title: 'Waiting Node',
                state: 'waiting',
                isOpen: true,
                kind: 'session',
                children: []
              },
              {
                sessionId: 's-done-unread',
                title: 'Unread Done Node',
                state: 'done',
                unread: true,
                isOpen: true,
                kind: 'session',
                agent: 'claude',
                children: []
              },
              {
                sessionId: 's-done-read',
                title: 'Read Done Node',
                state: 'done',
                unread: false,
                isOpen: true,
                kind: 'session',
                children: []
              },
              {
                sessionId: 's-failed',
                title: 'Failed Node',
                state: 'failed',
                isOpen: true,
                kind: 'session',
                children: []
              },
              {
                sessionId: 's-unknown',
                title: 'Unknown Node',
                state: 'unknown',
                isOpen: true,
                kind: 'session',
                children: []
              }
            ]
          }
        }
      }
    }

    view.render(container as unknown as HTMLElement, snapshot, {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    })

    const getRow = (id: string) =>
      container
        .findOne((el) => el.getAttribute('data-session-id') === id)!
        .findOne((el) => el.className.includes('sc-tree-row'))!

    const workingDot = getRow('s-working').findOne((el) => el.className.includes('sc-dot'))!
    assert.ok(workingDot.className.includes('sc-dot-working'))
    assert.ok(workingDot.className.includes('sc-working-spinner'))
    assert.ok(workingDot.className.includes('sc-tree-icon-status'))
    assert.match(getRow('s-working').getAttribute('title') ?? '', /Working$/)

    const waitingDot = getRow('s-waiting').findOne((el) => el.className.includes('sc-dot'))!
    assert.ok(waitingDot.className.includes('sc-dot-waiting'))
    assert.match(getRow('s-waiting').getAttribute('title') ?? '', /Waiting$/)

    const unreadDot = getRow('s-done-unread').findOne((el) => el.className.includes('sc-dot'))!
    assert.ok(unreadDot.className.includes('sc-dot-done'))
    assert.ok(unreadDot.className.includes('sc-dot-done-unread'))
    assert.equal(unreadDot.getAttribute('data-unread'), 'true')
    assert.match(getRow('s-done-unread').getAttribute('title') ?? '', /Done · Unread$/)

    const readDot = getRow('s-done-read').findOne((el) => el.className.includes('sc-dot'))!
    assert.ok(readDot.className.includes('sc-dot-done'))
    assert.ok(readDot.className.includes('sc-dot-done-read'))
    assert.equal(readDot.getAttribute('data-unread'), 'false')
    assert.match(getRow('s-done-read').getAttribute('title') ?? '', /\nDone$/)

    const failedDot = getRow('s-failed').findOne((el) => el.className.includes('sc-dot'))!
    assert.ok(failedDot.className.includes('sc-dot-failed'))
    assert.match(getRow('s-failed').getAttribute('title') ?? '', /Failed$/)

    const unknownDot = getRow('s-unknown').findOne((el) => el.className.includes('sc-dot'))!
    assert.ok(unknownDot.className.includes('sc-dot-unknown'))
    assert.match(getRow('s-unknown').getAttribute('title') ?? '', /Unknown$/)
  })
})
