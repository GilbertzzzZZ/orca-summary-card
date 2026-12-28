/**
 * Browser-safe LRU read-state storage helpers for Block 3 (Issues & PRs).
 * Tracks the last opened comment count per GitHub issue key (`owner/repo#N`)
 * so unread comment badges (`+K*`) stay accurate across reloads.
 * Kept strictly free of Node built-in imports.
 */

export const ISSUES_READ_STATE_STORAGE_KEY = 'issuesAndPrs.readCommentCounts'
export const MAX_READ_STATE_ENTRIES = 200

export type IssueReadStateMap = Record<string, number>

export function makeIssueReadKey(owner: string, repo: string, number: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`
}

function isValidCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0
}

export function sanitizeReadStateMap(
  raw: unknown,
  maxEntries: number = MAX_READ_STATE_ENTRIES
): IssueReadStateMap {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_READ_STATE_ENTRIES
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }

  const entries: Array<[string, number]> = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length > 0 && isValidCount(value)) {
      entries.push([key, value])
    }
  }

  const trimmed = entries.length > cap ? entries.slice(entries.length - cap) : entries
  const result: IssueReadStateMap = {}
  for (const [key, value] of trimmed) {
    result[key] = value
  }
  return result
}

export function updateReadStateMap(
  current: unknown,
  key: string,
  commentCount: number,
  maxEntries: number = MAX_READ_STATE_ENTRIES
): IssueReadStateMap {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_READ_STATE_ENTRIES
  const map = sanitizeReadStateMap(current, cap)
  if (!key || !isValidCount(commentCount)) {
    return map
  }

  const existingCount = map[key]
  const nextCount =
    existingCount !== undefined ? Math.max(existingCount, commentCount) : commentCount
  const entries = Object.entries(map).filter(([existingKey]) => existingKey !== key)
  entries.push([key, nextCount])

  const trimmed = entries.length > cap ? entries.slice(entries.length - cap) : entries
  const next: IssueReadStateMap = {}
  for (const [entryKey, value] of trimmed) {
    next[entryKey] = value
  }
  return next
}

export function computeUnreadComments(
  totalCount: number | null,
  lastReadCount: number | undefined
): number {
  if (
    totalCount === null ||
    !Number.isFinite(totalCount) ||
    totalCount <= 0 ||
    lastReadCount === undefined ||
    !Number.isFinite(lastReadCount) ||
    totalCount <= lastReadCount
  ) {
    return 0
  }
  return Math.floor(totalCount) - Math.floor(lastReadCount)
}
