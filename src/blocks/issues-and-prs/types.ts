/**
 * Browser-safe data models for Block 3 (Issues & PRs).
 * Kept strictly free of Node built-in imports so Panel views can import it safely.
 */

export type ReferenceKind = 'issue' | 'pr'
export type IssueState = 'OPEN' | 'CLOSED'
export type PrState = 'OPEN' | 'DRAFT' | 'MERGED' | 'CLOSED'
export type CiStatus = 'OK' | 'FAIL' | 'PEND'

export interface GitHubRefTarget {
  readonly owner: string
  readonly repo: string
  readonly kind: ReferenceKind
  readonly number: number
}

export interface RawOrcaReferenceOrigin {
  readonly sessionId?: unknown
  readonly chatSessionId?: unknown
  readonly threadId?: unknown
  readonly [key: string]: unknown
}

export interface RawOrcaReference {
  readonly id?: unknown
  readonly kind?: unknown
  readonly type?: unknown
  readonly provider?: unknown
  readonly source?: unknown
  readonly platform?: unknown
  readonly owner?: unknown
  readonly repo?: unknown
  readonly repository?: unknown
  readonly number?: unknown
  readonly identifier?: unknown
  readonly key?: unknown
  readonly title?: unknown
  readonly url?: unknown
  readonly origins?: unknown
  readonly [key: string]: unknown
}

export interface RawOrcaReferenceListResponse {
  readonly ok?: unknown
  readonly error?: unknown
  readonly result?: {
    readonly references?: unknown
  } | null
}

export interface NormalizedReference {
  readonly id: string
  readonly canonicalKey: string
  readonly kind: ReferenceKind
  readonly provider: 'github' | 'gitlab' | 'linear' | 'jira' | string
  readonly number: number | null
  readonly label: string
  readonly title: string | null
  readonly url: string | null
  readonly inCurrentThread: boolean
  readonly githubRef: GitHubRefTarget | null
}

export interface IssueItemViewModel {
  readonly id: string
  readonly readKey: string | null
  readonly number: number | null
  readonly label: string
  readonly provider: 'github' | 'gitlab' | 'linear' | 'jira' | string
  readonly title: string | null
  readonly state: IssueState | null
  readonly url: string | null
  readonly assignees: readonly string[]
  readonly commentCount: number | null
  readonly unreadCount: number
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly inCurrentThread: boolean
  readonly githubEnriched: boolean
}

export interface PrItemViewModel {
  readonly id: string
  readonly number: number | null
  readonly label: string
  readonly provider: 'github' | 'gitlab' | 'linear' | 'jira' | string
  readonly title: string | null
  readonly state: PrState | null
  readonly ciStatus: CiStatus | null
  readonly commentCount: number | null
  readonly url: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly inCurrentThread: boolean
  readonly githubEnriched: boolean
}

export interface IssuesAndPrsBlockData {
  readonly issues: readonly IssueItemViewModel[]
  readonly prs: readonly PrItemViewModel[]
  readonly offline: boolean
  readonly offlineReason: string | null
  readonly refreshing: boolean
}

/**
 * Returns true for open or offline/unknown Issues (`OPEN` or `null`).
 */
export function isOpenIssue(issue: IssueItemViewModel): boolean {
  return issue.state !== 'CLOSED'
}

/**
 * Returns true for open, draft, or offline/unknown PRs (`OPEN`, `DRAFT`, or `null`).
 */
export function isOpenPr(pr: PrItemViewModel): boolean {
  return pr.state !== 'MERGED' && pr.state !== 'CLOSED'
}
