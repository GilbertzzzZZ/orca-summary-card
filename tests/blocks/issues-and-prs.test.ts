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

function makeFakeDocumentWithNs(): Document {
  return {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag)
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
    assert.equal(remote.status, 'hidden')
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

  it('sorts open items before closed/merged and orders each partition by createdAt DESC with updatedAt fallback', async () => {
    const refs: NormalizedReference[] = [
      {
        id: 'i-closed-new',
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
        id: 'i-open-older-created',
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
        id: 'i-open-newest-created',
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
        id: 'i-offline-open',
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
        id: 'i-open-tie-a',
        canonicalKey: 'gh:acme/app#issue:5',
        kind: 'issue',
        provider: 'github',
        number: 5,
        label: '#5',
        title: null,
        url: 'https://github.com/acme/app/issues/5',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 5 }
      },
      {
        id: 'i-closed-old',
        canonicalKey: 'gh:acme/app#issue:6',
        kind: 'issue',
        provider: 'github',
        number: 6,
        label: '#6',
        title: null,
        url: 'https://github.com/acme/app/issues/6',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 6 }
      },
      {
        id: 'p-merged-new',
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
        id: 'p-open-older-created',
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
        id: 'p-draft-newest-created',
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
        id: 'p-closed-old',
        canonicalKey: 'gh:acme/app#pr:13',
        kind: 'pr',
        provider: 'github',
        number: 13,
        label: '#13',
        title: null,
        url: 'https://github.com/acme/app/pull/13',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 13 }
      },
      {
        id: 'p-offline-open',
        canonicalKey: 'gh:acme/app#pr:14',
        kind: 'pr',
        provider: 'github',
        number: 14,
        label: '#14',
        title: null,
        url: 'https://github.com/acme/app/pull/14',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'pr', number: 14 }
      }
    ]

    const items = new Map<string, GitHubItemMetadata>()
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 1), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 1,
      title: 'Newer closed issue',
      state: 'CLOSED',
      url: 'https://github.com/acme/app/issues/1',
      createdAt: '2026-12-28T09:00:00Z',
      updatedAt: '2026-12-28T09:00:00Z',
      commentCount: 2,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 2), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 2,
      title: 'Older created but recently updated issue',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/2',
      createdAt: '2026-12-26T02:00:00Z',
      updatedAt: '2026-12-28T23:00:00Z',
      commentCount: 8,
      assignees: ['alice-vance'],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 3), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 3,
      title: 'Newest created issue',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/3',
      createdAt: '2026-12-28T03:00:00Z',
      updatedAt: '2026-12-28T03:00:00Z',
      commentCount: 0,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 5), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 5,
      title: 'Same createdAt, newer updatedAt',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/5',
      createdAt: '2026-12-26T02:00:00Z',
      updatedAt: '2026-12-28T23:59:00Z',
      commentCount: 5,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 6), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 6,
      title: 'Older closed issue',
      state: 'CLOSED',
      url: 'https://github.com/acme/app/issues/6',
      createdAt: '2026-12-20T01:00:00Z',
      updatedAt: '2026-12-28T22:00:00Z',
      commentCount: 1,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 10), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 10,
      title: 'Merged PR',
      state: 'MERGED',
      url: 'https://github.com/acme/app/pull/10',
      createdAt: '2026-12-28T05:00:00Z',
      updatedAt: '2026-12-28T05:00:00Z',
      headRefName: 'feat/merged',
      ciStatus: 'OK',
      commentCount: 4,
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 11), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 11,
      title: 'Older open PR',
      state: 'OPEN',
      url: 'https://github.com/acme/app/pull/11',
      createdAt: '2026-12-26T04:00:00Z',
      updatedAt: '2026-12-28T23:00:00Z',
      headRefName: 'feat/fail',
      ciStatus: 'FAIL',
      commentCount: 7,
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 12), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 12,
      title: 'Newest draft PR',
      state: 'DRAFT',
      url: 'https://github.com/acme/app/pull/12',
      createdAt: '2026-12-28T02:00:00Z',
      updatedAt: '2026-12-28T02:00:00Z',
      headRefName: 'feat/open',
      ciStatus: 'PEND',
      commentCount: 0,
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'pr', 13), {
      kind: 'pr',
      owner: 'acme',
      repo: 'app',
      number: 13,
      title: 'Older closed PR',
      state: 'CLOSED',
      url: 'https://github.com/acme/app/pull/13',
      createdAt: '2026-12-21T06:00:00Z',
      updatedAt: '2026-12-28T06:00:00Z',
      headRefName: 'feat/closed',
      ciStatus: 'OK',
      commentCount: null,
      fetchedAt: 100
    })

    const readCounts: Record<string, number> = {
      'acme/app#2': 6,
      'acme/app#5': 4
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
    // Open issues first: #3 (newest createdAt), #5 (tie createdAt, newer updatedAt), #2, #4 (offline null), then closed #1, #6.
    assert.deepEqual(
      res.data?.issues.map((i) => i.number),
      [3, 5, 2, 4, 1, 6]
    )
    assert.equal(res.data?.issues[1]?.unreadCount, 1)
    assert.equal(res.data?.issues[2]?.unreadCount, 2)
    assert.equal(res.data?.issues[0]?.createdAt, '2026-12-28T03:00:00Z')
    // Open/draft/offline PRs first: #12 (newest draft), #11 (older open), #14 (offline null), then merged/closed #10, #13.
    assert.deepEqual(
      res.data?.prs.map((p) => p.number),
      [12, 11, 14, 10, 13]
    )
    assert.deepEqual(
      res.data?.prs.map((p) => p.commentCount),
      [0, 7, null, 4, null]
    )
  })

  it('falls back to updatedAt DESC when createdAt is missing, then number DESC, then id', async () => {
    const refs: NormalizedReference[] = [
      {
        id: 'i-b',
        canonicalKey: 'gh:acme/app#issue:10',
        kind: 'issue',
        provider: 'github',
        number: 10,
        label: '#10',
        title: null,
        url: 'https://github.com/acme/app/issues/10',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 10 }
      },
      {
        id: 'i-a',
        canonicalKey: 'gh:acme/app#issue:10-dup',
        kind: 'issue',
        provider: 'github',
        number: 10,
        label: '#10',
        title: null,
        url: 'https://github.com/acme/app/issues/10',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 10 }
      },
      {
        id: 'i-newer-upd',
        canonicalKey: 'gh:acme/app#issue:11',
        kind: 'issue',
        provider: 'github',
        number: 11,
        label: '#11',
        title: null,
        url: 'https://github.com/acme/app/issues/11',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 11 }
      },
      {
        id: 'i-higher-num',
        canonicalKey: 'gh:acme/app#issue:12',
        kind: 'issue',
        provider: 'github',
        number: 12,
        label: '#12',
        title: null,
        url: 'https://github.com/acme/app/issues/12',
        inCurrentThread: false,
        githubRef: { owner: 'acme', repo: 'app', kind: 'issue', number: 12 }
      }
    ]
    const items = new Map<string, GitHubItemMetadata>()
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 10), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 10,
      title: 'Ten',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/10',
      createdAt: null,
      updatedAt: '2026-12-28T01:00:00Z',
      commentCount: 0,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 11), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 11,
      title: 'Eleven',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/11',
      createdAt: null,
      updatedAt: '2026-12-28T05:00:00Z',
      commentCount: 0,
      assignees: [],
      fetchedAt: 100
    })
    items.set(makeGitHubItemKey('acme', 'app', 'issue', 12), {
      kind: 'issue',
      owner: 'acme',
      repo: 'app',
      number: 12,
      title: 'Twelve',
      state: 'OPEN',
      url: 'https://github.com/acme/app/issues/12',
      createdAt: null,
      updatedAt: '2026-12-28T01:00:00Z',
      commentCount: 0,
      assignees: [],
      fetchedAt: 100
    })

    const collector = createIssuesAndPrsCollector({
      readReferences: async () => refs,
      githubCache: {
        readBatch: async () => ({
          items,
          offline: false,
          offlineReason: null,
          refreshing: false,
          lastFetchedAt: 100
        })
      }
    })
    const res = await collector.collect(makeCollectContext(makeScope()))
    assert.deepEqual(
      res.data?.issues.map((i) => i.id),
      ['i-newer-upd', 'i-higher-num', 'i-a', 'i-b']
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
    assert.equal(res.data?.prs[0]?.commentCount, null)
  })
})

describe('issues-and-prs view', () => {
  it('keeps all open items expanded by default, folds only closed/merged, orders #N before title, renders shared SVG icons & PR comments+CI, escapes XSS, and preserves PanelShell banners', () => {
    const doc = makeFakeDocumentWithNs()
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
          createdAt: '2026-12-27T08:00:00Z',
          updatedAt: '2026-12-28T10:00:00Z',
          inCurrentThread: true,
          githubEnriched: true
        },
        {
          id: 'i-open-2',
          readKey: 'acme/app#13',
          number: 13,
          label: '#13',
          provider: 'github',
          title: 'Second open issue',
          state: 'OPEN',
          url: 'https://github.com/acme/app/issues/13',
          assignees: [],
          commentCount: 0,
          unreadCount: 0,
          createdAt: '2026-12-26T08:00:00Z',
          updatedAt: '2026-12-28T09:30:00Z',
          inCurrentThread: false,
          githubEnriched: true
        },
        {
          id: 'i-open-3',
          readKey: 'acme/app#14',
          number: 14,
          label: '#14',
          provider: 'github',
          title: 'Third open issue',
          state: 'OPEN',
          url: 'https://github.com/acme/app/issues/14',
          assignees: [],
          commentCount: null,
          unreadCount: 0,
          createdAt: '2026-12-25T08:00:00Z',
          updatedAt: '2026-12-28T09:15:00Z',
          inCurrentThread: false,
          githubEnriched: true
        },
        {
          id: 'i-offline',
          readKey: 'acme/app#15',
          number: 15,
          label: '#15',
          provider: 'github',
          title: null,
          state: null,
          url: 'https://github.com/acme/app/issues/15',
          assignees: [],
          commentCount: null,
          unreadCount: 0,
          createdAt: null,
          updatedAt: null,
          inCurrentThread: false,
          githubEnriched: false
        },
        {
          id: 'i-2',
          readKey: 'acme/app#12',
          number: 12,
          label: '#12',
          provider: 'github',
          title: 'Closed zero comment issue',
          state: 'CLOSED',
          url: 'https://github.com/acme/app/issues/12',
          assignees: [],
          commentCount: 0,
          unreadCount: 0,
          createdAt: '2026-12-24T08:00:00Z',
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
          commentCount: 3,
          url: 'https://github.com/acme/app/pull/21',
          createdAt: '2026-12-28T09:00:00Z',
          updatedAt: '2026-12-28T11:00:00Z',
          inCurrentThread: true,
          githubEnriched: true
        },
        {
          id: 'p-open-2',
          number: 23,
          label: '#23',
          provider: 'github',
          title: 'Second open PR',
          state: 'OPEN',
          ciStatus: null,
          commentCount: null,
          url: 'https://github.com/acme/app/pull/23',
          createdAt: '2026-12-27T09:00:00Z',
          updatedAt: '2026-12-28T10:30:00Z',
          inCurrentThread: false,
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
          commentCount: 1,
          url: null,
          createdAt: '2026-12-25T08:00:00Z',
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

    // Default state: ALL 4 open/offline issues + ALL 2 open/draft PRs shown; only closed/merged folded.
    assert.equal(root.findAllByClass('sc-ip-issue').length, 4)
    assert.equal(root.findAllByClass('sc-ip-pr').length, 2)
    assert.equal(root.findByAttr('data-action', 'toggle-issues')?.textContent, 'Show 1 closed issue')
    assert.equal(root.findByAttr('data-action', 'toggle-prs')?.textContent, 'Show 1 closed PR')

    // Single-row 4-column DOM order: badge -> #N -> title -> meta.
    const issue1 = root.findByAttr('data-issue-id', 'i-1')
    assert.ok(issue1)
    assert.deepEqual(
      issue1.children.map((child) => child.className.split(/\s+/)[0]),
      ['sc-ip-badge', 'sc-ip-num', 'sc-ip-title', 'sc-ip-meta']
    )
    assert.equal(issue1.findByClass('sc-ip-badge')?.findByClass('sc-ip-badge-text')?.textContent, 'Open')
    const svgIcon = issue1.findByClass('sc-ip-badge')?.children[0]
    assert.equal(svgIcon?.tagName, 'SVG')
    assert.equal(svgIcon?.getAttribute('data-icon'), 'issue-open')
    assert.equal(svgIcon?.getAttribute('width'), '11')
    assert.equal(svgIcon?.getAttribute('height'), '11')
    assert.equal(issue1.findByClass('sc-ip-num')?.textContent, '#11')
    assert.equal(issue1.findByClass('sc-ip-title')?.textContent, '<img src=x onerror=alert(1)>')
    const issue1Comments = issue1.findByClass('sc-ip-meta')?.findByClass('sc-ip-comments')
    assert.equal(issue1Comments?.children[0]?.tagName, 'SVG')
    assert.equal(issue1Comments?.children[0]?.getAttribute('data-icon'), 'comment')
    assert.equal(issue1Comments?.findByClass('sc-ip-comment-count')?.textContent, '8')
    assert.equal(issue1.findByClass('sc-ip-meta')?.findByClass('sc-ip-unread')?.textContent, '+2*')
    const fmtLocal = (iso: string): string => {
      const d = new Date(Date.parse(iso))
      const pad = (n: number): string => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    assert.equal(
      issue1.getAttribute('title'),
      `<img src=x onerror=alert(1)> (#11)\nCreated: ${fmtLocal('2026-12-27T08:00:00Z')}\nUpdated: ${fmtLocal('2026-12-28T10:00:00Z')}`
    )

    // Offline issue without title keeps #15 in .sc-ip-num without duplicating #15 #15.
    const offlineIssue = root.findByAttr('data-issue-id', 'i-offline')
    assert.equal(offlineIssue?.findByClass('sc-ip-num')?.textContent, '#15')
    assert.equal(offlineIssue?.findByClass('sc-ip-title')?.textContent, '')
    assert.equal(offlineIssue?.findByClass('sc-ip-meta'), null)

    // PR with neither comments nor ciStatus omits right meta column entirely.
    const openPr2 = root.findByAttr('data-pr-id', 'p-open-2')
    assert.equal(openPr2?.findByClass('sc-ip-meta'), null)
    assert.equal(openPr2?.findByClass('sc-ip-num')?.textContent, '#23')
    assert.deepEqual(
      openPr2?.children.map((child) => child.className.split(/\s+/)[0]),
      ['sc-ip-badge', 'sc-ip-num', 'sc-ip-title']
    )

    // PR with both commentCount and ciStatus renders SVG comment icon + count alongside CI label.
    const draftPr = root.findByAttr('data-pr-id', 'p-1')
    assert.deepEqual(
      draftPr?.children.map((child) => child.className.split(/\s+/)[0]),
      ['sc-ip-badge', 'sc-ip-num', 'sc-ip-title', 'sc-ip-meta']
    )
    const draftPrComments = draftPr?.findByClass('sc-ip-meta')?.findByClass('sc-ip-comments')
    assert.equal(draftPrComments?.children[0]?.tagName, 'SVG')
    assert.equal(draftPrComments?.children[0]?.getAttribute('data-icon'), 'comment')
    assert.equal(draftPrComments?.findByClass('sc-ip-comment-count')?.textContent, '3')
    const draftPrCi = draftPr?.findByClass('sc-ip-ci')
    assert.equal(draftPrCi?.getAttribute('data-ci'), 'FAIL')
    assert.equal(draftPrCi?.getAttribute('title'), 'Some checks failed')
    assert.equal(draftPrCi?.children[0]?.getAttribute('data-icon'), 'x-circle')

    // Refresh button renders shared Lucide refresh SVG icon and aria-label.
    const refreshBtn = root.findByAttr('data-action', 'refresh')
    assert.equal(refreshBtn?.getAttribute('aria-label'), 'Refresh Issues & PRs')
    assert.equal(refreshBtn?.children[0]?.tagName, 'SVG')
    assert.equal(refreshBtn?.children[0]?.getAttribute('data-icon'), 'refresh')

    // Expand closed issues: button says `Hide closed issues` (no ^ or v).
    root.findByAttr('data-action', 'toggle-issues')?.click()
    assert.equal(root.findAllByClass('sc-ip-issue').length, 5)
    assert.equal(root.findByAttr('data-action', 'toggle-issues')?.textContent, 'Hide closed issues')
    const issue2 = root.findByAttr('data-issue-id', 'i-2')
    assert.equal(issue2?.findByClass('sc-ip-meta'), null)
    assert.equal(issue2?.findByClass('sc-ip-comments'), null)

    // Expand closed PRs: missing URL PR is non-clickable disabled div and renders both comment count & CI.
    root.findByAttr('data-action', 'toggle-prs')?.click()
    assert.equal(root.findAllByClass('sc-ip-pr').length, 3)
    assert.equal(root.findByAttr('data-action', 'toggle-prs')?.textContent, 'Hide closed PRs')
    const pr2 = root.findByAttr('data-pr-id', 'p-2')
    assert.equal(pr2?.tagName, 'DIV')
    assert.equal(pr2?.getAttribute('aria-disabled'), 'true')
    assert.equal(pr2?.findByClass('sc-ip-comment-count')?.textContent, '1')
    const pr2Ci = pr2?.findByClass('sc-ip-ci')
    assert.equal(pr2Ci?.getAttribute('data-ci'), 'OK')
    assert.equal(pr2Ci?.getAttribute('title'), 'All checks passed')
    assert.equal(pr2Ci?.children[0]?.getAttribute('data-icon'), 'check-circle')

    // Refreshing state spins only the refresh SVG icon (not the button border box).
    const refreshingContainer = new FakeElement('div')
    createIssuesAndPrsView({ documentRef: doc }).render(
      refreshingContainer as unknown as HTMLElement,
      { ...snapshot, data: { ...data, refreshing: true } },
      helpers
    )
    const spinningBtn = refreshingContainer.findByAttr('data-action', 'refresh')
    assert.equal(spinningBtn?.getAttribute('data-refreshing'), 'true')
    assert.ok(!spinningBtn?.className.split(/\s+/).includes('sc-spinning'))
    assert.ok(spinningBtn?.children[0]?.getAttribute('class')?.split(/\s+/).includes('sc-ip-refresh-icon'))
    assert.ok(spinningBtn?.children[0]?.getAttribute('class')?.split(/\s+/).includes('sc-spinning'))

    // PR with commentCount only (ciStatus null) still renders .sc-ip-meta.
    const commentOnlyPrContainer = new FakeElement('div')
    createIssuesAndPrsView({ documentRef: doc }).render(
      commentOnlyPrContainer as unknown as HTMLElement,
      {
        ...snapshot,
        status: 'ready',
        degradedReason: undefined,
        data: {
          ...data,
          issues: [],
          prs: [
            {
              ...data.prs[0]!,
              ciStatus: null,
              commentCount: 5
            }
          ]
        }
      },
      helpers
    )
    assert.equal(commentOnlyPrContainer.findByClass('sc-ip-comment-count')?.textContent, '5')
    assert.equal(commentOnlyPrContainer.findByClass('sc-ip-ci'), null)

    // Re-render preserves PanelShell banner and omits old root.
    view.render(container as unknown as HTMLElement, snapshot, helpers)
    assert.equal(container.findAllByClass('sc-block-degraded').length, 1)
    assert.equal(container.findAllByClass('sc-ip-root').length, 1)
  })

  it('falls back to crisp symbol spans when document lacks createElementNS', () => {
    const doc = makeFakeDocument()
    const container = new FakeElement('div')
    const view = createIssuesAndPrsView({ documentRef: doc })
    view.render(
      container as unknown as HTMLElement,
      {
        blockId: 'issues-and-prs',
        status: 'ready',
        scopeKey: 'local::ws-1::sess-ns',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: {
          offline: false,
          offlineReason: null,
          refreshing: false,
          issues: [
            {
              id: 'i-open',
              readKey: 'acme/app#1',
              number: 1,
              label: '#1',
              provider: 'github',
              title: 'Open issue',
              state: 'OPEN',
              url: 'https://github.com/acme/app/issues/1',
              assignees: [],
              commentCount: 0,
              unreadCount: 0,
              createdAt: null,
              updatedAt: null,
              inCurrentThread: false,
              githubEnriched: true
            },
            {
              id: 'i-closed',
              readKey: 'acme/app#2',
              number: 2,
              label: '#2',
              provider: 'github',
              title: 'Closed issue',
              state: 'CLOSED',
              url: 'https://github.com/acme/app/issues/2',
              assignees: [],
              commentCount: 0,
              unreadCount: 0,
              createdAt: null,
              updatedAt: null,
              inCurrentThread: false,
              githubEnriched: true
            }
          ],
          prs: [
            {
              id: 'p-open',
              number: 3,
              label: '#3',
              provider: 'github',
              title: 'Open PR',
              state: 'OPEN',
              ciStatus: null,
              commentCount: null,
              url: 'https://github.com/acme/app/pull/3',
              createdAt: null,
              updatedAt: null,
              inCurrentThread: false,
              githubEnriched: true
            },
            {
              id: 'p-merged',
              number: 4,
              label: '#4',
              provider: 'github',
              title: 'Merged PR',
              state: 'MERGED',
              ciStatus: null,
              commentCount: null,
              url: 'https://github.com/acme/app/pull/4',
              createdAt: null,
              updatedAt: null,
              inCurrentThread: false,
              githubEnriched: true
            }
          ]
        }
      },
      {
        openExternal: async () => ({ opened: true }),
        requestRefresh: async () => {},
        getStorage: async () => null,
        setStorage: async () => {}
      }
    )

    container.findByAttr('data-action', 'toggle-issues')?.click()
    container.findByAttr('data-action', 'toggle-prs')?.click()
    assert.equal(container.findByAttr('data-issue-id', 'i-open')?.findByClass('sc-ip-icon')?.textContent, 'o')
    assert.equal(container.findByAttr('data-issue-id', 'i-closed')?.findByClass('sc-ip-icon')?.textContent, 'v')
    assert.equal(container.findByAttr('data-pr-id', 'p-open')?.findByClass('sc-ip-icon')?.textContent, 'p')
    assert.equal(container.findByAttr('data-pr-id', 'p-merged')?.findByClass('sc-ip-icon')?.textContent, 'm')
    assert.equal(container.findByAttr('data-action', 'refresh')?.findByClass('sc-ip-refresh-icon')?.textContent, 'R')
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
            createdAt: null,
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
    assert.equal(container.findByClass('sc-ip-comment-count')?.textContent, '8')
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
              commentCount: null,
              url: 'https://github.com/acme/app/pull/12',
              createdAt: null,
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
    assert.equal(container.findByClass('sc-ip-badge-text')?.textContent, 'PR')
    assert.equal(container.findByClass('sc-ip-icon')?.textContent, '.')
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
                createdAt: '2026-12-27T10:00:00Z',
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
                commentCount: 2,
                url: 'https://github.com/acme/app/pull/80',
                createdAt: '2026-12-28T12:00:00Z',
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
                commentCount: 6,
                url: 'https://github.com/acme/app/pull/81',
                createdAt: '2026-12-26T11:00:00Z',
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
    assert.ok(refreshBtn.className.split(/\s+/).includes('sc-icon-btn'))
    refreshBtn.click()
    await Promise.resolve()
    assert.deepEqual(refreshed, ['issues-and-prs'])
  })

  it('shows latest 1 closed item when a group has zero open items and applies unified control classes', () => {
    const doc = makeFakeDocumentWithNs()
    const helpers: BlockViewHelpers = {
      openExternal: async () => ({ opened: true }),
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }

    const mkIssue = (id: string, num: number) => ({
      id,
      readKey: `acme/app#${num}`,
      number: num,
      label: `#${num}`,
      provider: 'github',
      title: `Closed issue ${num}`,
      state: 'CLOSED' as const,
      url: `https://github.com/acme/app/issues/${num}`,
      assignees: [] as const,
      commentCount: 0,
      unreadCount: 0,
      createdAt: null,
      updatedAt: null,
      inCurrentThread: false,
      githubEnriched: true
    })

    const mkPr = (id: string, num: number, state: 'CLOSED' | 'MERGED') => ({
      id,
      number: num,
      label: `#${num}`,
      provider: 'github',
      title: `${state} PR ${num}`,
      state,
      ciStatus: null,
      commentCount: null,
      url: `https://github.com/acme/app/pull/${num}`,
      createdAt: null,
      updatedAt: null,
      inCurrentThread: false,
      githubEnriched: true
    })

    // Multiple closed issues & multiple closed/merged PRs with zero open items.
    const multiContainer = new FakeElement('div')
    createIssuesAndPrsView({ documentRef: doc }).render(
      multiContainer as unknown as HTMLElement,
      {
        blockId: 'issues-and-prs',
        status: 'ready',
        scopeKey: 'local::ws-zero::multi',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: {
          offline: false,
          offlineReason: null,
          refreshing: false,
          issues: [mkIssue('i-3', 3), mkIssue('i-2', 2), mkIssue('i-1', 1)],
          prs: [mkPr('p-2', 20, 'MERGED'), mkPr('p-1', 10, 'CLOSED')]
        }
      },
      helpers
    )

    const refreshBtn = multiContainer.findByAttr('data-action', 'refresh')
    assert.ok(refreshBtn?.className.split(/\s+/).includes('sc-icon-btn'))

    assert.equal(multiContainer.findAllByClass('sc-ip-issue').length, 1)
    assert.equal(multiContainer.findAllByClass('sc-ip-issue')[0]?.getAttribute('data-issue-id'), 'i-3')
    const issueToggle = multiContainer.findByAttr('data-action', 'toggle-issues')
    assert.ok(issueToggle?.className.split(/\s+/).includes('sc-inline-toggle'))
    assert.equal(issueToggle?.textContent, 'Show 2 more closed issues')

    assert.equal(multiContainer.findAllByClass('sc-ip-pr').length, 1)
    assert.equal(multiContainer.findAllByClass('sc-ip-pr')[0]?.getAttribute('data-pr-id'), 'p-2')
    const prToggle = multiContainer.findByAttr('data-action', 'toggle-prs')
    assert.ok(prToggle?.className.split(/\s+/).includes('sc-inline-toggle'))
    assert.equal(prToggle?.textContent, 'Show 1 more closed PR')

    // Expanding shows the remaining items and updates labels to Hide closed ...
    issueToggle?.click()
    assert.equal(multiContainer.findAllByClass('sc-ip-issue').length, 3)
    assert.equal(multiContainer.findByAttr('data-action', 'toggle-issues')?.textContent, 'Hide closed issues')
    prToggle?.click()
    assert.equal(multiContainer.findAllByClass('sc-ip-pr').length, 2)
    assert.equal(multiContainer.findByAttr('data-action', 'toggle-prs')?.textContent, 'Hide closed PRs')

    // Only 1 closed issue and 1 merged PR: show both directly with NO toggle buttons.
    const singleContainer = new FakeElement('div')
    createIssuesAndPrsView({ documentRef: doc }).render(
      singleContainer as unknown as HTMLElement,
      {
        blockId: 'issues-and-prs',
        status: 'ready',
        scopeKey: 'local::ws-zero::single',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: {
          offline: false,
          offlineReason: null,
          refreshing: false,
          issues: [mkIssue('i-only', 99)],
          prs: [mkPr('p-only', 88, 'MERGED')]
        }
      },
      helpers
    )

    assert.equal(singleContainer.findAllByClass('sc-ip-issue').length, 1)
    assert.equal(singleContainer.findByAttr('data-action', 'toggle-issues'), null)
    assert.equal(singleContainer.findAllByClass('sc-ip-pr').length, 1)
    assert.equal(singleContainer.findByAttr('data-action', 'toggle-prs'), null)

    // Initial unenriched refreshing snapshot renders a single loading line instead of flashing all closed items open.
    const loadingContainer = new FakeElement('div')
    createIssuesAndPrsView({ documentRef: doc }).render(
      loadingContainer as unknown as HTMLElement,
      {
        blockId: 'issues-and-prs',
        status: 'ready',
        scopeKey: 'local::ws-zero::loading',
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: {
          offline: false,
          offlineReason: null,
          refreshing: true,
          issues: [
            { ...mkIssue('i-u1', 1), state: null, githubEnriched: false },
            { ...mkIssue('i-u2', 2), state: null, githubEnriched: false }
          ],
          prs: [
            { ...mkPr('p-u1', 3, 'MERGED'), state: null, githubEnriched: false }
          ]
        }
      },
      helpers
    )
    assert.equal(loadingContainer.findByClass('sc-ip-loading')?.textContent, 'Loading Issues & PRs…')
    assert.equal(loadingContainer.findAllByClass('sc-ip-issue').length, 0)
    assert.equal(loadingContainer.findAllByClass('sc-ip-pr').length, 0)
  })

  it('merges workspace repo branch PRs (including additional repos) into Issues & PRs without duplicates', async () => {
    const scope = makeScope()
    const collector = createIssuesAndPrsCollector({
      readReferences: async () => [
        {
          id: 'gh:acme/plugin#pr:6',
          canonicalKey: 'gh:acme/plugin#pr:6',
          kind: 'pr',
          provider: 'github',
          number: 6,
          label: '#6',
          title: 'Old PR 6',
          url: 'https://github.com/acme/plugin/pull/6',
          githubRef: { owner: 'acme', repo: 'plugin', kind: 'pr', number: 6 },
          inCurrentThread: false
        }
      ],
      getBranchPrReferences: (workspaceId) =>
        workspaceId === scope.workspaceId
          ? [
              {
                id: 'gh:acme/plugin#pr:12',
                canonicalKey: 'gh:acme/plugin#pr:12',
                kind: 'pr',
                provider: 'github',
                number: 12,
                label: '#12',
                title: 'feat: Summary Card V2',
                url: 'https://github.com/acme/plugin/pull/12',
                githubRef: { owner: 'acme', repo: 'plugin', kind: 'pr', number: 12 },
                inCurrentThread: true
              },
              {
                id: 'gh:acme/plugin#pr:6',
                canonicalKey: 'gh:acme/plugin#pr:6',
                kind: 'pr',
                provider: 'github',
                number: 6,
                label: '#6',
                title: 'Duplicate PR 6',
                url: 'https://github.com/acme/plugin/pull/6',
                githubRef: { owner: 'acme', repo: 'plugin', kind: 'pr', number: 6 },
                inCurrentThread: true
              }
            ]
          : [],
      githubCache: {
        async readBatch(req) {
          const items = new Map<string, GitHubItemMetadata>()
          for (const ref of req.refs) {
            if (ref.number === 12) {
              items.set('acme/plugin#pr:12', {
                kind: 'pr',
                owner: 'acme',
                repo: 'plugin',
                number: 12,
                title: 'feat: Summary Card V2',
                state: 'OPEN',
                url: 'https://github.com/acme/plugin/pull/12',
                createdAt: '2026-12-29T05:00:00Z',
                updatedAt: '2026-12-29T05:10:00Z',
                headRefName: 'feat/v2',
                ciStatus: 'OK',
                commentCount: 2,
                fetchedAt: 1000
              })
            } else if (ref.number === 6) {
              items.set('acme/plugin#pr:6', {
                kind: 'pr',
                owner: 'acme',
                repo: 'plugin',
                number: 6,
                title: 'Old PR 6',
                state: 'MERGED',
                url: 'https://github.com/acme/plugin/pull/6',
                createdAt: '2026-12-20T05:00:00Z',
                updatedAt: '2026-12-20T05:10:00Z',
                headRefName: 'old-branch',
                ciStatus: null,
                commentCount: 0,
                fetchedAt: 1000
              })
            }
          }
          return { items, offline: false, offlineReason: null, refreshing: false, lastFetchedAt: 1000 }
        }
      }
    })

    const res = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(res.status, 'ready')
    assert.deepEqual(
      res.data?.prs.map((p) => ({ number: p.number, state: p.state, title: p.title })),
      [
        { number: 12, state: 'OPEN', title: 'feat: Summary Card V2' },
        { number: 6, state: 'MERGED', title: 'Old PR 6' }
      ]
    )
  })

  it('reads and enriches paired remote workspace references via --environment', async () => {
    const cliArgs: Array<readonly string[]> = []
    const remoteScope = makeScope({
      workspaceId: 'identity:wt2:runtime:env-1:inst-9',
      workspacePath: null,
      hostId: 'runtime:env-1',
      hostLabel: 'RemoteBox',
      isRemote: true,
      hostConfirmedLocal: false,
      environmentId: 'env-1',
      worktreeSelector: 'identity:wt2:local:inst-9'
    })

    const collector = createIssuesAndPrsCollector({
      readReferences: (s, opts) =>
        readWorkspaceReferences(s, {
          ...opts,
          runOrcaJson: async <T>(args: readonly string[]) => {
            cliArgs.push(args)
            return {
              ok: true,
              result: {
                references: [
                  {
                    id: 'ref-remote-pr',
                    kind: 'pr',
                    provider: 'github',
                    number: 42,
                    url: 'https://github.com/acme/plugin/pull/42'
                  }
                ]
              }
            } as T
          }
        }),
      githubCache: {
        readBatch: async () => ({
          items: new Map([
            [
              'acme/plugin#pr:42',
              {
                kind: 'pr',
                owner: 'acme',
                repo: 'plugin',
                number: 42,
                title: 'Remote PR',
                state: 'OPEN',
                url: 'https://github.com/acme/plugin/pull/42',
                createdAt: '2026-12-29T01:00:00Z',
                updatedAt: '2026-12-29T02:00:00Z',
                headRefName: 'feat/remote',
                ciStatus: 'OK',
                commentCount: 3,
                fetchedAt: 1000
              }
            ]
          ]),
          offline: false,
          offlineReason: null,
          refreshing: false,
          lastFetchedAt: 1000
        })
      }
    })

    const res = await collector.collect(makeCollectContext(remoteScope))
    assert.deepEqual(cliArgs[0], [
      'reference',
      'list',
      '--worktree',
      'identity:wt2:local:inst-9',
      '--json',
      '--environment',
      'env-1'
    ])
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.prs.length, 1)
    assert.equal(res.data?.prs[0]?.number, 42)
    assert.equal(res.data?.prs[0]?.ciStatus, 'OK')
  })
})
