/**
 * Shared asynchronous GitHub metadata cache (`gh api graphql`) for Block 3 (Issues & PRs)
 * and Block 2 (Workspace Repos branch PR badges).
 *
 * Key guarantees:
 * - Batches all GitHub issues, PRs, and co-located expanded non-default branch lookups
 *   for a scope into a single `gh api graphql` subprocess call through `core/orca-cli.ts`.
 * - Strictly enforces the zero-extra-request constraint: when a scope has no GitHub
 *   references, no `gh` call is ever launched for branch PRs alone.
 * - Uses GraphQL variables (`-f`) for owner, repo, and headRefName (zero query interpolation).
 * - Stale-while-revalidate (120 s default TTL), per-scope single-flight dedup,
 *   exponential backoff on offline/auth/rate-limit errors, and partial-error tolerance.
 */

import {
  CliError,
  runCommand as defaultRunCommand,
  type RunCommandOptions,
  type RunCommandResult
} from './orca-cli.ts'

export const DEFAULT_GITHUB_CACHE_TTL_MS = 120_000
export const DEFAULT_GITHUB_TIMEOUT_MS = 6_000
export const DEFAULT_GITHUB_BACKOFF_BASE_MS = 60_000
export const DEFAULT_GITHUB_BACKOFF_MAX_MS = 300_000
export const MAX_BATCH_REFS = 30
export const MAX_BATCH_BRANCHES = 10
export const MAX_CACHED_ITEMS = 300
export const MAX_CACHED_BRANCHES = 100
export const MAX_CACHED_SCOPES = 50
export const BRANCH_PR_STORAGE_KEY = 'github.branchPrCache.v1'
export const BRANCH_PR_STORAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const BRANCH_PR_STORAGE_MAX_ENTRIES = 40

export interface PersistedBranchPrEntry {
  readonly owner: string
  readonly repo: string
  readonly pr: CachedBranchPr
  readonly title: string | null
}

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}$/

export type GitHubRefKind = 'issue' | 'pr'
export type GitHubCiStatus = 'OK' | 'FAIL' | 'PEND'

export interface GitHubRepoSlug {
  readonly owner: string
  readonly repo: string
}

export interface GitHubRefKey {
  readonly owner: string
  readonly repo: string
  readonly kind: GitHubRefKind
  readonly number: number
}

export interface GitHubIssueMetadata {
  readonly kind: 'issue'
  readonly owner: string
  readonly repo: string
  readonly number: number
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED'
  readonly url: string
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly commentCount: number
  readonly assignees: readonly string[]
  readonly fetchedAt: number
}

export interface GitHubPrMetadata {
  readonly kind: 'pr'
  readonly owner: string
  readonly repo: string
  readonly number: number
  readonly title: string
  readonly state: 'OPEN' | 'DRAFT' | 'MERGED' | 'CLOSED'
  readonly url: string
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly headRefName: string | null
  readonly ciStatus: GitHubCiStatus | null
  readonly commentCount: number | null
  readonly fetchedAt: number
}

export type GitHubItemMetadata = GitHubIssueMetadata | GitHubPrMetadata

export interface BranchPrTarget {
  readonly repoPath: string
  readonly owner: string
  readonly repo: string
  readonly headRefName: string
}

export interface CachedBranchPr {
  readonly number: number
  readonly url: string
  readonly state: 'OPEN' | 'DRAFT' | 'MERGED' | 'CLOSED'
  readonly headRefName: string
  readonly ciStatus?: GitHubCiStatus | null
  readonly fetchedAt: number
}

export interface GitHubBatchReadRequest {
  readonly scopeKey: string
  readonly workspaceId: string | null
  readonly refs: readonly GitHubRefKey[]
  readonly manual?: boolean
  readonly signal?: AbortSignal
}

export interface GitHubBatchReadResult {
  readonly items: ReadonlyMap<string, GitHubItemMetadata>
  readonly offline: boolean
  readonly offlineReason: string | null
  readonly refreshing: boolean
  readonly lastFetchedAt: number | null
}

export interface GitHubCacheOptions {
  readonly runCommand?: (
    command: string,
    args?: readonly string[],
    options?: RunCommandOptions
  ) => Promise<RunCommandResult>
  readonly ttlMs?: number
  readonly timeoutMs?: number
  readonly backoffBaseMs?: number
  readonly backoffMaxMs?: number
  readonly now?: () => number
  readonly onCacheUpdated?: (scopeKey: string) => void
  readonly onBranchPrsChanged?: (entries: readonly PersistedBranchPrEntry[]) => void
}

interface ScopeSyncState {
  readonly lastFetchedAt: number | null
  readonly refSignature: string
  readonly repoKeys: ReadonlySet<string>
  readonly offline: boolean
  readonly offlineReason: string | null
  readonly consecutiveErrors: number
  readonly nextRetryAt: number
}

interface BuiltGraphQlQuery {
  readonly query: string
  readonly args: readonly string[]
  readonly repoAliases: ReadonlyArray<{
    readonly alias: string
    readonly owner: string
    readonly repo: string
    readonly issues: ReadonlyArray<{ readonly alias: string; readonly number: number }>
    readonly prs: ReadonlyArray<{ readonly alias: string; readonly number: number }>
    readonly branches: ReadonlyArray<{ readonly alias: string; readonly headRefName: string }>
  }>
}

export function isValidGitHubSlug(owner: string, repo: string): boolean {
  return GITHUB_SLUG_RE.test(owner) && GITHUB_SLUG_RE.test(repo)
}

export function makeGitHubItemKey(
  owner: string,
  repo: string,
  kind: GitHubRefKind,
  number: number
): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${kind}:${number}`
}

export function makeBranchPrCacheKey(owner: string, repo: string, branch: string): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}::${branch}`
}

/**
 * Parses a GitHub repository URL or Git remote URL (HTTPS or SSH) into `{ owner, repo }`.
 */
export function parseGitHubRepoUrl(rawUrl: string): GitHubRepoSlug | null {
  if (typeof rawUrl !== 'string') {
    return null
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }

  // SSH form: git@github.com:owner/repo(.git)
  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i.exec(trimmed)
  if (sshMatch) {
    const owner = sshMatch[1] ?? ''
    const repo = sshMatch[2] ?? ''
    return isValidGitHubSlug(owner, repo) ? { owner, repo } : null
  }

  // ssh://git@github.com/owner/repo(.git) or https://github.com/owner/repo(.git)
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (host !== 'github.com' && host !== 'www.github.com') {
      return null
    }
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0)
    if (segments.length < 2) {
      return null
    }
    const owner = segments[0] ?? ''
    const repo = (segments[1] ?? '').replace(/\.git$/i, '')
    return isValidGitHubSlug(owner, repo) ? { owner, repo } : null
  } catch {
    return null
  }
}

/**
 * Parses a GitHub Issue or PR URL into `{ owner, repo, kind, number }`.
 */
export function parseGitHubReferenceUrl(rawUrl: string): GitHubRefKey | null {
  if (typeof rawUrl !== 'string') {
    return null
  }
  try {
    const parsed = new URL(rawUrl.trim())
    const host = parsed.hostname.toLowerCase()
    if (host !== 'github.com' && host !== 'www.github.com') {
      return null
    }
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0)
    if (segments.length < 4) {
      return null
    }
    const owner = segments[0] ?? ''
    const repo = segments[1] ?? ''
    const section = segments[2]?.toLowerCase()
    const numRaw = segments[3] ?? ''
    if (!isValidGitHubSlug(owner, repo)) {
      return null
    }
    if (section !== 'issues' && section !== 'pull') {
      return null
    }
    if (!/^\d+$/.test(numRaw)) {
      return null
    }
    const num = Number.parseInt(numRaw, 10)
    if (!Number.isSafeInteger(num) || num <= 0) {
      return null
    }
    return {
      owner,
      repo,
      kind: section === 'issues' ? 'issue' : 'pr',
      number: num
    }
  } catch {
    return null
  }
}

function normalizeCiStatus(raw: unknown): GitHubCiStatus | null {
  if (typeof raw !== 'string') {
    return null
  }
  const upper = raw.toUpperCase()
  if (upper === 'SUCCESS') {
    return 'OK'
  }
  if (upper === 'FAILURE' || upper === 'ERROR') {
    return 'FAIL'
  }
  if (upper === 'PENDING' || upper === 'EXPECTED') {
    return 'PEND'
  }
  return null
}

function normalizePrState(rawState: unknown, isDraft: unknown): 'OPEN' | 'DRAFT' | 'MERGED' | 'CLOSED' {
  const upper = typeof rawState === 'string' ? rawState.toUpperCase() : ''
  if (upper === 'MERGED') {
    return 'MERGED'
  }
  if (upper === 'CLOSED') {
    return 'CLOSED'
  }
  if (isDraft === true) {
    return 'DRAFT'
  }
  return 'OPEN'
}

function normalizeIssueState(rawState: unknown): 'OPEN' | 'CLOSED' {
  return typeof rawState === 'string' && rawState.toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN'
}

function formatOfflineReason(err: unknown): string {
  if (err instanceof CliError) {
    if (err.code === 'enoent') {
      return 'gh CLI not found'
    }
    if (err.code === 'timeout') {
      return 'GitHub request timed out'
    }
    const stderrLower = err.stderr.toLowerCase()
    if (stderrLower.includes('rate limit') || stderrLower.includes('429') || stderrLower.includes('abuse')) {
      return 'GitHub rate limited'
    }
    if (
      stderrLower.includes('auth login') ||
      stderrLower.includes('not logged') ||
      stderrLower.includes('401') ||
      stderrLower.includes('bad credentials')
    ) {
      return 'GitHub authentication required'
    }
    return 'GitHub offline'
  }
  return 'GitHub offline'
}

const HTTP_AUTH_OR_RATE_LIMIT_RE =
  /(?:\bhttp\s+(?:status\s+)?(?:401|429)\b|\b(?:status|error|code)[:\s]+(?:401|429)\b|\b(?:401\s+unauthorized|429\s+too\s+many\s+requests)\b)/i

function isAuthOrRateLimitText(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('rate limit') ||
    lower.includes('secondary rate') ||
    lower.includes('abuse detection') ||
    lower.includes('auth login') ||
    lower.includes('not logged') ||
    lower.includes('bad credentials') ||
    HTTP_AUTH_OR_RATE_LIMIT_RE.test(text)
  )
}

function tryExtractPartialGraphQlPayload(
  err: unknown
): {
  data: Record<string, Record<string, unknown> | null>
  errors?: ReadonlyArray<{ message?: unknown }>
} | null {
  if (!(err instanceof CliError) || err.code !== 'exec_failed' || !err.stdout) {
    return null
  }
  try {
    const parsed = JSON.parse(err.stdout) as {
      data?: Record<string, Record<string, unknown> | null> | null
      errors?: ReadonlyArray<{ message?: unknown; type?: unknown }>
    } | null
    if (!parsed || !parsed.data || typeof parsed.data !== 'object') {
      return null
    }
    const blockingTypes = new Set([
      'RATE_LIMITED',
      'FORBIDDEN',
      'INSUFFICIENT_SCOPES',
      'UNAUTHORIZED'
    ])
    let hasStructuredErrors = false
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      hasStructuredErrors = true
      for (const gqlErr of parsed.errors) {
        const type = typeof gqlErr?.type === 'string' ? gqlErr.type.toUpperCase() : ''
        if (type === 'NOT_FOUND') {
          continue
        }
        if (blockingTypes.has(type)) {
          return null
        }
        const msg = typeof gqlErr?.message === 'string' ? gqlErr.message : ''
        if (isAuthOrRateLimitText(msg)) {
          return null
        }
      }
    }
    if (!hasStructuredErrors && isAuthOrRateLimitText(err.stderr)) {
      return null
    }
    return {
      data: parsed.data,
      ...(parsed.errors ? { errors: parsed.errors } : {})
    }
  } catch {
    return null
  }
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, cap: number): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > cap) {
    const oldest = map.keys().next().value
    if (oldest === undefined) {
      break
    }
    map.delete(oldest)
  }
}

/**
 * Builds a single parameterized GraphQL query grouping refs and co-located branch targets
 * by `owner/repo`. All strings (`owner`, `repo`, `headRefName`) are passed via `-f` variables.
 */
export function buildBatchGraphQlQuery(
  refs: readonly GitHubRefKey[],
  branchTargets: readonly BranchPrTarget[] = []
): BuiltGraphQlQuery | null {
  interface RepoBucket {
    owner: string
    repo: string
    issues: Set<number>
    prs: Set<number>
    branches: Set<string>
  }

  const buckets = new Map<string, RepoBucket>()
  let refCount = 0

  for (const ref of refs) {
    if (refCount >= MAX_BATCH_REFS) {
      break
    }
    if (!isValidGitHubSlug(ref.owner, ref.repo) || !Number.isSafeInteger(ref.number) || ref.number <= 0) {
      continue
    }
    const repoKey = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`
    let bucket = buckets.get(repoKey)
    if (!bucket) {
      bucket = {
        owner: ref.owner,
        repo: ref.repo,
        issues: new Set(),
        prs: new Set(),
        branches: new Set()
      }
      buckets.set(repoKey, bucket)
    }
    if (ref.kind === 'issue') {
      if (!bucket.issues.has(ref.number)) {
        bucket.issues.add(ref.number)
        refCount += 1
      }
    } else {
      if (!bucket.prs.has(ref.number)) {
        bucket.prs.add(ref.number)
        refCount += 1
      }
    }
  }

  // Zero-extra-request constraint: only attach branch PR lookups for repositories
  // that ALREADY have at least one GitHub reference in this batch.
  if (buckets.size === 0) {
    return null
  }

  let branchCount = 0
  for (const target of branchTargets) {
    if (branchCount >= MAX_BATCH_BRANCHES) {
      break
    }
    if (!target.headRefName || !isValidGitHubSlug(target.owner, target.repo)) {
      continue
    }
    const repoKey = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}`
    const bucket = buckets.get(repoKey)
    if (!bucket) {
      continue
    }
    if (!bucket.branches.has(target.headRefName)) {
      bucket.branches.add(target.headRefName)
      branchCount += 1
    }
  }

  const varDecls: string[] = []
  const cliArgs: string[] = ['api', 'graphql']
  const repoBlocks: string[] = []
  const repoAliases: Array<{
    readonly alias: string
    readonly owner: string
    readonly repo: string
    readonly issues: Array<{ readonly alias: string; readonly number: number }>
    readonly prs: Array<{ readonly alias: string; readonly number: number }>
    readonly branches: Array<{ readonly alias: string; readonly headRefName: string }>
  }> = []

  let repoIndex = 0
  for (const bucket of buckets.values()) {
    const rAlias = `r${repoIndex}`
    const ownerVar = `o${repoIndex}`
    const nameVar = `n${repoIndex}`
    repoIndex += 1

    varDecls.push(`$${ownerVar}: String!`, `$${nameVar}: String!`)
    cliArgs.push('-f', `${ownerVar}=${bucket.owner}`, '-f', `${nameVar}=${bucket.repo}`)

    const fieldLines: string[] = []
    const issueMeta: Array<{ readonly alias: string; readonly number: number }> = []
    const prMeta: Array<{ readonly alias: string; readonly number: number }> = []
    const branchMeta: Array<{ readonly alias: string; readonly headRefName: string }> = []

    let iIdx = 0
    for (const num of Array.from(bucket.issues).sort((a, b) => a - b)) {
      const alias = `i${iIdx}`
      iIdx += 1
      issueMeta.push({ alias, number: num })
      fieldLines.push(
        `${alias}: issue(number: ${num}) { number title state url createdAt updatedAt comments { totalCount } assignees(first: 3) { nodes { login } } }`
      )
    }

    let pIdx = 0
    for (const num of Array.from(bucket.prs).sort((a, b) => a - b)) {
      const alias = `p${pIdx}`
      pIdx += 1
      prMeta.push({ alias, number: num })
      fieldLines.push(
        `${alias}: pullRequest(number: ${num}) { number title state isDraft url createdAt updatedAt headRefName comments { totalCount } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`
      )
    }

    let bIdx = 0
    for (const branch of Array.from(bucket.branches).sort()) {
      const alias = `b${bIdx}`
      const branchVar = `${rAlias}b${bIdx}`
      bIdx += 1
      branchMeta.push({ alias, headRefName: branch })
      varDecls.push(`$${branchVar}: String!`)
      cliArgs.push('-f', `${branchVar}=${branch}`)
      fieldLines.push(
        `${alias}: pullRequests(headRefName: $${branchVar}, first: 3, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number title url state isDraft headRefName createdAt updatedAt comments { totalCount } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }`
      )
    }

    repoBlocks.push(
      `${rAlias}: repository(owner: $${ownerVar}, name: $${nameVar}) { ${fieldLines.join(' ')} }`
    )
    repoAliases.push({
      alias: rAlias,
      owner: bucket.owner,
      repo: bucket.repo,
      issues: issueMeta,
      prs: prMeta,
      branches: branchMeta
    })
  }

  const query = `query(${varDecls.join(', ')}) { ${repoBlocks.join(' ')} }`
  return {
    query,
    args: [...cliArgs, '-f', `query=${query}`],
    repoAliases
  }
}

interface ParsedBranchPr {
  readonly pr: CachedBranchPr
  readonly meta: Omit<GitHubPrMetadata, 'owner' | 'repo'>
}

function pickBestBranchPr(
  nodes: readonly unknown[],
  headRefName: string,
  fetchedAt: number
): ParsedBranchPr | null {
  const candidates: ParsedBranchPr[] = []
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') {
      continue
    }
    const rec = raw as Record<string, unknown>
    const number = typeof rec.number === 'number' && Number.isSafeInteger(rec.number) ? rec.number : null
    const url = typeof rec.url === 'string' && rec.url.startsWith('https://') ? rec.url : null
    if (number === null || url === null) {
      continue
    }
    const state = normalizePrState(rec.state, rec.isDraft)
    const resolvedHead = typeof rec.headRefName === 'string' ? rec.headRefName : headRefName
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title : `#${number}`
    const commitsObj = rec.commits as {
      nodes?: ReadonlyArray<{
        commit?: { statusCheckRollup?: { state?: unknown } | null } | null
      }>
    } | null | undefined
    const rollupState = commitsObj?.nodes?.[0]?.commit?.statusCheckRollup?.state
    const commentsObj = rec.comments as { totalCount?: unknown } | null | undefined
    const commentCount =
      typeof commentsObj?.totalCount === 'number' &&
      Number.isFinite(commentsObj.totalCount) &&
      commentsObj.totalCount >= 0
        ? Math.floor(commentsObj.totalCount)
        : null
    const ciStatus = normalizeCiStatus(rollupState)
    candidates.push({
      pr: {
        number,
        url,
        state,
        headRefName: resolvedHead,
        ciStatus,
        fetchedAt
      },
      meta: {
        kind: 'pr',
        number,
        title,
        state,
        url,
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : null,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : null,
        headRefName: resolvedHead,
        ciStatus,
        commentCount,
        fetchedAt
      }
    })
  }
  if (candidates.length === 0) {
    return null
  }
  const rank = (state: CachedBranchPr['state']): number => {
    if (state === 'OPEN') return 0
    if (state === 'DRAFT') return 1
    if (state === 'MERGED') return 2
    return 3
  }
  candidates.sort((a, b) => rank(a.pr.state) - rank(b.pr.state))
  return candidates[0] ?? null
}

function buildRefSignature(refs: readonly GitHubRefKey[]): string {
  const unique = new Set<string>()
  for (const r of refs) {
    if (unique.size >= MAX_BATCH_REFS) {
      break
    }
    unique.add(makeGitHubItemKey(r.owner, r.repo, r.kind, r.number))
  }
  return Array.from(unique).sort().join(',')
}

export function makeGitHubCacheScopeKey(
  workspaceId: string | null,
  scopeKey: string
): string {
  return workspaceId ? `ws:${workspaceId}` : scopeKey
}

export class GitHubCache {
  private readonly runCmd: NonNullable<GitHubCacheOptions['runCommand']>
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly now: () => number
  private readonly onCacheUpdated?: (scopeKey: string) => void
  private readonly onBranchPrsChanged?: (entries: readonly PersistedBranchPrEntry[]) => void

  private readonly items = new Map<string, GitHubItemMetadata>()
  private readonly itemWriteSeq = new Map<string, number>()
  private readonly branchPrs = new Map<
    string,
    {
      readonly owner: string
      readonly repo: string
      readonly pr: CachedBranchPr | null
      readonly title: string | null
      readonly fetchedAt: number
    }
  >()
  private readonly branchWriteSeq = new Map<string, number>()
  private readonly liveVerifiedBranches = new Set<string>()
  private readonly repoSlugByPath = new Map<string, GitHubRepoSlug>()
  private readonly repoPathsByWorkspace = new Map<string, readonly string[]>()
  private readonly branchTargetsByWorkspace = new Map<string, readonly BranchPrTarget[]>()
  private readonly scopeStates = new Map<string, ScopeSyncState>()
  private readonly inFlightByScope = new Map<string, Promise<void>>()
  private readonly inFlightRepoKeys = new Map<string, ReadonlySet<string>>()
  private readonly pendingBranchRefetchScopes = new Set<string>()
  private lastPersistedBranchDigest = ''
  private nextFetchSeq = 0
  private disposed = false

  constructor(options: GitHubCacheOptions = {}) {
    this.runCmd = options.runCommand ?? defaultRunCommand
    this.ttlMs = options.ttlMs ?? DEFAULT_GITHUB_CACHE_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_GITHUB_BACKOFF_BASE_MS
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_GITHUB_BACKOFF_MAX_MS
    this.now = options.now ?? Date.now
    this.onCacheUpdated = options.onCacheUpdated
    this.onBranchPrsChanged = options.onBranchPrsChanged
  }

  /**
   * Hydrates previously persisted branch PR entries for zero-flicker startup display.
   * Hydrated entries are intentionally NOT marked live-verified so the first live
   * GraphQL refresh still validates their latest state, CI, and comment counts.
   */
  hydrateBranchPrs(raw: unknown): void {
    if (!Array.isArray(raw)) {
      return
    }
    const nowMs = this.now()
    const validStates = new Set<CachedBranchPr['state']>(['OPEN', 'DRAFT', 'MERGED', 'CLOSED'])
    for (const item of raw) {
      if (!item || typeof item !== 'object') {
        continue
      }
      const rec = item as Record<string, unknown>
      const owner = typeof rec.owner === 'string' ? rec.owner.trim() : ''
      const repo = typeof rec.repo === 'string' ? rec.repo.trim() : ''
      if (!isValidGitHubSlug(owner, repo)) {
        continue
      }
      const prRec = rec.pr as Record<string, unknown> | null | undefined
      if (!prRec || typeof prRec !== 'object') {
        continue
      }
      const num =
        typeof prRec.number === 'number' && Number.isSafeInteger(prRec.number) && prRec.number > 0
          ? prRec.number
          : null
      const url = typeof prRec.url === 'string' && prRec.url.startsWith('https://') ? prRec.url : null
      const state = typeof prRec.state === 'string' && validStates.has(prRec.state as CachedBranchPr['state'])
        ? (prRec.state as CachedBranchPr['state'])
        : null
      const headRefName = typeof prRec.headRefName === 'string' ? prRec.headRefName.trim() : ''
      const fetchedAt =
        typeof prRec.fetchedAt === 'number' && Number.isFinite(prRec.fetchedAt)
          ? prRec.fetchedAt
          : 0
      if (num === null || url === null || state === null || !headRefName) {
        continue
      }
      if (fetchedAt <= 0 || nowMs - fetchedAt > BRANCH_PR_STORAGE_MAX_AGE_MS) {
        continue
      }
      const rawCi = prRec.ciStatus
      const ciStatus: GitHubCiStatus | null =
        rawCi === 'OK' || rawCi === 'FAIL' || rawCi === 'PEND' ? rawCi : null
      const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : null
      const bKey = makeBranchPrCacheKey(owner, repo, headRefName)
      if (!this.branchPrs.has(bKey)) {
        touchLru(
          this.branchPrs,
          bKey,
          {
            owner,
            repo,
            pr: { number: num, url, state, headRefName, ciStatus, fetchedAt },
            title,
            fetchedAt
          },
          MAX_CACHED_BRANCHES
        )
      }
      const prItemKey = makeGitHubItemKey(owner, repo, 'pr', num)
      if (!this.items.has(prItemKey)) {
        touchLru(
          this.items,
          prItemKey,
          {
            kind: 'pr',
            owner,
            repo,
            number: num,
            title: title ?? `#${num}`,
            state,
            url,
            createdAt: null,
            updatedAt: null,
            headRefName,
            ciStatus,
            commentCount: null,
            fetchedAt
          },
          MAX_CACHED_ITEMS
        )
      }
    }
    this.lastPersistedBranchDigest = this.computePersistedBranchDigest(this.exportPersistedBranchPrs())
  }

  exportPersistedBranchPrs(): readonly PersistedBranchPrEntry[] {
    const nowMs = this.now()
    const entries: PersistedBranchPrEntry[] = []
    for (const entry of this.branchPrs.values()) {
      if (!entry.pr) {
        continue
      }
      if (nowMs - entry.fetchedAt > BRANCH_PR_STORAGE_MAX_AGE_MS) {
        continue
      }
      entries.push({
        owner: entry.owner,
        repo: entry.repo,
        pr: entry.pr,
        title: entry.title
      })
    }
    entries.sort((a, b) => b.pr.fetchedAt - a.pr.fetchedAt)
    return entries.slice(0, BRANCH_PR_STORAGE_MAX_ENTRIES)
  }

  private computePersistedBranchDigest(entries: readonly PersistedBranchPrEntry[]): string {
    return entries
      .map(
        (e) =>
          `${e.owner}/${e.repo}::${e.pr.headRefName}#${e.pr.number}:${e.pr.state}:${e.pr.ciStatus ?? ''}:${e.title ?? ''}`
      )
      .join('|')
  }

  private emitPersistedBranchPrsIfChanged(): void {
    if (!this.onBranchPrsChanged || this.disposed) {
      return
    }
    const exported = this.exportPersistedBranchPrs()
    const digest = this.computePersistedBranchDigest(exported)
    if (digest === this.lastPersistedBranchDigest) {
      return
    }
    this.lastPersistedBranchDigest = digest
    try {
      this.onBranchPrsChanged(exported)
    } catch {
      // Persistence hook failure must never break GitHub cache reads.
    }
  }

  private hasUnverifiedCoLocatedBranchTarget(
    workspaceId: string,
    repoKeys: ReadonlySet<string>
  ): boolean {
    if (repoKeys.size === 0) {
      return false
    }
    const targets = this.branchTargetsByWorkspace.get(workspaceId)
    if (!targets || targets.length === 0) {
      return false
    }
    for (const target of targets) {
      const repoKey = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}`
      if (!repoKeys.has(repoKey)) {
        continue
      }
      const bKey = makeBranchPrCacheKey(target.owner, target.repo, target.headRefName)
      if (!this.liveVerifiedBranches.has(bKey)) {
        return true
      }
    }
    return false
  }

  private scheduleCoLocatedBranchRefresh(workspaceId: string): void {
    if (this.disposed || !workspaceId) {
      return
    }
    const cacheScopeKey = makeGitHubCacheScopeKey(workspaceId, workspaceId)
    const activeInFlightRepos = this.inFlightRepoKeys.get(cacheScopeKey)
    if (activeInFlightRepos) {
      if (this.hasUnverifiedCoLocatedBranchTarget(workspaceId, activeInFlightRepos)) {
        this.pendingBranchRefetchScopes.add(cacheScopeKey)
      }
      return
    }
    const state = this.scopeStates.get(cacheScopeKey)
    if (!state || state.offline || state.lastFetchedAt === null) {
      return
    }
    if (!this.hasUnverifiedCoLocatedBranchTarget(workspaceId, state.repoKeys)) {
      return
    }
    // Preserve all cached items & branchPrs for zero-flicker SWR while forcing one immediate refresh.
    touchLru(
      this.scopeStates,
      cacheScopeKey,
      {
        ...state,
        lastFetchedAt: null
      },
      MAX_CACHED_SCOPES
    )
    this.onCacheUpdated?.(cacheScopeKey)
  }

  /**
   * Invalidates a negative-cached ("no PR") branch entry when local Git push/sync activity
   * is detected on an active non-default branch, triggering one immediate co-located refresh.
   */
  notifyBranchActivity(
    workspaceId: string,
    owner: string,
    repo: string,
    headRefName: string
  ): void {
    if (this.disposed || !workspaceId || !headRefName || !isValidGitHubSlug(owner, repo)) {
      return
    }
    const bKey = makeBranchPrCacheKey(owner, repo, headRefName)
    const cached = this.branchPrs.get(bKey)
    if (!cached || cached.pr !== null) {
      return
    }
    this.branchPrs.delete(bKey)
    this.liveVerifiedBranches.delete(bKey)
    this.scheduleCoLocatedBranchRefresh(workspaceId)
  }

  /**
   * Registers expanded non-default GitHub repo branches for a workspace so Block 3's
   * co-located GraphQL query can opportunistically resolve their branch PRs at zero extra cost.
   */
  registerBranchTargets(workspaceId: string, targets: readonly BranchPrTarget[]): void {
    if (!workspaceId) {
      return
    }
    const prevPaths = this.repoPathsByWorkspace.get(workspaceId) ?? []
    const nextPaths = new Set<string>()
    const validTargets: BranchPrTarget[] = []
    for (const target of targets) {
      if (!target.repoPath || !target.headRefName || !isValidGitHubSlug(target.owner, target.repo)) {
        continue
      }
      validTargets.push(target)
      nextPaths.add(target.repoPath)
      touchLru(
        this.repoSlugByPath,
        target.repoPath,
        { owner: target.owner, repo: target.repo },
        MAX_CACHED_BRANCHES
      )
    }
    // Prune stale repoPath -> slug mappings no longer owned by this workspace (unless referenced by another workspace).
    for (const oldPath of prevPaths) {
      if (nextPaths.has(oldPath)) {
        continue
      }
      let usedElsewhere = false
      for (const [otherWsId, otherPaths] of this.repoPathsByWorkspace) {
        if (otherWsId !== workspaceId && otherPaths.includes(oldPath)) {
          usedElsewhere = true
          break
        }
      }
      if (!usedElsewhere) {
        this.repoSlugByPath.delete(oldPath)
      }
    }
    touchLru(this.repoPathsByWorkspace, workspaceId, Array.from(nextPaths), MAX_CACHED_SCOPES)
    touchLru(this.branchTargetsByWorkspace, workspaceId, validTargets, MAX_CACHED_SCOPES)
    // Eliminate cold-start & expand-additional-repos race: if Block 3 already fetched (or is fetching)
    // this workspace before Block 2 finished scanning repos, schedule ONE coalesced refresh.
    this.scheduleCoLocatedBranchRefresh(workspaceId)
  }

  /**
   * Synchronous read-only lookup for Block 2 (Workspace Repos) row 2 `[PR #N]` badge.
   * Never triggers any network request; returns null when cache is expired or offline.
   */
  lookupBranchPr(repoPath: string, branch: string, workspaceId?: string | null): CachedBranchPr | null {
    if (!repoPath || !branch) {
      return null
    }
    if (workspaceId) {
      const wsState = this.scopeStates.get(makeGitHubCacheScopeKey(workspaceId, workspaceId))
      if (wsState?.offline) {
        return null
      }
    }
    const slug = this.repoSlugByPath.get(repoPath)
    if (!slug) {
      return null
    }
    return this.lookupBranchPrBySlug(slug.owner, slug.repo, branch, workspaceId)
  }

  lookupBranchPrBySlug(
    owner: string,
    repo: string,
    branch: string,
    workspaceId?: string | null
  ): CachedBranchPr | null {
    if (!branch || !isValidGitHubSlug(owner, repo)) {
      return null
    }
    if (workspaceId) {
      const wsState = this.scopeStates.get(makeGitHubCacheScopeKey(workspaceId, workspaceId))
      if (wsState?.offline) {
        return null
      }
    }
    const key = makeBranchPrCacheKey(owner, repo, branch)
    const entry = this.branchPrs.get(key)
    // Stale-while-revalidate: keep showing the last known branch PR while the next
    // background GraphQL refresh is pending so the badge never flickers off between TTL and poll.
    if (entry?.pr) {
      return entry.pr
    }
    // Also check PR items already fetched by Block 3 in the same repo with matching headRefName.
    const prefix = `${owner.toLowerCase()}/${repo.toLowerCase()}#pr:`
    const matches: CachedBranchPr[] = []
    for (const [itemKey, item] of this.items) {
      if (item.kind === 'pr' && itemKey.startsWith(prefix) && item.headRefName === branch) {
        matches.push({
          number: item.number,
          url: item.url,
          state: item.state,
          headRefName: item.headRefName,
          ciStatus: item.ciStatus,
          fetchedAt: item.fetchedAt
        })
      }
    }
    if (matches.length === 0) {
      return null
    }
    const rank = (state: CachedBranchPr['state']): number => {
      if (state === 'OPEN') return 0
      if (state === 'DRAFT') return 1
      if (state === 'MERGED') return 2
      return 3
    }
    matches.sort((a, b) => rank(a.state) - rank(b.state))
    return matches[0] ?? null
  }

  /**
   * Lists cached branch PRs discovered for the workspace's registered Git repositories
   * so Block 3 (Issues & PRs) automatically surfaces active repo branch PRs (including
   * additional repos in multi-repo task folders) even when Orca's worktree reference
   * list has not linked them yet.
   */
  listWorkspaceBranchPrs(
    workspaceId: string | null
  ): ReadonlyArray<{
    readonly owner: string
    readonly repo: string
    readonly pr: CachedBranchPr
    readonly title: string | null
  }> {
    if (!workspaceId) {
      return []
    }
    const targets = this.branchTargetsByWorkspace.get(workspaceId)
    if (!targets || targets.length === 0) {
      return []
    }
    const out: Array<{
      readonly owner: string
      readonly repo: string
      readonly pr: CachedBranchPr
      readonly title: string | null
    }> = []
    const seen = new Set<string>()
    for (const target of targets) {
      const pr = this.lookupBranchPrBySlug(target.owner, target.repo, target.headRefName, workspaceId)
      if (!pr) {
        continue
      }
      const itemKey = makeGitHubItemKey(target.owner, target.repo, 'pr', pr.number)
      if (seen.has(itemKey)) {
        continue
      }
      seen.add(itemKey)
      const cachedMeta = this.items.get(itemKey)
      const branchEntry = this.branchPrs.get(
        makeBranchPrCacheKey(target.owner, target.repo, target.headRefName)
      )
      out.push({
        owner: target.owner,
        repo: target.repo,
        pr,
        title:
          cachedMeta && cachedMeta.kind === 'pr'
            ? cachedMeta.title
            : (branchEntry?.title ?? null)
      })
    }
    return out
  }

  /**
   * Returns cached GitHub metadata for the requested references immediately, launching
   * at most one single-flight background `gh api graphql` refresh per workspace when stale or missing.
   * When `manual === true`, awaits the live refresh so Retry updates immediately.
   */
  async readBatch(request: GitHubBatchReadRequest): Promise<GitHubBatchReadResult> {
    const validRefs = request.refs.filter(
      (r) => isValidGitHubSlug(r.owner, r.repo) && Number.isSafeInteger(r.number) && r.number > 0
    )

    // Zero-extra-request constraint: no GitHub references => 0 network calls.
    if (validRefs.length === 0) {
      return {
        items: new Map(),
        offline: false,
        offlineReason: null,
        refreshing: false,
        lastFetchedAt: null
      }
    }

    const cacheScopeKey = makeGitHubCacheScopeKey(request.workspaceId, request.scopeKey)
    const branchTargets = request.workspaceId
      ? (this.branchTargetsByWorkspace.get(request.workspaceId) ?? [])
      : []

    const currentMs = this.now()
    const state = this.scopeStates.get(cacheScopeKey) ?? null
    // Freshness signature depends ONLY on GitHub references so branch-target changes never trigger extra gh calls.
    const signature = buildRefSignature(validRefs)
    const isFresh =
      state !== null &&
      state.lastFetchedAt !== null &&
      !state.offline &&
      currentMs - state.lastFetchedAt < this.ttlMs &&
      state.refSignature === signature

    const inBackoff =
      !request.manual &&
      state !== null &&
      state.offline &&
      currentMs < state.nextRetryAt

    const needsRefresh = request.manual === true || (!isFresh && !inBackoff)

    if (needsRefresh && !this.disposed) {
      const flight = this.startSingleFlightRefresh(
        cacheScopeKey,
        validRefs,
        branchTargets,
        signature,
        request.manual ? request.signal : undefined
      )
      if (request.manual) {
        await flight
      }
    }

    const latestState = this.scopeStates.get(cacheScopeKey) ?? null
    const items = new Map<string, GitHubItemMetadata>()
    for (const ref of validRefs) {
      const key = makeGitHubItemKey(ref.owner, ref.repo, ref.kind, ref.number)
      const cached = this.items.get(key)
      if (cached) {
        items.set(key, cached)
      }
    }

    return {
      items,
      offline: latestState?.offline ?? false,
      offlineReason: latestState?.offlineReason ?? null,
      refreshing: this.inFlightByScope.has(cacheScopeKey),
      lastFetchedAt: latestState?.lastFetchedAt ?? null
    }
  }

  private startSingleFlightRefresh(
    cacheScopeKey: string,
    refs: readonly GitHubRefKey[],
    branchTargets: readonly BranchPrTarget[],
    signature: string,
    signal?: AbortSignal
  ): Promise<void> {
    const existing = this.inFlightByScope.get(cacheScopeKey)
    if (existing) {
      return existing
    }

    const fetchSeq = ++this.nextFetchSeq
    const promise = this.executeBatchFetch(
      cacheScopeKey,
      refs,
      branchTargets,
      signature,
      fetchSeq,
      signal
    ).finally(() => {
      if (this.inFlightByScope.get(cacheScopeKey) === promise) {
        this.inFlightByScope.delete(cacheScopeKey)
      }
    })

    this.inFlightByScope.set(cacheScopeKey, promise)
    return promise
  }

  private async executeBatchFetch(
    cacheScopeKey: string,
    refs: readonly GitHubRefKey[],
    branchTargets: readonly BranchPrTarget[],
    signature: string,
    fetchSeq: number,
    signal?: AbortSignal
  ): Promise<void> {
    const built = buildBatchGraphQlQuery(refs, branchTargets)
    if (!built) {
      return
    }

    const batchRepoKeys = new Set<string>()
    for (const repoSpec of built.repoAliases) {
      batchRepoKeys.add(`${repoSpec.owner.toLowerCase()}/${repoSpec.repo.toLowerCase()}`)
    }
    this.inFlightRepoKeys.set(cacheScopeKey, batchRepoKeys)

    const prevState = this.scopeStates.get(cacheScopeKey) ?? null

    try {
      let data: Record<string, Record<string, unknown> | null>
      try {
        const result = await this.runCmd('gh', built.args, {
          timeoutMs: this.timeoutMs,
          signal
        })
        if (this.disposed) {
          return
        }
        const parsed = JSON.parse(result.stdout) as {
          data?: Record<string, Record<string, unknown> | null> | null
        } | null
        if (!parsed?.data || typeof parsed.data !== 'object') {
          throw new Error('GitHub GraphQL returned no data object')
        }
        data = parsed.data
      } catch (cmdErr) {
        // `gh api graphql` exits with code 1 when any single aliased node returns a GraphQL error
        // (e.g. a 404 issue/PR), while still emitting valid partial `data` to stdout.
        const partial = tryExtractPartialGraphQlPayload(cmdErr)
        if (!partial) {
          throw cmdErr
        }
        if (this.disposed) {
          return
        }
        data = partial.data
      }

      const fetchedAt = this.now()
      let updatedCount = 0
      let deletedCount = 0

      for (const repoSpec of built.repoAliases) {
        const repoData = data[repoSpec.alias]
        if (!repoData || typeof repoData !== 'object') {
          // Repository itself returned null (404 / private): clear stale items and ALWAYS
          // record itemWriteSeq so a late earlier fetch cannot resurrect a confirmed 404.
          for (const issueSpec of repoSpec.issues) {
            const key = makeGitHubItemKey(repoSpec.owner, repoSpec.repo, 'issue', issueSpec.number)
            if ((this.itemWriteSeq.get(key) ?? 0) <= fetchSeq) {
              if (this.items.delete(key)) {
                deletedCount += 1
              }
              this.itemWriteSeq.set(key, fetchSeq)
            }
          }
          for (const prSpec of repoSpec.prs) {
            const key = makeGitHubItemKey(repoSpec.owner, repoSpec.repo, 'pr', prSpec.number)
            if ((this.itemWriteSeq.get(key) ?? 0) <= fetchSeq) {
              if (this.items.delete(key)) {
                deletedCount += 1
              }
              this.itemWriteSeq.set(key, fetchSeq)
            }
          }
          for (const branchSpec of repoSpec.branches) {
            const bKey = makeBranchPrCacheKey(repoSpec.owner, repoSpec.repo, branchSpec.headRefName)
            this.liveVerifiedBranches.add(bKey)
            if ((this.branchWriteSeq.get(bKey) ?? 0) <= fetchSeq) {
              touchLru(
                this.branchPrs,
                bKey,
                {
                  owner: repoSpec.owner,
                  repo: repoSpec.repo,
                  pr: null,
                  title: null,
                  fetchedAt
                },
                MAX_CACHED_BRANCHES
              )
              this.branchWriteSeq.set(bKey, fetchSeq)
            }
          }
          continue
        }

        for (const issueSpec of repoSpec.issues) {
          const itemKey = makeGitHubItemKey(repoSpec.owner, repoSpec.repo, 'issue', issueSpec.number)
          if ((this.itemWriteSeq.get(itemKey) ?? 0) > fetchSeq) {
            continue
          }
          const node = repoData[issueSpec.alias] as Record<string, unknown> | null | undefined
          if (!node || typeof node !== 'object') {
            if (this.items.delete(itemKey)) {
              deletedCount += 1
            }
            this.itemWriteSeq.set(itemKey, fetchSeq)
            continue
          }
          const num = typeof node.number === 'number' ? node.number : issueSpec.number
          const title = typeof node.title === 'string' ? node.title : `#${num}`
          const url =
            typeof node.url === 'string' && node.url.startsWith('https://')
              ? node.url
              : `https://github.com/${repoSpec.owner}/${repoSpec.repo}/issues/${num}`
          const commentsObj = node.comments as { totalCount?: unknown } | null | undefined
          const commentCount =
            typeof commentsObj?.totalCount === 'number' && commentsObj.totalCount >= 0
              ? Math.floor(commentsObj.totalCount)
              : 0
          const assigneesObj = node.assignees as { nodes?: unknown } | null | undefined
          const assignees: string[] = []
          if (Array.isArray(assigneesObj?.nodes)) {
            for (const a of assigneesObj.nodes) {
              if (a && typeof a === 'object' && typeof (a as { login?: unknown }).login === 'string') {
                const login = (a as { login: string }).login.trim()
                if (login) {
                  assignees.push(login)
                }
              }
            }
          }

          const meta: GitHubIssueMetadata = {
            kind: 'issue',
            owner: repoSpec.owner,
            repo: repoSpec.repo,
            number: num,
            title,
            state: normalizeIssueState(node.state),
            url,
            createdAt: typeof node.createdAt === 'string' ? node.createdAt : null,
            updatedAt: typeof node.updatedAt === 'string' ? node.updatedAt : null,
            commentCount,
            assignees,
            fetchedAt
          }
          touchLru(this.items, itemKey, meta, MAX_CACHED_ITEMS)
          this.itemWriteSeq.set(itemKey, fetchSeq)
          updatedCount += 1
        }

        for (const prSpec of repoSpec.prs) {
          const itemKey = makeGitHubItemKey(repoSpec.owner, repoSpec.repo, 'pr', prSpec.number)
          if ((this.itemWriteSeq.get(itemKey) ?? 0) > fetchSeq) {
            continue
          }
          const node = repoData[prSpec.alias] as Record<string, unknown> | null | undefined
          if (!node || typeof node !== 'object') {
            if (this.items.delete(itemKey)) {
              deletedCount += 1
            }
            this.itemWriteSeq.set(itemKey, fetchSeq)
            continue
          }
          const num = typeof node.number === 'number' ? node.number : prSpec.number
          const title = typeof node.title === 'string' ? node.title : `#${num}`
          const url =
            typeof node.url === 'string' && node.url.startsWith('https://')
              ? node.url
              : `https://github.com/${repoSpec.owner}/${repoSpec.repo}/pull/${num}`
          const commitsObj = node.commits as {
            nodes?: ReadonlyArray<{
              commit?: { statusCheckRollup?: { state?: unknown } | null } | null
            }>
          } | null | undefined
          const rollupState = commitsObj?.nodes?.[0]?.commit?.statusCheckRollup?.state
          const commentsObj = node.comments as { totalCount?: unknown } | null | undefined
          const commentCount =
            typeof commentsObj?.totalCount === 'number' &&
            Number.isFinite(commentsObj.totalCount) &&
            commentsObj.totalCount >= 0
              ? Math.floor(commentsObj.totalCount)
              : null
          const headRefName =
            typeof node.headRefName === 'string' && node.headRefName.trim() !== ''
              ? node.headRefName.trim()
              : null

          const meta: GitHubPrMetadata = {
            kind: 'pr',
            owner: repoSpec.owner,
            repo: repoSpec.repo,
            number: num,
            title,
            state: normalizePrState(node.state, node.isDraft),
            url,
            createdAt: typeof node.createdAt === 'string' ? node.createdAt : null,
            updatedAt: typeof node.updatedAt === 'string' ? node.updatedAt : null,
            headRefName,
            ciStatus: normalizeCiStatus(rollupState),
            commentCount,
            fetchedAt
          }
          touchLru(this.items, itemKey, meta, MAX_CACHED_ITEMS)
          this.itemWriteSeq.set(itemKey, fetchSeq)
          updatedCount += 1
        }

        for (const branchSpec of repoSpec.branches) {
          const bKey = makeBranchPrCacheKey(repoSpec.owner, repoSpec.repo, branchSpec.headRefName)
          this.liveVerifiedBranches.add(bKey)
          if ((this.branchWriteSeq.get(bKey) ?? 0) > fetchSeq) {
            continue
          }
          const conn = repoData[branchSpec.alias] as { nodes?: unknown } | null | undefined
          const nodes = Array.isArray(conn?.nodes) ? conn.nodes : []
          const best = pickBestBranchPr(nodes, branchSpec.headRefName, fetchedAt)
          touchLru(
            this.branchPrs,
            bKey,
            {
              owner: repoSpec.owner,
              repo: repoSpec.repo,
              pr: best?.pr ?? null,
              title: best?.meta.title ?? null,
              fetchedAt
            },
            MAX_CACHED_BRANCHES
          )
          this.branchWriteSeq.set(bKey, fetchSeq)
          if (best) {
            const prItemKey = makeGitHubItemKey(repoSpec.owner, repoSpec.repo, 'pr', best.pr.number)
            // Never clobber an explicit pullRequest(number) item written in the same or newer fetchSeq.
            if ((this.itemWriteSeq.get(prItemKey) ?? 0) < fetchSeq) {
              touchLru(
                this.items,
                prItemKey,
                {
                  ...best.meta,
                  owner: repoSpec.owner,
                  repo: repoSpec.repo
                },
                MAX_CACHED_ITEMS
              )
              this.itemWriteSeq.set(prItemKey, fetchSeq)
              updatedCount += 1
            }
          }
        }
      }

      const workspaceIdForScope = cacheScopeKey.startsWith('ws:') ? cacheScopeKey.slice(3) : null
      const pendingBranchRefetch =
        this.pendingBranchRefetchScopes.delete(cacheScopeKey) &&
        workspaceIdForScope !== null &&
        this.hasUnverifiedCoLocatedBranchTarget(workspaceIdForScope, batchRepoKeys)

      touchLru(
        this.scopeStates,
        cacheScopeKey,
        {
          lastFetchedAt: pendingBranchRefetch ? null : fetchedAt,
          refSignature: signature,
          repoKeys: batchRepoKeys,
          offline: false,
          offlineReason: null,
          consecutiveErrors: 0,
          nextRetryAt: 0
        },
        MAX_CACHED_SCOPES
      )

      if (built.repoAliases.some((r) => r.branches.length > 0)) {
        this.emitPersistedBranchPrsIfChanged()
      }

      if (
        !this.disposed &&
        (pendingBranchRefetch ||
          updatedCount > 0 ||
          deletedCount > 0 ||
          prevState?.offline === true ||
          prevState === null ||
          built.repoAliases.some((r) => r.branches.length > 0))
      ) {
        this.onCacheUpdated?.(cacheScopeKey)
      }
    } catch (err) {
      if (this.disposed) {
        return
      }
      if (err instanceof CliError && err.code === 'aborted') {
        return
      }
      this.pendingBranchRefetchScopes.delete(cacheScopeKey)
      const prev = this.scopeStates.get(cacheScopeKey)
      const consecutiveErrors = (prev?.consecutiveErrors ?? 0) + 1
      const backoffMs = Math.min(
        this.backoffMaxMs,
        this.backoffBaseMs * 2 ** Math.max(0, consecutiveErrors - 1)
      )
      touchLru(
        this.scopeStates,
        cacheScopeKey,
        {
          lastFetchedAt: prev?.lastFetchedAt ?? null,
          refSignature: prev?.refSignature ?? '',
          repoKeys: prev?.repoKeys ?? batchRepoKeys,
          offline: true,
          offlineReason: formatOfflineReason(err),
          consecutiveErrors,
          nextRetryAt: this.now() + backoffMs
        },
        MAX_CACHED_SCOPES
      )
      this.onCacheUpdated?.(cacheScopeKey)
    } finally {
      if (this.inFlightRepoKeys.get(cacheScopeKey) === batchRepoKeys) {
        this.inFlightRepoKeys.delete(cacheScopeKey)
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.inFlightByScope.clear()
    this.inFlightRepoKeys.clear()
    this.pendingBranchRefetchScopes.clear()
  }
}
