import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  createWorkspaceReposCollector,
  MAX_EXPANDED_LRU_ENTRIES,
  updateExpandedLruMap
} from '../../src/blocks/workspace-repos/collector.ts'
import { inspectLocalGitRepo } from '../../src/blocks/workspace-repos/git-inspector.ts'
import {
  discoverWorkspaceRepos,
  normalizeWorktreeSelector
} from '../../src/blocks/workspace-repos/repo-discovery.ts'
import type {
  DiscoveredRepo,
  RepoEntryStatus,
  WorkspaceReposBlockData
} from '../../src/blocks/workspace-repos/types.ts'
import { createWorkspaceReposView } from '../../src/blocks/workspace-repos/view.ts'
import type {
  ActiveScope,
  BlockCollectContext,
  BlockSnapshot,
  BlockViewHelpers,
  SharedReadBus
} from '../../src/core/block-contract.ts'
import {
  buildReadOnlyGitArgs,
  buildReadOnlyGitEnv,
  CliError,
  READ_ONLY_GIT_ENV_OVERRIDES,
  READ_ONLY_GIT_PREFIX_ARGS,
  runReadOnlyGit
} from '../../src/core/orca-cli.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const raw = mkdtempSync(path.join(tmpdir(), prefix))
  const resolved = realpathSync(raw)
  tempDirs.push(resolved)
  return resolved
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Demo User',
      GIT_AUTHOR_EMAIL: 'demo@example.invalid',
      GIT_COMMITTER_NAME: 'Demo User',
      GIT_COMMITTER_EMAIL: 'demo@example.invalid'
    }
  }).trim()
}

function initRepoWithOriginMain(name: string): {
  readonly repoDir: string
  readonly originDir: string
  readonly initialSha: string
} {
  const root = makeTempDir(`ws-repos-${name}-`)
  const originDir = path.join(root, 'origin.git')
  const repoDir = path.join(root, name)

  execFileSync('git', ['init', '--bare', '--initial-branch=main', originDir], { encoding: 'utf8' })
  execFileSync('git', ['init', '--initial-branch=main', repoDir], { encoding: 'utf8' })
  git(repoDir, ['remote', 'add', 'origin', originDir])

  writeFileSync(path.join(repoDir, 'app.txt'), 'line 1\nline 2\nline 3\n', 'utf8')
  git(repoDir, ['add', 'app.txt'])
  git(repoDir, ['commit', '-m', 'initial commit'])
  git(repoDir, ['push', '-u', 'origin', 'main'])
  git(repoDir, ['remote', 'set-head', 'origin', 'main'])

  const initialSha = git(repoDir, ['rev-parse', 'HEAD'])
  return { repoDir, originDir, initialSha }
}

function makeScope(overrides: Partial<ActiveScope> = {}): ActiveScope {
  const workspaceId = overrides.workspaceId === undefined ? 'ws-acme-1' : overrides.workspaceId
  return {
    runtimeId: 'rt-test',
    workspaceId,
    workspaceName: 'acme-app',
    workspacePath: '/tmp/acme-app',
    branch: 'main',
    hostId: null,
    hostLabel: 'local',
    isRemote: false,
    hostConfirmedLocal: true,
    sessionId: null,
    sessionTitle: null,
    agent: null,
    scopeKey: `local::${workspaceId ?? 'none'}::workspace`,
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

function makeCollectContext(scope: ActiveScope): BlockCollectContext {
  return {
    scope,
    signal: new AbortController().signal,
    bus: makeFakeBus(scope),
    manual: false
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
    return (
      this.queryAll((el) => el.className.split(/\s+/).includes(className))[0] ?? null
    )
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
    createElement: (tag: string) => new FakeElement(tag) as unknown as HTMLElement
  } as unknown as Document
}

describe('Block 2: workspace-repos git-inspector', () => {
  it('computes ahead/behind and merge-base diff without counting upstream commits', async () => {
    const { repoDir, originDir } = initRepoWithOriginMain('acme-app')

    // Branch off initial commit and add a 2-line addition + 1-line deletion (+2 -1).
    git(repoDir, ['checkout', '-b', 'feat/card-layout'])
    writeFileSync(path.join(repoDir, 'app.txt'), 'line 1\nline 2 updated\nline 3\nline 4\n', 'utf8')
    git(repoDir, ['add', 'app.txt'])
    git(repoDir, ['commit', '-m', 'feature change'])

    // Simulate someone else pushing a large commit to origin/main AFTER we branched.
    const otherDir = makeTempDir('ws-repos-other-')
    execFileSync('git', ['clone', originDir, otherDir], { encoding: 'utf8' })
    writeFileSync(
      path.join(otherDir, 'other.txt'),
      Array.from({ length: 25 }, (_, i) => `upstream ${i + 1}`).join('\n') + '\n',
      'utf8'
    )
    git(otherDir, ['add', 'other.txt'])
    git(otherDir, ['commit', '-m', 'upstream change'])
    git(otherDir, ['push', 'origin', 'main'])

    // Update local origin/main ref in test harness (production code never fetches).
    git(repoDir, ['fetch', 'origin'])

    const repo: DiscoveredRepo = {
      id: 'acme-app',
      name: 'acme-app',
      path: repoDir,
      isPrimary: true
    }

    const startedAt = performance.now()
    const status = await inspectLocalGitRepo(repo)
    const elapsedMs = performance.now() - startedAt

    assert.equal(status.collected, true)
    assert.equal(status.branchLabel, 'feat/card-layout')
    assert.equal(status.branchFull, 'feat/card-layout')
    assert.equal(status.isDetached, false)
    assert.equal(status.isDefaultBranch, false)
    assert.equal(status.baseRef, 'origin/main')
    assert.equal(status.ahead, 1)
    assert.equal(status.behind, 1)
    // Must match ONLY our branch change (+2 -1), NOT the 25-line upstream commit.
    assert.equal(status.additions, 2)
    assert.equal(status.deletions, 1)
    assert.equal(status.changedFiles, 1)
    assert.equal(status.diffBaselineLabel, 'vs origin/main')
    assert.equal(status.errorMessage, undefined)
    // Record real latency in test diagnostics without flaking under heavy CI load.
    console.log(`[workspace-repos] single-repo git inspection latency: ${elapsedMs.toFixed(1)} ms`)
    assert.ok(elapsedMs < 200, `Expected fast local git inspection, got ${elapsedMs.toFixed(1)} ms`)
  })

  it('abbreviates detached HEAD as HEAD@<7-char-sha> with full SHA tooltip', async () => {
    const { repoDir, initialSha } = initRepoWithOriginMain('acme-detached')
    git(repoDir, ['checkout', '--detach', initialSha])

    const status = await inspectLocalGitRepo({
      id: 'acme-detached',
      name: 'acme-detached',
      path: repoDir,
      isPrimary: true
    })

    assert.equal(status.isDetached, true)
    assert.equal(status.branchLabel, `HEAD@${initialSha.slice(0, 7)}`)
    assert.equal(status.branchFull, initialSha)
    assert.equal(status.ahead, 0)
    assert.equal(status.behind, 0)
  })

  it('reports uncommitted working tree diff on default branch and counts binary files safely', async () => {
    const { repoDir } = initRepoWithOriginMain('acme-dirty')
    writeFileSync(path.join(repoDir, 'app.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n', 'utf8')
    // Add and stage a binary file so numstat emits "-\t-\ticon.bin".
    writeFileSync(path.join(repoDir, 'icon.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
    git(repoDir, ['add', 'icon.bin'])

    const status = await inspectLocalGitRepo({
      id: 'acme-dirty',
      name: 'acme-dirty',
      path: repoDir,
      isPrimary: true
    })

    assert.equal(status.isDefaultBranch, true)
    assert.equal(status.diffBaselineLabel, 'uncommitted')
    assert.equal(status.additions, 2)
    assert.equal(status.deletions, 0)
    assert.equal(status.changedFiles, 2)
  })

  it('gracefully degrades when no remote default branch exists', async () => {
    const repoDir = makeTempDir('ws-repos-noremote-')
    execFileSync('git', ['init', '--initial-branch=main', repoDir], { encoding: 'utf8' })
    writeFileSync(path.join(repoDir, 'notes.txt'), 'hello\n', 'utf8')
    git(repoDir, ['add', 'notes.txt'])
    git(repoDir, ['commit', '-m', 'local only'])

    const status = await inspectLocalGitRepo({
      id: 'acme-local',
      name: 'acme-local',
      path: repoDir,
      isPrimary: true
    })

    assert.equal(status.collected, true)
    assert.equal(status.branchLabel, 'main')
    assert.equal(status.baseRef, null)
    assert.equal(status.ahead, null)
    assert.equal(status.behind, null)
    assert.equal(status.isDefaultBranch, false)
    assert.equal(status.additions, 0)
    assert.equal(status.deletions, 0)
    assert.equal(status.diffBaselineLabel, 'uncommitted')
  })

  it('contains git timeout errors per repo', async () => {
    const status = await inspectLocalGitRepo(
      { id: 'broken', name: 'acme-broken', path: '/tmp/nonexistent', isPrimary: false },
      {
        runGit: async () => {
          throw new CliError('timeout', 'Command git timed out after 2000ms', {
            command: 'git',
            args: ['status']
          })
        }
      }
    )

    assert.equal(status.collected, true)
    assert.equal(status.branchLabel, '?')
    assert.equal(status.errorMessage, 'git timeout')
    assert.equal(status.ahead, null)
    assert.equal(status.behind, null)
  })

  it('enforces read-only git environment overrides and prefix arguments', () => {
    const env = buildReadOnlyGitEnv({ PATH: '/usr/bin' })
    assert.equal(env.GIT_OPTIONAL_LOCKS, READ_ONLY_GIT_ENV_OVERRIDES.GIT_OPTIONAL_LOCKS)
    assert.equal(env.GIT_NO_LAZY_FETCH, READ_ONLY_GIT_ENV_OVERRIDES.GIT_NO_LAZY_FETCH)
    assert.equal(env.GIT_TERMINAL_PROMPT, READ_ONLY_GIT_ENV_OVERRIDES.GIT_TERMINAL_PROMPT)
    assert.equal(env.GIT_SSH_COMMAND, READ_ONLY_GIT_ENV_OVERRIDES.GIT_SSH_COMMAND)
    assert.equal(env.GIT_ALLOW_PROTOCOL, READ_ONLY_GIT_ENV_OVERRIDES.GIT_ALLOW_PROTOCOL)

    const args = buildReadOnlyGitArgs(['status', '--porcelain=v2'])
    assert.deepEqual(args, [...READ_ONLY_GIT_PREFIX_ARGS, 'status', '--porcelain=v2'])
  })

  it('uses runReadOnlyGit from core orca-cli without throwing on clean repo', async () => {
    const { repoDir } = initRepoWithOriginMain('acme-ro-check')
    const result = await runReadOnlyGit(repoDir, ['rev-parse', '--is-inside-work-tree'])
    assert.equal(result.stdout.trim(), 'true')
  })
})

describe('Block 2: workspace-repos discovery', () => {
  it('normalizes worktree selectors per Orca CLI spec', () => {
    assert.equal(normalizeWorktreeSelector('identity:abc'), 'identity:abc')
    assert.equal(normalizeWorktreeSelector('folder:my-task'), 'folder:my-task')
    assert.equal(normalizeWorktreeSelector('ws-123'), 'id:ws-123')
  })

  it('discovers git members from orca worktree show and filters non-git entries', async () => {
    const wsPath = makeTempDir('ws-cli-primary-')
    const docsPath = makeTempDir('ws-cli-docs-')
    const notesPath = makeTempDir('ws-cli-notes-')

    let seenArgs: readonly string[] = []
    const repos = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-42', workspacePath: wsPath }),
      {
        runOrcaJson: async <T>(args: readonly string[]): Promise<T> => {
          seenArgs = args
          return {
            ok: true,
            result: {
              worktree: {
                id: 'ws-42',
                path: wsPath,
                taskFolderMembers: [
                  {
                    memberId: 'm-docs',
                    displayName: 'acme-docs',
                    kind: 'git',
                    checkoutPath: docsPath,
                    repoId: 'r-docs'
                  },
                  {
                    memberId: 'm-notes',
                    displayName: 'notes',
                    kind: 'folder',
                    checkoutPath: notesPath
                  },
                  {
                    memberId: 'm-app',
                    displayName: 'acme-app',
                    kind: 'git',
                    checkoutPath: wsPath,
                    repoId: 'r-app'
                  }
                ]
              }
            }
          } as T
        }
      }
    )

    assert.deepEqual(seenArgs, ['worktree', 'show', '--worktree', 'id:ws-42', '--json'])
    assert.equal(repos.length, 2)
    assert.equal(repos[0]?.name, 'acme-app')
    assert.equal(repos[0]?.isPrimary, true)
    assert.equal(repos[1]?.name, 'acme-docs')
    assert.equal(repos[1]?.isPrimary, false)
  })

  it('discovers parent-directory .orca-task-folder.json only when checkoutPath owns workspace', async () => {
    const parentDir = makeTempDir('ws-task-parent-')
    const appDir = path.join(parentDir, 'acme-app')
    const libDir = path.join(parentDir, 'acme-lib')
    const outsiderDir = path.join(parentDir, 'unrelated-dir')

    // Create directories and manifest in parent.
    execFileSync('mkdir', ['-p', appDir, libDir, outsiderDir])
    writeFileSync(
      path.join(parentDir, '.orca-task-folder.json'),
      JSON.stringify({
        id: 'tf-1',
        projectId: 'proj-1',
        taskRootPath: parentDir,
        branchName: 'feat/multi-repo',
        members: [
          { memberId: 'm-app', displayName: 'acme-app', kind: 'git', checkoutPath: appDir },
          { memberId: 'm-lib', displayName: 'acme-lib', kind: 'git', checkoutPath: libDir },
          { memberId: 'm-assets', displayName: 'assets', kind: 'folder', checkoutPath: path.join(parentDir, 'assets') }
        ]
      }),
      'utf8'
    )

    const cliFail = async (): Promise<never> => {
      throw new Error('cli unavailable')
    }

    // Valid member gets primary + additional repos.
    const found = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-tf', workspacePath: appDir }),
      { runOrcaJson: cliFail }
    )
    assert.equal(found.length, 2)
    assert.equal(found[0]?.name, 'acme-app')
    assert.equal(found[0]?.isPrimary, true)
    assert.equal(found[1]?.name, 'acme-lib')
    assert.equal(found[1]?.isPrimary, false)

    // Unrelated sibling directory is rejected by checkoutPath ownership check.
    const rejected = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-other', workspacePath: outsiderDir }),
      { runOrcaJson: cliFail }
    )
    assert.deepEqual(rejected, [])
  })

  it('falls back to single-repo .git check and returns empty for non-git folders', async () => {
    const { repoDir } = initRepoWithOriginMain('acme-single')
    const plainDir = makeTempDir('ws-plain-folder-')
    const cliFail = async (): Promise<never> => {
      throw new Error('cli failed')
    }

    const single = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-single', workspacePath: repoDir }),
      { runOrcaJson: cliFail }
    )
    assert.equal(single.length, 1)
    assert.equal(single[0]?.isPrimary, true)
    assert.equal(single[0]?.path, repoDir)

    const empty = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-plain', workspacePath: plainDir }),
      { runOrcaJson: cliFail }
    )
    assert.deepEqual(empty, [])
  })
})

describe('Block 2: workspace-repos collector & view', () => {
  it('hides when no workspace or no git repos, and degrades remote workspace without running git', async () => {
    let gitCalls = 0
    const collector = createWorkspaceReposCollector({
      discoverRepos: async () => [
        { id: 'r1', name: 'acme-app', path: '/tmp/acme-app', isPrimary: true }
      ],
      inspectRepo: async (repo) => {
        gitCalls += 1
        return {
          repoId: repo.id,
          name: repo.name,
          isPrimary: repo.isPrimary,
          collected: true,
          branchLabel: 'main',
          branchFull: 'main',
          isDetached: false,
          isDefaultBranch: true,
          baseRef: 'origin/main',
          ahead: 0,
          behind: 0,
          additions: 0,
          deletions: 0,
          changedFiles: 0,
          diffBaselineLabel: 'uncommitted'
        }
      }
    })

    const noWorkspace = await collector.collect(makeCollectContext(makeScope({ workspaceId: null })))
    assert.equal(noWorkspace.status, 'hidden')
    assert.equal(noWorkspace.data, null)

    const remoteResult = await collector.collect(
      makeCollectContext(makeScope({ isRemote: true, hostConfirmedLocal: false }))
    )
    assert.equal(remoteResult.status, 'degraded')
    assert.equal(remoteResult.data, null)
    assert.equal(gitCalls, 0)

    const noReposCollector = createWorkspaceReposCollector({
      discoverRepos: async () => []
    })
    const hiddenNoRepos = await noReposCollector.collect(makeCollectContext(makeScope()))
    assert.equal(hiddenNoRepos.status, 'hidden')
  })

  it('skips additional repo inspection when collapsed, isolates broken repo, and attaches branchPr hook', async () => {
    const inspectedIds: string[] = []
    let expanded = false
    const repos: readonly DiscoveredRepo[] = [
      { id: 'r-primary', name: 'acme-app', path: '/tmp/acme-app', isPrimary: true },
      { id: 'r-docs', name: 'acme-docs', path: '/tmp/acme-docs', isPrimary: false },
      { id: 'r-broken', name: 'acme-broken', path: '/tmp/acme-broken', isPrimary: false }
    ]

    const collector = createWorkspaceReposCollector({
      discoverRepos: async () => repos,
      isAdditionalExpanded: () => expanded,
      lookupBranchPr: (repoPath, branch) => {
        if (repoPath === '/tmp/acme-app' && branch === 'feat/ui') {
          return { number: 12, url: 'https://github.com/acme/app/pull/12', state: 'OPEN' }
        }
        return null
      },
      inspectRepo: async (repo): Promise<RepoEntryStatus> => {
        inspectedIds.push(repo.id)
        if (repo.id === 'r-broken') {
          throw new Error('corrupt index')
        }
        return {
          repoId: repo.id,
          name: repo.name,
          isPrimary: repo.isPrimary,
          collected: true,
          branchLabel: repo.isPrimary ? 'feat/ui' : 'main',
          branchFull: repo.isPrimary ? 'feat/ui' : 'main',
          isDetached: false,
          isDefaultBranch: !repo.isPrimary,
          baseRef: 'origin/main',
          ahead: repo.isPrimary ? 2 : 0,
          behind: 0,
          additions: repo.isPrimary ? 10 : 0,
          deletions: repo.isPrimary ? 3 : 0,
          changedFiles: repo.isPrimary ? 1 : 0,
          diffBaselineLabel: repo.isPrimary ? 'vs origin/main' : 'uncommitted'
        }
      }
    })

    // Collapsed: only primary repo inspected; additional repos emitted as uncollected stubs.
    const collapsedRes = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(collapsedRes.status, 'ready')
    assert.deepEqual(inspectedIds, ['r-primary'])
    assert.equal(collapsedRes.data?.additionalExpanded, false)
    assert.equal(collapsedRes.data?.primary.branchPr?.number, 12)
    assert.equal(collapsedRes.data?.additional.length, 2)
    assert.equal(collapsedRes.data?.additional[0]?.collected, false)
    assert.equal(collapsedRes.data?.additional[1]?.collected, false)

    // Expanded: all 3 inspected, broken repo isolated without breaking block.
    inspectedIds.length = 0
    expanded = true
    const expandedRes = await collector.collect(makeCollectContext(makeScope()))
    assert.equal(expandedRes.status, 'ready')
    assert.deepEqual(inspectedIds, ['r-primary', 'r-docs', 'r-broken'])
    assert.equal(expandedRes.data?.additional[0]?.collected, true)
    assert.equal(expandedRes.data?.additional[0]?.branchLabel, 'main')
    assert.equal(expandedRes.data?.additional[1]?.errorMessage, 'corrupt index')
  })

  it('bounds expanded LRU storage map to MAX_EXPANDED_LRU_ENTRIES', () => {
    let map: Record<string, boolean> = {}
    for (let i = 0; i < MAX_EXPANDED_LRU_ENTRIES + 5; i += 1) {
      map = updateExpandedLruMap(map, `ws-${i}`, i % 2 === 0)
    }
    assert.equal(Object.keys(map).length, MAX_EXPANDED_LRU_ENTRIES)
    assert.equal('ws-0' in map, false)
    assert.equal(`ws-${MAX_EXPANDED_LRU_ENTRIES + 4}` in map, true)
  })

  it('renders 2-row layout safely via textContent, opens PR synchronously, preserves banner, and persists toggle', async () => {
    const doc = makeFakeDocument()
    const storage = new Map<string, unknown>()
    const openedUrls: string[] = []
    const refreshedBlocks: string[] = []
    const toggleCalls: Array<{ workspaceId: string; expanded: boolean }> = []

    const helpers: BlockViewHelpers = {
      openExternal: async (url: string) => {
        openedUrls.push(url)
        return { opened: true }
      },
      requestRefresh: async (blockId) => {
        refreshedBlocks.push(blockId)
      },
      getStorage: async <T = unknown>(key: string): Promise<T | null> => {
        return (storage.get(key) as T | undefined) ?? null
      },
      setStorage: async (key: string, value: unknown) => {
        storage.set(key, value)
      }
    }

    const container = new FakeElement('div')
    const degradedBanner = new FakeElement('div')
    degradedBanner.className = 'sc-block-degraded'
    degradedBanner.textContent = 'Stale warning'
    container.appendChild(degradedBanner)

    const view = createWorkspaceReposView({
      documentRef: doc,
      onToggleAdditional: (workspaceId, expanded) => {
        toggleCalls.push({ workspaceId, expanded })
      }
    })

    const data: WorkspaceReposBlockData = {
      workspaceId: 'ws-view-1',
      totalCount: 2,
      additionalExpanded: false,
      primary: {
        repoId: 'r-primary',
        name: '<img src=x onerror=alert(1)>',
        isPrimary: true,
        collected: true,
        branchLabel: 'feat/safe',
        branchFull: 'feat/safe-full',
        isDetached: false,
        isDefaultBranch: false,
        baseRef: 'origin/main',
        ahead: 2,
        behind: 1,
        additions: 148,
        deletions: 24,
        changedFiles: 4,
        diffBaselineLabel: 'vs origin/main',
        branchPr: {
          number: 12,
          url: 'https://github.com/acme/app/pull/12',
          state: 'OPEN'
        }
      },
      additional: [
        {
          repoId: 'r-docs',
          name: 'acme-docs',
          isPrimary: false,
          collected: false,
          branchLabel: '',
          branchFull: '',
          isDetached: false,
          isDefaultBranch: false,
          baseRef: null,
          ahead: null,
          behind: null,
          additions: null,
          deletions: null,
          changedFiles: null,
          diffBaselineLabel: null
        }
      ]
    }

    const snapshot: BlockSnapshot<WorkspaceReposBlockData> = {
      blockId: 'workspace-repos',
      status: 'degraded',
      scopeKey: 'local::ws-view-1::workspace',
      generation: 1,
      version: 1,
      updatedAt: Date.now(),
      data,
      degradedReason: 'Stale warning'
    }

    view.render(container as unknown as HTMLElement, snapshot, helpers)

    // Degraded banner from PanelShell is preserved.
    assert.ok(container.findByClass('sc-block-degraded'))

    // Header count and escaped HTML name via textContent.
    assert.equal(container.findByClass('sc-wr-header')?.textContent, 'WORKSPACE REPOS (2)')
    assert.equal(container.findByClass('sc-wr-name')?.textContent, '<img src=x onerror=alert(1)>')
    assert.equal(container.findByClass('sc-wr-branch')?.textContent, 'feat/safe')
    assert.equal(container.findByClass('sc-wr-branch')?.getAttribute('title'), 'feat/safe-full')
    assert.equal(container.findByClass('sc-wr-sync')?.textContent, '↑2 ↓1')
    assert.equal(container.findByClass('sc-wr-sync')?.getAttribute('title'), 'vs origin/main')
    assert.equal(container.findByClass('sc-wr-diff')?.textContent, '+148 -24')
    assert.equal(
      container.findByClass('sc-wr-diff')?.getAttribute('title'),
      '4 files changed (vs origin/main)'
    )

    // PR button invokes openExternal synchronously inside click handler.
    const prBtn = container.findByClass('sc-wr-pr-btn')
    assert.ok(prBtn)
    assert.equal(prBtn.textContent, '[PR #12]')
    prBtn.click()
    assert.deepEqual(openedUrls, ['https://github.com/acme/app/pull/12'])

    // Toggle expands additional repos, persists bounded LRU storage, calls callback, and requests refresh.
    const toggleBtn = container.findByClass('sc-wr-toggle')
    assert.ok(toggleBtn)
    assert.equal(toggleBtn.textContent, '> Additional Repos (1)')
    toggleBtn.click()

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(toggleCalls, [{ workspaceId: 'ws-view-1', expanded: true }])
    assert.deepEqual(refreshedBlocks, ['workspace-repos'])
    assert.deepEqual(storage.get(ADDITIONAL_EXPANDED_STORAGE_KEY), { 'ws-view-1': true })
    assert.equal(container.findByClass('sc-wr-toggle')?.textContent, 'v Additional Repos (1)')
  })
})
