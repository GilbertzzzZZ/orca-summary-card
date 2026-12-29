/**
 * Discovers Git repositories belonging to the active Orca workspace:
 * 1. `orca worktree show --worktree <selector> --json` (verified identity + realpath + .git check)
 * 2. `.orca-task-folder.json` in workspacePath (task folder root) or parent directory
 *    (strict realpath containment + ownership + .git check per member)
 * 3. Single-repo fallback checking for `workspacePath/.git`
 */

import { existsSync as fsExistsSync, realpathSync } from 'node:fs'
import { readFile as fsReadFile } from 'node:fs/promises'
import path from 'node:path'
import type { ActiveScope } from '../../core/block-contract.ts'
import {
  runOrcaJson as defaultRunOrcaJson,
  withEnvironmentArgs
} from '../../core/orca-cli.ts'
import type { DiscoveredRepo } from './types.ts'

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 2_000

interface WorktreeMemberRecord {
  readonly memberId?: unknown
  readonly displayName?: unknown
  readonly kind?: unknown
  readonly sourcePath?: unknown
  readonly checkoutPath?: unknown
  readonly relativePath?: unknown
  readonly repoId?: unknown
  readonly branch?: unknown
}

interface WorktreeShowResponse {
  readonly ok?: unknown
  readonly result?: {
    readonly worktree?: {
      readonly id?: unknown
      readonly displayName?: unknown
      readonly identity?: {
        readonly key?: unknown
      }
      readonly path?: unknown
      readonly branch?: unknown
      readonly head?: unknown
      readonly git?: {
        readonly path?: unknown
        readonly branch?: unknown
        readonly head?: unknown
      }
      readonly taskFolderRoot?: unknown
      readonly taskRootPath?: unknown
      readonly taskFolderMembers?: unknown
    }
  }
}

interface TaskFolderManifest {
  readonly taskRootPath?: unknown
  readonly members?: unknown
}

export interface RepoDiscoveryOptions {
  readonly runOrcaJson?: <T>(
    args: readonly string[],
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ) => Promise<T>
  readonly existsSync?: (targetPath: string) => boolean
  readonly readFile?: (targetPath: string) => Promise<string>
  readonly realpathSync?: (targetPath: string) => string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export function normalizeWorktreeSelector(workspaceId: string): string {
  if (
    workspaceId.startsWith('identity:') ||
    workspaceId.startsWith('folder:') ||
    workspaceId.startsWith('id:')
  ) {
    return workspaceId
  }
  return `id:${workspaceId}`
}

function defaultRealpath(targetPath: string): string {
  if (typeof realpathSync.native === 'function') {
    return realpathSync.native(targetPath)
  }
  return realpathSync(targetPath)
}

function stripTrailingSlashes(value: string): string {
  const root = path.parse(value).root
  let trimmed = value
  while (trimmed.length > root.length && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed
}

function canonicalizeCompareKey(resolvedPath: string): string {
  const stripped = stripTrailingSlashes(resolvedPath)
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

function tryResolveRealPath(
  rawPath: string,
  realpathFn: (targetPath: string) => string
): string | null {
  try {
    const resolved = path.resolve(rawPath)
    return stripTrailingSlashes(realpathFn(resolved))
  } catch {
    return null
  }
}

function normalizePathForCompare(
  rawPath: string,
  realpathFn: (targetPath: string) => string
): string {
  const real = tryResolveRealPath(rawPath, realpathFn)
  if (real !== null) {
    return canonicalizeCompareKey(real)
  }
  return canonicalizeCompareKey(path.resolve(rawPath))
}

function isPathInsideDir(childCompareKey: string, rootCompareKey: string): boolean {
  if (childCompareKey === rootCompareKey) {
    return true
  }
  const prefix = rootCompareKey.endsWith(path.sep)
    ? rootCompareKey
    : `${rootCompareKey}${path.sep}`
  return childCompareKey.startsWith(prefix)
}

function isInsideAnyRoot(
  childCompareKey: string,
  allowedRootKeys: readonly string[]
): boolean {
  if (allowedRootKeys.length === 0) {
    return false
  }
  return allowedRootKeys.some((rootKey) => isPathInsideDir(childCompareKey, rootKey))
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function hasGitRoot(dirPath: string, exists: (targetPath: string) => boolean): boolean {
  try {
    return exists(path.join(dirPath, '.git'))
  } catch {
    return false
  }
}

function resolveMemberCheckoutPath(
  member: WorktreeMemberRecord,
  baseDir: string | null
): string | null {
  const rawCheckout = readNonEmptyString(member.checkoutPath)
  if (rawCheckout) {
    if (path.isAbsolute(rawCheckout)) {
      return rawCheckout
    }
    return baseDir ? path.resolve(baseDir, rawCheckout) : null
  }
  const rel = readNonEmptyString(member.relativePath)
  if (rel && baseDir) {
    return path.resolve(baseDir, rel)
  }
  return null
}

function mapValidatedGitMembersToRepos(
  rawMembers: readonly unknown[],
  primaryCandidates: readonly string[],
  allowedRootKeys: readonly string[],
  baseDir: string | null,
  exists: (targetPath: string) => boolean,
  realpathFn: (targetPath: string) => string
): readonly DiscoveredRepo[] {
  const normalizedCandidates = new Set(
    primaryCandidates.map((p) => normalizePathForCompare(p, realpathFn))
  )
  const seenPaths = new Set<string>()
  const collected: Array<{
    readonly id: string
    readonly name: string
    readonly path: string
    readonly compareKey: string
  }> = []

  for (const item of rawMembers) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const member = item as WorktreeMemberRecord
    if (member.kind !== 'git') {
      continue
    }
    const candidatePath = resolveMemberCheckoutPath(member, baseDir)
    if (!candidatePath) {
      continue
    }
    const realMemberPath = tryResolveRealPath(candidatePath, realpathFn)
    if (!realMemberPath) {
      continue
    }
    const compareKey = canonicalizeCompareKey(realMemberPath)
    if (!isInsideAnyRoot(compareKey, allowedRootKeys)) {
      continue
    }
    if (!hasGitRoot(realMemberPath, exists)) {
      continue
    }
    if (seenPaths.has(compareKey)) {
      continue
    }
    seenPaths.add(compareKey)

    const fallbackName = path.basename(realMemberPath) || 'repo'
    const name = readNonEmptyString(member.displayName) ?? fallbackName
    const id =
      readNonEmptyString(member.memberId) ??
      readNonEmptyString(member.repoId) ??
      name

    collected.push({
      id,
      name,
      path: realMemberPath,
      compareKey
    })
  }

  if (collected.length === 0) {
    return []
  }

  let primaryIndex = collected.findIndex((entry) => normalizedCandidates.has(entry.compareKey))
  if (primaryIndex === -1) {
    primaryIndex = 0
  }

  const primaryEntry = collected[primaryIndex]!
  const primary: DiscoveredRepo = {
    id: primaryEntry.id,
    name: primaryEntry.name,
    path: primaryEntry.path,
    isPrimary: true
  }

  const additional: DiscoveredRepo[] = []
  for (let i = 0; i < collected.length; i += 1) {
    if (i === primaryIndex) {
      continue
    }
    const entry = collected[i]!
    additional.push({
      id: entry.id,
      name: entry.name,
      path: entry.path,
      isPrimary: false
    })
  }

  return [primary, ...additional]
}

function cliWorktreeMatchesScope(
  worktree: NonNullable<NonNullable<WorktreeShowResponse['result']>['worktree']>,
  scope: ActiveScope,
  realpathFn: (targetPath: string) => string
): boolean {
  const effectiveSelector = scope.worktreeSelector ?? scope.workspaceId ?? ''
  const wsId = scope.workspaceId ?? ''
  const wtId = readNonEmptyString(worktree.id)
  const wtIdentityKey = readNonEmptyString(worktree.identity?.key)

  for (const candidate of [effectiveSelector, wsId]) {
    if (candidate.startsWith('identity:')) {
      const expectedKey = candidate.slice('identity:'.length)
      if (wtIdentityKey && wtIdentityKey === expectedKey) {
        return true
      }
    } else if (candidate.startsWith('id:')) {
      const expectedId = candidate.slice('id:'.length)
      if (wtId && wtId === expectedId) {
        return true
      }
    } else if (candidate.startsWith('path:')) {
      const expectedPath = candidate.slice('path:'.length)
      const wtPath = readNonEmptyString(worktree.path)
      if (wtPath && wtPath === expectedPath) {
        return true
      }
    } else if (candidate.startsWith('name:')) {
      const expectedName = candidate.slice('name:'.length)
      const wtName = readNonEmptyString(worktree.displayName)
      if (wtName && wtName === expectedName) {
        return true
      }
    } else if (candidate.length > 0 && !candidate.startsWith('folder:')) {
      if (wtId && wtId === candidate) {
        return true
      }
    }
  }

  // Reject explicit identity mismatch when CLI returned a different identity key.
  if (effectiveSelector.startsWith('identity:') && wtIdentityKey) {
    return false
  }
  if ((wsId.startsWith('id:') || (wsId.length > 0 && !wsId.startsWith('folder:') && !wsId.startsWith('identity:'))) && wtId && !scope.isRemote) {
    return false
  }

  // Fallback path match only when selector was folder: or the matching CLI identity field is absent.
  if (scope.workspacePath) {
    const scopeKey = normalizePathForCompare(scope.workspacePath, realpathFn)
    const wtPath = readNonEmptyString(worktree.path)
    const wtRoot =
      readNonEmptyString(worktree.taskFolderRoot) ?? readNonEmptyString(worktree.taskRootPath)
    if (wtPath && normalizePathForCompare(wtPath, realpathFn) === scopeKey) {
      return true
    }
    if (wtRoot && normalizePathForCompare(wtRoot, realpathFn) === scopeKey) {
      return true
    }
    if (wtRoot && isPathInsideDir(scopeKey, normalizePathForCompare(wtRoot, realpathFn))) {
      return true
    }
  }

  return false
}

function mapRemoteCliWorktreeToRepos(
  worktree: NonNullable<NonNullable<WorktreeShowResponse['result']>['worktree']>,
  scope: ActiveScope
): readonly DiscoveredRepo[] {
  const worktreePath =
    readNonEmptyString(worktree.path) ?? readNonEmptyString(worktree.git?.path) ?? ''
  const rawMembers = Array.isArray(worktree.taskFolderMembers) ? worktree.taskFolderMembers : []
  const collected: Array<{
    readonly id: string
    readonly name: string
    readonly path: string
    readonly branch: string | null
    readonly head: string | null
  }> = []
  const seenKeys = new Set<string>()

  for (const item of rawMembers) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const member = item as WorktreeMemberRecord
    if (member.kind !== 'git') {
      continue
    }
    const memberPath =
      readNonEmptyString(member.checkoutPath) ??
      readNonEmptyString(member.relativePath) ??
      readNonEmptyString(member.sourcePath) ??
      ''
    const fallbackName = memberPath ? path.posix.basename(memberPath.replace(/\\/g, '/')) : 'repo'
    const name = readNonEmptyString(member.displayName) ?? fallbackName
    const id =
      readNonEmptyString(member.memberId) ??
      readNonEmptyString(member.repoId) ??
      name
    const dedupeKey = memberPath || id
    if (seenKeys.has(dedupeKey)) {
      continue
    }
    seenKeys.add(dedupeKey)
    collected.push({
      id,
      name,
      path: memberPath,
      branch: readNonEmptyString(member.branch),
      head: null
    })
  }

  if (collected.length === 0) {
    const fallbackBranch =
      readNonEmptyString(worktree.branch) ??
      readNonEmptyString(worktree.git?.branch) ??
      scope.branch
    const fallbackHead =
      readNonEmptyString(worktree.head) ?? readNonEmptyString(worktree.git?.head)
    const fallbackName =
      (worktreePath ? path.posix.basename(worktreePath.replace(/\\/g, '/')) : null) ??
      readNonEmptyString(worktree.displayName) ??
      scope.workspaceName
    if (!fallbackName) {
      return []
    }
    return [
      {
        id: readNonEmptyString(worktree.id) ?? fallbackName,
        name: fallbackName,
        path: worktreePath,
        isPrimary: true,
        branch: fallbackBranch,
        head: fallbackHead
      }
    ]
  }

  let primaryIndex = worktreePath
    ? collected.findIndex((entry) => entry.path === worktreePath)
    : -1
  if (primaryIndex === -1) {
    primaryIndex = 0
  }

  const primaryEntry = collected[primaryIndex]!
  const primary: DiscoveredRepo = {
    id: primaryEntry.id,
    name: primaryEntry.name,
    path: primaryEntry.path,
    isPrimary: true,
    branch:
      primaryEntry.branch ??
      readNonEmptyString(worktree.branch) ??
      readNonEmptyString(worktree.git?.branch) ??
      scope.branch,
    head: readNonEmptyString(worktree.head) ?? readNonEmptyString(worktree.git?.head)
  }
  const additional: DiscoveredRepo[] = []
  for (let i = 0; i < collected.length; i += 1) {
    if (i === primaryIndex) {
      continue
    }
    const entry = collected[i]!
    additional.push({
      id: entry.id,
      name: entry.name,
      path: entry.path,
      isPrimary: false,
      branch: entry.branch,
      head: entry.head
    })
  }
  return [primary, ...additional]
}

function findMatchingMemberKind(
  rawMembers: readonly unknown[],
  targetCompareKey: string,
  baseDir: string | null,
  realpathFn: (targetPath: string) => string
): { readonly matched: boolean; readonly isGit: boolean } {
  for (const item of rawMembers) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const member = item as WorktreeMemberRecord
    const candidatePath = resolveMemberCheckoutPath(member, baseDir)
    if (!candidatePath) {
      continue
    }
    const realMemberPath = tryResolveRealPath(candidatePath, realpathFn)
    if (!realMemberPath) {
      continue
    }
    if (canonicalizeCompareKey(realMemberPath) === targetCompareKey) {
      return { matched: true, isGit: member.kind === 'git' }
    }
  }
  return { matched: false, isGit: false }
}

async function tryDiscoverFromOrcaCli(
  scope: ActiveScope,
  options: RepoDiscoveryOptions,
  exists: (targetPath: string) => boolean,
  realpathFn: (targetPath: string) => string
): Promise<readonly DiscoveredRepo[] | null> {
  if (!scope.workspaceId) {
    return null
  }
  const isRemoteHost = scope.isRemote || !scope.hostConfirmedLocal
  if (isRemoteHost && !scope.environmentId) {
    return null
  }
  const runJson = options.runOrcaJson ?? defaultRunOrcaJson
  const selector = scope.worktreeSelector ?? normalizeWorktreeSelector(scope.workspaceId)

  try {
    const response = await runJson<WorktreeShowResponse>(
      withEnvironmentArgs(
        ['worktree', 'show', '--worktree', selector, '--json'],
        isRemoteHost ? scope.environmentId : null
      ),
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
        signal: options.signal
      }
    )
    if (!response || response.ok !== true) {
      return null
    }
    const worktree = response.result?.worktree
    if (!worktree) {
      return null
    }
    if (!cliWorktreeMatchesScope(worktree, scope, realpathFn)) {
      return null
    }
    if (isRemoteHost) {
      const remoteRepos = mapRemoteCliWorktreeToRepos(worktree, scope)
      return remoteRepos.length > 0 ? remoteRepos : null
    }
    if (!Array.isArray(worktree.taskFolderMembers)) {
      return null
    }

    const worktreePath = readNonEmptyString(worktree.path)
    const explicitRoot =
      readNonEmptyString(worktree.taskFolderRoot) ?? readNonEmptyString(worktree.taskRootPath)

    const allowedRootKeys: string[] = []
    let baseDir: string | null = null

    if (explicitRoot) {
      const realRoot = tryResolveRealPath(explicitRoot, realpathFn)
      if (!realRoot) {
        return null
      }
      const rootKey = canonicalizeCompareKey(realRoot)
      // When an explicit task folder root is declared, verify the active workspace stays
      // inside that root and use ONLY the verified task root as the containment boundary.
      if (scope.workspacePath) {
        const realWs = tryResolveRealPath(scope.workspacePath, realpathFn)
        if (!realWs || !isPathInsideDir(canonicalizeCompareKey(realWs), rootKey)) {
          return null
        }
      }
      allowedRootKeys.push(rootKey)
      baseDir = realRoot
    } else {
      for (const candidate of [worktreePath, scope.workspacePath]) {
        if (!candidate) {
          continue
        }
        const realCandidate = tryResolveRealPath(candidate, realpathFn)
        if (!realCandidate) {
          continue
        }
        const compareKey = canonicalizeCompareKey(realCandidate)
        if (!allowedRootKeys.includes(compareKey)) {
          allowedRootKeys.push(compareKey)
        }
        if (!baseDir) {
          baseDir = realCandidate
        }
        // If a parent directory holds `.orca-task-folder.json` and owns this worktree,
        // allow sibling members inside that task folder root.
        const parentDir = path.dirname(realCandidate)
        if (parentDir !== realCandidate && exists(path.join(parentDir, '.orca-task-folder.json'))) {
          const realParent = tryResolveRealPath(parentDir, realpathFn)
          if (realParent) {
            const parentKey = canonicalizeCompareKey(realParent)
            if (!allowedRootKeys.includes(parentKey)) {
              allowedRootKeys.push(parentKey)
            }
            baseDir = realParent
          }
        }
      }
    }

    if (allowedRootKeys.length === 0) {
      return null
    }

    // If the active workspacePath directly matches a non-git member (plain folder),
    // do not adopt sibling git repos as its primary repository.
    if (scope.workspacePath) {
      const realWs = tryResolveRealPath(scope.workspacePath, realpathFn)
      if (realWs) {
        const wsKey = canonicalizeCompareKey(realWs)
        const match = findMatchingMemberKind(worktree.taskFolderMembers, wsKey, baseDir, realpathFn)
        if (match.matched && !match.isGit) {
          return null
        }
      }
    }

    const primaryCandidates: string[] = []
    if (worktreePath) {
      primaryCandidates.push(worktreePath)
    }
    if (scope.workspacePath) {
      primaryCandidates.push(scope.workspacePath)
    }

    const repos = mapValidatedGitMembersToRepos(
      worktree.taskFolderMembers,
      primaryCandidates,
      allowedRootKeys,
      baseDir,
      exists,
      realpathFn
    )
    return repos.length > 0 ? repos : null
  } catch {
    return null
  }
}

async function tryDiscoverFromTaskFolderManifest(
  workspacePath: string,
  options: RepoDiscoveryOptions,
  exists: (targetPath: string) => boolean,
  realpathFn: (targetPath: string) => string
): Promise<readonly DiscoveredRepo[] | null> {
  const readFile = options.readFile ?? ((filePath: string) => fsReadFile(filePath, 'utf8'))
  const realWorkspacePath = tryResolveRealPath(workspacePath, realpathFn)
  if (!realWorkspacePath) {
    return null
  }
  const workspaceKey = canonicalizeCompareKey(realWorkspacePath)

  const candidates: Array<{ readonly dir: string; readonly isTaskRootCandidate: boolean }> = [
    { dir: realWorkspacePath, isTaskRootCandidate: true }
  ]
  const parentDir = path.dirname(realWorkspacePath)
  if (parentDir !== realWorkspacePath) {
    candidates.push({ dir: parentDir, isTaskRootCandidate: false })
  }

  for (const candidate of candidates) {
    const realDir = tryResolveRealPath(candidate.dir, realpathFn)
    if (!realDir) {
      continue
    }
    const manifestPath = path.join(realDir, '.orca-task-folder.json')
    if (!exists(manifestPath)) {
      continue
    }
    try {
      const raw = await readFile(manifestPath)
      const parsed = JSON.parse(raw) as TaskFolderManifest | null
      if (!parsed || !Array.isArray(parsed.members)) {
        continue
      }

      const rootKey = canonicalizeCompareKey(realDir)

      if (candidate.isTaskRootCandidate) {
        // Workspace itself is the task folder root: accept if taskRootPath matches
        // or at least one member resolves inside this workspace root.
        const rawTaskRoot = readNonEmptyString(parsed.taskRootPath)
        const taskRootMatches =
          rawTaskRoot !== null &&
          normalizePathForCompare(rawTaskRoot, realpathFn) === workspaceKey
        const hasChildMember = parsed.members.some((item) => {
          if (!item || typeof item !== 'object') {
            return false
          }
          const memberPath = resolveMemberCheckoutPath(item as WorktreeMemberRecord, realDir)
          if (!memberPath) {
            return false
          }
          const realMember = tryResolveRealPath(memberPath, realpathFn)
          return realMember !== null && isPathInsideDir(canonicalizeCompareKey(realMember), rootKey)
        })
        if (!taskRootMatches && !hasChildMember) {
          continue
        }
      } else {
        // Parent manifest: require the active workspacePath to be a verified git member
        // inside this parent directory.
        const match = findMatchingMemberKind(parsed.members, workspaceKey, realDir, realpathFn)
        if (!match.matched || !match.isGit || !hasGitRoot(realWorkspacePath, exists)) {
          continue
        }
      }

      const repos = mapValidatedGitMembersToRepos(
        parsed.members,
        [realWorkspacePath],
        [rootKey],
        realDir,
        exists,
        realpathFn
      )
      if (repos.length > 0) {
        return repos
      }
    } catch {
      // Corrupt or unreadable manifest: fall through to next candidate/tier.
    }
  }

  return null
}

function tryDiscoverSingleGitRepo(
  workspacePath: string,
  exists: (targetPath: string) => boolean,
  realpathFn: (targetPath: string) => string
): readonly DiscoveredRepo[] {
  const realWorkspacePath = tryResolveRealPath(workspacePath, realpathFn)
  if (!realWorkspacePath || !hasGitRoot(realWorkspacePath, exists)) {
    return []
  }

  const name = path.basename(realWorkspacePath) || 'repo'
  return [
    {
      id: name,
      name,
      path: realWorkspacePath,
      isPrimary: true
    }
  ]
}

export function isDiscoveredRepoStillValid(
  repo: DiscoveredRepo,
  options: {
    readonly existsSync?: (targetPath: string) => boolean
    readonly realpathSync?: (targetPath: string) => string
  } = {}
): boolean {
  const exists = options.existsSync ?? fsExistsSync
  const realpathFn = options.realpathSync ?? defaultRealpath
  const realNow = tryResolveRealPath(repo.path, realpathFn)
  if (!realNow) {
    return false
  }
  if (canonicalizeCompareKey(realNow) !== canonicalizeCompareKey(path.resolve(repo.path))) {
    return false
  }
  return hasGitRoot(realNow, exists)
}

export async function discoverWorkspaceRepos(
  scope: ActiveScope,
  options: RepoDiscoveryOptions = {}
): Promise<readonly DiscoveredRepo[]> {
  const exists = options.existsSync ?? fsExistsSync
  const realpathFn = options.realpathSync ?? defaultRealpath

  const fromCli = await tryDiscoverFromOrcaCli(scope, options, exists, realpathFn)
  if (fromCli) {
    return fromCli
  }

  if (!scope.workspacePath) {
    return []
  }

  const fromManifest = await tryDiscoverFromTaskFolderManifest(
    scope.workspacePath,
    options,
    exists,
    realpathFn
  )
  if (fromManifest) {
    return fromManifest
  }

  return tryDiscoverSingleGitRepo(scope.workspacePath, exists, realpathFn)
}
