/**
 * Collector for Block 2 (Workspace Repos).
 * - Hides when no workspace or no Git repository exists.
 * - Degrades honestly for remote workspaces without executing any Git command.
 * - Always inspects the primary repo; lazy-skips additional repos when collapsed.
 */

import type {
  ActiveScope,
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import { inspectLocalGitRepo } from './git-inspector.ts'
import { discoverWorkspaceRepos } from './repo-discovery.ts'
import type {
  BranchPrInfo,
  DiscoveredRepo,
  RepoEntryStatus,
  WorkspaceReposBlockData
} from './types.ts'

export const ADDITIONAL_EXPANDED_STORAGE_KEY = 'workspaceRepos.expandedByWorkspace'
export const MAX_EXPANDED_LRU_ENTRIES = 50
export const DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS = 8_000
export const DEFAULT_WORKSPACE_REPOS_TIMEOUT_MS = 6_000

export type ExpandedByWorkspaceMap = Record<string, boolean>

export function sanitizeExpandedLruMap(raw: unknown): ExpandedByWorkspaceMap {
  const result: ExpandedByWorkspaceMap = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return result
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length > 0 && typeof value === 'boolean') {
      result[key] = value
    }
  }
  return result
}

export function updateExpandedLruMap(
  current: unknown,
  workspaceId: string,
  expanded: boolean,
  maxEntries: number = MAX_EXPANDED_LRU_ENTRIES
): ExpandedByWorkspaceMap {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_EXPANDED_LRU_ENTRIES
  const map = sanitizeExpandedLruMap(current)
  const entries = Object.entries(map).filter(([key]) => key !== workspaceId)
  entries.push([workspaceId, expanded])

  const trimmed = entries.length > cap ? entries.slice(entries.length - cap) : entries
  const next: ExpandedByWorkspaceMap = {}
  for (const [key, value] of trimmed) {
    next[key] = value
  }
  return next
}

export interface WorkspaceReposCollectorOptions {
  readonly discoverRepos?: (
    scope: ActiveScope,
    options?: { readonly signal?: AbortSignal }
  ) => Promise<readonly DiscoveredRepo[]>
  readonly inspectRepo?: (
    repo: DiscoveredRepo,
    options?: { readonly signal?: AbortSignal }
  ) => Promise<RepoEntryStatus>
  readonly isAdditionalExpanded?: (workspaceId: string) => boolean
  readonly setAdditionalExpanded?: (workspaceId: string, expanded: boolean) => void
  readonly lookupBranchPr?: (repoPath: string, branch: string) => BranchPrInfo | null
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
}

function makeUncollectedStub(repo: DiscoveredRepo): RepoEntryStatus {
  return {
    repoId: repo.id,
    name: repo.name,
    isPrimary: repo.isPrimary,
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
}

function makeFailedEntry(repo: DiscoveredRepo, err: unknown): RepoEntryStatus {
  const raw = err instanceof Error ? err.message : String(err)
  const message = raw.trim().split(/\r?\n/)[0]?.trim() || 'git error'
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
    errorMessage: message.length > 96 ? `${message.slice(0, 93)}...` : message
  }
}

function attachBranchPr(
  repo: DiscoveredRepo,
  entry: RepoEntryStatus,
  lookupBranchPr?: (repoPath: string, branch: string) => BranchPrInfo | null
): RepoEntryStatus {
  if (
    !lookupBranchPr ||
    !entry.collected ||
    entry.isDefaultBranch ||
    entry.isDetached ||
    !entry.branchFull ||
    entry.errorMessage
  ) {
    return entry
  }

  try {
    const pr = lookupBranchPr(repo.path, entry.branchFull)
    if (!pr) {
      return entry
    }
    return {
      ...entry,
      branchPr: pr
    }
  } catch {
    return entry
  }
}

export function createWorkspaceReposCollector(
  options: WorkspaceReposCollectorOptions = {}
): BlockCollector<WorkspaceReposBlockData> {
  const discoverRepos =
    options.discoverRepos ??
    ((scope: ActiveScope, discoveryOpts?: { readonly signal?: AbortSignal }) =>
      discoverWorkspaceRepos(scope, discoveryOpts))
  const inspectRepo =
    options.inspectRepo ??
    ((repo: DiscoveredRepo, inspectOpts?: { readonly signal?: AbortSignal }) =>
      inspectLocalGitRepo(repo, inspectOpts))

  return {
    id: 'workspace-repos',
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS,
    keepAliveWhenPanelClosed: false,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? DEFAULT_WORKSPACE_REPOS_TIMEOUT_MS,

    async collect(
      ctx: BlockCollectContext
    ): Promise<BlockCollectResult<WorkspaceReposBlockData>> {
      const { scope, signal } = ctx

      if (!scope.workspaceId) {
        return {
          status: 'hidden',
          data: null
        }
      }

      if (scope.isRemote || !scope.hostConfirmedLocal || !scope.workspacePath) {
        return {
          status: 'degraded',
          data: null,
          degradedReason: 'Local repository inspection unavailable for remote workspace'
        }
      }

      const repos = await discoverRepos(scope, { signal })
      if (repos.length === 0) {
        return {
          status: 'hidden',
          data: null
        }
      }

      const primaryRepo = repos.find((repo) => repo.isPrimary) ?? repos[0]!
      const additionalRepos = repos.filter((repo) => repo !== primaryRepo)
      const additionalExpanded = options.isAdditionalExpanded?.(scope.workspaceId) ?? false

      let primaryEntry: RepoEntryStatus
      try {
        primaryEntry = await inspectRepo(primaryRepo, { signal })
      } catch (err) {
        primaryEntry = makeFailedEntry(primaryRepo, err)
      }
      primaryEntry = attachBranchPr(primaryRepo, primaryEntry, options.lookupBranchPr)

      let additionalEntries: readonly RepoEntryStatus[]
      if (additionalRepos.length === 0) {
        additionalEntries = []
      } else if (!additionalExpanded) {
        additionalEntries = additionalRepos.map((repo) => makeUncollectedStub(repo))
      } else {
        additionalEntries = await Promise.all(
          additionalRepos.map(async (repo) => {
            let entry: RepoEntryStatus
            try {
              entry = await inspectRepo(repo, { signal })
            } catch (err) {
              entry = makeFailedEntry(repo, err)
            }
            return attachBranchPr(repo, entry, options.lookupBranchPr)
          })
        )
      }

      return {
        status: 'ready',
        data: {
          workspaceId: scope.workspaceId,
          totalCount: repos.length,
          primary: primaryEntry,
          additional: additionalEntries,
          additionalExpanded
        }
      }
    }
  }
}
