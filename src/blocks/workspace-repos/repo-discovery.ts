/**
 * Discovers Git repositories belonging to the active Orca workspace:
 * 1. `orca worktree show --worktree <selector> --json` (taskFolderMembers filtered to kind === 'git')
 * 2. `.orca-task-folder.json` in workspacePath or parent directory (strict checkoutPath ownership check)
 * 3. Single-repo fallback checking for `workspacePath/.git`
 */

import { existsSync as fsExistsSync, realpathSync } from 'node:fs'
import { readFile as fsReadFile } from 'node:fs/promises'
import path from 'node:path'
import type { ActiveScope } from '../../core/block-contract.ts'
import { runOrcaJson as defaultRunOrcaJson } from '../../core/orca-cli.ts'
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
      readonly path?: unknown
      readonly taskFolderMembers?: unknown
    }
  }
}

interface TaskFolderManifest {
  readonly members?: unknown
}

export interface RepoDiscoveryOptions {
  readonly runOrcaJson?: <T>(
    args: readonly string[],
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ) => Promise<T>
  readonly existsSync?: (targetPath: string) => boolean
  readonly readFile?: (targetPath: string) => Promise<string>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export function normalizeWorktreeSelector(workspaceId: string): string {
  if (workspaceId.startsWith('identity:') || workspaceId.startsWith('folder:')) {
    return workspaceId
  }
  return `id:${workspaceId}`
}

function normalizePathForCompare(rawPath: string): string {
  const resolved = path.resolve(rawPath)
  try {
    return stripTrailingSlashes(realpathSync(resolved))
  } catch {
    return stripTrailingSlashes(resolved)
  }
}

function stripTrailingSlashes(value: string): string {
  const root = path.parse(value).root
  let trimmed = value
  while (trimmed.length > root.length && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function mapGitMembersToRepos(
  rawMembers: readonly unknown[],
  primaryCandidates: readonly string[]
): readonly DiscoveredRepo[] {
  const normalizedCandidates = new Set(primaryCandidates.map((p) => normalizePathForCompare(p)))
  const seenPaths = new Set<string>()
  const collected: Array<{
    readonly id: string
    readonly name: string
    readonly path: string
    readonly normalizedPath: string
  }> = []

  for (const item of rawMembers) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const member = item as WorktreeMemberRecord
    if (member.kind !== 'git') {
      continue
    }
    const checkoutPath = readNonEmptyString(member.checkoutPath)
    if (!checkoutPath) {
      continue
    }
    const normalizedPath = normalizePathForCompare(checkoutPath)
    if (seenPaths.has(normalizedPath)) {
      continue
    }
    seenPaths.add(normalizedPath)

    const fallbackName = path.basename(checkoutPath) || 'repo'
    const name = readNonEmptyString(member.displayName) ?? fallbackName
    const id =
      readNonEmptyString(member.memberId) ??
      readNonEmptyString(member.repoId) ??
      name

    collected.push({
      id,
      name,
      path: checkoutPath,
      normalizedPath
    })
  }

  if (collected.length === 0) {
    return []
  }

  let primaryIndex = collected.findIndex((entry) => normalizedCandidates.has(entry.normalizedPath))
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

function manifestOwnsWorkspacePath(
  rawMembers: readonly unknown[],
  workspacePath: string
): boolean {
  const target = normalizePathForCompare(workspacePath)
  for (const item of rawMembers) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const member = item as WorktreeMemberRecord
    const checkoutPath = readNonEmptyString(member.checkoutPath)
    if (!checkoutPath) {
      continue
    }
    if (normalizePathForCompare(checkoutPath) === target) {
      return true
    }
  }
  return false
}

async function tryDiscoverFromOrcaCli(
  scope: ActiveScope,
  options: RepoDiscoveryOptions
): Promise<readonly DiscoveredRepo[] | null> {
  if (!scope.workspaceId) {
    return null
  }
  const runJson = options.runOrcaJson ?? defaultRunOrcaJson
  const selector = normalizeWorktreeSelector(scope.workspaceId)

  try {
    const response = await runJson<WorktreeShowResponse>(
      ['worktree', 'show', '--worktree', selector, '--json'],
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
        signal: options.signal
      }
    )
    if (!response || response.ok !== true) {
      return null
    }
    const worktree = response.result?.worktree
    if (!worktree || !Array.isArray(worktree.taskFolderMembers)) {
      return null
    }
    const primaryCandidates: string[] = []
    const worktreePath = readNonEmptyString(worktree.path)
    if (worktreePath) {
      primaryCandidates.push(worktreePath)
    }
    if (scope.workspacePath) {
      primaryCandidates.push(scope.workspacePath)
    }
    const repos = mapGitMembersToRepos(worktree.taskFolderMembers, primaryCandidates)
    return repos.length > 0 ? repos : null
  } catch {
    return null
  }
}

async function tryDiscoverFromTaskFolderManifest(
  workspacePath: string,
  options: RepoDiscoveryOptions
): Promise<readonly DiscoveredRepo[] | null> {
  const exists = options.existsSync ?? fsExistsSync
  const readFile = options.readFile ?? ((filePath: string) => fsReadFile(filePath, 'utf8'))

  const candidateDirs: string[] = [workspacePath]
  const parentDir = path.dirname(workspacePath)
  if (parentDir !== workspacePath) {
    candidateDirs.push(parentDir)
  }

  for (const dir of candidateDirs) {
    const manifestPath = path.join(dir, '.orca-task-folder.json')
    if (!exists(manifestPath)) {
      continue
    }
    try {
      const raw = await readFile(manifestPath)
      const parsed = JSON.parse(raw) as TaskFolderManifest | null
      if (!parsed || !Array.isArray(parsed.members)) {
        continue
      }
      if (!manifestOwnsWorkspacePath(parsed.members, workspacePath)) {
        continue
      }
      const repos = mapGitMembersToRepos(parsed.members, [workspacePath])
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
  options: RepoDiscoveryOptions
): readonly DiscoveredRepo[] {
  const exists = options.existsSync ?? fsExistsSync
  try {
    if (!exists(path.join(workspacePath, '.git'))) {
      return []
    }
  } catch {
    return []
  }

  const name = path.basename(workspacePath) || 'repo'
  return [
    {
      id: name,
      name,
      path: workspacePath,
      isPrimary: true
    }
  ]
}

export async function discoverWorkspaceRepos(
  scope: ActiveScope,
  options: RepoDiscoveryOptions = {}
): Promise<readonly DiscoveredRepo[]> {
  const fromCli = await tryDiscoverFromOrcaCli(scope, options)
  if (fromCli) {
    return fromCli
  }

  if (!scope.workspacePath) {
    return []
  }

  const fromManifest = await tryDiscoverFromTaskFolderManifest(scope.workspacePath, options)
  if (fromManifest) {
    return fromManifest
  }

  return tryDiscoverSingleGitRepo(scope.workspacePath, options)
}
