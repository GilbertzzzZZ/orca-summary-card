/**
 * Read-only local Orca state resolver for paired remote workspaces.
 *
 * Orca's `workspace.list()` host API only enumerates local workspaces, while
 * `workspace.readContext()` and `workspace.changed` deliver remote workspace IDs
 * (typically `<repoId>::<remotePath>` or `folder:<id>`) without a `hostId` field.
 *
 * This module resolves the owning remote `hostId` (`runtime:<envId>` or `ssh:<id>`)
 * and active remote chat `sessionId` strictly from Orca's local read-only state:
 * 1. `profile-state.db` (`workspaceSession` active execution host + active worktree)
 * 2. `remote-server-tab-selection.json` / `remote-server-last-seen.json` (exact workspace key)
 * 3. `profile-state.db` (`hostRepoCatalogSnapshots` unique repo ownership)
 *
 * Fail-closed: never guesses across ambiguous environments and never returns `'local'`.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isRemoteHostId } from './context-bus.ts'
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  queryBoundedRows,
  resolveActiveProfileStateDb,
  resolveOrcaUserDataDir,
  withReadOnlyDatabase,
  type SqliteDatabaseLike,
  type SqliteDriverLoader
} from './sqlite-readonly.ts'

const REMOTE_TAB_SELECTION_FILE = 'remote-server-tab-selection.json'
const REMOTE_LAST_SEEN_FILE = 'remote-server-last-seen.json'
const STRUCTURED_SESSION_TAB_PREFIX = 'structured-agent-session-'
const WORKTREE_KEY_PREFIX = 'worktree:'

export interface RemoteWorkspaceResolverOptions {
  readonly userDataDir?: string
  readonly profileDbPath?: string
  readonly timeoutMs?: number
  readonly sqliteLoader?: SqliteDriverLoader
  readonly readTextFile?: (filePath: string) => Promise<string>
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function stripTrailingSlashes(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed
  }
  return trimmed.replace(/[\\/]+$/, '')
}

function normalizeWorkspaceIdForCompare(rawId: string): string {
  const trimmed = rawId.trim()
  const withoutWorktreePrefix = trimmed.startsWith(WORKTREE_KEY_PREFIX)
    ? trimmed.slice(WORKTREE_KEY_PREFIX.length)
    : trimmed
  const sep = withoutWorktreePrefix.indexOf('::')
  if (sep === -1) {
    return withoutWorktreePrefix
  }
  const repoId = withoutWorktreePrefix.slice(0, sep)
  const rawPath = withoutWorktreePrefix.slice(sep + 2).replace(/\\/g, '/')
  return `${repoId}::${stripTrailingSlashes(rawPath)}`
}

function workspaceIdsMatch(candidate: string | null, target: string): boolean {
  if (!candidate) {
    return false
  }
  if (candidate === target) {
    return true
  }
  return normalizeWorkspaceIdForCompare(candidate) === normalizeWorkspaceIdForCompare(target)
}

function extractRepoAndPath(workspaceId: string): { readonly repoId: string; readonly remotePath: string } | null {
  const cleaned = workspaceId.startsWith(WORKTREE_KEY_PREFIX)
    ? workspaceId.slice(WORKTREE_KEY_PREFIX.length)
    : workspaceId
  const sep = cleaned.indexOf('::')
  if (sep <= 0) {
    return null
  }
  const repoId = cleaned.slice(0, sep).trim()
  const remotePath = cleaned.slice(sep + 2).trim()
  if (!repoId || !remotePath) {
    return null
  }
  return { repoId, remotePath }
}

function normalizeRemotePathForCompare(rawPath: string): string {
  const normalized = stripTrailingSlashes(rawPath.replace(/\\/g, '/'))
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized
}

function isSameOrChildRemotePath(candidatePath: string, repoPath: string): boolean {
  const cand = normalizeRemotePathForCompare(candidatePath)
  const root = normalizeRemotePathForCompare(repoPath)
  if (!cand || !root) {
    return false
  }
  if (cand === root) {
    return true
  }
  return cand.startsWith(`${root}/`)
}

function readWorkspaceSessionActiveFromDb(
  db: SqliteDatabaseLike
): { readonly hostId: string | null; readonly worktreeId: string | null; readonly workspaceKey: string | null } {
  let hostId: string | null = null
  let worktreeId: string | null = null
  let workspaceKey: string | null = null

  try {
    const parts = queryBoundedRows<{ part_key?: unknown; payload?: unknown }>(
      db,
      `SELECT part_key, payload
       FROM profile_state_document_parts
       WHERE domain = 'workspaceSession'
         AND part_key IN (
           '["activeWorkspaceExecutionHostId"]',
           '["activeWorktreeId"]',
           '["activeWorkspaceKey"]'
         )`,
      [],
      { maxRows: 8, maxPayloadBytes: 32 * 1024 }
    )
    for (const row of parts.rows) {
      if (typeof row.part_key !== 'string' || typeof row.payload !== 'string') {
        continue
      }
      const value = nonEmptyString(safeJsonParse(row.payload))
      if (row.part_key === '["activeWorkspaceExecutionHostId"]') {
        hostId = value
      } else if (row.part_key === '["activeWorktreeId"]') {
        worktreeId = value
      } else if (row.part_key === '["activeWorkspaceKey"]') {
        workspaceKey = value
      }
    }
  } catch {
    // Table may not exist in older Orca versions; fall through to legacy document table.
  }

  if (hostId || worktreeId || workspaceKey) {
    return { hostId, worktreeId, workspaceKey }
  }

  try {
    const docs = queryBoundedRows<{ payload?: unknown }>(
      db,
      `SELECT payload FROM profile_state_documents WHERE domain = 'workspaceSession'`,
      [],
      { maxRows: 1, maxPayloadBytes: 512 * 1024 }
    )
    const raw = docs.rows[0]?.payload
    if (typeof raw === 'string') {
      const parsed = safeJsonParse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        return {
          hostId: nonEmptyString(rec.activeWorkspaceExecutionHostId),
          worktreeId: nonEmptyString(rec.activeWorktreeId),
          workspaceKey: nonEmptyString(rec.activeWorkspaceKey)
        }
      }
    }
  } catch {
    // Ignore missing table or corrupt payload.
  }

  return { hostId: null, worktreeId: null, workspaceKey: null }
}

function readHostFromRepoCatalogSnapshots(
  db: SqliteDatabaseLike,
  workspaceId: string
): string | null {
  const split = extractRepoAndPath(workspaceId)
  if (!split) {
    return null
  }
  try {
    const docs = queryBoundedRows<{ payload?: unknown }>(
      db,
      `SELECT payload FROM profile_state_documents WHERE domain = 'hostRepoCatalogSnapshots'`,
      [],
      { maxRows: 1, maxPayloadBytes: 512 * 1024 }
    )
    const raw = docs.rows[0]?.payload
    if (typeof raw !== 'string') {
      return null
    }
    const parsed = safeJsonParse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    const byRepoMatches: Array<{ readonly envId: string; readonly repoPath: string | null }> = []
    for (const [envId, snapshot] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanEnvId = envId.trim()
      if (!cleanEnvId || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        continue
      }
      const repos = (snapshot as { repos?: unknown }).repos
      if (!Array.isArray(repos)) {
        continue
      }
      for (const item of repos) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          continue
        }
        const rec = item as { id?: unknown; path?: unknown }
        if (nonEmptyString(rec.id) === split.repoId) {
          byRepoMatches.push({
            envId: cleanEnvId,
            repoPath: nonEmptyString(rec.path)
          })
          break
        }
      }
    }

    if (byRepoMatches.length === 1) {
      return `runtime:${byRepoMatches[0]!.envId}`
    }
    if (byRepoMatches.length > 1) {
      const pathMatches = byRepoMatches.filter(
        (m) => m.repoPath !== null && isSameOrChildRemotePath(split.remotePath, m.repoPath)
      )
      if (pathMatches.length === 1) {
        return `runtime:${pathMatches[0]!.envId}`
      }
    }
  } catch {
    // Non-fatal; catalog snapshot is an optional fallback.
  }
  return null
}

async function readJsonFileSafe(
  filePath: string,
  readTextFile: (target: string) => Promise<string>
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readTextFile(filePath)
    const parsed = safeJsonParse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

async function resolveEnvFromRemoteServerFiles(
  userDataDir: string,
  workspaceId: string,
  readTextFile: (target: string) => Promise<string>
): Promise<string | null> {
  const matchedEnvIds = new Set<string>()

  const tabSel = await readJsonFileSafe(path.join(userDataDir, REMOTE_TAB_SELECTION_FILE), readTextFile)
  if (tabSel && tabSel.servers && typeof tabSel.servers === 'object' && !Array.isArray(tabSel.servers)) {
    for (const [envId, wsMap] of Object.entries(tabSel.servers as Record<string, unknown>)) {
      const cleanEnvId = envId.trim()
      if (!cleanEnvId || !wsMap || typeof wsMap !== 'object' || Array.isArray(wsMap)) {
        continue
      }
      for (const wsKey of Object.keys(wsMap as Record<string, unknown>)) {
        if (workspaceIdsMatch(wsKey, workspaceId)) {
          matchedEnvIds.add(cleanEnvId)
          break
        }
      }
    }
  }

  if (matchedEnvIds.size === 1) {
    return `runtime:${[...matchedEnvIds][0]!}`
  }
  if (matchedEnvIds.size > 1) {
    return null
  }

  const lastSeen = await readJsonFileSafe(path.join(userDataDir, REMOTE_LAST_SEEN_FILE), readTextFile)
  if (lastSeen && lastSeen.servers && typeof lastSeen.servers === 'object' && !Array.isArray(lastSeen.servers)) {
    for (const [envId, serverRec] of Object.entries(lastSeen.servers as Record<string, unknown>)) {
      const cleanEnvId = envId.trim()
      if (!cleanEnvId || !serverRec || typeof serverRec !== 'object' || Array.isArray(serverRec)) {
        continue
      }
      const workspaces = (serverRec as { workspaces?: unknown }).workspaces
      if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) {
        continue
      }
      for (const wsKey of Object.keys(workspaces as Record<string, unknown>)) {
        if (workspaceIdsMatch(wsKey, workspaceId)) {
          matchedEnvIds.add(cleanEnvId)
          break
        }
      }
    }
  }

  if (matchedEnvIds.size === 1) {
    return `runtime:${[...matchedEnvIds][0]!}`
  }
  return null
}

/**
 * Resolves the owning remote `hostId` (`runtime:<envId>` or `ssh:<id>`) for a workspace
 * not present in `workspace.list()`. Never returns `'local'` and never guesses when ambiguous.
 */
export async function resolveUnindexedRemoteHostId(
  workspaceId: string,
  options: RemoteWorkspaceResolverOptions = {}
): Promise<string | null> {
  const cleanWorkspaceId = workspaceId.trim()
  if (!cleanWorkspaceId) {
    return null
  }

  const userDataDir = options.userDataDir ?? resolveOrcaUserDataDir()
  const profileDbPath = options.profileDbPath ?? resolveActiveProfileStateDb(userDataDir)
  const readTextFile = options.readTextFile ?? ((target: string) => readFile(target, 'utf8'))

  // 1. Authoritative active workspace host from `profile-state.db` (`workspaceSession`),
  //    plus fallback `hostRepoCatalogSnapshots` inside the same single read-only DB open.
  let catalogHostFallback: string | null = null
  if (profileDbPath) {
    const dbRes = await withReadOnlyDatabase(
      profileDbPath,
      (db) => {
        const active = readWorkspaceSessionActiveFromDb(db)
        if (
          active.hostId &&
          isRemoteHostId(active.hostId) &&
          (workspaceIdsMatch(active.worktreeId, cleanWorkspaceId) ||
            workspaceIdsMatch(active.workspaceKey, cleanWorkspaceId))
        ) {
          return { activeHostId: active.hostId, catalogHostId: null }
        }
        return {
          activeHostId: null,
          catalogHostId: readHostFromRepoCatalogSnapshots(db, cleanWorkspaceId)
        }
      },
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
        loader: options.sqliteLoader
      }
    )
    if (dbRes.ok) {
      if (dbRes.value.activeHostId) {
        return dbRes.value.activeHostId
      }
      catalogHostFallback = dbRes.value.catalogHostId
    }
  }

  // 2. Exact workspace key match in Orca's local remote-server tab/last-seen caches.
  const fromServerFiles = await resolveEnvFromRemoteServerFiles(
    userDataDir,
    cleanWorkspaceId,
    readTextFile
  )
  if (fromServerFiles) {
    return fromServerFiles
  }

  // 3. Unique repo ownership in `hostRepoCatalogSnapshots`.
  return catalogHostFallback
}

/**
 * Reads the currently selected remote chat `sessionId` for `(environmentId, workspaceId)`
 * from Orca's local `remote-server-tab-selection.json`. Returns `null` when the active tab
 * is not a chat session or no selection is cached locally.
 */
export async function readRemoteActiveSessionId(
  environmentId: string,
  workspaceId: string,
  options: RemoteWorkspaceResolverOptions = {}
): Promise<string | null> {
  const cleanEnvId = environmentId.trim()
  const cleanWsId = workspaceId.trim()
  if (!cleanEnvId || !cleanWsId) {
    return null
  }
  const userDataDir = options.userDataDir ?? resolveOrcaUserDataDir()
  const readTextFile = options.readTextFile ?? ((target: string) => readFile(target, 'utf8'))

  const parsed = await readJsonFileSafe(path.join(userDataDir, REMOTE_TAB_SELECTION_FILE), readTextFile)
  if (!parsed || !parsed.servers || typeof parsed.servers !== 'object' || Array.isArray(parsed.servers)) {
    return null
  }
  const serverEntry = (parsed.servers as Record<string, unknown>)[cleanEnvId]
  if (!serverEntry || typeof serverEntry !== 'object' || Array.isArray(serverEntry)) {
    return null
  }

  let wsSelection: Record<string, unknown> | null = null
  const serverMap = serverEntry as Record<string, unknown>
  if (serverMap[cleanWsId] && typeof serverMap[cleanWsId] === 'object' && !Array.isArray(serverMap[cleanWsId])) {
    wsSelection = serverMap[cleanWsId] as Record<string, unknown>
  } else {
    for (const [wsKey, value] of Object.entries(serverMap)) {
      if (value && typeof value === 'object' && !Array.isArray(value) && workspaceIdsMatch(wsKey, cleanWsId)) {
        wsSelection = value as Record<string, unknown>
        break
      }
    }
  }
  if (!wsSelection) {
    return null
  }

  const groups = wsSelection.groups
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) {
    return null
  }
  const groupMap = groups as Record<string, unknown>
  const activeGroupId = nonEmptyString(wsSelection.activeGroupId)
  let groupObj: Record<string, unknown> | null = null
  if (activeGroupId && groupMap[activeGroupId] && typeof groupMap[activeGroupId] === 'object') {
    groupObj = groupMap[activeGroupId] as Record<string, unknown>
  } else {
    const keys = Object.keys(groupMap)
    if (keys.length === 1 && groupMap[keys[0]!] && typeof groupMap[keys[0]!] === 'object') {
      groupObj = groupMap[keys[0]!] as Record<string, unknown>
    }
  }
  if (!groupObj) {
    return null
  }

  const activeTabId = nonEmptyString(groupObj.activeTabId)
  if (!activeTabId || !activeTabId.startsWith(STRUCTURED_SESSION_TAB_PREFIX)) {
    return null
  }
  const sessionId = activeTabId.slice(STRUCTURED_SESSION_TAB_PREFIX.length).trim()
  return sessionId.length > 0 ? sessionId : null
}
