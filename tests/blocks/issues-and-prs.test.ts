import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createIssuesAndPrsCollector } from '../../src/blocks/issues-and-prs/collector.ts'
import {
  computeUnreadComments,
  ISSUES_READ_STATE_STORAGE_KEY,
  makeIssueReadKey,
  sanitizeReadStateMap,
  updateReadStateMap
} from '../../src/blocks/issues-and-prs/read-state.ts'
import {
  normalizeWorktreeSelector,
  readWorkspaceReferences
} from '../../src/blocks/issues-and-prs/reference-reader.ts'
import type {
  IssuesAndPrsBlockData,
  NormalizedReference
} from '../../src/blocks/issues-and-prs/types.ts'
import { createIssuesAndPrsView } from '../../src/blocks/issues-and-prs/view.ts'
import type {
  ActiveScope,
  BlockCollectContext,
  BlockSnapshot,
  BlockViewHelpers,
  SharedReadBus
} from '../../src/core/block-contract.ts'
import {
  makeGitHubItemKey,
  type GitHubBatchReadRequest,
  type GitHubBatchReadResult,
  type GitHubItemMetadata
} from '../../src/core/github-cache.ts'

function makeScope(overrides: Partial<ActiveScope> = {}): ActiveScope {
  const workspaceId = overrides.workspaceId === undefined ? 'ws-acme-1' : overrides.workspaceId
  const sessionId = overrides.sessionId === undefined ? 'sess-1' : overrides.sessionId
  return {
    runtimeId: 'rt-test',
    workspaceId,
    workspaceName: 'acme-app',
    workspacePath: '/virtual/acme-app',
    branch: 'feat/summary',
    hostId: null,
    hostLabel: 'local',
    isRemote: false,
    hostConfirmedLocal: true,
    sessionId,
    sessionTitle: 'Draft summary card',
    agent: 'codex',
    scopeKey: `local::${workspaceId ?? 'none'}::${sessionId ?? 'workspace'}`,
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

function makeCollectContext(scope: ActiveScope, manual = false): BlockCollectContext {
  return {
    scope,
    signal: new AbortController().signal,
    bus: makeFakeBus(scope),
    manual
  }
}

class FakeElement {
  readonly tagName: string
  className = ''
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
    return this._textContent + this.children.map((child) => child.textContent).join('')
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
    const list = this.listeners.get('click') ?? []
    for (const listener of list) {
      listener()
    }
  }

  queryAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const results: FakeElement[] = []
    if (predicate(this)) {
      results.push(this)
    }
    for (const child of this.children) {
      results.push(...child.queryAll(predicate))
    }
    return results
  }

  findByClass(className: string): FakeElement | null {
    return this.queryAll((el) => el.className.split(/\s+/).includes(className))[0] ?? null
  }

  findAllByClass(className: string): FakeElement[] {
    return this.queryAll((el) => el.className.split(/\s+/).includes(className))
  }

  findByAttr(name: string, value: string): FakeElement | null {
    return this.queryAll((el) => el.getAttribute(name) === value)[0] ?? null
  }
}

function makeFakeDocument(): Document {
  return {
    createElement: (tag: string) => new FakeElement(tag)
  } as unknown as Document
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15))
}

describe('issues-and-prs read-state', () => {
  it('builds lowercase read keys and computes unread counts safely', () => {
    assert.equal(makeIssueReadKey('Acme', 'App', 11), 'acme/app#11')
    assert.equal(computeUnreadComments(null, 2), 0)
    assert.equal(computeUnreadComments(0, 0), 0)
    assert.equal(computeUnreadComments(5, undefined), 0)
    assert.equal(computeUnreadComments(5, 5), 0)
    assert.equal(computeUnreadComments(5, 8), 0)
    assert.equal(computeUnreadComments(8, 6), 2)
    assert.equal(computeUnreadComments(3, 0), 3)
  })

  it('sanitizes invalid entries and enforces bounded LRU ordering', () => {
    const sanitized = sanitizeReadStateMap(
      {
        '': 1,
        'acme/app#1': 3,
        'acme/app#2': -1,
        'acme/app#3': 2.5,
        'acme/app#4': Number.NaN,
        'acme/app#5': '7',
        'acme/app#6': 0
      },
      10
    )
    assert.deepEqual(sanitized, {
      'acme/app#1': 3,
      'acme/app#6': 0
    })

    let map = updateReadStateMap({}, 'acme/app#1', 1, 2)
    map = updateReadStateMap(map, 'acme/app#2', 2, 2)
    // Updating #1 moves it to the end so #2 is evicted on the next insert.
    map = updateReadStateMap(map, 'acme/app#1', 5, 2)
    map = updateReadStateMap(map, 'acme/app#3', 3, 2)
    assert.deepEqual(Object.keys(map), ['acme/app#1', 'acme/app#3'])
    assert.equal(map['acme/app#1'], 5)
    assert.equal(map['acme/app#3'], 3)
  })
})

describe('issues-and-prs reference-reader', () => {
  it('normalizes worktree selectors per Orca rules', () => {
    assert.equal(normalizeWorktreeSelector('ws-123'), 'id:ws-123')
    assert.equal(normalizeWorktreeSelector('id:ws-123'), 'id:ws-123')
    assert.equal(normalizeWorktreeSelector('identity:wt-abc'), 'identity:wt-abc')
    assert.equal(normalizeWorktreeSelector('folder:grp-1'), 'folder:grp-1')
  })

  it('invokes orca reference list --worktree without --environment and handles missing fields', async () => {
    const calls: string[][] = []
    const scope = makeScope({ workspaceId: 'folder:acme-task', sessionId: 'sess-active' })

    const refs = await readWorkspaceReferences(scope, {
      runOrcaJson: async <T>(args: readonly string[]): Promise<T> => {
        calls.push([...args])
        return {
          ok: true,
          result: {
            references: [
              // GitHub issue with matching origin.sessionId
              {
                id: 'ref-1',
                kind: 'issue',
                provider: 'github',
                url: 'https://github.com/acme/app/issues/11',
                origins: [{ sessionId: 'sess-active' }]
              },
              // Duplicate of #11 without origin -> merges inCurrentThread via OR
              {
                id: 'ref-1-dup',
                type: 'issue',
                url: 'https://github.com/acme/app/issues/11',
                title: 'Refine layout'
              },
              // PR with missing origins and matching chatSessionId variant
              {
                id: 'ref-2',
                kind: 'pull_request',
                url: 'https://github.com/acme/app/pull/12',
                origins: [{ chatSessionId: 'sess-active' }]
              },
              // GitHub issue missing URL (read-only label kept)
              {
                id: 'ref-3',
                kind: 'issue',
                provider: 'github',
                repo: 'acme/app',
                number: 13
              },
              // Invalid javascript: URL sanitized to null
              {
                id: 'ref-4',
                kind: 'issue',
                provider: 'linear',
                identifier: 'ENG-42',
                title: 'Improve onboarding',
                url: 'javascript:alert(1)'
              },
              // Non-GitHub GitLab MR passthrough
              {
                id: 'ref-5',
                type: 'merge_request',
                url: 'https://gitlab.example.com/acme/web/-/merge_requests/99',
                title: 'Add metrics'
              },
              // Non-issue/non-pr entry ignored
              {
                id: 'ref-ignored',
                kind: 'doc',
                url: 'https://example.com/spec'
              }
            ]
          }
        } as T
      }
    })

    assert.deepEqual(calls, [['reference', 'list', '--worktree', 'folder:acme-task', '--json']])
    assert.ok(!calls[0]?.includes('--environment'))

    assert.equal(refs.length, 5)

    const issue11 = refs.find((r) => r.label === '#11')
    assert.ok(issue11)
    assert.equal(issue11.inCurrentThread, true)
    assert.equal(issue11.title, 'Refine layout')
    assert.deepEqual(issue11.githubRef, { owner: 'acme', repo: 'app', kind: 'issue', number: 11 })

    const pr12 = refs.find((r) => r.label === '#12')
    assert.ok(pr12)
    assert.equal(pr12.kind, 'pr')
    assert.equal(pr12.inCurrentThread, true)

    const issue13 = refs.find((r) => r.label === '#13')
    assert.ok(issue13)
    assert.equal(issue13.url, null)
    assert.equal(issue13.inCurrentThread, false)
    assert.deepEqual(issue13.githubRef, { owner: 'acme', repo: 'app', kind: 'issue', number: 13 })

    const eng42 = refs.find((r) => r.label === 'ENG-42')
    assert.ok(eng42)
    assert.equal(eng42.provider, 'linear')
    assert.equal(eng42.url, null)
    assert.equal(eng42.githubRef, null)

    const mr99 = refs.find((r) => r.provider === 'gitlab')
    assert.ok(mr99)
    assert.equal(mr99.kind, 'pr')
    assert.equal(mr99.label, '#99')
    assert.equal(mr99.githubRef, null)
  })

  it('throws when orca reference list returns ok: false', async () => {
    const scope = makeScope()
    await assert.rejects(
      () =>
        readWorkspaceReferences(scope, {
          runOrcaJson: async <T>(): Promise<T> =>
            ({ ok: false, error: 'worktree not found' }) as T
        }),
      /worktree not found/
    )
  })
})

describe('issues-and-prs collector', () => {
  it('hides when no workspace or no references, and degrades immediately for remote workspaces', async () => {
    let cliCalls = 0
    const collector = createIssuesAndPrsCollector({
      readReferences: async () => {
        cliCalls += 1
        return []
      }
    })

    const noWs = await collector.collect(makeCollectContext(makeScope({ workspaceId: null })))
    assert.equal(noWs.status, 'hidden')
    assert.equal(noWs.data, null)
    assert.equal(cliCalls, 0)

    const remote = await collector.collect(
      makeCollectContext(makeScope({ isRemote: true, hostConfirmedLocal: false }))
    )
    assert.equal(remote.status, 'degraded')
    assert.equal(remote.data, null)
    assert.equal(cliCalls, 0)

    const empty = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(empty.status, 'hidden')
    assert.equal(empty.data, null)
    assert.equal(cliCalls, 1)
  })

  it('skips githubCache when only non-GitHub references exist', async () => {
    let cacheCalls = 0
    const nonGhRef: NormalizedReference = {
      id: 'lin-1',
      canonicalKey: 'url:issue:https://linear.app/acme/issue/eng-42',
      kind: 'issue',
      provider: 'linear',
      number: null,
      label: 'ENG-42',
      title: 'Fix search filter',
      url: 'https://linear.app/acme/issue/ENG-42',
      inCurrentThread: true,
      githubRef: null
    }
    const collector = createIssuesAndPrsCollector({
      readReferences: async () => [nonGhRef],
      githubCache: {
        readBatch: async () => {
          cacheCalls += 1
          return {
            items: new Map(),
            offline: false,
            offlineReason: null,
            refreshing: false,
            lastFetchedAt: null
          }
        }
      }
    })

    const res = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(cacheCalls, 0)
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.issues.length, 1)
    assert.equal(res.data?.issues[0]?.label, 'ENG-42')
    assert.equal(res.data?.issues[0]?.readKey, null)
    assert.equal(res.data?.issues[0]?.commentCount, null)
  })

  it('sorts Issues and PRs by priority and computes unread comment badges', async () => {
    const refs: NormalizedReference[] = [
      {
        id: 'i-closed-thread',
        canonicalKey: 'gh:acme/app#issue:1',
        kind: 'issue',
        provider: 'github',
        number: 1,
        label: '#1',
        title: null,
        url: 'https://github.com/acme/app/issues/1',
        inCurrentThread: true,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 1 }
      },
      {
        id: 'i-unread-thread',
        canonicalKey: 'gh:acme/app#issue:2',
        kind: 'issue',
        provider: 'github',
        number: 2,
        label: '#2',
        title: null,
        url: 'https://github.com/acme/app/issues/2',
        inCurrentThread: true,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 2 }
      },
      {
        id: 'i-open-ws',
        canonicalKey: 'gh:acme/app#issue:3',
        kind: 'issue',
        provider: 'github',
        number: 3,
        label: '#3',
        title: null,
        url: 'https://github.com/acme/app/issues/3',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 3 }
      },
      {
        id: 'i-unread-ws',
        canonicalKey: 'gh:acme/app#issue:4',
        kind: 'issue',
        provider: 'github',
        number: 4,
        label: '#4',
        title: null,
        url: 'https://github.com/acme/app/issues/4',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 4 }
      },
      {
        id: 'p-merged-thread',
        canonicalKey: 'gh:acme/app#pr:10',
        kind: 'pr',
        provider: 'github',
        number: 10,
        label: '#10',
        title: null,
        url: 'https://github.com/acme/app/pull/10',
        inCurrentThread: true,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 10 }
      },
      {
        id: 'p-fail-thread',
        canonicalKey: 'gh:acme/app#pr:11',
        kind: 'pr',
        provider: 'github',
        number: 11,
        label: '#11',
        title: null,
        url: 'https://github.com/acme/app/pull/11',
        inCurrentThread: true,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 11 }
      },
      {
        id: 'p-open-ws',
        canonicalKey: 'gh:acme/app#pr:12',
        kind: 'pr',
        provider: 'github',
        number: 12,
        label: '#12',
        title: null,
        url: 'https://github.com/acme/app/pull/12',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 12 }
      },
      {
        id: 'p-closed-ws',
        canonicalKey: 'gh:acme/app#pr:13',
        kind: 'pr',
        provider: 'github',
        number: 13,
        label: '#13',
        title: null,
        url: 'https://github.com/acme/app/pull/13',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 13 }
      }
    ]

    const items = new Map<string, GitHubItemMetadata>()
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 1), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 1,
      title: 'Old closed issue',
      state: 'CLOSED',
      url: 'https://github.com/acme/app/issues/1',
      updatedAt: '2026-12-28T01:00:00Z',
      commentCount: 2,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 2), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 2,
      title: 'Unread thread issue',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/2',
      updatedAt: '2026-12-28T02:00:00Z',
      commentCount: 8,
      assignees: ['alice-vance'],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 3), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 3,
      title: 'Open workspace issue',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/3',
      updatedAt: '2026-12-28T03:00:00Z',
      commentCount: 0,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 4), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 4,
      title: 'Unread workspace issue',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/4',
      updatedAt: '2026-12-28T01:30:00Z',
      commentCount: 5,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 10), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 10,
      title: 'Merged thread PR',
      state: 'MERGED',
      url: 'https://github.com/acme/app/pull/10',
      updatedAt: '2026-12-28T05:00:00Z',
      headRefName: 'feat/merged',
      ciStatus: 'OK',
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 11), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 11,
      title: 'Failing thread PR',
      state: 'OPEN',
      url: 'https://github.com/acme/app/pull/11',
      updatedAt: '2026-12-28T04:00:00Z',
      headRefName: 'feat/fail',
      ciStatus: 'FAIL',
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 12), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 12,
      title: 'Open workspace PR',
      state: 'OPEN',
      url: 'https://github.com/acme/app/pull/12',
      updatedAt: '2026-12-28T02:00:00Z',
      headRefName: 'feat/open',
      ciStatus: 'PEND',
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 13), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 13,
      title: 'Closed workspace PR',
      state: 'CLOSED',
      url: 'https://github.com/acme/app/pull/13',
      updatedAt: '2026-12-28T06:00:00Z',
      headRefName: 'feat/closed',
      ciStatus: 'OK',
      fetchedAt: 100
    })

    const readCounts: Record<string, number> = {
      'acme/app#2': 6,
      'acme/app#4': 4
    }
    const receivedRequests: GitHubBatchReadRequest[] = []

    const collector = createIssuesAndPrsCollector({
      readReferences: async () => refs,
      getReadCount: (key) => readCounts[key],
      githubCache: {
        readBatch: async (req): Promise<GitHubBatchReadResult> => {
          receivedRequests.push(req)
          return {
            items,
            offline: false,
            offlineReason: null,
            refreshing: false,
            lastFetchedAt: 100
          }
        }
      }
    })

    const res = await collector.collect(makeCollectContext(makeScope(), true))
    assert.equal(receivedRequests.length, 1)
    assert.equal(receivedRequests[0]?.manual, true)
    assert.equal(res.status, 'ready')
    assert.deepEqual(
      res.data?.issues.map((i) => i.number),
      [2, 1, 4, 3]
    )
    assert.equal(res.data?.issues[0]?.unreadCount, 2)
    assert.equal(res.data?.issues[2]?.unreadCount, 1)
    assert.deepEqual(
      res.data?.prs.map((p) => p.number),
      [11, 10, 12, 13]
    )
  })

  it('falls back to degraded status while preserving all native Orca references when GitHub is offline', async () => {
    const refs: NormalizedReference[] = [
      {
        id: 'i-11',
        canonicalKey: 'gh:acme/app#issue:11',
        kind: 'issue',
        provider: 'github',
        number: 11,
        label: '#11',
        title: null,
        url: 'https://github.com/acme/app/issues/11',
        inCurrentThread: true,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 11 }
      },
      {
        id: 'p-12',
        canonicalKey: 'gh:acme/app#pr:12',
        kind: 'pr',
        provider: 'github',
        number: 12,
        label: '#12',
        title: null,
        url: 'https://github.com/acme/app/pull/12',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 12 }
      }
    ]

    const collector = createIssuesAndPrsCollector({
      readReferences: async () => refs,
      githubCache: {
        readBatch: async () => ({
          items: new Map(),
          offline: true,
          offlineReason: 'GitHub authentication required',
          refreshing: false,
          lastFetchedAt: null
        })
      }
    })

    const res = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(res.status, 'degraded')
    assert.equal(res.degradedReason, 'GitHub authentication required')
    assert.equal(res.data?.offline, true)
    assert.equal(res.data?.issues.length, 1)
    assert.equal(res.data?.issues[0]?.url, 'https://github.com/acme/app/issues/11')
    assert.equal(res.data?.issues[0]?.githubEnriched, false)
    assert.equal(res.data?.prs.length, 1)
    assert.equal(res.data?.prs[0]?.url, 'https://github.com/acme/app/pull/12')
  })
})

describe('issues-and-prs view', () => {
  it('renders Issues above PRs, collapses extra items, hides 0-comment badges, escapes XSS, and preserves PanelShell banners', () => {
    const doc = makeFakeDocument()
    const container = new FakeElement('div')
    const banner = new FakeElement('div')
    banner.className = 'sc-block-degraded'
    banner.textContent = 'Shell warning'
    container.appendChild(banner)

    const helpers: BlockViewHelpers = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }

    const data: IssuesAndPrsBlockData = {
      offline: false,
      offlineReason: null,
      refreshing: false,
      issues: [
        {
          id: 'i-1',
          readKey: 'acme/app#11',
          number: 11,
          label: '#11',
          provider: 'github',
          title: '<img src=x onerror=alert(1)>',
          state: 'OPEN',
          url: 'https://github.com/acme/app/issues/11',
          assignees: ['alice-vance'],
          commentCount: 8,
          unreadCount: 2,
          updatedAt: '2026-12-28T10:00:00Z',
          inCurrentThread: true,
          githubEnriched: true
        },
        {
          id: 'i-2',
          readKey: 'acme/app#12',
          number: 12,
          label: '#12',
          provider: 'github',
          title: 'Zero comment issue',
          state: 'CLOSED',
          url: 'https://github.com/acme/app/issues/12',
          assignees: [],
          commentCount: 0,
          unreadCount: 0,
          updatedAt: '2026-12-28T09:00:00Z',
          inCurrentThread: false,
          githubEnriched: true
        }
      ],
      prs: [
        {
          id: 'p-1',
          number: 21,
          label: '#21',
          provider: 'github',
          title: 'Draft summary card PR',
          state: 'DRAFT',
          ciStatus: 'FAIL',
          url: 'https://github.com/acme/app/pull/21',
          updatedAt: '2026-12-28T11:00:00Z',
          inCurrentThread: true,
          githubEnriched: true
        },
        {
          id: 'p-2',
          number: 22,
          label: '#22',
          provider: 'github',
          title: 'No URL PR',
          state: 'MERGED',
          ciStatus: 'OK',
          url: null,
          updatedAt: '2026-12-28T08:00:00Z',
          inCurrentThread: false,
          githubEnriched: true
        }
      ]
    }

    const snapshot: BlockSnapshot<IssuesAndPrsBlockData> = {
      blockId: 'issues-and-prs',
      status: 'degraded',
      scopeKey: 'local::ws-1::sess-1',
      generation: 1,
      version: 1,
      updatedAt: Date.now(),
      data,
      degradedReason: 'Shell warning'
    }

    const view = createIssuesAndPrsView({ documentRef: doc })
    view.render(container as unknown as HTMLElement, snapshot, helpers)

    // PanelShell banner preserved.
    assert.ok(container.findByClass('sc-block-degraded'))

    // Fixed order: Issues group strictly before PRs group.
    const root = container.findByAttr('data-issues-and-prs-root', 'true')
    assert.ok(root)
    const groups = root.children
      .map((child) => child.getAttribute('data-group'))
      .filter((group): group is string => group !== null)
    assert.deepEqual(groups, ['issues', 'prs'])

    // Default collapsed: 1 issue + 1 PR shown.
    assert.equal(root.findAllByClass('sc-ip-issue').length, 1)
    assert.equal(root.findAllByClass('sc-ip-pr').length, 1)
    assert.equal(root.findByAttr('data-action', 'toggle-issues')?.textContent, 'v Show 1 more')
    assert.equal(root.findByAttr('data-action', 'toggle-prs')?.textContent, 'v Show 1 more')

    // XSS text rendered literally via textContent; tooltip includes title and updatedAt.
    const issue1 = root.findByClass('sc-ip-issue')
    assert.equal(issue1?.findByClass('sc-ip-title')?.textContent, '<img src=x onerror=alert(1)>')
    assert.equal(
      issue1?.getAttribute('title'),
      '<img src=x onerror=alert(1)> (2026-12-28T10:00:00Z)'
    )
    assert.equal(issue1?.findByClass('sc-ip-platform')?.textContent, 'GH')
    assert.equal(issue1?.findByClass('sc-ip-assignees')?.textContent, 'AV')
    assert.equal(issue1?.findByClass('sc-ip-comments')?.textContent, 'Msg 8')
    assert.equal(issue1?.findByClass('sc-ip-unread')?.textContent, '+2*')

    // Expand issues: second issue has 0 comments so comment element is completely omitted.
    root.findByAttr('data-action', 'toggle-issues')?.click()
    assert.equal(root.findAllByClass('sc-ip-issue').length, 2)
    assert.equal(root.findByAttr('data-action', 'toggle-issues')?.textContent, '^ Show less')
    const issue2 = root.findByAttr('data-issue-id', 'i-2')
    assert.equal(issue2?.findByClass('sc-ip-comments'), null)
    assert.equal(issue2?.findByClass('sc-ip-assignees'), null)

    // Expand PRs: missing URL PR is non-clickable disabled div.
    root.findByAttr('data-action', 'toggle-prs')?.click()
    assert.equal(root.findAllByClass('sc-ip-pr').length, 2)
    const pr2 = root.findByAttr('data-pr-id', 'p-2')
    assert.equal(pr2?.tagName, 'DIV')
    assert.equal(pr2?.getAttribute('aria-disabled'), 'true')
    assert.equal(pr2?.findByClass('sc-ip-ci')?.textContent, 'CI:OK')

    // Re-render preserves PanelShell banner and omits old root.
    view.render(container as unknown as HTMLElement, snapshot, helpers)
    assert.equal(container.findAllByClass('sc-block-degraded').length, 1)
    assert.equal(container.findAllByClass('sc-ip-root').length, 1)
  })

  it('calls openExternal synchronously and clears +K* ONLY when opened === true', async () => {
    const doc = makeFakeDocument()
    const storage = new Map<string, unknown>()
    const openedUrls: string[] = []
    const readCallbacks: Array<{ key: string; count: number }> = []
    let nextOpenResult: { opened: boolean; reason?: string } = { opened: false, reason: 'cancelled' }

    const helpers: BlockViewHelpers = {
      openExternal: async (url: string) => {
        openedUrls.push(url)
        return nextOpenResult
      },
      requestRefresh: async () => {},
      getStorage: async <T = unknown>(key: string): Promise<T | null> =>
        (storage.get(key) as T | undefined) ?? null,
      setStorage: async (key: string, value: unknown) => {
        storage.set(key, value)
      }
    }

    const view = createIssuesAndPrsView({
      documentRef: doc,
      onIssueRead: (key, count) => {
        readCallbacks.push({ key, count })
      }
    })

    const container = new FakeElement('div')
    const snapshot: BlockSnapshot<IssuesAndPrsBlockData> = {
      blockId: 'issues-and-prs',
      status: 'ready',
      scopeKey: 'local::ws-1::sess-1',
      generation: 1,
      version: 1,
      updatedAt: Date.now(),
      data: {
        offline: false,
        offlineReason: null,
        refreshing: false,
        issues: [
          {
            id: 'i-11',
            readKey: 'acme/app#11',
            number: 11,
            label: '#11',
            provider: 'github',
            title: 'Unread issue',
            state: 'OPEN',
            url: 'https://github.com/acme/app/issues/11',
            assignees: [],
            commentCount: 8,
            unreadCount: 2,
            updatedAt: null,
            inCurrentThread: true,
            githubEnriched: true
          }
        ],
        prs: []
      }
    }

    view.render(container as unknown as HTMLElement, snapshot, helpers)

    // User cancels external open (opened: false) -> call is synchronous, unread NOT cleared.
    const issueBtn = container.findByClass('sc-ip-issue')
    assert.ok(issueBtn)
    issueBtn.click()
    assert.deepEqual(openedUrls, ['https://github.com/acme/app/issues/11'])
    await flushMicrotasks()
    assert.equal(storage.has(ISSUES_READ_STATE_STORAGE_KEY), false)
    assert.deepEqual(readCallbacks, [])
    assert.equal(container.findByClass('sc-ip-unread')?.textContent, '+2*')

    // User confirms external open (opened: true) -> storage updated, callback invoked, +K* cleared.
    nextOpenResult = { opened: true }
    container.findByClass('sc-ip-issue')?.click()
    await flushMicrotasks()
    assert.deepEqual(storage.get(ISSUES_READ_STATE_STORAGE_KEY), { 'acme/app#11': 8 })
    assert.deepEqual(readCallbacks, [{ key: 'acme/app#11', count: 8 }])
    assert.equal(container.findByClass('sc-ip-comments')?.textContent, 'Msg 8')
    assert.equal(container.findByClass('sc-ip-unread'), null)
  })

  it('renders offline fallback with native clickable links and omits empty groups', () => {
    const doc = makeFakeDocument()
    const openedUrls: string[] = []
    const helpers: BlockViewHelpers = {
      openExternal: async (url: string) => {
        openedUrls.push(url)
        return { opened: true }
      },
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }

    const container = new FakeElement('div')
    const view = createIssuesAndPrsView({ documentRef: doc })
    view.render(
      container as unknown as HTMLElement,
      {
        blockId: 'issues-and-prs',
        status: 'degraded',
        scopeKey: 'local::ws-1::sess-1',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        degradedReason: 'GitHub offline',
        data: {
          offline: true,
          offlineReason: 'GitHub offline',
          refreshing: false,
          issues: [],
          prs: [
            {
              id: 'p-12',
              number: 12,
              label: '#12',
              provider: 'github',
              title: null,
              state: null,
              ciStatus: null,
              url: 'https://github.com/acme/app/pull/12',
              updatedAt: null,
              inCurrentThread: false,
              githubEnriched: false
            }
          ]
        }
      },
      helpers
    )

    assert.equal(container.findByAttr('data-group', 'issues'), null)
    assert.ok(container.findByAttr('data-group', 'prs'))
    assert.equal(container.findByAttr('data-offline-badge', 'true')?.textContent, 'GitHub offline')
    assert.equal(container.findByClass('sc-ip-badge')?.textContent, 'PR')
    container.findByClass('sc-ip-pr')?.click()
    assert.deepEqual(openedUrls, ['https://github.com/acme/app/pull/12'])
  })

  it('keeps browser-safe modules free of node:* imports and forbidden HTML sinks', () => {
    const baseDir = path.resolve(import.meta.dirname, '../../src/blocks/issues-and-prs')
    for (const file of ['types.ts', 'read-state.ts', 'view.ts']) {
      const source = readFileSync(path.join(baseDir, file), 'utf8')
      assert.ok(!source.includes('node:'), `${file} must not import node:* modules`)
      assert.ok(!source.includes('innerHTML'), `${file} must not use innerHTML`)
      assert.ok(!source.includes('outerHTML'), `${file} must not use outerHTML`)
      assert.ok(!source.includes('insertAdjacentHTML'), `${file} must not use insertAdjacentHTML`)
    }
    const viewSource = readFileSync(path.join(baseDir, 'view.ts'), 'utf8')
    assert.ok(!viewSource.includes('collector.ts'))
    assert.ok(!viewSource.includes('reference-reader.ts'))
    assert.ok(!viewSource.includes('orca-cli.ts'))
    assert.ok(!viewSource.includes('github-cache.ts'))
  })

  it('handles Orca v1.4.324 JSON tuple key, object error, missing-url read-only preservation, PR state priority, refresh button, and monotonic read state', async () => {
    // 1. Orca v1.4.324 real schema with serialized JSON tuple `key` renders `#203` (not raw JSON).
    const refs = await readWorkspaceReferences(
      makeScope({ workspaceId: 'ws-orca', sessionId: 'sess-live' }),
      {
        runOrcaJson: async <T>(): Promise<T> =>
          ({
            ok: true,
            result: {
              references: [
                {
                  provider: 'github',
                  type: 'pr',
                  number: 203,
                  url: 'https://github.com/acme/app/pull/203',
                  origins: [{ kind: 'observed', sessionId: 'sess-live' }],
                  key: '["github","pr","github.com","/acme/app/pull/203"]',
                  selected: false
                }
              ]
            }
          }) as T
      }
    )
    assert.equal(refs.length, 1)
    assert.equal(refs[0]?.label, '#203')
    assert.equal(refs[0]?.inCurrentThread, true)

    // 2. Object response.error extracts diagnostic message.
    await assert.rejects(
      () =>
        readWorkspaceReferences(makeScope({ workspaceId: 'ws-err' }), {
          runOrcaJson: async <T>(): Promise<T> =>
            ({
              ok: false,
              error: { code: 'selector_not_found', message: 'Worktree selector not found' }
            }) as T
        }),
      /Worktree selector not found/
    )

    // 3. Missing URL stays read-only (url: null) even when GitHub enrichment returns a URL,
    //    and closed/merged PR with CI:FAIL sorts BELOW active OPEN PR.
    const collector = createIssuesAndPrsCollector({
      readReferences: async () => [
        {
          id: 'i-nourl',
          canonicalKey: 'gh:acme/app#issue:55',
          kind: 'issue',
          provider: 'github',
          number: 55,
          label: '#55',
          title: null,
          url: null,
          inCurrentThread: false,
          githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 55 }
        },
        {
          id: 'p-closed-fail',
          canonicalKey: 'gh:acme/app#pr:80',
          kind: 'pr',
          provider: 'github',
          number: 80,
          label: '#80',
          title: null,
          url: 'https://github.com/acme/app/pull/80',
          inCurrentThread: false,
          githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 80 }
        },
        {
          id: 'p-open-ok',
          canonicalKey: 'gh:acme/app#pr:81',
          kind: 'pr',
          provider: 'github',
          number: 81,
          label: '#81',
          title: null,
          url: 'https://github.com/acme/app/pull/81',
          inCurrentThread: false,
          githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 81 }
        }
      ],
      githubCache: {
        readBatch: async () => ({
          offline: false,
          offlineReason: null,
          refreshing: false,
          lastFetchedAt: 1_000,
          items: new Map([
            [
              makeGitHubItemKey('acme', 'app', 'issue', 55),
              {
                kind: 'issue',
                owner: 'acme',
                repo: 'app',
                number: 55,
                title: 'No URL ref',
                state: 'OPEN',
                url: 'https://github.com/acme/app/issues/55',
                updatedAt: '2026-12-28T10:00:00Z',
                commentCount: 3,
                assignees: [],
                fetchedAt: 1_000
              }
            ],
            [
              makeGitHubItemKey('acme', 'app', 'pr', 80),
              {
                kind: 'pr',
                owner: 'acme',
                repo: 'app',
                number: 80,
                title: 'Old closed failing PR',
                state: 'CLOSED',
                ciStatus: 'FAIL',
                url: 'https://github.com/acme/app/pull/80',
                updatedAt: '2026-12-28T12:00:00Z',
                headRefName: 'old',
                fetchedAt: 1_000
              }
            ],
            [
              makeGitHubItemKey('acme', 'app', 'pr', 81),
              {
                kind: 'pr',
                owner: 'acme',
                repo: 'app',
                number: 81,
                title: 'Active open PR',
                state: 'OPEN',
                ciStatus: 'OK',
                url: 'https://github.com/acme/app/pull/81',
                updatedAt: '2026-12-28T11:00:00Z',
                headRefName: 'feat/active',
                fetchedAt: 1_000
              }
            ]
          ])
        })
      }
    })
    const res = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(res.data?.issues[0]?.url, null)
    assert.equal(res.data?.prs.map((p) => p.number)[0], 81)
    assert.equal(res.data?.prs.map((p) => p.number)[1], 80)

    // 4. Monotonic read state: out-of-order updates (7 then 5) never regress below 7.
    let map = updateReadStateMap({}, 'acme/app#55', 7)
    map = updateReadStateMap(map, 'acme/app#55', 5)
    assert.equal(map['acme/app#55'], 7)

    // 5. Ready-state manual refresh button triggers helpers.requestRefresh('issues-and-prs').
    const doc = makeFakeDocument()
    const container = new FakeElement('div')
    const refreshed: string[] = []
    const view = createIssuesAndPrsView({ documentRef: doc })
    view.render(
      container as unknown as HTMLElement,
      {
        blockId: 'issues-and-prs',
        status: 'ready',
        scopeKey: 'local::ws-1::sess-1',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: res.data!
      },
      {
        openExternal: async () => ({ opened: true }),
        requestRefresh: async (blockId) => {
          refreshed.push(blockId)
        },
        getStorage: async () => null,
        setStorage: async () => {}
      }
    )
    const refreshBtn = container.findByAttr('data-action', 'refresh')
    assert.ok(refreshBtn)
    refreshBtn.click()
    await Promise.resolve()
    assert.deepEqual(refreshed, ['issues-and-prs'])
  })
})
