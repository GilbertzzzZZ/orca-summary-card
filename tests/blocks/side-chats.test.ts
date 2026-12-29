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
  normalizeSideChatState,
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

  it('isolates sub-collector failures and keeps sibling threadTree roots intact as degraded', async () => {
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
    assert.equal(result.data.sideChats, null)
    const peerNode = result.data.threadTree?.roots?.find((r) => r.sessionId === 'sess-peer')
    assert.ok(peerNode)
    assert.equal(peerNode?.state, 'waiting')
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
  it('renders unified multi-root Thread Tree with states, Fork badge, and closed toggle (no Side chats)', () => {
    const { doc, createContainer } = createFakeDocument()
    const container = createContainer()
    const view = createTasksAndThreadsView(doc)

    const root1 = {
      sessionId: 's1',
      title: 'root-chat',
      state: 'working' as const,
      isCurrent: true,
      isOpen: true,
      kind: 'session' as const,
      children: [
        {
          sessionId: 's2',
          title: 'forked-child',
          state: 'waiting' as const,
          isOpen: true,
          isFork: true,
          forkedFromTitle: 'root-chat',
          kind: 'session' as const,
          children: []
        },
        {
          sessionId: 's3',
          title: 'closed-child',
          state: 'done' as const,
          isOpen: false,
          kind: 'session' as const,
          children: []
        }
      ]
    }
    const root2 = {
      sessionId: 's4',
      title: 'peer-root',
      state: 'done' as const,
      isOpen: true,
      kind: 'session' as const,
      children: []
    }

    view.render(
      container as unknown as HTMLElement,
      makeSnapshot({
        currentTask: null,
        sideChats: null,
        threadTree: { depth: 1, ancestors: [], current: root1, roots: [root1, root2], truncated: true }
      }),
      dummyHelpers
    )

    // No Side chats section and no divider when only Thread Tree is present.
    assert.equal(container.findOne((el) => el.getAttribute('data-section') === 'side-chats'), null)
    assert.equal(container.findOne((el) => el.tagName === 'HR'), null)
    assert.equal(container.findOne((el) => el.className.includes('sc-truncated-indicator'))?.textContent, '+')

    // Fork badge renders on forked node inside Thread Tree.
    assert.ok(container.findOne((el) => el.className === 'sc-fork-badge'))
    // Both roots + open child visible initially (closed child folded).
    assert.equal(container.findAll((el) => el.className.includes('sc-tree-row')).length, 3)
    const toggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-completed-children')
    assert.equal(toggle?.textContent, 'Show 1 closed')

    toggle?.click()
    assert.equal(container.findAll((el) => el.className.includes('sc-tree-row')).length, 4)
    const collapseBtn = container.findOne((el) => el.getAttribute('data-action') === 'toggle-completed-children')
    assert.equal(collapseBtn?.textContent, 'Hide closed')
  })

  it('escapes HTML/script characters in Thread Tree titles via textContent and preserves sibling degraded banner on toggle', () => {
    const { doc, createContainer } = createFakeDocument()
    const container = createContainer()
    const banner = doc.createElement('div')
    banner.className = 'sc-block-degraded'
    banner.textContent = 'Current Task unavailable'
    container.appendChild(banner as unknown as FakeElement)

    const xssTitle = '<script>alert("xss")</script> & <b>bold</b>'
    const view = createTasksAndThreadsView(doc)
    const rootNode = {
      sessionId: 's-0',
      title: xssTitle,
      state: 'working' as const,
      isCurrent: true,
      isOpen: true,
      kind: 'session' as const,
      children: [
        {
          sessionId: 's-closed',
          title: 'closed-branch',
          state: 'done' as const,
          isOpen: false,
          kind: 'session' as const,
          children: []
        }
      ]
    }
    view.render(
      container as unknown as HTMLElement,
      makeSnapshot(
        {
          currentTask: null,
          sideChats: null,
          threadTree: { depth: 1, ancestors: [], current: rootNode, roots: [rootNode] }
        },
        { status: 'degraded', degradedReason: 'Current Task unavailable' }
      ),
      dummyHelpers
    )

    assert.equal(container.findOne((el) => el.tagName === 'SCRIPT'), null)
    assert.equal(container.findOne((el) => el.tagName === 'B'), null)
    const titleEl = container.findOne((el) => el.className === 'sc-tree-title')
    assert.equal(titleEl?.textContent, xssTitle)
    const rowEl = container.findOne((el) => el.className.includes('sc-tree-row'))
    assert.ok(rowEl?.getAttribute('title')?.startsWith(xssTitle))

    const toggle = container.findOne((el) => el.getAttribute('data-action') === 'toggle-completed-children')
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

  it('queries paired remote active threads via orca agent list --environment with high priority without calling local agents.list', async () => {
    const cliArgs: Array<readonly string[]> = []
    const cliOpts: Array<{ readonly timeoutMs?: number; readonly priority?: string } | undefined> = []
    let localHostCalled = false
    const collector = createTasksAndThreadsCollector({
      sideChatsHost: {
        listAgents: async () => {
          localHostCalled = true
          throw new Error('must not hit local selector_not_found for paired remote')
        }
      },
      runOrcaJson: async <T>(
        args: readonly string[],
        opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly priority?: 'high' | 'normal' }
      ) => {
        cliArgs.push(args)
        cliOpts.push(opts)
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'remote-sess-1',
                title: 'Remote Review',
                agent: 'codex',
                state: 'working',
                updatedAt: 200
              },
              {
                orcaSessionId: 'remote-sess-2',
                title: 'Remote Helper',
                agent: 'antigravity',
                state: 'done',
                updatedAt: 100
              }
            ]
          }
        } as T
      }
    })

    const remoteScope = makeScope({
      workspaceId: 'identity:wt2:runtime:env-1:inst-5',
      workspacePath: null,
      hostId: 'runtime:env-1',
      hostLabel: 'RemoteBox',
      isRemote: true,
      hostConfirmedLocal: false,
      environmentId: 'env-1',
      worktreeSelector: 'identity:wt2:local:inst-5',
      sessionId: null
    })
    const res = await collector.collect(makeContext(remoteScope))

    assert.equal(collector.pollIntervalMs, 5_000)
    assert.equal(collector.remotePollIntervalMs, 3_000)
    assert.equal(normalizeSideChatState('failed'), 'failed')
    assert.equal(normalizeSideChatState('error'), 'failed')
    assert.equal(localHostCalled, false)
    assert.equal(cliOpts[0]?.priority, 'high')
    assert.deepEqual(cliArgs[0], [
      'agent',
      'list',
      '--worktree',
      'identity:wt2:local:inst-5',
      '--json',
      '--environment',
      'env-1'
    ])
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.threadTree?.roots?.length, 2)
    assert.equal(res.data?.threadTree?.roots?.[0]?.title, 'Remote Review')
    assert.equal(res.data?.threadTree?.roots?.[0]?.agent, 'codex')
    assert.equal(res.data?.threadTree?.roots?.[1]?.agent, 'antigravity')
  })

  it('highlights the active remote thread and preserves a 1-thread remote tree via readRemoteActiveSessionId', async () => {
    let updatedPatch: { sessionId: string | null; sessionTitle: string | null; agent: string | null } | null = null
    const collector = createTasksAndThreadsCollector({
      sideChatsHost: {
        listAgents: async () => []
      },
      readRemoteActiveSessionId: async (envId, wsId) =>
        envId === 'env-1' && wsId === 'repo-a::/srv/demo' ? 'remote-only-1' : null,
      runOrcaJson: async <T>() =>
        ({
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'remote-only-1',
                title: 'Single Remote Chat',
                agent: 'claude',
                state: 'done',
                updatedAt: 500
              }
            ]
          }
        }) as T
    })

    const remoteScope = makeScope({
      workspaceId: 'repo-a::/srv/demo',
      workspacePath: null,
      hostId: 'runtime:env-1',
      hostLabel: 'RemoteBox',
      isRemote: true,
      hostConfirmedLocal: false,
      environmentId: 'env-1',
      worktreeSelector: 'id:repo-a::/srv/demo',
      sessionId: null
    })
    const ctx = makeContext(remoteScope)
    const bus = {
      ...ctx.bus,
      updateThreadIdentity: (_wsId: string | null, _gen: number, patch: { sessionId: string | null; sessionTitle: string | null; agent: string | null }) => {
        updatedPatch = patch
        return true
      }
    }
    const res = await collector.collect({ ...ctx, bus })

    assert.deepEqual(updatedPatch, {
      sessionId: 'remote-only-1',
      sessionTitle: 'Single Remote Chat',
      agent: 'claude'
    })
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.threadTree?.roots?.length, 1)
    assert.equal(res.data?.threadTree?.roots?.[0]?.sessionId, 'remote-only-1')
    assert.equal(res.data?.threadTree?.roots?.[0]?.title, 'Single Remote Chat')
    assert.equal(res.data?.threadTree?.roots?.[0]?.isCurrent, true)
    assert.equal(res.data?.threadTree?.roots?.[0]?.agent, 'claude')
  })
})
