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
import type { BranchPrTarget, GitHubRepoSlug } from '../../core/github-cache.ts'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  sanitizeExpandedLruMap,
  updateExpandedLruMap,
  type ExpandedByWorkspaceMap
} from './expanded-state.ts'
import { inspectLocalGitRepo, inspectRepoGitHubSlug } from './git-inspector.ts'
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
export const DEFAULT_WORKSPACE_REPOS_REMOTE_POLL_INTERVAL_MS = 12_000
export const DEFAULT_WORKSPACE_REPOS_TIMEOUT_MS = 6_000
export const DEFAULT_DISCOVERY_CACHE_TTL_MS = 60_000
const MAX_REPO_SLUG_CACHE_ENTRIES = 100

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
  readonly registerBranchTargets?: (
    workspaceId: string,
    targets: readonly BranchPrTarget[]
  ) => void
  readonly onBranchActivity?: (
    workspaceId: string,
    owner: string,
    repo: string,
    headRefName: string
  ) => void
  readonly inspectGitHubSlug?: (
    repoPath: string,
    options?: { readonly signal?: AbortSignal }
  ) => Promise<GitHubRepoSlug | null>
  readonly validateCachedRepo?: (repo: DiscoveredRepo) => boolean
  readonly pollIntervalMs?: number
  readonly remotePollIntervalMs?: number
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

function isBranchEligibleForPr(entry: RepoEntryStatus): boolean {
  return (
    entry.collected &&
    !entry.isDefaultBranch &&
    !entry.isDetached &&
    Boolean(entry.branchFull) &&
    !entry.errorMessage
  )
}

function attachBranchPr(
  repo: DiscoveredRepo,
  entry: RepoEntryStatus,
  lookupBranchPr?: (repoPath: string, branch: string) => BranchPrInfo | null
): RepoEntryStatus {
  if (!lookupBranchPr || !isBranchEligibleForPr(entry)) {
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

function touchSlugCache(
  cache: Map<string, GitHubRepoSlug | null>,
  repoPath: string,
  slug: GitHubRepoSlug | null
): void {
  if (cache.has(repoPath)) {
    cache.delete(repoPath)
  }
  cache.set(repoPath, slug)
  while (cache.size > MAX_REPO_SLUG_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) {
      break
    }
    cache.delete(oldest)
  }
}

function cleanRemoteBranchName(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) {
    return ''
  }
  return trimmed.replace(/^refs\/heads\//, '')
}

function makeRemoteRepoEntry(repo: DiscoveredRepo, fallbackBranch: string | null): RepoEntryStatus {
  const branchFull = cleanRemoteBranchName(repo.branch) || cleanRemoteBranchName(fallbackBranch)
  const shortHead =
    typeof repo.head === 'string' && repo.head.trim().length >= 7
      ? repo.head.trim().slice(0, 7)
      : null
  const isDetached = !branchFull && Boolean(shortHead)
  const branchLabel = branchFull || (shortHead ? `HEAD@${shortHead}` : 'unknown')
  return {
    repoId: repo.id,
    name: repo.name,
    isPrimary: repo.isPrimary,
    collected: true,
    branchLabel,
    branchFull,
    isDetached,
    isDefaultBranch: false,
    baseRef: null,
    ahead: null,
    behind: null,
    additions: null,
    deletions: null,
    changedFiles: null,
    diffBaselineLabel: null,
    workingTree: null,
    hasLocalGit: false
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
  const inspectGitHubSlug =
    options.inspectGitHubSlug ??
    ((repoPath: string, slugOpts?: { readonly signal?: AbortSignal }) =>
      inspectRepoGitHubSlug(repoPath, slugOpts))
  const discoveryCacheTtlMs = options.discoveryCacheTtlMs ?? DEFAULT_DISCOVERY_CACHE_TTL_MS
  const now = options.now ?? Date.now
  const validateCachedRepo =
    options.validateCachedRepo ??
    (options.discoverRepos ? () => true : (repo: DiscoveredRepo) => isDiscoveredRepoStillValid(repo))
  let discoveryCache: DiscoveryCacheEntry | null = null
  const slugCache = new Map<string, GitHubRepoSlug | null>()
  const prevBranchAhead = new Map<string, { readonly branch: string; readonly ahead: number | null }>()

  const resolveRepoSlug = async (
    repoPath: string,
    signal: AbortSignal
  ): Promise<GitHubRepoSlug | null> => {
    if (slugCache.has(repoPath)) {
      const cached = slugCache.get(repoPath) ?? null
      touchSlugCache(slugCache, repoPath, cached)
      return cached
    }
    let resolved: GitHubRepoSlug | null = null
    try {
      resolved = await inspectGitHubSlug(repoPath, { signal })
    } catch {
      return null
    }
    if (!signal.aborted) {
      touchSlugCache(slugCache, repoPath, resolved)
    }
    return resolved
  }

  return {
    id: 'workspace-repos',
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_WORKSPACE_REPOS_POLL_INTERVAL_MS,
    remotePollIntervalMs:
      options.remotePollIntervalMs ?? DEFAULT_WORKSPACE_REPOS_REMOTE_POLL_INTERVAL_MS,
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

      const canInspectLocalGit = scope.hostConfirmedLocal && !scope.isRemote
      if (!canInspectLocalGit && !scope.environmentId) {
        return {
          status: 'ready',
          data: {
            workspaceId: scope.workspaceId ?? 'remote',
            workspaceName: scope.workspaceName,
            chatTitle: null,
            sessionId: null,
            agent: null,
            totalCount: 0,
            primary: null,
            additional: [],
            additionalExpanded: false,
            isRemote: true,
            remoteNote: 'Local repository inspection unavailable for remote workspace'
          }
        }
      }

      if (canInspectLocalGit && !scope.workspacePath) {
        if (scope.workspaceName) {
          return {
            status: 'ready',
            data: {
              workspaceId: scope.workspaceId,
              workspaceName: scope.workspaceName,
              chatTitle: scope.sessionTitle,
              sessionId: scope.sessionId,
              agent: scope.agent,
              totalCount: 0,
              primary: null,
              additional: [],
              additionalExpanded: false
            }
          }
        }
        return {
          status: 'hidden',
          data: null
        }
      }

      const cacheKey = canInspectLocalGit
        ? `${scope.workspaceId}::${scope.workspacePath}`
        : `remote::${scope.environmentId ?? ''}::${scope.worktreeSelector ?? scope.workspaceId}`
      const currentMs = now()
      let repos: readonly DiscoveredRepo[]
      const canUseCache =
        !manual &&
        discoveryCacheTtlMs > 0 &&
        discoveryCache !== null &&
        discoveryCache.key === cacheKey &&
        currentMs - discoveryCache.cachedAt < discoveryCacheTtlMs &&
        (!canInspectLocalGit || discoveryCache.repos.every((repo) => validateCachedRepo(repo)))
      if (canUseCache && discoveryCache !== null) {
        repos = discoveryCache.repos
      } else {
        discoveryCache = null
        slugCache.clear()
        repos = await discoverRepos(scope, { signal })
        if (!signal.aborted && discoveryCacheTtlMs > 0 && (canInspectLocalGit || repos.length > 0)) {
          discoveryCache = {
            key: cacheKey,
            repos,
            cachedAt: now()
          }
        }
      }

      if (repos.length === 0) {
        if (options.registerBranchTargets && !signal.aborted) {
          try {
            options.registerBranchTargets(scope.workspaceId, [])
          } catch {
            // Registration failure must not break local Git status.
          }
        }
        if (!canInspectLocalGit) {
          return {
            status: 'ready',
            data: {
              workspaceId: scope.workspaceId,
              workspaceName: scope.workspaceName,
              chatTitle: null,
              sessionId: null,
              agent: null,
              totalCount: 0,
              primary: null,
              additional: [],
              additionalExpanded: false,
              isRemote: true,
              remoteNote: 'Local repository inspection unavailable for remote workspace'
            }
          }
        }
        if (scope.workspaceName) {
          return {
            status: 'ready',
            data: {
              workspaceId: scope.workspaceId,
              workspaceName: scope.workspaceName,
              chatTitle: scope.sessionTitle,
              sessionId: scope.sessionId,
              agent: scope.agent,
              totalCount: 0,
              primary: null,
              additional: [],
              additionalExpanded: false
            }
          }
        }
        return {
          status: 'hidden',
          data: null
        }
      }

      const primaryRepo = repos.find((repo) => repo.isPrimary) ?? repos[0]!
      const additionalRepos = repos.filter((repo) => repo !== primaryRepo)

      if (!canInspectLocalGit) {
        const additionalExpanded = options.isAdditionalExpanded?.(scope.workspaceId) ?? false
        const primaryEntry = makeRemoteRepoEntry(primaryRepo, scope.branch)
        const additionalEntries = additionalRepos.map((repo) => makeRemoteRepoEntry(repo, null))
        return {
          status: 'ready',
          data: {
            workspaceId: scope.workspaceId,
            workspaceName: scope.workspaceName,
            chatTitle: scope.sessionTitle,
            sessionId: scope.sessionId,
            agent: scope.agent,
            totalCount: repos.length,
            primary: primaryEntry,
            additional: additionalEntries,
            additionalExpanded
          }
        }
      }

      let primaryEntry: RepoEntryStatus
      try {
        primaryEntry = await inspectRepo(primaryRepo, { signal })
      } catch (err) {
        primaryEntry = makeFailedEntry(primaryRepo, err)
      }

      // Re-read collapse state right before starting additional repo Git commands so
      // collapsing mid-collection never launches unnecessary subprocesses.
      const additionalExpanded = options.isAdditionalExpanded?.(scope.workspaceId) ?? false

      let additionalEntries: RepoEntryStatus[]
      if (additionalRepos.length === 0) {
        additionalEntries = []
      } else if (!additionalExpanded) {
        additionalEntries = additionalRepos.map((repo) => makeUncollectedStub(repo))
      } else {
        additionalEntries = await Promise.all(
          additionalRepos.map(async (repo) => {
            try {
              return await inspectRepo(repo, { signal })
            } catch (err) {
              return makeFailedEntry(repo, err)
            }
          })
        )
      }

      if (options.registerBranchTargets && !signal.aborted) {
        const eligiblePairs: Array<{ readonly repo: DiscoveredRepo; readonly entry: RepoEntryStatus }> = []
        if (isBranchEligibleForPr(primaryEntry)) {
          eligiblePairs.push({ repo: primaryRepo, entry: primaryEntry })
        }
        for (let i = 0; i < additionalRepos.length; i += 1) {
          const repo = additionalRepos[i]!
          const entry = additionalEntries[i]!
          if (isBranchEligibleForPr(entry)) {
            eligiblePairs.push({ repo, entry })
          }
        }

        const targets: BranchPrTarget[] = []
        if (eligiblePairs.length > 0) {
          const resolvedSlugs = await Promise.all(
            eligiblePairs.map((pair) => resolveRepoSlug(pair.repo.path, signal))
          )
          for (let i = 0; i < eligiblePairs.length; i += 1) {
            const slug = resolvedSlugs[i]
            if (!slug) {
              continue
            }
            const pair = eligiblePairs[i]!
            targets.push({
              repoPath: pair.repo.path,
              owner: slug.owner,
              repo: slug.repo,
              headRefName: pair.entry.branchFull
            })
            if (options.onBranchActivity && !signal.aborted) {
              const trackKey = `${scope.workspaceId}::${pair.repo.path}`
              const prev = prevBranchAhead.get(trackKey)
              const nextAhead = pair.entry.ahead
              prevBranchAhead.set(trackKey, { branch: pair.entry.branchFull, ahead: nextAhead })
              if (
                prev &&
                prev.branch === pair.entry.branchFull &&
                prev.ahead !== null &&
                nextAhead !== null &&
                prev.ahead !== nextAhead
              ) {
                try {
                  options.onBranchActivity(
                    scope.workspaceId,
                    slug.owner,
                    slug.repo,
                    pair.entry.branchFull
                  )
                } catch {
                  // Activity hint failure must not break local Git status.
                }
              }
            }
          }
        }

        if (!signal.aborted) {
          try {
            options.registerBranchTargets(scope.workspaceId, targets)
          } catch {
            // Registration failure must not break local Git status.
          }
        }
      }

      primaryEntry = attachBranchPr(primaryRepo, primaryEntry, options.lookupBranchPr)
      additionalEntries = additionalEntries.map((entry, idx) =>
        attachBranchPr(additionalRepos[idx]!, entry, options.lookupBranchPr)
      )

      return {
        status: 'ready',
        data: {
          workspaceId: scope.workspaceId,
          workspaceName: scope.workspaceName,
          chatTitle: scope.sessionTitle,
          sessionId: scope.sessionId,
          agent: scope.agent,
          totalCount: repos.length,
          primary: primaryEntry,
          additional: additionalEntries,
          additionalExpanded
        }
      }
    },

    dispose(): void {
      discoveryCache = null
      slugCache.clear()
      prevBranchAhead.clear()
    }
  }
}
