import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_BUSY_TIMEOUT_MS = 250
export const DEFAULT_MAX_ROWS = 200
export const DEFAULT_MAX_PAYLOAD_BYTES = 512 * 1024
export const DEFAULT_FORCE_RECHECK_MS = 30_000

const PROFILE_INDEX_FILE = 'orca-profile-index.json'
const PROFILE_STATE_DB_FILE = 'profile-state.db'
const SESSION_DOMAIN_DB_FILE = 'agent-session-domain.db'
const SAFE_PROFILE_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

export type SqliteParam = null | number | bigint | string | ArrayBufferView
export type SqliteRow = Record<string, unknown>

export interface SqliteStatementLike {
  iterate(...params: SqliteParam[]): Iterable<SqliteRow>
}

export interface SqliteDatabaseOptions {
  readonly readOnly: true
  readonly timeout: number
}

export interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike
  close(): void
}

export interface SqliteDatabaseConstructor {
  new (dbPath: string, options?: SqliteDatabaseOptions): SqliteDatabaseLike
}

export interface SqliteDriverModule {
  readonly DatabaseSync: SqliteDatabaseConstructor
}

export type SqliteDriverResult =
  | { readonly ok: true; readonly driver: SqliteDriverModule }
  | { readonly ok: false; readonly reason: string }

export type SqliteDriverLoader = () => Promise<unknown>

let cachedDefaultDriverPromise: Promise<SqliteDriverResult> | null = null

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isDriverModule(mod: unknown): mod is SqliteDriverModule {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    typeof (mod as Record<string, unknown>).DatabaseSync === 'function'
  )
}

async function probeDriver(loader: SqliteDriverLoader): Promise<SqliteDriverResult> {
  try {
    const mod = await loader()
    if (!isDriverModule(mod)) {
      return { ok: false, reason: 'node:sqlite module does not export DatabaseSync' }
    }
    return { ok: true, driver: mod }
  } catch (err) {
    return { ok: false, reason: `node:sqlite unavailable: ${toErrorMessage(err)}` }
  }
}

/**
 * Lazily probes and caches `node:sqlite` via dynamic import so runtimes without
 * it degrade gracefully instead of failing plugin startup.
 */
export async function loadSqliteDriver(loader?: SqliteDriverLoader): Promise<SqliteDriverResult> {
  if (loader) {
    return probeDriver(loader)
  }
  if (!cachedDefaultDriverPromise) {
    cachedDefaultDriverPromise = probeDriver(() => import('node:sqlite'))
  }
  return cachedDefaultDriverPromise
}

/**
 * Resolves Orca's userData directory, prioritizing `ORCA_USER_DATA_PATH` before
 * falling back to standard platform paths.
 */
export function resolveOrcaUserDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const override = env.ORCA_USER_DATA_PATH?.trim()
  if (override) {
    return override
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'orca')
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming')
    return path.win32.join(appData, 'orca')
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.posix.join(home, '.config')
  return path.posix.join(xdgConfig, 'orca')
}

/**
 * Reads `orca-profile-index.json` and returns `profiles/<activeProfileId>/profile-state.db`,
 * rejecting missing, malformed, or unsafe profile IDs.
 */
export function resolveActiveProfileStateDb(userDataDir: string): string | null {
  try {
    const raw = readFileSync(path.join(userDataDir, PROFILE_INDEX_FILE), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) {
      return null
    }
    const activeProfileId = (parsed as Record<string, unknown>).activeProfileId
    if (typeof activeProfileId !== 'string' || !SAFE_PROFILE_ID_RE.test(activeProfileId)) {
      return null
    }
    return path.join(userDataDir, 'profiles', activeProfileId, PROFILE_STATE_DB_FILE)
  } catch {
    return null
  }
}

export function resolveSessionDomainDb(userDataDir: string): string {
  return path.join(userDataDir, SESSION_DOMAIN_DB_FILE)
}

function statStamp(filePath: string): string {
  try {
    const stat = statSync(filePath)
    return `${stat.size}:${stat.mtimeMs}`
  } catch {
    return ''
  }
}

/**
 * Computes a combined main + WAL fingerprint (`${main}|${wal}`) so commits
 * living exclusively in `-wal` are never missed.
 */
export function computeSqliteFingerprint(dbPath: string): string {
  return `${statStamp(dbPath)}|${statStamp(`${dbPath}-wal`)}`
}

export interface SqliteReadCacheOptions {
  readonly forceRecheckMs?: number
  readonly now?: () => number
  readonly fingerprint?: (dbPath: string) => string
}

interface CacheEntry<T> {
  readonly dbPath: string
  readonly fingerprint: string
  readonly checkedAt: number
  readonly value: T
}

export type SqliteCacheLookup<T> =
  | { readonly hit: true; readonly value: T }
  | { readonly hit: false }

/**
 * Lightweight fingerprint-based read cache with periodic forced recheck and
 * explicit invalidation on workspace, session, or profile switches.
 */
export class SqliteReadCache<T> {
  private readonly forceRecheckMs: number
  private readonly nowFn: () => number
  private readonly fingerprintFn: (dbPath: string) => string
  private entry: CacheEntry<T> | null = null

  constructor(options: SqliteReadCacheOptions = {}) {
    this.forceRecheckMs = options.forceRecheckMs ?? DEFAULT_FORCE_RECHECK_MS
    this.nowFn = options.now ?? Date.now
    this.fingerprintFn = options.fingerprint ?? computeSqliteFingerprint
  }

  get(dbPath: string): SqliteCacheLookup<T> {
    if (!this.entry || this.entry.dbPath !== dbPath) {
      return { hit: false }
    }
    const fingerprint = this.fingerprintFn(dbPath)
    const now = this.nowFn()
    if (
      this.entry.fingerprint === fingerprint &&
      now - this.entry.checkedAt < this.forceRecheckMs
    ) {
      return { hit: true, value: this.entry.value }
    }
    return { hit: false }
  }

  set(dbPath: string, value: T, fingerprint?: string): void {
    this.entry = {
      dbPath,
      fingerprint: fingerprint ?? this.fingerprintFn(dbPath),
      checkedAt: this.nowFn(),
      value
    }
  }

  read(dbPath: string, loader: () => T): T {
    const cached = this.get(dbPath)
    if (cached.hit) {
      return cached.value
    }
    const fingerprint = this.fingerprintFn(dbPath)
    const value = loader()
    this.set(dbPath, value, fingerprint)
    return value
  }

  invalidate(): void {
    this.entry = null
  }
}

export interface ReadOnlyDatabaseOptions {
  readonly timeoutMs?: number
  readonly loader?: SqliteDriverLoader
}

export type ReadOnlyDbResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string; readonly unavailable?: boolean }

function isClosedWalDatabaseFile(dbPath: string): boolean {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file:')) {
    return false
  }
  if (existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`)) {
    return false
  }
  let fd: number | null = null
  try {
    fd = openSync(dbPath, 'r')
    const header = Buffer.alloc(20)
    const bytesRead = readSync(fd, header, 0, 20, 0)
    if (bytesRead < 20) {
      return false
    }
    // SQLite header: magic "SQLite format 3\0" and write/read version bytes 18 & 19 === 2 for WAL mode.
    return (
      header.subarray(0, 16).toString('utf8') === 'SQLite format 3\0' &&
      header[18] === 2 &&
      header[19] === 2
    )
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Opens a strictly read-only SQLite connection with a short busy timeout and
 * guarantees closure in `finally` before returning.
 * For closed WAL-mode databases without companion `-wal`/`-shm` files, opens via
 * an immutable read-only URI so SQLite never creates `-wal` or `-shm` sidecars.
 */
export async function withReadOnlyDatabase<T>(
  dbPath: string,
  fn: (db: SqliteDatabaseLike) => T,
  options: ReadOnlyDatabaseOptions = {}
): Promise<ReadOnlyDbResult<T>> {
  const driverResult = await loadSqliteDriver(options.loader)
  if (!driverResult.ok) {
    return { ok: false, reason: driverResult.reason, unavailable: true }
  }

  const timeout = options.timeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
  const openTarget = isClosedWalDatabaseFile(dbPath)
    ? `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`
    : dbPath
  let db: SqliteDatabaseLike | null = null
  try {
    db = new driverResult.driver.DatabaseSync(openTarget, { readOnly: true, timeout })
    const value = fn(db)
    return { ok: true, value }
  } catch (err) {
    return { ok: false, reason: toErrorMessage(err) }
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // Best-effort close; never mask the query result or original error.
      }
    }
  }
}

export interface QueryBudget {
  readonly maxRows?: number
  readonly maxPayloadBytes?: number
}

export interface BoundedQueryResult<T extends SqliteRow = SqliteRow> {
  readonly rows: T[]
  readonly truncated: boolean
  readonly bytesRead: number
}

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) {
    return 4
  }
  switch (typeof value) {
    case 'string':
      return Buffer.byteLength(value, 'utf8')
    case 'number':
      return 8
    case 'bigint':
      return value.toString().length
    case 'boolean':
      return 5
    default:
      if (ArrayBuffer.isView(value)) {
        return value.byteLength
      }
      try {
        return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
      } catch {
        return 0
      }
  }
}

function estimateRowBytes(row: SqliteRow): number {
  let total = 2
  for (const [key, value] of Object.entries(row)) {
    total += Buffer.byteLength(key, 'utf8') + 4 + estimateValueBytes(value)
  }
  return total
}

function stripLeadingSqlComments(sql: string): string {
  let rest = sql.trimStart()
  while (rest.length > 0) {
    if (rest.startsWith('--')) {
      const nl = rest.indexOf('\n')
      rest = nl === -1 ? '' : rest.slice(nl + 1).trimStart()
      continue
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/', 2)
      rest = end === -1 ? '' : rest.slice(end + 2).trimStart()
      continue
    }
    break
  }
  return rest
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/, '')
}

function isWrappableSelect(trimmedSql: string): boolean {
  const withoutLeading = stripLeadingSqlComments(trimmedSql)
  return /^(?:SELECT|WITH)\b/i.test(withoutLeading) && !trimmedSql.includes(';')
}

/**
 * Iterates query results row-by-row and stops immediately once either the row
 * count or payload byte budget is exceeded. For SELECT/WITH queries (including
 * queries with leading/trailing SQL comments), enforces SQL-level `LIMIT` and a
 * 0-payload `SELECT 1 ... LIMIT 1 OFFSET ?` probe so an oversized `(maxRows + 1)`-th
 * row is never materialized into memory.
 */
export function queryBoundedRows<T extends SqliteRow = SqliteRow>(
  db: SqliteDatabaseLike,
  sql: string,
  params: readonly SqliteParam[] = [],
  budget: QueryBudget = {}
): BoundedQueryResult<T> {
  const maxRows = Math.max(0, Math.floor(budget.maxRows ?? DEFAULT_MAX_ROWS))
  const maxPayloadBytes = Math.max(
    0,
    Math.floor(budget.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES)
  )

  const trimmedSql = stripTrailingSemicolon(sql)
  const rows: T[] = []
  let bytesRead = 0
  let truncated = false

  if (isWrappableSelect(trimmedSql)) {
    if (maxRows > 0) {
      const boundedStmt = db.prepare(`SELECT * FROM (\n${trimmedSql}\n) LIMIT ?`)
      for (const row of boundedStmt.iterate(...params, maxRows)) {
        const rowBytes = estimateRowBytes(row)
        if (bytesRead + rowBytes > maxPayloadBytes) {
          truncated = true
          break
        }
        rows.push(row as T)
        bytesRead += rowBytes
      }
    }

    if (!truncated && rows.length === maxRows) {
      const probeStmt = db.prepare(`SELECT 1 AS _more FROM (\n${trimmedSql}\n) LIMIT 1 OFFSET ?`)
      for (const _probe of probeStmt.iterate(...params, maxRows)) {
        truncated = true
        break
      }
    }

    return { rows, truncated, bytesRead }
  }

  const stmt = db.prepare(sql)
  for (const row of stmt.iterate(...params)) {
    if (rows.length >= maxRows) {
      truncated = true
      break
    }
    const rowBytes = estimateRowBytes(row)
    if (bytesRead + rowBytes > maxPayloadBytes) {
      truncated = true
      break
    }
    rows.push(row as T)
    bytesRead += rowBytes
  }

  return { rows, truncated, bytesRead }
}
