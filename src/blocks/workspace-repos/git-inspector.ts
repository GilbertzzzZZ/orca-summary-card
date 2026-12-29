/**
 * Read-only local Git inspector for Block 2 (Workspace Repos).
 * Every Git command runs through `runReadOnlyGit` from `../../core/orca-cli.ts`
 * so `GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, and network-disabled flags
 * are always enforced. Never runs `git fetch`.
 */

import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { parseGitHubRepoUrl, type GitHubRepoSlug } from '../../core/github-cache.ts'
import {
  CliError,
  runReadOnlyGit as defaultRunReadOnlyGit,
  type RunCommandOptions,
  type RunCommandResult
} from '../../core/orca-cli.ts'
import type { DiscoveredRepo, GitWorkingTreeStatus, RepoEntryStatus } from './types.ts'

export const DEFAULT_GIT_TIMEOUT_MS = 2_000

const REMOTE_REF_PREFIX = 'refs/remotes/'
const DETACHED_HEAD_SHORT_SHA_LEN = 7

export type ReadOnlyGitRunner = (
  cwd: string,
  args: readonly string[],
  options?: RunCommandOptions
) => Promise<RunCommandResult>

export interface GitInspectOptions {
  readonly runGit?: ReadOnlyGitRunner
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

interface ParsedBranchStatus {
  readonly oid: string | null
  readonly branchHead: string | null
  readonly isDetached: boolean
  readonly isUnborn: boolean
  readonly branchLabel: string
  readonly branchFull: string
  readonly workingTree: Omit<GitWorkingTreeStatus, 'stash'>
}

interface ParsedNumstat {
  readonly additions: number
  readonly deletions: number
  readonly changedFiles: number
}

function readStashCountFast(repoPath: string): number {
  try {
    const dotGit = path.join(repoPath, '.git')
    const st = statSync(dotGit)
    let gitDir = dotGit
    if (st.isFile()) {
      const text = readFileSync(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/m.exec(text)
      if (!match?.[1]) {
        return 0
      }
      gitDir = path.resolve(repoPath, match[1].trim())
    }
    let commonDir = gitDir
    try {
      const commonRaw = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
      if (commonRaw) {
        commonDir = path.resolve(gitDir, commonRaw)
      }
    } catch {
      // Main repo has no commondir file; gitDir itself is the common dir.
    }
    const stashLog = readFileSync(path.join(commonDir, 'logs', 'refs', 'stash'), 'utf8')
    let count = 0
    for (const line of stashLog.split(/\r?\n/)) {
      if (line.trim().length > 0) {
        count += 1
      }
    }
    return count
  } catch {
    return 0
  }
}

function parseBranchStatus(stdout: string): ParsedBranchStatus {
  let oid: string | null = null
  let branchHead: string | null = null
  let staged = 0
  let modified = 0
  let added = 0
  let deleted = 0
  let renamed = 0
  let copied = 0
  let typeChanged = 0
  let unmerged = 0
  let untracked = 0

  const lines = stdout.split(/\r?\n/)
  for (const line of lines) {
    if (line.startsWith('# branch.oid ')) {
      oid = line.slice('# branch.oid '.length).trim() || null
    } else if (line.startsWith('# branch.head ')) {
      branchHead = line.slice('# branch.head '.length).trim() || null
    } else if (line.startsWith('? ')) {
      untracked += 1
    } else if (line.startsWith('u ')) {
      unmerged += 1
    } else if ((line.startsWith('1 ') || line.startsWith('2 ')) && line.length >= 4) {
      const x = line[2]!
      const y = line[3]!
      if (x !== '.' && x !== ' ') {
        staged += 1
      }
      if (x === 'M' || y === 'M') modified += 1
      if (x === 'A' || y === 'A') added += 1
      if (x === 'D' || y === 'D') deleted += 1
      if (x === 'R' || y === 'R') renamed += 1
      if (x === 'C' || y === 'C') copied += 1
      if (x === 'T' || y === 'T') typeChanged += 1
    }
  }

  const workingTree = {
    staged,
    modified,
    added,
    deleted,
    renamed,
    copied,
    typeChanged,
    unmerged,
    untracked
  }

  const isUnborn = oid === '(initial)'
  const isDetached = branchHead === '(detached)'

  if (isDetached) {
    const validOid = oid && oid !== '(initial)' ? oid : null
    return {
      oid: validOid,
      branchHead,
      isDetached: true,
      isUnborn,
      branchLabel: validOid
        ? `HEAD@${validOid.slice(0, DETACHED_HEAD_SHORT_SHA_LEN)}`
        : 'HEAD',
      branchFull: validOid ?? 'HEAD',
      workingTree
    }
  }

  const full = branchHead && branchHead.length > 0 ? branchHead : 'HEAD'
  return {
    oid: isUnborn ? null : oid,
    branchHead,
    isDetached: false,
    isUnborn,
    branchLabel: full,
    branchFull: full,
    workingTree
  }
}

function parseRevListCounts(stdout: string): { behind: number; ahead: number } | null {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return null
  }
  const parts = trimmed.split(/\s+/)
  if (parts.length < 2) {
    return null
  }
  const behind = Number(parts[0])
  const ahead = Number(parts[1])
  if (!Number.isInteger(behind) || !Number.isInteger(ahead) || behind < 0 || ahead < 0) {
    return null
  }
  return { behind, ahead }
}

function parseNumstat(stdout: string): ParsedNumstat {
  let additions = 0
  let deletions = 0
  let changedFiles = 0

  const lines = stdout.split(/\r?\n/)
  for (const line of lines) {
    if (!line) {
      continue
    }
    const firstTab = line.indexOf('\t')
    const secondTab = firstTab === -1 ? -1 : line.indexOf('\t', firstTab + 1)
    if (firstTab === -1 || secondTab === -1) {
      continue
    }
    changedFiles += 1
    const rawAdd = line.slice(0, firstTab)
    const rawDel = line.slice(firstTab + 1, secondTab)
    if (/^\d+$/.test(rawAdd) && /^\d+$/.test(rawDel)) {
      additions += Number(rawAdd)
      deletions += Number(rawDel)
    }
  }

  return { additions, deletions, changedFiles }
}

function formatGitError(err: unknown): string {
  if (err instanceof CliError) {
    if (err.code === 'timeout') {
      return 'git timeout'
    }
    if (err.code === 'aborted') {
      return 'git aborted'
    }
    const stderrLine = err.stderr.trim().split(/\r?\n/)[0]?.trim()
    if (stderrLine) {
      return stderrLine.length > 96 ? `${stderrLine.slice(0, 93)}...` : stderrLine
    }
    return err.message.length > 96 ? `${err.message.slice(0, 93)}...` : err.message
  }
  const msg = err instanceof Error ? err.message : String(err)
  const firstLine = msg.trim().split(/\r?\n/)[0]?.trim() || 'git error'
  return firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine
}

function isTimeoutOrAbort(err: unknown): boolean {
  return err instanceof CliError && (err.code === 'timeout' || err.code === 'aborted')
}

async function resolveBaseRefAndAheadBehind(
  runGit: ReadOnlyGitRunner,
  repoPath: string,
  gitOptions: RunCommandOptions
): Promise<{
  readonly baseRef: string | null
  readonly ahead: number | null
  readonly behind: number | null
  readonly mergeBase: string | null
}> {
  const tryCandidate = async (fullRef: string, displayRef: string) => {
    try {
      const [revListResult, mergeBaseResult] = await Promise.all([
        runGit(repoPath, ['rev-list', '--left-right', '--count', `${fullRef}...HEAD`], gitOptions),
        runGit(repoPath, ['merge-base', fullRef, 'HEAD'], gitOptions).catch((err: unknown) => {
          if (isTimeoutOrAbort(err)) {
            throw err
          }
          return null
        })
      ])

      const counts = parseRevListCounts(revListResult.stdout)
      if (!counts) {
        return null
      }

      const mergeBase = mergeBaseResult?.stdout.trim() || null
      return {
        baseRef: displayRef,
        ahead: counts.ahead,
        behind: counts.behind,
        mergeBase: mergeBase && /^[0-9a-f]{7,64}$/i.test(mergeBase) ? mergeBase : null
      }
    } catch (err) {
      if (isTimeoutOrAbort(err)) {
        throw err
      }
      return null
    }
  }

  let triedFullRef: string | null = null
  try {
    const sym = await runGit(
      repoPath,
      ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
      gitOptions
    )
    const ref = sym.stdout.trim()
    if (ref.startsWith(REMOTE_REF_PREFIX)) {
      const shortRef = ref.slice(REMOTE_REF_PREFIX.length)
      if (shortRef.length > 0 && !shortRef.startsWith('-')) {
        triedFullRef = ref
        const match = await tryCandidate(ref, shortRef)
        if (match) {
          return match
        }
      }
    }
  } catch (err) {
    if (isTimeoutOrAbort(err)) {
      throw err
    }
    // Missing origin/HEAD: fall through to origin/main & origin/master.
  }

  const fallbacks: ReadonlyArray<{ fullRef: string; shortRef: string }> = [
    { fullRef: 'refs/remotes/origin/main', shortRef: 'origin/main' },
    { fullRef: 'refs/remotes/origin/master', shortRef: 'origin/master' }
  ]

  for (const fallback of fallbacks) {
    if (fallback.fullRef === triedFullRef) {
      continue
    }
    try {
      await runGit(repoPath, ['rev-parse', '--verify', '--quiet', fallback.fullRef], gitOptions)
    } catch (err) {
      if (isTimeoutOrAbort(err)) {
        throw err
      }
      continue
    }
    const match = await tryCandidate(fallback.fullRef, fallback.shortRef)
    if (match) {
      return match
    }
  }

  return {
    baseRef: null,
    ahead: null,
    behind: null,
    mergeBase: null
  }
}

export async function inspectRepoGitHubSlug(
  repoPath: string,
  options: GitInspectOptions = {}
): Promise<GitHubRepoSlug | null> {
  if (!repoPath) {
    return null
  }
  const runGit = options.runGit ?? defaultRunReadOnlyGit
  const gitOptions: RunCommandOptions = {
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    signal: options.signal
  }
  try {
    const result = await runGit(repoPath, ['config', '--get', 'remote.origin.url'], gitOptions)
    return parseGitHubRepoUrl(result.stdout)
  } catch {
    return null
  }
}

export async function inspectLocalGitRepo(
  repo: DiscoveredRepo,
  options: GitInspectOptions = {}
): Promise<RepoEntryStatus> {
  const runGit = options.runGit ?? defaultRunReadOnlyGit
  const gitOptions: RunCommandOptions = {
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    signal: options.signal
  }

  let status: ParsedBranchStatus
  try {
    const statusResult = await runGit(
      repo.path,
      ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'],
      gitOptions
    )
    status = parseBranchStatus(statusResult.stdout)
  } catch (err) {
    return {
      repoId: repo.id,
      name: repo.name,
      isPrimary: repo.isPrimary,
      collected: true,
      branchLabel: '?',
      branchFull: '',
      isDetached: false,
      isDefaultBranch: false,
      baseRef: null,
      ahead: null,
      behind: null,
      additions: null,
      deletions: null,
      changedFiles: null,
      diffBaselineLabel: null,
      errorMessage: formatGitError(err)
    }
  }

  try {
    let baseRef: string | null = null
    let ahead: number | null = null
    let behind: number | null = null
    let mergeBase: string | null = null

    if (!status.isUnborn) {
      const comparison = await resolveBaseRefAndAheadBehind(runGit, repo.path, gitOptions)
      baseRef = comparison.baseRef
      ahead = comparison.ahead
      behind = comparison.behind
      mergeBase = comparison.mergeBase
    }

    const defaultBranchShort = baseRef ? baseRef.replace(/^origin\//, '') : null
    const isDefaultBranch =
      !status.isDetached &&
      defaultBranchShort !== null &&
      status.branchFull === defaultBranchShort

    let diffArgs: string[]
    let diffBaselineLabel: string
    if (status.isUnborn) {
      diffArgs = ['diff', '--numstat', '--cached']
      diffBaselineLabel = 'uncommitted'
    } else if (!isDefaultBranch && baseRef && mergeBase) {
      diffArgs = ['diff', '--numstat', mergeBase]
      diffBaselineLabel = `vs ${baseRef}`
    } else {
      diffArgs = ['diff', '--numstat', 'HEAD']
      diffBaselineLabel = 'uncommitted'
    }

    let additions: number | null = null
    let deletions: number | null = null
    let changedFiles: number | null = null
    let errorMessage: string | undefined

    try {
      const diffResult = await runGit(repo.path, diffArgs, gitOptions)
      const parsedDiff = parseNumstat(diffResult.stdout)
      additions = parsedDiff.additions
      deletions = parsedDiff.deletions
      changedFiles = parsedDiff.changedFiles
    } catch (err) {
      errorMessage = formatGitError(err)
    }

    const stash = options.runGit ? 0 : readStashCountFast(repo.path)
    const workingTree: GitWorkingTreeStatus = {
      ...status.workingTree,
      stash
    }

    return {
      repoId: repo.id,
      name: repo.name,
      isPrimary: repo.isPrimary,
      collected: true,
      branchLabel: status.branchLabel,
      branchFull: status.branchFull,
      isDetached: status.isDetached,
      isDefaultBranch,
      baseRef,
      ahead,
      behind,
      additions,
      deletions,
      changedFiles,
      diffBaselineLabel,
      workingTree,
      ...(errorMessage ? { errorMessage } : {})
    }
  } catch (err) {
    return {
      repoId: repo.id,
      name: repo.name,
      isPrimary: repo.isPrimary,
      collected: true,
      branchLabel: status.branchLabel,
      branchFull: status.branchFull,
      isDetached: status.isDetached,
      isDefaultBranch: false,
      baseRef: null,
      ahead: null,
      behind: null,
      additions: null,
      deletions: null,
      changedFiles: null,
      diffBaselineLabel: null,
      errorMessage: formatGitError(err)
    }
  }
}
