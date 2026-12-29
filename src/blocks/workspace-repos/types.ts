/**
 * Data structures for Block 2 (Workspace Repos).
 * Covers local Git status, repo discovery, and cached GitHub branch PR metadata
 * linked via `GitHubCache` without extra network requests.
 */

export interface BranchPrInfo {
  readonly number: number
  readonly url: string
  readonly state?: 'OPEN' | 'DRAFT' | 'MERGED' | 'CLOSED'
  readonly ciStatus?: 'OK' | 'FAIL' | 'PEND' | null
}

export interface DiscoveredRepo {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly isPrimary: boolean
  /** Optional branch metadata returned directly by Orca CLI (used when local Git inspection is unavailable). */
  readonly branch?: string | null
  readonly head?: string | null
}

export interface GitWorkingTreeStatus {
  readonly staged: number
  readonly modified: number
  readonly added: number
  readonly deleted: number
  readonly renamed: number
  readonly copied: number
  readonly typeChanged: number
  readonly unmerged: number
  readonly untracked: number
  readonly stash: number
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
  readonly workingTree?: GitWorkingTreeStatus | null
  readonly branchPr?: BranchPrInfo | null
  /** False when repo metadata came from Orca CLI on a remote host without local Git access. */
  readonly hasLocalGit?: boolean
  readonly errorMessage?: string
}

export interface WorkspaceReposBlockData {
  readonly workspaceId: string
  readonly workspaceName: string | null
  readonly chatTitle: string | null
  readonly sessionId: string | null
  readonly agent: string | null
  readonly totalCount: number
  readonly primary: RepoEntryStatus | null
  readonly additional: readonly RepoEntryStatus[]
  readonly additionalExpanded: boolean
  readonly isRemote?: boolean
  readonly remoteNote?: string | null
}
