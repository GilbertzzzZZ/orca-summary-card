import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  createWorkspaceReposCollector,
  DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS,
  DEFAULT_WORKSPACE_REPOS_REMOTE_POLL_INTERVAL_MS,
  MAX_EXPANDED_LRU_ENTRIES,
  sanitizeExpandedLruMap,
  updateExpandedLruMap
} from '../../src/blocks/workspace-repos/collector.ts'
import {
  inspectLocalGitRepo,
  inspectRepoGitHubSlug
} from '../../src/blocks/workspace-repos/git-inspector.ts'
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
import type { BranchPrTarget } from '../../src/core/github-cache.ts'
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
    createElement: (tag: string) => new FakeElement(tag) as unknown as HTMLElement,
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag) as unknown as Element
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

  it('passes --untracked-files=normal to git status, parses working-tree counters, avoids local ref shadowing, and keeps main default when ahead > 0', async () => {
    const { repoDir } = initRepoWithOriginMain('acme-ref-shadow')

    // Create an unpushed commit on main so ahead === 1, and a conflicting local branch named origin/main.
    const baseSha = git(repoDir, ['rev-parse', 'HEAD'])
    writeFileSync(path.join(repoDir, 'app.txt'), 'line 1\nline 2\nline 3\nunpushed\n', 'utf8')
    git(repoDir, ['add', 'app.txt'])
    git(repoDir, ['commit', '-m', 'unpushed on main'])
    // Add one untracked file to verify workingTree.untracked counter.
    writeFileSync(path.join(repoDir, 'scratch.txt'), 'untracked\n', 'utf8')
    // Create a local branch literally named `origin/main` pointing at HEAD (ahead=0 if shadowed).
    git(repoDir, ['branch', 'origin/main', 'HEAD'])
    assert.notEqual(git(repoDir, ['rev-parse', 'HEAD']), baseSha)

    const seenCommands: Array<readonly string[]> = []
    const status = await inspectLocalGitRepo(
      { id: 'acme-ref-shadow', name: 'acme-ref-shadow', path: repoDir, isPrimary: true },
      {
        runGit: async (cwd, args, opts) => {
          seenCommands.push(args)
          return runReadOnlyGit(cwd, args, opts)
        }
      }
    )

    assert.ok(
      seenCommands.some(
        (cmd) =>
          cmd[0] === 'status' &&
          cmd.includes('--untracked-files=normal')
      ),
      'git status must include --untracked-files=normal'
    )
    assert.ok(
      seenCommands.some(
        (cmd) => cmd[0] === 'rev-list' && cmd.some((arg) => arg.startsWith('refs/remotes/origin/'))
      ),
      'rev-list must use full refs/remotes/... ref to avoid local ref shadowing'
    )
    assert.equal(status.baseRef, 'origin/main')
    assert.equal(status.ahead, 1)
    assert.equal(status.behind, 0)
    assert.equal(status.isDefaultBranch, true)
    assert.equal(status.diffBaselineLabel, 'uncommitted')
    assert.equal(status.workingTree?.untracked, 1)
  })

  it('extracts GitHub owner/repo slug from local HTTPS and SSH remotes and returns null otherwise', async () => {
    const repoDir = makeTempDir('ws-repos-slug-')
    execFileSync('git', ['init', '--initial-branch=main', repoDir], { encoding: 'utf8' })

    // Missing origin remote returns null.
    assert.equal(await inspectRepoGitHubSlug(repoDir), null)

    // HTTPS remote.
    git(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme/app.git'])
    assert.deepEqual(await inspectRepoGitHubSlug(repoDir), { owner: 'acme', repo: 'app' })

    // SSH remote.
    git(repoDir, ['remote', 'set-url', 'origin', 'git@github.com:acme/app.git'])
    assert.deepEqual(await inspectRepoGitHubSlug(repoDir), { owner: 'acme', repo: 'app' })

    // Non-GitHub remote returns null.
    git(repoDir, ['remote', 'set-url', 'origin', 'https://gitlab.example.com/acme/app.git'])
    assert.equal(await inspectRepoGitHubSlug(repoDir), null)
  })
})

describe('Block 2: workspace-repos discovery', () => {
  it('normalizes worktree selectors per Orca CLI spec without double-prefixing id:', () => {
    assert.equal(normalizeWorktreeSelector('identity:abc'), 'identity:abc')
    assert.equal(normalizeWorktreeSelector('folder:my-task'), 'folder:my-task')
    assert.equal(normalizeWorktreeSelector('id:ws-123'), 'id:ws-123')
    assert.equal(normalizeWorktreeSelector('ws-123'), 'id:ws-123')
  })

  it('discovers git members from orca worktree show, verifies identity and .git containment, and rejects escaping symlinks', async () => {
    const taskRoot = makeTempDir('ws-cli-root-')
    const wsPath = path.join(taskRoot, 'acme-app')
    const docsPath = path.join(taskRoot, 'acme-docs')
    const notesPath = path.join(taskRoot, 'notes')
    const outsideRepo = makeTempDir('ws-cli-outside-')
    const escapeLink = path.join(taskRoot, 'escape-link')

    mkdirSync(path.join(wsPath, '.git'), { recursive: true })
    mkdirSync(path.join(docsPath, '.git'), { recursive: true })
    mkdirSync(notesPath, { recursive: true })
    mkdirSync(path.join(outsideRepo, '.git'), { recursive: true })
    symlinkSync(outsideRepo, escapeLink)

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
                taskFolderRoot: taskRoot,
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
                    memberId: 'm-escape',
                    displayName: 'escape-repo',
                    kind: 'git',
                    checkoutPath: escapeLink
                  },
                  {
                    memberId: 'm-stale',
                    displayName: 'stale-repo',
                    kind: 'git',
                    checkoutPath: path.join(taskRoot, 'does-not-exist')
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

    // Mismatched CLI worktree identity (both id:-prefixed and raw workspaceId) is rejected.
    const mismatched = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-expected', workspacePath: wsPath }),
      {
        runOrcaJson: async <T>(): Promise<T> =>
          ({
            ok: true,
            result: {
              worktree: {
                id: 'ws-different',
                path: wsPath,
                taskFolderRoot: taskRoot,
                taskFolderMembers: [
                  { memberId: 'm-docs', displayName: 'acme-docs', kind: 'git', checkoutPath: docsPath }
                ]
              }
            }
          }) as T
      }
    )
    // CLI response was rejected; single-repo fallback still finds wsPath itself (NOT docsPath).
    assert.equal(mismatched.length, 1)
    assert.equal(mismatched[0]?.name, 'acme-app')

    // Symlinked worktree.path escaping explicit taskFolderRoot is rejected (not added to allowedRoots).
    const escapedPrimary = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-escape-primary', workspacePath: escapeLink }),
      {
        runOrcaJson: async <T>(): Promise<T> =>
          ({
            ok: true,
            result: {
              worktree: {
                id: 'ws-escape-primary',
                path: escapeLink,
                taskFolderRoot: taskRoot,
                taskFolderMembers: [
                  { memberId: 'm-escape', displayName: 'escape-repo', kind: 'git', checkoutPath: escapeLink },
                  { memberId: 'm-docs', displayName: 'acme-docs', kind: 'git', checkoutPath: docsPath }
                ]
              }
            }
          }) as T
      }
    )
    assert.equal(escapedPrimary.some((r) => r.name === 'acme-docs'), false)
  })

  it('discovers .orca-task-folder.json from task folder root and parent dir while blocking non-git folders and escaping symlinks', async () => {
    const parentDir = makeTempDir('ws-task-parent-')
    const appDir = path.join(parentDir, 'acme-app')
    const libDir = path.join(parentDir, 'acme-lib')
    const assetsDir = path.join(parentDir, 'assets')
    const outsiderDir = path.join(parentDir, 'unrelated-dir')
    const externalRepo = makeTempDir('ws-task-external-')
    const escapeLink = path.join(parentDir, 'escape-lib')

    mkdirSync(path.join(appDir, '.git'), { recursive: true })
    mkdirSync(path.join(libDir, '.git'), { recursive: true })
    mkdirSync(assetsDir, { recursive: true })
    mkdirSync(outsiderDir, { recursive: true })
    mkdirSync(path.join(externalRepo, '.git'), { recursive: true })
    symlinkSync(externalRepo, escapeLink)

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
          { memberId: 'm-escape', displayName: 'escape-lib', kind: 'git', checkoutPath: escapeLink },
          { memberId: 'm-assets', displayName: 'assets', kind: 'folder', checkoutPath: assetsDir }
        ]
      }),
      'utf8'
    )

    const cliFail = async (): Promise<never> => {
      throw new Error('cli unavailable')
    }

    // Valid git member gets primary + validated additional repos (escaping symlink excluded).
    const found = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-tf', workspacePath: appDir }),
      { runOrcaJson: cliFail }
    )
    assert.equal(found.length, 2)
    assert.equal(found[0]?.name, 'acme-app')
    assert.equal(found[0]?.isPrimary, true)
    assert.equal(found[1]?.name, 'acme-lib')
    assert.equal(found[1]?.isPrimary, false)

    // Task folder root itself discovers all valid child git repos when CLI is unavailable.
    const fromRoot = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'folder:tf-1', workspacePath: parentDir }),
      { runOrcaJson: cliFail }
    )
    assert.equal(fromRoot.length, 2)
    assert.equal(fromRoot[0]?.name, 'acme-app')
    assert.equal(fromRoot[1]?.name, 'acme-lib')

    // Plain non-git member directory does not hijack sibling git repos.
    const plainMember = await discoverWorkspaceRepos(
      makeScope({ workspaceId: 'ws-assets', workspacePath: assetsDir }),
      { runOrcaJson: cliFail }
    )
    assert.deepEqual(plainMember, [])

    // Unrelated sibling directory is rejected by ownership check.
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
  it('hides when no workspace or nameless empty folder, returns quiet ready state for remote workspaces and pure folders with workspaceName', async () => {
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
      makeCollectContext(
        makeScope({
          isRemote: true,
          hostConfirmedLocal: false,
          sessionId: 'sess-remote',
          sessionTitle: 'Remote chat',
          agent: 'codex'
        })
      )
    )
    assert.equal(remoteResult.status, 'ready')
    assert.equal(remoteResult.degradedReason, undefined)
    assert.deepEqual(remoteResult.data, {
      workspaceId: 'ws-acme-1',
      workspaceName: 'acme-app',
      chatTitle: null,
      sessionId: null,
      agent: null,
      totalCount: 0,
      primary: null,
      additional: [],
      additionalExpanded: false,
      isRemote: true,
      remoteNote: 'Local repository inspection unavailable for remote workspace'
    })
    assert.equal(gitCalls, 0)

    const noReposCollector = createWorkspaceReposCollector({
      discoverRepos: async () => []
    })
    const pureFolderReady = await noReposCollector.collect(
      makeCollectContext(
        makeScope({
          workspaceName: 'notes-folder',
          sessionId: 'sess-1',
          sessionTitle: 'Review notes',
          agent: 'claude'
        })
      )
    )
    assert.equal(pureFolderReady.status, 'ready')
    assert.deepEqual(pureFolderReady.data, {
      workspaceId: 'ws-acme-1',
      workspaceName: 'notes-folder',
      chatTitle: 'Review notes',
      sessionId: 'sess-1',
      agent: 'claude',
      totalCount: 0,
      primary: null,
      additional: [],
      additionalExpanded: false
    })

    const hiddenNoName = await noReposCollector.collect(
      makeCollectContext(makeScope({ workspaceName: null }))
    )
    assert.equal(hiddenNoName.status, 'hidden')
    assert.equal(hiddenNoName.data, null)

    const readyWithRepo = await collector.collect(
      makeCollectContext(
        makeScope({
          workspaceName: 'acme-app',
          sessionId: 'sess-local',
          sessionTitle: 'Local task',
          agent: 'codex'
        })
      )
    )
    assert.equal(readyWithRepo.status, 'ready')
    assert.equal(readyWithRepo.data?.workspaceName, 'acme-app')
    assert.equal(readyWithRepo.data?.chatTitle, 'Local task')
    assert.equal(readyWithRepo.data?.sessionId, 'sess-local')
    assert.equal(readyWithRepo.data?.agent, 'codex')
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
    assert.equal(collapsedRes.data?.primary?.branchPr?.number, 12)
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

  it('bounds expanded LRU storage map on update and hydration, caches discovery within TTL, and skips additional repos if collapsed mid-run', async () => {
    let map: Record<string, boolean> = {}
    for (let i = 0; i < MAX_EXPANDED_LRU_ENTRIES + 5; i += 1) {
      map = updateExpandedLruMap(map, `ws-${i}`, i % 2 === 0)
    }
    assert.equal(Object.keys(map).length, MAX_EXPANDED_LRU_ENTRIES)
    assert.equal('ws-0' in map, false)
    assert.equal(`ws-${MAX_EXPANDED_LRU_ENTRIES + 4}` in map, true)

    // Hydration must also trim oversized persisted maps to MAX_EXPANDED_LRU_ENTRIES.
    const oversized: Record<string, boolean> = {}
    for (let i = 0; i < MAX_EXPANDED_LRU_ENTRIES + 12; i += 1) {
      oversized[`ws-${i}`] = true
    }
    const hydrated = sanitizeExpandedLruMap(oversized)
    assert.equal(Object.keys(hydrated).length, MAX_EXPANDED_LRU_ENTRIES)
    assert.equal('ws-0' in hydrated, false)

    let discoveryCalls = 0
    let currentTime = 1_000
    let expanded = true
    const inspectedIds: string[] = []
    const collector = createWorkspaceReposCollector({
      now: () => currentTime,
      discoveryCacheTtlMs: 60_000,
      isAdditionalExpanded: () => expanded,
      discoverRepos: async () => {
        discoveryCalls += 1
        return [
          { id: 'r1', name: 'acme-app', path: '/tmp/acme-app', isPrimary: true },
          { id: 'r2', name: 'acme-lib', path: '/tmp/acme-lib', isPrimary: false }
        ]
      },
      inspectRepo: async (repo) => {
        inspectedIds.push(repo.id)
        if (repo.isPrimary) {
          // Simulate user collapsing Additional Repos while primary repo inspection is running.
          expanded = false
        }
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

    const scope = makeScope({ workspaceId: 'ws-cache', workspacePath: '/tmp/acme-app' })
    const res1 = await collector.collect(makeCollectContext(scope))
    assert.equal(discoveryCalls, 1)
    assert.deepEqual(inspectedIds, ['r1'])
    assert.equal(res1.data?.additionalExpanded, false)
    assert.equal(res1.data?.additional[0]?.collected, false)

    // Second poll within 60 s reuses discovery cache.
    currentTime += 8_000
    await collector.collect(makeCollectContext(scope))
    assert.equal(discoveryCalls, 1)

    // Manual refresh bypasses discovery cache.
    await collector.collect({ ...makeCollectContext(scope), manual: true })
    assert.equal(discoveryCalls, 2)
    collector.dispose?.()

    // Cached additional repo replaced by an external symlink is invalidated on the next 8s tick.
    const realTaskRoot = makeTempDir('ws-cache-reval-')
    const realPrimary = path.join(realTaskRoot, 'acme-app')
    const realAddl = path.join(realTaskRoot, 'acme-lib')
    const realExternal = makeTempDir('ws-cache-ext-')
    mkdirSync(path.join(realPrimary, '.git'), { recursive: true })
    mkdirSync(path.join(realAddl, '.git'), { recursive: true })
    mkdirSync(path.join(realExternal, '.git'), { recursive: true })
    writeFileSync(
      path.join(realTaskRoot, '.orca-task-folder.json'),
      JSON.stringify({
        taskRootPath: realTaskRoot,
        members: [
          { memberId: 'm1', displayName: 'acme-app', kind: 'git', checkoutPath: realPrimary },
          { memberId: 'm2', displayName: 'acme-lib', kind: 'git', checkoutPath: realAddl }
        ]
      }),
      'utf8'
    )

    let revalNow = 10_000
    const inspectedPaths: string[] = []
    const realCollector = createWorkspaceReposCollector({
      now: () => revalNow,
      discoveryCacheTtlMs: 60_000,
      isAdditionalExpanded: () => true,
      inspectRepo: async (repo) => {
        inspectedPaths.push(repo.path)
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
    const realScope = makeScope({ workspaceId: 'ws-reval-real', workspacePath: realPrimary })
    const firstReal = await realCollector.collect(makeCollectContext(realScope))
    assert.equal(firstReal.data?.totalCount, 2)

    // Replace additional repo directory with a symlink pointing outside task root.
    rmSync(realAddl, { recursive: true, force: true })
    symlinkSync(realExternal, realAddl)

    inspectedPaths.length = 0
    revalNow += 8_000
    const afterSwap = await realCollector.collect(makeCollectContext(realScope))
    assert.equal(afterSwap.data?.totalCount, 1)
    assert.deepEqual(inspectedPaths, [realPrimary])
    realCollector.dispose?.()
  })

  it('renders identity rows, flat 2-row layout with SVG chevrons, semantic diff spans, holistic interactions, quiet remote note, and safe persistence', async () => {
    const doc = makeFakeDocument()
    const storage = new Map<string, unknown>()
    const openedUrls: string[] = []
    const refreshedBlocks: string[] = []
    const copiedTexts: string[] = []
    const hostCommands: string[] = []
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
      },
      copyText: async (text: string) => {
        copiedTexts.push(text)
        return true
      },
      runHostCommand: async (action) => {
        hostCommands.push(action)
        return { ok: true, ran: true }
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
      workspaceName: 'acme-app',
      chatTitle: 'Build workspace view',
      sessionId: 'sess-view-1',
      agent: 'codex',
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

    // Degraded banner from PanelShell is preserved, and duplicate inner header is omitted.
    assert.ok(container.findByClass('sc-block-degraded'))
    assert.equal(container.findByClass('sc-wr-header'), null)
    assert.equal(container.findByClass('sc-wr-root')?.getAttribute('data-repo-count'), '2')

    // Identity rows migrated from Context block.
    const identity = container.findByClass('sc-wr-identity')
    assert.ok(identity)
    const wsRow = identity.findByAttr('data-identity', 'workspace')
    assert.equal(wsRow?.findByClass('sc-wr-id-key')?.textContent, 'Workspace')
    assert.equal(wsRow?.findByClass('sc-wr-id-val')?.textContent, 'acme-app')
    assert.equal(wsRow?.findByClass('sc-wr-id-val')?.getAttribute('title'), 'acme-app')

    const chatBtn = identity.findByAttr('data-action', 'copy-chat')
    assert.ok(chatBtn)
    assert.equal(chatBtn.textContent, 'Build workspace view')
    assert.ok(chatBtn.getAttribute('title')?.includes('codex'))
    chatBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(copiedTexts, ['Build workspace view'])
    assert.equal(chatBtn.getAttribute('data-copied'), 'true')
    assert.equal(chatBtn.getAttribute('title'), 'Copied')

    // Repo name button opens native Source Control; branch button copies full branch.
    const nameBtn = container.findByClass('sc-wr-name-btn')
    assert.ok(nameBtn)
    assert.equal(nameBtn.textContent, '<img src=x onerror=alert(1)>')
    assert.equal(nameBtn.getAttribute('data-action'), 'open-source-control')
    nameBtn.click()
    assert.deepEqual(hostCommands, ['sidebar.sourceControl.toggle'])

    // Row 1 holds repo name + branch (1:2 fixed grid); Row 2 holds optimized PR pill + non-zero sync & diff.
    const topRow = container.findByClass('sc-wr-row-top')
    const bottomRow = container.findByClass('sc-wr-row-bottom')
    assert.ok(topRow?.findByClass('sc-wr-name-btn'))
    assert.ok(topRow?.findByClass('sc-wr-branch-btn'))
    assert.equal(topRow?.findByClass('sc-wr-sync'), null)
    assert.ok(bottomRow?.findByClass('sc-wr-pr-btn'))
    assert.ok(bottomRow?.findByClass('sc-wr-sync'))
    assert.ok(bottomRow?.findByClass('sc-wr-diff'))

    const branchBtn = container.findByClass('sc-wr-branch-btn')
    assert.ok(branchBtn)
    assert.equal(branchBtn.textContent, 'feat/safe')
    assert.equal(branchBtn.getAttribute('data-action'), 'copy-branch')
    assert.ok(branchBtn.getAttribute('title')?.includes('feat/safe-full'))
    branchBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(copiedTexts, ['Build workspace view', 'feat/safe-full'])
    assert.equal(branchBtn.getAttribute('data-copied'), 'true')

    const syncEl = container.findByClass('sc-wr-sync')
    assert.equal(syncEl?.getAttribute('title'), 'vs origin/main')
    const aheadEl = syncEl?.findByClass('sc-wr-ahead')
    const behindEl = syncEl?.findByClass('sc-wr-behind')
    assert.equal(aheadEl?.findByClass('sc-wr-sync-num')?.textContent, '2')
    assert.equal(behindEl?.findByClass('sc-wr-sync-num')?.textContent, '1')
    assert.equal(aheadEl?.queryAll((el) => el.getAttribute('data-icon') === 'arrow-up').length, 1)
    assert.equal(behindEl?.queryAll((el) => el.getAttribute('data-icon') === 'arrow-down').length, 1)

    // Whole right-side git metrics cluster is a single unified Source Control button with crisp +N -M.
    const metricsBtn = container.findByClass('sc-wr-metrics-btn')
    assert.ok(metricsBtn)
    assert.equal(metricsBtn.getAttribute('data-action'), 'open-source-control')
    assert.ok(metricsBtn.className.split(/\s+/).includes('sc-inline-toggle'))
    const diffEl = metricsBtn.findByClass('sc-wr-diff')
    assert.equal(diffEl?.textContent, '+148 -24')
    assert.equal(diffEl?.findByClass('sc-wr-add')?.textContent, '+148')
    assert.equal(diffEl?.findByClass('sc-wr-del')?.textContent, '-24')
    assert.equal(diffEl?.getAttribute('title'), '4 files changed (vs origin/main)')
    metricsBtn.click()
    assert.deepEqual(hostCommands, ['sidebar.sourceControl.toggle', 'sidebar.sourceControl.toggle'])

    // PR pill button invokes openExternal synchronously inside click handler and renders vector PR icon + PR #N.
    const prBtn = container.findByClass('sc-wr-pr-btn')
    assert.ok(prBtn)
    assert.ok(prBtn.className.split(/\s+/).includes('sc-wr-pr-open'))
    assert.equal(prBtn.queryAll((el) => el.getAttribute('data-icon') === 'pr-open').length, 1)
    assert.equal(prBtn.findByClass('sc-wr-pr-label')?.textContent, 'PR #12')
    prBtn.click()
    assert.deepEqual(openedUrls, ['https://github.com/acme/app/pull/12'])

    // Toggle renders plain text with unified .sc-inline-toggle class (no chevron SVG) and moves BELOW expanded list.
    const toggleBtn = container.findByClass('sc-wr-toggle')
    assert.ok(toggleBtn)
    assert.ok(toggleBtn.className.split(/\s+/).includes('sc-inline-toggle'))
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(toggleBtn.queryAll((el) => el.tagName === 'SVG').length, 0)
    assert.equal(toggleBtn.findByClass('sc-wr-toggle-label')?.textContent, 'Show 1 additional repo')
    toggleBtn.click()

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(toggleCalls, [{ workspaceId: 'ws-view-1', expanded: true }])
    assert.deepEqual(refreshedBlocks, ['workspace-repos'])
    assert.deepEqual(storage.get(ADDITIONAL_EXPANDED_STORAGE_KEY), { 'ws-view-1': true })
    const expandedToggle = container.findByClass('sc-wr-toggle')
    assert.equal(expandedToggle?.getAttribute('aria-expanded'), 'true')
    assert.equal(expandedToggle?.queryAll((el) => el.tagName === 'SVG').length, 0)
    assert.equal(expandedToggle?.findByClass('sc-wr-toggle-label')?.textContent, 'Hide additional repos')
    const additionalList = container.findByClass('sc-wr-additional-list')
    assert.ok(additionalList)
    const bodyEl = container.findByClass('sc-wr-body')!
    assert.ok(
      bodyEl.children.indexOf(additionalList) < bodyEl.children.indexOf(expandedToggle!),
      'Hide additional repos button must appear BELOW the expanded additional repos list'
    )

    // Clean repo keeps persistent clickable +0 -0 while hiding zero ahead/behind and marking data-clean="true".
    const zeroDiffContainer = new FakeElement('div')
    createWorkspaceReposView({ documentRef: doc }).render(
      zeroDiffContainer as unknown as HTMLElement,
      {
        ...snapshot,
        status: 'ready',
        degradedReason: undefined,
        data: {
          ...data,
          primary: {
            ...data.primary!,
            branchPr: undefined,
            ahead: 0,
            behind: 0,
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            diffBaselineLabel: 'uncommitted'
          },
          additional: []
        }
      },
      helpers
    )
    assert.ok(zeroDiffContainer.findByClass('sc-wr-row-bottom'))
    assert.equal(zeroDiffContainer.findByClass('sc-wr-add')?.textContent, '+0')
    assert.equal(zeroDiffContainer.findByClass('sc-wr-del')?.textContent, '-0')
    assert.equal(zeroDiffContainer.findByClass('sc-wr-ahead'), null)
    assert.equal(zeroDiffContainer.findByClass('sc-wr-behind'), null)
    assert.equal(zeroDiffContainer.findByClass('sc-wr-repo')?.getAttribute('data-clean'), 'true')

    // Partial non-zero (behind > 0 + statusline working-tree counters) shows red ↓18, working-tree tokens, and persistent +0 -0.
    const behindOnlyContainer = new FakeElement('div')
    createWorkspaceReposView({ documentRef: doc }).render(
      behindOnlyContainer as unknown as HTMLElement,
      {
        ...snapshot,
        status: 'ready',
        degradedReason: undefined,
        data: {
          ...data,
          primary: {
            ...data.primary!,
            branchPr: undefined,
            ahead: 0,
            behind: 18,
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            diffBaselineLabel: 'uncommitted',
            workingTree: {
              staged: 1,
              modified: 2,
              added: 1,
              deleted: 0,
              renamed: 0,
              copied: 0,
              typeChanged: 0,
              unmerged: 0,
              untracked: 3,
              stash: 1
            }
          },
          additional: []
        }
      },
      helpers
    )
    assert.ok(behindOnlyContainer.findByClass('sc-wr-row-bottom'))
    assert.equal(behindOnlyContainer.findByClass('sc-wr-ahead'), null)
    assert.equal(behindOnlyContainer.findByClass('sc-wr-behind')?.findByClass('sc-wr-sync-num')?.textContent, '18')
    assert.equal(behindOnlyContainer.findByClass('sc-wr-wt')?.textContent, '1S2M1A3?1*')
    assert.equal(behindOnlyContainer.findByClass('sc-wr-diff')?.textContent, '+0 -0')

    // Partial diff failure (ahead/behind succeeded, diff failed) surfaces error on row 2.
    const partialErrView = createWorkspaceReposView({ documentRef: doc })
    const partialContainer = new FakeElement('div')
    partialErrView.render(
      partialContainer as unknown as HTMLElement,
      {
        ...snapshot,
        data: {
          ...data,
          primary: {
            ...data.primary!,
            additions: null,
            deletions: null,
            changedFiles: null,
            errorMessage: 'git timeout'
          },
          additional: []
        }
      },
      helpers
    )
    assert.equal(partialContainer.findByClass('sc-wr-ahead')?.findByClass('sc-wr-sync-num')?.textContent, '2')
    assert.equal(partialContainer.findByClass('sc-wr-behind')?.findByClass('sc-wr-sync-num')?.textContent, '1')
    assert.equal(partialContainer.findByClass('sc-wr-diff')?.textContent, 'git timeout')

    // Quiet remote workspace note without retry button or error banner.
    const remoteContainer = new FakeElement('div')
    createWorkspaceReposView({ documentRef: doc }).render(
      remoteContainer as unknown as HTMLElement,
      {
        ...snapshot,
        status: 'ready',
        degradedReason: undefined,
        data: {
          workspaceId: 'ws-remote-1',
          workspaceName: 'remote-app',
          chatTitle: null,
          sessionId: 'sess-remote-1',
          agent: null,
          totalCount: 0,
          primary: null,
          additional: [],
          additionalExpanded: false,
          isRemote: true,
          remoteNote: 'Local repository inspection unavailable for remote workspace'
        }
      },
      helpers
    )
    assert.equal(
      remoteContainer.findByClass('sc-wr-remote-note')?.textContent,
      'Local repository inspection unavailable for remote workspace'
    )
    assert.equal(remoteContainer.findByClass('sc-wr-identity')?.findByAttr('data-action', 'copy-chat')?.textContent, 'sess-remote-1')
    assert.equal(remoteContainer.findByClass('sc-retry-btn'), null)
    assert.equal(remoteContainer.findByClass('sc-block-degraded'), null)
    assert.equal(remoteContainer.findAllByClass('sc-wr-repo').length, 0)

    // Pure folder workspace renders identity rows and 0 repo entries without remote note.
    const nullPrimaryContainer = new FakeElement('div')
    createWorkspaceReposView({ documentRef: doc }).render(
      nullPrimaryContainer as unknown as HTMLElement,
      {
        ...snapshot,
        status: 'ready',
        degradedReason: undefined,
        data: {
          ...data,
          totalCount: 0,
          primary: null,
          additional: []
        }
      },
      helpers
    )
    assert.ok(nullPrimaryContainer.findByClass('sc-wr-identity'))
    assert.equal(nullPrimaryContainer.findByClass('sc-wr-remote-note'), null)
    assert.equal(nullPrimaryContainer.findAllByClass('sc-wr-repo').length, 0)

    // Failed IPC toggle rolls back optimistic expansion so UI never sticks on Pending...
    const rollbackView = createWorkspaceReposView({
      documentRef: doc,
      onToggleAdditional: async () => {
        throw new Error('ipc failed')
      }
    })
    const rollbackContainer = new FakeElement('div')
    rollbackView.render(rollbackContainer as unknown as HTMLElement, snapshot, helpers)
    rollbackContainer.findByClass('sc-wr-toggle')?.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(
      rollbackContainer.findByClass('sc-wr-toggle')?.getAttribute('aria-expanded'),
      'false'
    )
    assert.equal(
      rollbackContainer.findByClass('sc-wr-toggle')?.queryAll((el) => el.tagName === 'SVG').length,
      0
    )
    assert.equal(
      rollbackContainer.findByClass('sc-wr-toggle')?.findByClass('sc-wr-toggle-label')?.textContent,
      'Show 1 additional repo'
    )
  })

  it('keeps browser-safe view.ts free of node:* imports and forbidden HTML sinks', () => {
    const viewSource = readFileSync(
      path.resolve(import.meta.dirname, '../../src/blocks/workspace-repos/view.ts'),
      'utf8'
    )
    assert.ok(!viewSource.includes('node:'), 'view.ts must not import node:* modules')
    assert.ok(!viewSource.includes('innerHTML'), 'view.ts must not use innerHTML')
    assert.ok(!viewSource.includes('outerHTML'), 'view.ts must not use outerHTML')
    assert.ok(!viewSource.includes('insertAdjacentHTML'), 'view.ts must not use insertAdjacentHTML')
  })

  it('registers branch targets only for non-default expanded repos, caches slug lookups, clears stale targets, and renders clickable [PR #N]', async () => {
    let expanded = false
    let primaryBranch = 'feat/branch-pr'
    let currentTime = 10_000
    const slugCalls: string[] = []
    const registeredLog: Array<{ workspaceId: string; targets: readonly BranchPrTarget[] }> = []

    const repos: readonly DiscoveredRepo[] = [
      { id: 'r-primary', name: 'acme-app', path: '/tmp/acme-app', isPrimary: true },
      { id: 'r-docs', name: 'acme-docs', path: '/tmp/acme-docs', isPrimary: false },
      { id: 'r-main', name: 'acme-main', path: '/tmp/acme-main', isPrimary: false }
    ]

    const registeredSlugMap = new Map<string, { owner: string; repo: string }>()
    const cachedPrMap = new Map<string, { number: number; url: string; state: 'OPEN' | 'DRAFT' }>([
      ['acme/app::feat/branch-pr', { number: 42, url: 'https://github.com/acme/app/pull/42', state: 'OPEN' }],
      ['acme/docs::feat/docs-pr', { number: 7, url: 'https://github.com/acme/docs/pull/7', state: 'DRAFT' }]
    ])

    const collector = createWorkspaceReposCollector({
      now: () => currentTime,
      discoveryCacheTtlMs: 60_000,
      discoverRepos: async () => repos,
      isAdditionalExpanded: () => expanded,
      inspectGitHubSlug: async (repoPath) => {
        slugCalls.push(repoPath)
        if (repoPath === '/tmp/acme-app') return { owner: 'acme', repo: 'app' }
        if (repoPath === '/tmp/acme-docs') return { owner: 'acme', repo: 'docs' }
        if (repoPath === '/tmp/acme-main') return { owner: 'acme', repo: 'main' }
        return null
      },
      registerBranchTargets: (workspaceId, targets) => {
        registeredLog.push({ workspaceId, targets })
        for (const t of targets) {
          registeredSlugMap.set(t.repoPath, { owner: t.owner, repo: t.repo })
        }
      },
      // Simulate GitHubCache ordering: lookup relies on repoSlug populated by registerBranchTargets.
      lookupBranchPr: (repoPath, branch) => {
        const slug = registeredSlugMap.get(repoPath)
        if (!slug) return null
        return cachedPrMap.get(`${slug.owner}/${slug.repo}::${branch}`) ?? null
      },
      inspectRepo: async (repo): Promise<RepoEntryStatus> => {
        if (repo.id === 'r-primary') {
          return {
            repoId: repo.id,
            name: repo.name,
            isPrimary: true,
            collected: true,
            branchLabel: primaryBranch,
            branchFull: primaryBranch,
            isDetached: false,
            isDefaultBranch: primaryBranch === 'main',
            baseRef: 'origin/main',
            ahead: primaryBranch === 'main' ? 0 : 2,
            behind: 0,
            additions: primaryBranch === 'main' ? 0 : 12,
            deletions: primaryBranch === 'main' ? 0 : 4,
            changedFiles: primaryBranch === 'main' ? 0 : 1,
            diffBaselineLabel: primaryBranch === 'main' ? 'uncommitted' : 'vs origin/main'
          }
        }
        if (repo.id === 'r-docs') {
          return {
            repoId: repo.id,
            name: repo.name,
            isPrimary: false,
            collected: true,
            branchLabel: 'feat/docs-pr',
            branchFull: 'feat/docs-pr',
            isDetached: false,
            isDefaultBranch: false,
            baseRef: 'origin/main',
            ahead: 1,
            behind: 0,
            additions: 5,
            deletions: 1,
            changedFiles: 1,
            diffBaselineLabel: 'vs origin/main'
          }
        }
        return {
          repoId: repo.id,
          name: repo.name,
          isPrimary: false,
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

    const scope = makeScope({ workspaceId: 'ws-pr-link' })

    // 1. Collapsed: only primary non-default repo is inspected & registered; collapsed additional repo is skipped.
    const collapsed = await collector.collect(makeCollectContext(scope))
    assert.deepEqual(slugCalls, ['/tmp/acme-app'])
    assert.deepEqual(registeredLog.at(-1)?.targets, [
      { repoPath: '/tmp/acme-app', owner: 'acme', repo: 'app', headRefName: 'feat/branch-pr' }
    ])
    assert.equal(collapsed.data?.primary?.branchPr?.number, 42)
    assert.equal(collapsed.data?.additional[0]?.branchPr, undefined)

    // 2. Expanded within discovery TTL: primary slug is cached, docs slug resolved once, default-branch main repo skipped.
    expanded = true
    currentTime += 8_000
    const expandedRes = await collector.collect(makeCollectContext(scope))
    assert.deepEqual(slugCalls, ['/tmp/acme-app', '/tmp/acme-docs'])
    assert.deepEqual(registeredLog.at(-1)?.targets, [
      { repoPath: '/tmp/acme-app', owner: 'acme', repo: 'app', headRefName: 'feat/branch-pr' },
      { repoPath: '/tmp/acme-docs', owner: 'acme', repo: 'docs', headRefName: 'feat/docs-pr' }
    ])
    assert.equal(expandedRes.data?.primary?.branchPr?.number, 42)
    assert.equal(expandedRes.data?.additional[0]?.branchPr?.number, 7)
    assert.equal(expandedRes.data?.additional[1]?.branchPr, undefined)

    // Verify rendered PR badges trigger synchronous openExternal for primary and expanded additional repos.
    const openedUrls: string[] = []
    const helpers: BlockViewHelpers = {
      openExternal: async (url) => {
        openedUrls.push(url)
        return { opened: true }
      },
      requestRefresh: async () => {},
      getStorage: async () => null,
      setStorage: async () => {}
    }
    const container = new FakeElement('div')
    createWorkspaceReposView({ documentRef: makeFakeDocument() }).render(
      container as unknown as HTMLElement,
      {
        blockId: 'workspace-repos',
        status: 'ready',
        scopeKey: scope.scopeKey,
        generation: 1,
        version: 1,
        updatedAt: currentTime,
        data: expandedRes.data!
      },
      helpers
    )
    const prButtons = container.findAllByClass('sc-wr-pr-btn')
    assert.equal(prButtons.length, 2)
    assert.equal(prButtons[0]?.findByClass('sc-wr-pr-label')?.textContent, 'PR #42')
    assert.equal(prButtons[1]?.findByClass('sc-wr-pr-label')?.textContent, 'PR #7')
    prButtons[0]?.click()
    prButtons[1]?.click()
    assert.deepEqual(openedUrls, [
      'https://github.com/acme/app/pull/42',
      'https://github.com/acme/docs/pull/7'
    ])

    // 3. Manual refresh bypasses slug cache and re-inspects eligible repos.
    slugCalls.length = 0
    await collector.collect({ ...makeCollectContext(scope), manual: true })
    assert.deepEqual(slugCalls, ['/tmp/acme-app', '/tmp/acme-docs'])

    // 4. Default branch + collapsed additional repos clear stale targets with [] and skip slug inspection.
    expanded = false
    primaryBranch = 'main'
    slugCalls.length = 0
    currentTime += 61_000 // also expire discovery cache
    const mainCollapsed = await collector.collect(makeCollectContext(scope))
    assert.deepEqual(slugCalls, [])
    assert.deepEqual(registeredLog.at(-1), { workspaceId: 'ws-pr-link', targets: [] })
    assert.equal(mainCollapsed.data?.primary?.branchPr, undefined)
    assert.equal(mainCollapsed.data?.additional[0]?.branchPr, undefined)

    collector.dispose?.()
  })

  it('hides [PR #N] on offline/cache miss while preserving full 2-row Git status', async () => {
    const scope = makeScope({ workspaceId: 'ws-offline' })
    const collector = createWorkspaceReposCollector({
      discoverRepos: async () => [
        { id: 'r-primary', name: 'acme-app', path: '/tmp/acme-app', isPrimary: true }
      ],
      inspectGitHubSlug: async () => ({ owner: 'acme', repo: 'app' }),
      registerBranchTargets: () => {},
      lookupBranchPr: () => null,
      inspectRepo: async (repo): Promise<RepoEntryStatus> => ({
        repoId: repo.id,
        name: repo.name,
        isPrimary: true,
        collected: true,
        branchLabel: 'feat/offline',
        branchFull: 'feat/offline',
        isDetached: false,
        isDefaultBranch: false,
        baseRef: 'origin/main',
        ahead: 3,
        behind: 1,
        additions: 24,
        deletions: 6,
        changedFiles: 2,
        diffBaselineLabel: 'vs origin/main'
      })
    })

    const res = await collector.collect(makeCollectContext(scope))
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.primary?.branchPr, undefined)
    assert.equal(res.data?.primary?.ahead, 3)
    assert.equal(res.data?.primary?.behind, 1)
    assert.equal(res.data?.primary?.additions, 24)
    assert.equal(res.data?.primary?.deletions, 6)

    const container = new FakeElement('div')
    createWorkspaceReposView({ documentRef: makeFakeDocument() }).render(
      container as unknown as HTMLElement,
      {
        blockId: 'workspace-repos',
        status: 'ready',
        scopeKey: scope.scopeKey,
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: res.data!
      },
      {
        openExternal: async () => ({ opened: true }),
        requestRefresh: async () => {},
        getStorage: async () => null,
        setStorage: async () => {}
      }
    )

    assert.equal(container.findByClass('sc-wr-pr-btn'), null)
    assert.equal(container.findByClass('sc-wr-name')?.textContent, 'acme-app')
    assert.equal(container.findByClass('sc-wr-branch')?.textContent, 'feat/offline')
    assert.equal(container.findByClass('sc-wr-ahead')?.findByClass('sc-wr-sync-num')?.textContent, '3')
    assert.equal(container.findByClass('sc-wr-behind')?.findByClass('sc-wr-sync-num')?.textContent, '1')
    assert.equal(container.findByClass('sc-wr-diff')?.textContent, '+24 -6')
  })

  it('discovers and renders paired remote repos via --environment without local git or fake +0 -0', async () => {
    const cliCalls: Array<readonly string[]> = []
    let gitCalled = false
    const scope = makeScope({
      workspaceId: 'identity:wt2:runtime:env-1:inst-1',
      workspaceName: 'Worker Remote',
      workspacePath: null,
      branch: 'feat/remote-branch',
      hostId: 'runtime:env-1',
      hostLabel: 'RemoteBox',
      isRemote: true,
      hostConfirmedLocal: false,
      environmentId: 'env-1',
      worktreeSelector: 'identity:wt2:local:inst-1'
    })

    const collector = createWorkspaceReposCollector({
      discoverRepos: (s, opts) =>
        discoverWorkspaceRepos(s, {
          ...opts,
          runOrcaJson: async <T>(args: readonly string[]) => {
            cliCalls.push(args)
            return {
              ok: true,
              result: {
                worktree: {
                  id: 'repo-1::/remote/ws/main-repo',
                  identity: { key: 'wt2:local:inst-1' },
                  path: '/remote/ws/main-repo',
                  branch: 'refs/heads/feat/remote-branch',
                  taskFolderMembers: [
                    {
                      memberId: 'm-1',
                      displayName: 'main-repo',
                      kind: 'git',
                      checkoutPath: '/remote/ws/main-repo',
                      branch: 'feat/remote-branch'
                    },
                    {
                      memberId: 'm-2',
                      displayName: 'extra-plugin',
                      kind: 'git',
                      checkoutPath: '/remote/ws/extra-plugin',
                      branch: 'main'
                    }
                  ]
                }
              }
            } as T
          }
        }),
      inspectRepo: async () => {
        gitCalled = true
        throw new Error('must not run local git for remote workspace')
      },
      isAdditionalExpanded: () => true
    })

    const res = await collector.collect(makeCollectContext(scope))
    assert.equal(gitCalled, false)
    assert.deepEqual(cliCalls[0], [
      'worktree',
      'show',
      '--worktree',
      'identity:wt2:local:inst-1',
      '--json',
      '--environment',
      'env-1'
    ])
    assert.equal(res.status, 'ready')
    assert.equal(res.data?.totalCount, 2)
    assert.equal(res.data?.primary?.name, 'main-repo')
    assert.equal(res.data?.primary?.branchLabel, 'feat/remote-branch')
    assert.equal(res.data?.primary?.hasLocalGit, false)
    assert.equal(res.data?.additional[0]?.name, 'extra-plugin')

    const container = new FakeElement('div')
    createWorkspaceReposView({ documentRef: makeFakeDocument() }).render(
      container as unknown as HTMLElement,
      {
        blockId: 'workspace-repos',
        status: 'ready',
        scopeKey: scope.scopeKey,
        generation: 1,
        version: 1,
        updatedAt: Date.now(),
        data: res.data!
      },
      {
        openExternal: async () => ({ opened: true }),
        requestRefresh: async () => {},
        getStorage: async () => null,
        setStorage: async () => {}
      }
    )

    // Renders real repos & branches, omits local Source Control button and omits fake diff/sync rows.
    assert.equal(container.findByClass('sc-wr-remote-note'), null)
    assert.equal(container.findAllByClass('sc-wr-repo').length, 2)
    assert.equal(container.findByClass('sc-wr-name-btn'), null)
    assert.equal(container.findByClass('sc-wr-metrics-btn'), null)
    assert.equal(container.findByClass('sc-wr-branch')?.textContent, 'feat/remote-branch')
  })

  it('uses 8s local and 12s remote default polling cadences', () => {
    const collector = createWorkspaceReposCollector()
    assert.equal(DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS, 8_000)
    assert.equal(DEFAULT_WORKSPACE_REPOS_REMOTE_POLL_INTERVAL_MS, 12_000)
    assert.equal(collector.pollIntervalMs, 8_000)
    assert.equal(collector.remotePollIntervalMs, 12_000)
    collector.dispose?.()
  })
})
