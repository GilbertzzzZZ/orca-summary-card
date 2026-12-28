/**
 * Collector for Block 2 (Workspace Repos).
 * - Hides when no workspace or no Git repository exists.
 * - Degrades honestly for remote workspaces without executing any Git command.
 * - Caches repository discovery per workspace (60 s TTL, bypassed on manual refresh)
 *   so steady-state 8 s polls stay well under the 40 ms latency budget.
 * - Always inspects the primary repo; lazy-skips additional repos when collapsed
 *   (re-checking collapse state right before starting additional repo Git commands).
 */

import type {
  ActiveScope,
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  sanitizeExpandedLruMap,
  updateExpandedLruMap,
  type ExpandedByWorkspaceMap
} from './expanded-state.ts'
import { inspectLocalGitRepo } from './git-inspector.ts'
import { discoverWorkspaceRepos, isDiscoveredRepoStillValid } from './repo-discovery.ts'
import type {
  BranchPrInfo,
  DiscoveredRepo,
  RepoEntryStatus,
  WorkspaceReposBlockData
} from './types.ts'

export {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  sanitizeExpandedLruMap,
  updateExpandedLruMap,
  type ExpandedByWorkspaceMap
}

export const DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS = 8_000
export const DEFAULT_WORKSPACE_REPOS_TIMEOUT_MS = 6_000
export const DEFAULT_DISCOVERY_CACHE_TTL_MS = 60_000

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
  readonly lookupBranchPr?: (repoPath: string, branch: string) => BranchPrInfo | null
  readonly validateCachedRepo?: (repo: DiscoveredRepo) => boolean
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly discoveryCacheTtlMs?: number
  readonly now?: () => number
}

interface DiscoveryCacheEntry {
  readonly key: string
  readonly repos: readonly DiscoveredRepo[]
  readonly cachedAt: number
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
  const discoveryCacheTtlMs = options.discoveryCacheTtlMs ?? DEFAULT_DISCOVERY_CACHE_TTL_MS
  const now = options.now ?? Date.now
  const validateCachedRepo =
    options.validateCachedRepo ??
    (options.discoverRepos ? () => true : (repo: DiscoveredRepo) => isDiscoveredRepoStillValid(repo))
  let discoveryCache: DiscoveryCacheEntry | null = null

  return {
    id: 'workspace-repos',
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS,
    keepAliveWhenPanelClosed: false,
    refreshOnScopeChange: true,
    timeoutMs: options.timeoutMs ?? DEFAULT_WORKSPACE_REPOS_TIMEOUT_MS,

    async collect(
      ctx: BlockCollectContext
    ): Promise<BlockCollectResult<WorkspaceReposBlockData>> {
      const { scope, signal, manual } = ctx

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

      const cacheKey = `${scope.workspaceId}::${scope.workspacePath}`
      const currentMs = now()
      let repos: readonly DiscoveredRepo[]
      const canUseCache =
        !manual &&
        discoveryCacheTtlMs > 0 &&
        discoveryCache !== null &&
        discoveryCache.key === cacheKey &&
        currentMs - discoveryCache.cachedAt < discoveryCacheTtlMs &&
        discoveryCache.repos.every((repo) => validateCachedRepo(repo))
      if (canUseCache && discoveryCache !== null) {
        repos = discoveryCache.repos
      } else {
        discoveryCache = null
        repos = await discoverRepos(scope, { signal })
        if (!signal.aborted && discoveryCacheTtlMs > 0) {
          discoveryCache = {
            key: cacheKey,
            repos,
            cachedAt: now()
          }
        }
      }

      if (repos.length === 0) {
        return {
          status: 'hidden',
          data: null
        }
      }

      const primaryRepo = repos.find((repo) => repo.isPrimary) ?? repos[0]!
      const additionalRepos = repos.filter((repo) => repo !== primaryRepo)

      let primaryEntry: RepoEntryStatus
      try {
        primaryEntry = await inspectRepo(primaryRepo, { signal })
      } catch (err) {
        primaryEntry = makeFailedEntry(primaryRepo, err)
      }
      primaryEntry = attachBranchPr(primaryRepo, primaryEntry, options.lookupBranchPr)

      // Re-read collapse state right before starting additional repo Git commands so
      // collapsing mid-collection never launches unnecessary subprocesses.
      const additionalExpanded = options.isAdditionalExpanded?.(scope.workspaceId) ?? false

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
    },

    dispose(): void {
      discoveryCache = null
    }
  }
}
