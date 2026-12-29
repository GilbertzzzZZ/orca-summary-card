/**
 * Collector for Block 3 (Issues & PRs).
 * Combines Orca native workspace references with cached GitHub GraphQL metadata
 * and persisted Issue read-state baselines.
 *
 * Guarantees:
 * - Hides when no workspace is active or when 0 issues and 0 PRs are linked.
 * - Degrades immediately for remote/unconfirmed workspaces (0 ms, no CLI call).
 * - Preserves all native Orca references (and clickable links) when GitHub is offline.
 * - Enforces deterministic priority sorting for Issues and PRs.
 */

import type {
  ActiveScope,
  BlockCollectContext,
  BlockCollectResult,
  BlockCollector
} from '../../core/block-contract.ts'
import {
  makeGitHubItemKey,
  type GitHubBatchReadRequest,
  type GitHubBatchReadResult,
  type GitHubItemMetadata
} from '../../core/github-cache.ts'
import { computeUnreadComments, makeIssueReadKey } from './read-state.ts'
import { readWorkspaceReferences } from './reference-reader.ts'
import {
  isOpenIssue,
  isOpenPr,
  type IssueItemViewModel,
  type IssuesAndPrsBlockData,
  type NormalizedReference,
  type PrItemViewModel
} from './types.ts'

export const DEFAULT_ISSUES_AND_PRS_POLL_INTERVAL_MS = 30_000
export const DEFAULT_ISSUES_AND_PRS_TIMEOUT_MS = 8_000

export interface GitHubBatchCacheLike {
  readBatch(request: GitHubBatchReadRequest): Promise<GitHubBatchReadResult>
}

export interface IssuesAndPrsCollectorOptions {
  readonly githubCache?: GitHubBatchCacheLike
  readonly readReferences?: (
    scope: ActiveScope,
    options?: { readonly signal?: AbortSignal }
  ) => Promise<readonly NormalizedReference[]>
  readonly getBranchPrReferences?: (workspaceId: string) => readonly NormalizedReference[]
  readonly getReadCount?: (readKey: string) => number | undefined
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
}

function parseTimestamp(raw: string | null): number {
  if (!raw) {
    return Number.NEGATIVE_INFINITY
  }
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}

function compareTimestampsDesc(a: string | null, b: string | null): number {
  const aMs = parseTimestamp(a)
  const bMs = parseTimestamp(b)
  if (aMs === bMs) {
    return 0
  }
  return bMs > aMs ? 1 : -1
}

function compareItemsByRecency(
  a: {
    readonly createdAt: string | null
    readonly updatedAt: string | null
    readonly number: number | null
    readonly id: string
  },
  b: {
    readonly createdAt: string | null
    readonly updatedAt: string | null
    readonly number: number | null
    readonly id: string
  }
): number {
  const createdDiff = compareTimestampsDesc(a.createdAt, b.createdAt)
  if (createdDiff !== 0) {
    return createdDiff
  }
  const updatedDiff = compareTimestampsDesc(a.updatedAt, b.updatedAt)
  if (updatedDiff !== 0) {
    return updatedDiff
  }
  const numDiff = (b.number ?? -1) - (a.number ?? -1)
  if (numDiff !== 0) {
    return numDiff
  }
  return a.id.localeCompare(b.id)
}

function compareIssues(a: IssueItemViewModel, b: IssueItemViewModel): number {
  const aOpen = isOpenIssue(a)
  const bOpen = isOpenIssue(b)
  if (aOpen !== bOpen) {
    return aOpen ? -1 : 1
  }
  return compareItemsByRecency(a, b)
}

function comparePrs(a: PrItemViewModel, b: PrItemViewModel): number {
  const aOpen = isOpenPr(a)
  const bOpen = isOpenPr(b)
  if (aOpen !== bOpen) {
    return aOpen ? -1 : 1
  }
  return compareItemsByRecency(a, b)
}

function toIssueViewModel(
  ref: NormalizedReference,
  meta: GitHubItemMetadata | undefined,
  getReadCount?: (readKey: string) => number | undefined
): IssueItemViewModel {
  const readKey = ref.githubRef
    ? makeIssueReadKey(ref.githubRef.owner, ref.githubRef.repo, ref.githubRef.number)
    : null

  if (meta && meta.kind === 'issue') {
    let lastReadCount: number | undefined
    if (readKey && getReadCount) {
      try {
        lastReadCount = getReadCount(readKey)
      } catch {
        lastReadCount = undefined
      }
    }
    return {
      id: ref.id,
      readKey,
      number: ref.number ?? meta.number,
      label: ref.label,
      provider: ref.provider,
      title: meta.title,
      state: meta.state,
      url: ref.url ? (meta.url || ref.url) : null,
      assignees: meta.assignees,
      commentCount: meta.commentCount,
      unreadCount: readKey ? computeUnreadComments(meta.commentCount, lastReadCount) : 0,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      inCurrentThread: ref.inCurrentThread,
      githubEnriched: true
    }
  }

  return {
    id: ref.id,
    readKey,
    number: ref.number,
    label: ref.label,
    provider: ref.provider,
    title: ref.title,
    state: null,
    url: ref.url,
    assignees: [],
    commentCount: null,
    unreadCount: 0,
    createdAt: null,
    updatedAt: null,
    inCurrentThread: ref.inCurrentThread,
    githubEnriched: false
  }
}

function toPrViewModel(
  ref: NormalizedReference,
  meta: GitHubItemMetadata | undefined
): PrItemViewModel {
  if (meta && meta.kind === 'pr') {
    return {
      id: ref.id,
      number: ref.number ?? meta.number,
      label: ref.label,
      provider: ref.provider,
      title: meta.title,
      state: meta.state,
      ciStatus: meta.ciStatus,
      commentCount: meta.commentCount,
      url: ref.url ? (meta.url || ref.url) : null,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      inCurrentThread: ref.inCurrentThread,
      githubEnriched: true
    }
  }

  return {
    id: ref.id,
    number: ref.number,
    label: ref.label,
    provider: ref.provider,
    title: ref.title,
    state: null,
    ciStatus: null,
    commentCount: null,
    url: ref.url,
    createdAt: null,
    updatedAt: null,
    inCurrentThread: ref.inCurrentThread,
    githubEnriched: false
  }
}

export function createIssuesAndPrsCollector(
  options: IssuesAndPrsCollectorOptions = {}
): BlockCollector<IssuesAndPrsBlockData> {
  const readRefs =
    options.readReferences ??
    ((scope: ActiveScope, readOpts?: { readonly signal?: AbortSignal }) =>
      readWorkspaceReferences(scope, readOpts))

  return {
    id: 'issues-and-prs',
    keepAliveWhenPanelClosed: false,
    refreshOnScopeChange: true,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_ISSUES_AND_PRS_POLL_INTERVAL_MS,
    timeoutMs: options.timeoutMs ?? DEFAULT_ISSUES_AND_PRS_TIMEOUT_MS,

    async collect(
      ctx: BlockCollectContext
    ): Promise<BlockCollectResult<IssuesAndPrsBlockData>> {
      const { scope, signal, manual } = ctx

      if (!scope.workspaceId) {
        return {
          status: 'hidden',
          data: null
        }
      }

      const isRemoteHost = scope.isRemote || !scope.hostConfirmedLocal
      if (isRemoteHost && !scope.environmentId) {
        return {
          status: 'hidden',
          data: null
        }
      }

      let nativeReferences: readonly NormalizedReference[]
      try {
        nativeReferences = await readRefs(scope, { signal })
      } catch (err) {
        if (isRemoteHost) {
          return {
            status: 'hidden',
            data: null
          }
        }
        throw err
      }
      const branchPrReferences = options.getBranchPrReferences
        ? options.getBranchPrReferences(scope.workspaceId)
        : []
      const seenPrKeys = new Set<string>()
      for (const ref of nativeReferences) {
        if (ref.kind === 'pr' && ref.githubRef) {
          seenPrKeys.add(
            makeGitHubItemKey(
              ref.githubRef.owner,
              ref.githubRef.repo,
              'pr',
              ref.githubRef.number
            )
          )
        }
      }
      const references: NormalizedReference[] = [...nativeReferences]
      for (const branchRef of branchPrReferences) {
        if (branchRef.kind !== 'pr' || !branchRef.githubRef) {
          continue
        }
        const key = makeGitHubItemKey(
          branchRef.githubRef.owner,
          branchRef.githubRef.repo,
          'pr',
          branchRef.githubRef.number
        )
        if (!seenPrKeys.has(key)) {
          seenPrKeys.add(key)
          references.push(branchRef)
        }
      }
      const issueRefs = references.filter((ref) => ref.kind === 'issue')
      const prRefs = references.filter((ref) => ref.kind === 'pr')

      if (issueRefs.length === 0 && prRefs.length === 0) {
        return {
          status: 'hidden',
          data: null
        }
      }

      const githubRefs = references
        .map((ref) => ref.githubRef)
        .filter((ref): ref is NonNullable<typeof ref> => ref !== null)

      let batch: GitHubBatchReadResult | null = null
      if (options.githubCache && githubRefs.length > 0) {
        batch = await options.githubCache.readBatch({
          scopeKey: scope.scopeKey,
          workspaceId: scope.workspaceId,
          refs: githubRefs,
          manual,
          signal
        })
      }

      const issues = issueRefs
        .map((ref) => {
          const meta =
            batch && ref.githubRef
              ? batch.items.get(
                  makeGitHubItemKey(
                    ref.githubRef.owner,
                    ref.githubRef.repo,
                    ref.githubRef.kind,
                    ref.githubRef.number
                  )
                )
              : undefined
          return toIssueViewModel(ref, meta, options.getReadCount)
        })
        .sort(compareIssues)

      const prs = prRefs
        .map((ref) => {
          const meta =
            batch && ref.githubRef
              ? batch.items.get(
                  makeGitHubItemKey(
                    ref.githubRef.owner,
                    ref.githubRef.repo,
                    ref.githubRef.kind,
                    ref.githubRef.number
                  )
                )
              : undefined
          return toPrViewModel(ref, meta)
        })
        .sort(comparePrs)

      const offline = batch?.offline === true
      const offlineReason = offline ? (batch?.offlineReason ?? 'GitHub offline') : null
      const refreshing = batch?.refreshing ?? false

      const data: IssuesAndPrsBlockData = {
        issues,
        prs,
        offline,
        offlineReason,
        refreshing
      }

      if (offline) {
        return {
          status: 'degraded',
          data,
          degradedReason: offlineReason ?? 'GitHub offline'
        }
      }

      return {
        status: 'ready',
        data
      }
    }
  }
}
