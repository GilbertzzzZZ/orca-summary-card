import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  ActiveScope,
  BlockCollectContext,
  BlockSnapshot,
  BlockViewHelpers,
  SharedReadBus
} from '../../src/core/block-contract.ts'
import { createTasksAndThreadsCollector } from '../../src/blocks/tasks-and-threads/collector.ts'
import {
  AGENTS_LIST_HOST_CAP,
  collectSideChats,
  isSelectorNotFoundError,
  listWorkspaceAgentsWithFallback,
  MAX_STORED_SIDE_CHATS,
  type SideChatsHostAdapter
} from '../../src/blocks/tasks-and-threads/side-chats-collector.ts'
import {
  isResumeSupportedAgent,
  SUPPORTED_RESUME_AGENTS,
  type AgentListEntry,
  type CurrentTaskData,
  type TasksAndThreadsData,
  type ThreadTreeData
} from '../../src/blocks/tasks-and-threads/types.ts'
import {
  createTasksAndThreadsView,
  SIDE_CHATS_COLLAPSED_LIMIT
} from '../../src/blocks/tasks-and-threads/view.ts'

class FakeElement {
  readonly tagName: string
  className = ''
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

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) {
      child.parentNode.removeChild(child)
    }
    child.parentNode = this
    this.children.push(child)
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

function createFakeDocument(): { doc: Document; createContainer: () => FakeElement } {
  const doc = {
    createElement(tag: string) {
      return new FakeElement(tag)
    }
  } as unknown as Document
  return {
    doc,
    createContainer: () => new FakeElement('div')
  }
}

function makeScope(overrides: Partial<ActiveScope> = {}): ActiveScope {
  return {
    runtimeId: 'rt-1',
    workspaceId: 'ws-alpha',
    workspaceName: 'sample-app',
    workspacePath: null,
    branch: 'main',
    hostId: 'local',
    hostLabel: 'local',
    hostConfirmedLocal: true,
    isRemote: false,
    sessionId: 'sess-current',
    sessionTitle: 'Current thread',
    agent: 'codex',
    scopeKey: 'local::ws-alpha::sess-current',
    generation: 1,
    ...overrides
  }
}

function makeContext(scope: ActiveScope): BlockCollectContext {
  const bus: SharedReadBus = {
    getScope: () => scope,
    onScopeChange: () => () => {},
    updateThreadIdentity: () => false,
    getQuotaSummary: () => null,
    setQuotaSummary: () => {},
    onQuotaSummaryChange: () => () => {}
  }
  return {
    scope,
    signal: new AbortController().signal,
    bus,
    manual: false
  }
}

const dummyHelpers: BlockViewHelpers = {
  openExternal: async () => ({ opened: false }),
  requestRefresh: async () => {},
  getStorage: async () => null,
  setStorage: async () => {}
}

function makeSnapshot(
  data: TasksAndThreadsData | null,
  overrides: Partial<BlockSnapshot<TasksAndThreadsData>> = {}
): BlockSnapshot<TasksAndThreadsData> {
  return {
    blockId: 'tasks-and-threads',
    status: data ? 'ready' : 'hidden',
    scopeKey: 'local::ws-alpha::sess-current',
    generation: 1,
    version: 1,
    updatedAt: 1_000,
    data,
    ...overrides
  }
}

function makeHost(entries: readonly AgentListEntry[]): {
  adapter: SideChatsHostAdapter
  calls: Array<string | undefined>
} {
  const calls: Array<string | undefined> = []
  return {
    calls,
    adapter: {
      async listAgents(workspaceId) {
        calls.push(workspaceId)
        return entries
      }
    }
  }
}

describe('collectSideChats', () => {
  it('excludes current session by scope.sessionId and sorts waiting -> working -> done', async () => {
    const entries: AgentListEntry[] = [
      {
        terminalId: 't-current',
        title: 'Active session',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 999,
        sessionId: 'sess-current'
      },
      {
        terminalId: 't-done-old',
        title: 'beta-done',
        agent: 'claude',
        state: 'done',
        stateStartedAt: 100,
        sessionId: 'sess-done-old'
      },
      {
        terminalId: 't-working-new',
        title: 'zeta-working',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 500,
        sessionId: 'sess-working-new'
      },
      {
        terminalId: 't-working-old',
        title: 'alpha-working',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 200,
        sessionId: 'sess-working-old'
      },
      {
        terminalId: 't-wait-tie-b',
        title: 'b-waiting',
        agent: 'gemini',
        state: 'waiting',
        stateStartedAt: 300,
        sessionId: 'sess-wait-b'
      },
      {
        terminalId: 't-wait-tie-a',
        title: 'a-blocked',
        agent: 'claude',
        state: 'blocked',
        stateStartedAt: 300,
        sessionId: 'sess-wait-a'
      }
    ]

    const { adapter, calls } = makeHost(entries)
    const result = await collectSideChats(adapter, makeScope())

    assert.deepEqual(calls, ['ws-alpha'])
    assert.ok(result)
    assert.equal(result.totalCount, 5)
    assert.equal(result.truncated, false)
    assert.equal(result.scopeNote, undefined)
    assert.deepEqual(
      result.items.map((item) => item.id),
      [
        'sess-wait-a',
        'sess-wait-b',
        'sess-working-new',
        'sess-working-old',
        'sess-done-old'
      ]
    )
    assert.deepEqual(
      result.items.map((item) => item.state),
      ['waiting', 'waiting', 'working', 'working', 'done']
    )
  })

  it('keeps identifiable entries when scope.sessionId is null and skips unidentifiable ones', async () => {
    const { adapter } = makeHost([
      {
        terminalId: null,
        title: '   ',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 100,
        sessionId: null
      },
      {
        terminalId: 't-only',
        title: null,
        agent: 'claude',
        state: 'blocked',
        stateStartedAt: 200,
        sessionId: null
      }
    ])

    const result = await collectSideChats(
      adapter,
      makeScope({ sessionId: null, scopeKey: 'local::ws-alpha::workspace' })
    )
    assert.ok(result)
    assert.equal(result.totalCount, 1)
    assert.equal(result.items[0]?.id, 't-only')
    assert.equal(result.items[0]?.state, 'waiting')
    assert.ok(result.scopeNote)

    // Unidentifiable entry must also be skipped when scope.sessionId IS non-null.
    const threadMode = await collectSideChats(
      adapter,
      makeScope({ sessionId: 'sess-active' })
    )
    assert.ok(threadMode)
    assert.equal(threadMode.totalCount, 1)
    assert.equal(threadMode.items[0]?.id, 't-only')
  })

  it('caps stored items to 20 and marks truncated when hitting the 50-item host cap', async () => {
    const entries: AgentListEntry[] = Array.from({ length: AGENTS_LIST_HOST_CAP }, (_, i) => ({
      terminalId: `t-${i}`,
      title: `chat-${String(i).padStart(2, '0')}`,
      agent: 'codex',
      state: 'working',
      stateStartedAt: i,
      sessionId: `sess-${i}`
    }))

    const { adapter } = makeHost(entries)
    const result = await collectSideChats(adapter, makeScope({ sessionId: 'sess-0' }))

    assert.ok(result)
    assert.equal(result.items.length, MAX_STORED_SIDE_CHATS)
    assert.equal(result.totalCount, AGENTS_LIST_HOST_CAP - 1)
    assert.equal(result.truncated, true)
  })

  it('returns null when no workspace is active or no other chats remain', async () => {
    const emptyHost = makeHost([])
    assert.equal(
      await collectSideChats(emptyHost.adapter, makeScope({ workspaceId: null })),
      null
    )
    assert.deepEqual(emptyHost.calls, [])

    const selfOnlyHost = makeHost([
      {
        terminalId: 't-1',
        title: 'Only current',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 1,
        sessionId: 'sess-current'
      }
    ])
    assert.equal(await collectSideChats(selfOnlyHost.adapter, makeScope()), null)
  })
})

describe('createTasksAndThreadsCollector', () => {
  it('auto-hides when no other chats exist or no workspace is active', async () => {
    const { adapter } = makeHost([])
    const collector = createTasksAndThreadsCollector({ sideChatsHost: adapter })

    const noWs = await collector.collect(makeContext(makeScope({ workspaceId: null })))
    assert.deepEqual(noWs, { status: 'hidden', data: null })

    const empty = await collector.collect(makeContext(makeScope()))
    assert.deepEqual(empty, { status: 'hidden', data: null })
  })

  it('isolates sub-collector failures and keeps sibling sideChats intact as degraded', async () => {
    const { adapter } = makeHost([
      {
        terminalId: 't-2',
        title: 'peer-chat',
        agent: 'claude',
        state: 'blocked',
        stateStartedAt: 50,
        sessionId: 'sess-peer'
      }
    ])

    const collector = createTasksAndThreadsCollector({
      sideChatsHost: adapter,
      collectCurrentTask: async () => {
        throw new Error('sqlite schema mismatch')
      },
      collectThreadTree: async () => null
    })

    const result = await collector.collect(makeContext(makeScope()))
    assert.equal(result.status, 'degraded')
    assert.ok(result.degradedReason?.includes('Current Task'))
    assert.ok(result.data)
    assert.equal(result.data.currentTask, null)
    assert.equal(result.data.threadTree, null)
    assert.equal(result.data.sideChats?.items.length, 1)
    assert.equal(result.data.sideChats?.items[0]?.state, 'waiting')
    assert.equal(result.data.subErrors?.currentTask, 'sqlite schema mismatch')

    // When all subsections fail with no data, return status: 'error' so FaultIsolator trips circuit breaker.
    const allFailCollector = createTasksAndThreadsCollector({
      sideChatsHost: {
        async listAgents() {
          throw new Error('host unavailable')
        }
      }
    })
    const failRes = await allFailCollector.collect(makeContext(makeScope()))
    assert.equal(failRes.status, 'error')
    assert.equal(failRes.data, null)
  })

  it('merges future currentTask and threadTree slots cleanly without errors', async () => {
    const { adapter } = makeHost([])
    const currentTask: CurrentTaskData = {
      completed: 1,
      total: 3,
      currentStepTitle: 'Wire collectors',
      steps: [
        { title: 'Define types', status: 'done' },
        { title: 'Wire collectors', status: 'in_progress' },
        { title: 'Write tests', status: 'pending' }
      ],
      truncated: true
    }
    const threadTree: ThreadTreeData = {
      depth: 2,
      ancestors: [{ sessionId: 'sess-root', title: 'Parent session' }],
      current: {
        sessionId: 'sess-current',
        title: 'Current session',
        state: 'working',
        isCurrent: true,
        kind: 'session',
        children: []
      }
    }

    const collector = createTasksAndThreadsCollector({
      sideChatsHost: adapter,
      collectCurrentTask: async () => currentTask,
      collectThreadTree: async () => threadTree
    })

    const result = await collector.collect(makeContext(makeScope()))
    assert.equal(result.status, 'ready')
    assert.equal(result.truncated, true)
    assert.deepEqual(result.data, {
      currentTask,
      sideChats: null,
      threadTree: {
        depth: 2,
        ancestors: [
          {
            sessionId: 'sess-root',
            title: 'Parent session',
            terminalId: null,
            agent: null,
            resumeSessionId: null,
            canResume: false
          }
        ],
        current: {
          sessionId: 'sess-current',
          title: 'Current session',
          state: 'working',
          isCurrent: true,
          isOpen: true,
          lastActiveAt: null,
          kind: 'session',
          terminalId: null,
          agent: 'codex',
          resumeSessionId: null,
          canResume: false,
          children: []
        }
      }
    })
  })

  it('validates the 26 supported resume agents and populates SideChatItem resume metadata', async () => {
    assert.equal(SUPPORTED_RESUME_AGENTS.length, 26)
    assert.equal(isResumeSupportedAgent('codex'), true)
    assert.equal(isResumeSupportedAgent('claude'), true)
    assert.equal(isResumeSupportedAgent('hermes'), true)
    assert.equal(isResumeSupportedAgent('Claude'), true)
    assert.equal(isResumeSupportedAgent('unknown-agent'), false)
    assert.equal(isResumeSupportedAgent(null), false)

    const { adapter } = makeHost([
      {
        terminalId: 't-1',
        title: 'Supported chat',
        agent: 'codex',
        state: 'working',
        stateStartedAt: 100,
        sessionId: 'native-1'
      },
      {
        terminalId: 't-2',
        title: 'Unsupported chat',
        agent: 'custom-cli',
        state: 'done',
        stateStartedAt: 90,
        sessionId: 'native-2'
      }
    ])

    const result = await collectSideChats(adapter, makeScope())
    assert.ok(result)
    assert.equal(result.items[0]?.resumeSessionId, 'native-1')
    assert.equal(result.items[0]?.canResume, true)
    assert.equal(result.items[1]?.resumeSessionId, 'native-2')
    assert.equal(result.items[1]?.canResume, false)
  })

  it('falls back to listAgents() on remote/unindexed selector_not_found and hides quietly when unavailable', async () => {
    const selectorErr = Object.assign(new Error('Workspace not indexed'), {
      code: 'selector_not_found'
    })
    const actionErr = Object.assign(new Error('Remote RPC action_failed'), {
      code: 'action_failed'
    })
    assert.equal(isSelectorNotFoundError(selectorErr), true)
    assert.equal(isSelectorNotFoundError(actionErr), false)

    // Case 1: remote workspace where listAgents(workspaceId) throws selector_not_found
    // and parameterless listAgents() succeeds (filtering out other workspaces when tagged).
    const calls1: Array<string | undefined> = []
    const fallbackOkHost: SideChatsHostAdapter = {
      async listAgents(workspaceId) {
        calls1.push(workspaceId)
        if (workspaceId) {
          throw selectorErr
        }
        return [
          {
            terminalId: 't-other',
            title: 'Other workspace',
            agent: 'codex',
            state: 'working',
            stateStartedAt: 200,
            sessionId: 'native-other',
            workspaceId: 'ws-other'
          } as AgentListEntry,
          {
            terminalId: 't-remote',
            title: 'Remote peer',
            agent: 'claude',
            state: 'done',
            stateStartedAt: 100,
            sessionId: 'native-remote'
          }
        ]
      }
    }

    const remoteScope = makeScope({ isRemote: true, hostConfirmedLocal: false })
    const list1 = await listWorkspaceAgentsWithFallback(fallbackOkHost, remoteScope)
    assert.deepEqual(calls1, ['ws-alpha', undefined])
    assert.equal(list1?.length, 1)
    assert.equal(list1?.[0]?.sessionId, 'native-remote')

    // Case 2: remote workspace where both calls fail -> quietly hidden (never red error).
    const bothFailCollector = createTasksAndThreadsCollector({
      sideChatsHost: {
        async listAgents(workspaceId) {
          throw workspaceId ? actionErr : new Error('remote offline')
        }
      }
    })
    const hiddenRes = await bothFailCollector.collect(makeContext(remoteScope))
    assert.deepEqual(hiddenRes, { status: 'hidden', data: null })

    // Case 3: local unindexed workspace throwing selector_not_found falls back quietly.
    const unindexedLocalCollector = createTasksAndThreadsCollector({
      sideChatsHost: {
        async listAgents(workspaceId) {
          if (workspaceId) {
            throw selectorErr
          }
          return []
        }
      }
    })
    const localHiddenRes = await unindexedLocalCollector.collect(makeContext(makeScope()))
    assert.deepEqual(localHiddenRes, { status: 'hidden', data: null })
  })
})

describe('createTasksAndThreadsView', () => {
  it('maps blocked/waiting to Waiting, working to Working, done to Done, and toggles >5 items', () => {
    const { doc, createContainer } = createFakeDocument()
    const container = createContainer()
    const view = createTasksAndThreadsView(doc)

    const items = [
      { id: 'c1', title: 'blocked-chat', agent: 'claude', state: 'waiting' as const, stateStartedAt: 8, sessionId: 's1', terminalId: 't1' },
      { id: 'c2', title: 'work-chat', agent: 'codex', state: 'working' as const, stateStartedAt: 7, sessionId: 's2', terminalId: 't2' },
      { id: 'c3', title: 'done-chat', agent: 'gemini', state: 'done' as const, stateStartedAt: 6, sessionId: 's3', terminalId: 't3' },
      { id: 'c4', title: 'extra-4', agent: 'codex', state: 'done' as const, stateStartedAt: 5, sessionId: 's4', terminalId: 't4' },
      { id: 'c5', title: 'extra-5', agent: 'codex', state: 'done' as const, stateStartedAt: 4, sessionId: 's5', terminalId: 't5' },
      { id: 'c6', title: 'extra-6', agent: 'codex', state: 'done' as const, stateStartedAt: 3, sessionId: 's6', terminalId: 't6' },
      { id: 'c7', title: 'extra-7', agent: 'codex', state: 'done' as const, stateStartedAt: 2, sessionId: 's7', terminalId: 't7' },
      { id: 'c8', title: 'extra-8', agent: 'codex', state: 'done' as const, stateStartedAt: 1, sessionId: 's8', terminalId: 't8' }
    ]

    view.render(
      container as unknown as HTMLElement,
      makeSnapshot({
        currentTask: null,
        sideChats: { items, totalCount: 8, truncated: true },
        threadTree: null
      }),
      dummyHelpers
    )

    // No divider when only upper group is present.
    assert.equal(container.findOne((el) => el.tagName === 'HR'), null)
    // Truncated badge present on header.
    assert.equal(container.findOne((el) => el.className.includes('sc-truncated-indicator'))?.textContent, '+')

    const initialRows = container.findAll((el) => el.className === 'sc-side-chat-row')
    assert.equal(initialRows.length, SIDE_CHATS_COLLAPSED_LIMIT)
    assert.equal(initialRows[0]?.findOne((el) => el.className.includes('sc-dot-waiting')) !== null, true)
    assert.equal(initialRows[0]?.findOne((el) => el.className === 'sc-side-chat-state')?.textContent, 'Waiting')
    assert.equal(initialRows[1]?.findOne((el) => el.className.includes('sc-dot-working')) !== null, true)
    assert.equal(initialRows[1]?.findOne((el) => el.className === 'sc-side-chat-state')?.textContent, 'Working')
    assert.equal(initialRows[2]?.findOne((el) => el.className.includes('sc-dot-done')) !== null, true)
    assert.equal(initialRows[2]?.findOne((el) => el.className === 'sc-side-chat-state')?.textContent, 'Done')

    const toggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-side-chats')
    assert.ok(toggle)
    assert.equal(toggle.textContent, 'Show 3 more')

    toggle.click()
    assert.equal(container.findAll((el) => el.className === 'sc-side-chat-row').length, 8)
    const collapseBtn = container.findOne((el) => el.getAttribute('data-action') === 'toggle-side-chats')
    assert.equal(collapseBtn?.textContent, 'Show less')

    collapseBtn?.click()
    assert.equal(container.findAll((el) => el.className === 'sc-side-chat-row').length, SIDE_CHATS_COLLAPSED_LIMIT)
  })

  it('escapes HTML/script characters in titles via textContent and preserves sibling degraded banner on toggle', () => {
    const { doc, createContainer } = createFakeDocument()
    const container = createContainer()
    const banner = doc.createElement('div')
    banner.className = 'sc-block-degraded'
    banner.textContent = 'Current Task unavailable'
    container.appendChild(banner as unknown as FakeElement)

    const xssTitle = '<script>alert("xss")</script> & <b>bold</b>'
    const view = createTasksAndThreadsView(doc)
    view.render(
      container as unknown as HTMLElement,
      makeSnapshot(
        {
          currentTask: null,
          sideChats: {
            items: Array.from({ length: 6 }, (_, i) => ({
              id: `c-${i}`,
              title: i === 0 ? xssTitle : `chat-${i}`,
              agent: 'codex',
              state: 'working' as const,
              stateStartedAt: 10 - i,
              sessionId: `s-${i}`,
              terminalId: `t-${i}`
            })),
            totalCount: 6,
            truncated: false
          },
          threadTree: null
        },
        { status: 'degraded', degradedReason: 'Current Task unavailable' }
      ),
      dummyHelpers
    )

    assert.equal(container.findOne((el) => el.tagName === 'SCRIPT'), null)
    assert.equal(container.findOne((el) => el.tagName === 'B'), null)
    const titleEl = container.findOne((el) => el.className === 'sc-side-chat-title')
    assert.equal(titleEl?.textContent, xssTitle)
    assert.equal(titleEl?.getAttribute('title'), xssTitle)

    const toggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-side-chats')
    toggle?.click()
    assert.equal(container.findOne((el) => el.className === 'sc-block-degraded')?.textContent, 'Current Task unavailable')
  })

  it('renders divider only when both upper and lower groups exist and folds deep ancestors', () => {
    const { doc, createContainer } = createFakeDocument()
    const container = createContainer()
    const view = createTasksAndThreadsView(doc)

    view.render(
      container as unknown as HTMLElement,
      makeSnapshot({
        currentTask: {
          completed: 1,
          total: 2,
          currentStepTitle: 'Verify rendering',
          steps: [
            { title: 'Build model', status: 'done' },
            { title: 'Verify rendering', status: 'in_progress' }
          ]
        },
        sideChats: null,
        threadTree: {
          depth: 5,
          ancestors: [
            { sessionId: 'a0', title: 'Root Leader' },
            { sessionId: 'a1', title: 'Mid 1' },
            { sessionId: 'a2', title: 'Mid 2' },
            { sessionId: 'a3', title: 'Direct Parent' }
          ],
          current: {
            sessionId: 'cur',
            title: 'Current Worker',
            state: 'working',
            isCurrent: true,
            kind: 'session',
            children: [
              {
                sessionId: 'sub-1',
                title: 'child-subagent',
                state: 'unknown',
                kind: 'subagent',
                children: []
              }
            ]
          }
        }
      }),
      dummyHelpers
    )

    assert.ok(container.findOne((el) => el.tagName === 'HR' && el.className === 'sc-divider'))
    assert.equal(container.findAll((el) => el.className === 'sc-tree-ancestor-row').length, 2)
    const ancToggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-ancestors')
    assert.equal(ancToggle?.textContent, '... (2 ancestors, click to expand)')

    ancToggle?.click()
    assert.equal(container.findAll((el) => el.className === 'sc-tree-ancestor-row').length, 4)

    const taskToggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-current-task')
    assert.ok(taskToggle)
    // Collapsed by default: shows only the 1 active in_progress step preview.
    assert.equal(container.findAll((el) => el.tagName === 'LI' && el.className.includes('sc-current-task-step')).length, 1)
    taskToggle.click()
    assert.equal(container.findAll((el) => el.tagName === 'LI' && el.className.includes('sc-current-task-step')).length, 2)
  })
})
