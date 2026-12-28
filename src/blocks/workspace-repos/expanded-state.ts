/**
 * Browser-safe LRU storage helpers for Block 2 (Workspace Repos) additional-repo collapse state.
 * Kept strictly free of Node built-in imports so HTML panel views can import it safely.
 */

export const ADDITIONAL_EXPANDED_STORAGE_KEY = 'workspaceRepos.expandedByWorkspace'
export const MAX_EXPANDED_LRU_ENTRIES = 50

export type ExpandedByWorkspaceMap = Record<string, boolean>

export function sanitizeExpandedLruMap(
  raw: unknown,
  maxEntries: number = MAX_EXPANDED_LRU_ENTRIES
): ExpandedByWorkspaceMap {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_EXPANDED_LRU_ENTRIES
  const entries: Array<[string, boolean]> = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length > 0 && typeof value === 'boolean') {
      entries.push([key, value])
    }
  }
  const trimmed = entries.length > cap ? entries.slice(entries.length - cap) : entries
  const result: ExpandedByWorkspaceMap = {}
  for (const [key, value] of trimmed) {
    result[key] = value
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
  const map = sanitizeExpandedLruMap(current, cap)
  const entries = Object.entries(map).filter(([key]) => key !== workspaceId)
  entries.push([workspaceId, expanded])

  const trimmed = entries.length > cap ? entries.slice(entries.length - cap) : entries
  const next: ExpandedByWorkspaceMap = {}
  for (const [key, value] of trimmed) {
    next[key] = value
  }
  return next
}
