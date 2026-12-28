/**
 * Data structures for Block 2 (Workspace Repos).
 * Stage 1 covers local Git status and repo discovery; `branchPr` is reserved
 * for Batch 4 to attach cached GitHub PR metadata without extra network calls.
 */

export interface BranchPrInfo {
  readonly number: number
  readonly url: string
  readonly state?: 'OPEN' | 'DRAFT' | 'MERGED' | 'CLOSED'
}

export interface DiscoveredRepo {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly isPrimary: boolean
}

export interface RepoEntryStatus {
  readonly repoId: string
  readonly name: string
  readonly isPrimary: boolean
  /** False when an additional repository is collapsed and lazy-skipped. */
  readonly collected: boolean
  readonly branchLabel: string
  readonly branchFull: string
  readonly isDetached: boolean
  readonly isDefaultBranch: boolean
  readonly baseRef: string | null
  readonly ahead: number | null
  readonly behind: number | null
  readonly additions: number | null
  readonly deletions: number | null
  readonly changedFiles: number | null
  readonly diffBaselineLabel: string | null
  readonly branchPr?: BranchPrInfo | null
  readonly errorMessage?: string
}

export interface WorkspaceReposBlockData {
  readonly workspaceId: string
  readonly totalCount: number
  readonly primary: RepoEntryStatus
  readonly additional: readonly RepoEntryStatus[]
  readonly additionalExpanded: boolean
}
