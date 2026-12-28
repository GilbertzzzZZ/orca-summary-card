import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  SqliteReadCache,
  computeSqliteFingerprint,
  loadSqliteDriver,
  queryBoundedRows,
  resolveActiveProfileStateDb,
  resolveOrcaUserDataDir,
  resolveSessionDomainDb,
  withReadOnlyDatabase
} from '../../src/core/sqlite-readonly.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('loadSqliteDriver', () => {
  it('returns unavailable result without throwing when loader fails', async () => {
    const res = await loadSqliteDriver(async () => {
      throw new Error('module not found')
    })
    assert.equal(res.ok, false)
    assert.match(res.reason, /module not found/)
  })

  it('returns unavailable result when loaded module lacks DatabaseSync', async () => {
    const res = await loadSqliteDriver(async () => ({}))
    assert.equal(res.ok, false)
    assert.match(res.reason, /DatabaseSync/)
  })

  it('soft-fails in withReadOnlyDatabase when driver is unavailable', async () => {
    const res = await withReadOnlyDatabase(
      '/nonexistent/test.db',
      () => 'never',
      {
        loader: async () => {
          throw new Error('missing sqlite')
        }
      }
    )
    assert.equal(res.ok, false)
    assert.equal(res.unavailable, true)
    assert.match(res.reason, /missing sqlite/)
  })
})

describe('path resolution', () => {
  it('prioritizes ORCA_USER_DATA_PATH over platform defaults', () => {
    const customDir = '/custom/orca/data'
    assert.equal(
      resolveOrcaUserDataDir(
        { ORCA_USER_DATA_PATH: customDir },
        'darwin',
        '/Users/example'
      ),
      customDir
    )
    assert.equal(
      resolveOrcaUserDataDir({}, 'darwin', '/Users/example'),
      '/Users/example/Library/Application Support/orca'
    )
    assert.equal(
      resolveOrcaUserDataDir({ APPDATA: 'C:\\Users\\example\\AppData\\Roaming' }, 'win32', 'C:\\Users\\example'),
      'C:\\Users\\example\\AppData\\Roaming\\orca'
    )
    assert.equal(
      resolveOrcaUserDataDir({ XDG_CONFIG_HOME: '/xdg/cfg' }, 'linux', '/home/example'),
      '/xdg/cfg/orca'
    )
    assert.equal(
      resolveOrcaUserDataDir({}, 'linux', '/home/example'),
      '/home/example/.config/orca'
    )
  })

  it('resolves valid active profile DB and session domain DB', () => {
    const userDataDir = makeTempDir('orca-paths-')
    writeFileSync(
      path.join(userDataDir, 'orca-profile-index.json'),
      JSON.stringify({ schemaVersion: 1, activeProfileId: 'default_profile-1.0' })
    )
    assert.equal(
      resolveActiveProfileStateDb(userDataDir),
      path.join(userDataDir, 'profiles', 'default_profile-1.0', 'profile-state.db')
    )
    assert.equal(
      resolveSessionDomainDb(userDataDir),
      path.join(userDataDir, 'agent-session-domain.db')
    )
  })

  it('rejects path-traversal and invalid activeProfileId values', () => {
    const userDataDir = makeTempDir('orca-invalid-profile-')
    const invalidIds = ['../evil', 'a/b', 'a\\b', '..', '.', '.hidden', '', 'bad id']
    for (const activeProfileId of invalidIds) {
      writeFileSync(
        path.join(userDataDir, 'orca-profile-index.json'),
        JSON.stringify({ activeProfileId })
      )
      assert.equal(resolveActiveProfileStateDb(userDataDir), null, `should reject ${JSON.stringify(activeProfileId)}`)
    }
    mkdirSync(path.join(userDataDir, 'empty'))
    assert.equal(resolveActiveProfileStateDb(path.join(userDataDir, 'empty')), null)
  })
})

describe('WAL fingerprint and cache', () => {
  it('detects WAL-only changes while main .db remains unchanged and refreshes cache', async () => {
    const dir = makeTempDir('orca-wal-')
    const dbPath = path.join(dir, 'state.db')
    const writer = new DatabaseSync(dbPath)
    writer.exec('PRAGMA journal_mode = WAL;')
    writer.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);')
    writer.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('active', 'thread-1')
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE);')

    const initialMainStat = statSync(dbPath)
    const initialFingerprint = computeSqliteFingerprint(dbPath)

    let nowMs = 1_000
    let reads = 0
    const cache = new SqliteReadCache<string | null>({
      forceRecheckMs: 60_000,
      now: () => nowMs
    })

    const readActive = async (): Promise<string | null> => {
      const hit = cache.get(dbPath)
      if (hit.hit) {
        return hit.value
      }
      const fp = computeSqliteFingerprint(dbPath)
      reads += 1
      const res = await withReadOnlyDatabase(dbPath, (db) => {
        const result = queryBoundedRows<{ v: string }>(
          db,
          'SELECT v FROM kv WHERE k = ?',
          ['active']
        )
        return result.rows[0]?.v ?? null
      })
      assert.equal(res.ok, true)
      cache.set(dbPath, res.value, fp)
      return res.value
    }

    assert.equal(await readActive(), 'thread-1')
    assert.equal(reads, 1)

    // Cache hit before any WAL change.
    nowMs += 500
    assert.equal(await readActive(), 'thread-1')
    assert.equal(reads, 1)

    // Write a new value without checkpointing so only `-wal` changes.
    writer.prepare('UPDATE kv SET v = ? WHERE k = ?').run('thread-2-wal-only', 'active')
    const afterMainStat = statSync(dbPath)
    assert.equal(afterMainStat.size, initialMainStat.size)
    assert.equal(afterMainStat.mtimeMs, initialMainStat.mtimeMs)

    const updatedFingerprint = computeSqliteFingerprint(dbPath)
    assert.notEqual(updatedFingerprint, initialFingerprint)

    // Cache must notice the WAL fingerprint change and read the latest row.
    assert.equal(await readActive(), 'thread-2-wal-only')
    assert.equal(reads, 2)

    // Force recheck after TTL expires even if fingerprint is unchanged.
    nowMs += 60_000
    assert.equal(await readActive(), 'thread-2-wal-only')
    assert.equal(reads, 3)

    // Explicit invalidation forces a re-read immediately.
    cache.invalidate()
    assert.equal(await readActive(), 'thread-2-wal-only')
    assert.equal(reads, 4)

    // Sync read() helper reuses cached value until invalidated.
    let syncLoads = 0
    const syncRead = () =>
      cache.read(dbPath, () => {
        syncLoads += 1
        return 'sync-value'
      })
    cache.invalidate()
    assert.equal(syncRead(), 'sync-value')
    assert.equal(syncRead(), 'sync-value')
    assert.equal(syncLoads, 1)

    writer.close()
  })
})

describe('read-only enforcement and bounded queries', () => {
  it('opens with readOnly: true and default timeout 250ms, closing in finally', async () => {
    let receivedOptions: unknown = null
    let closed = false

    const res = await withReadOnlyDatabase(
      '/fake/path.db',
      () => 42,
      {
        loader: async () => ({
          DatabaseSync: class FakeDb {
            constructor(_path: string, options: unknown) {
              receivedOptions = options
            }
            prepare() {
              throw new Error('unused')
            }
            close() {
              closed = true
            }
          }
        })
      }
    )

    assert.equal(res.ok, true)
    assert.equal(res.value, 42)
    assert.deepEqual(receivedOptions, { readOnly: true, timeout: DEFAULT_BUSY_TIMEOUT_MS })
    assert.equal(DEFAULT_BUSY_TIMEOUT_MS, 250)
    assert.equal(closed, true)
  })

  it('rejects write operations inside withReadOnlyDatabase and still closes connection', async () => {
    const dir = makeTempDir('orca-ro-')
    const dbPath = path.join(dir, 'ro.db')
    const setup = new DatabaseSync(dbPath)
    setup.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL);')
    setup.prepare('INSERT INTO items (id, body) VALUES (?, ?)').run(1, 'hello')
    setup.close()

    const writeRes = await withReadOnlyDatabase(dbPath, (db) => {
      for (const _row of db.prepare('INSERT INTO items (id, body) VALUES (?, ?)').iterate(2, 'nope')) {
        // should fail before yielding
      }
      return 'written'
    })
    assert.equal(writeRes.ok, false)
    assert.match(writeRes.reason, /readonly/i)

    const verifyRes = await withReadOnlyDatabase(dbPath, (db) =>
      queryBoundedRows<{ id: number; body: string }>(db, 'SELECT id, body FROM items ORDER BY id')
    )
    assert.equal(verifyRes.ok, true)
    assert.deepEqual(
      verifyRes.value.rows.map((row) => ({ ...row })),
      [{ id: 1, body: 'hello' }]
    )
    assert.equal(verifyRes.value.truncated, false)

    // Also verify close() runs when fn throws.
    let closedOnError = false
    const errRes = await withReadOnlyDatabase(
      '/fake/path.db',
      () => {
        throw new Error('boom')
      },
      {
        loader: async () => ({
          DatabaseSync: class FakeDb {
            prepare() {
              throw new Error('unused')
            }
            close() {
              closedOnError = true
            }
          }
        })
      }
    )
    assert.equal(errRes.ok, false)
    assert.match(errRes.reason, /boom/)
    assert.equal(closedOnError, true)
  })

  it('truncates cleanly when exceeding maxRows or maxPayloadBytes', async () => {
    const dir = makeTempDir('orca-budget-')
    const dbPath = path.join(dir, 'budget.db')
    const setup = new DatabaseSync(dbPath)
    setup.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);')
    const insert = setup.prepare('INSERT INTO logs (id, payload) VALUES (?, ?)')
    const chunk = 'x'.repeat(200)
    for (let i = 1; i <= 10; i += 1) {
      insert.run(i, chunk)
    }
    setup.close()

    const rowCapRes = await withReadOnlyDatabase(dbPath, (db) =>
      queryBoundedRows<{ id: number; payload: string }>(
        db,
        'SELECT id, payload FROM logs ORDER BY id',
        [],
        { maxRows: 4, maxPayloadBytes: 1024 * 1024 }
      )
    )
    assert.equal(rowCapRes.ok, true)
    assert.equal(rowCapRes.value.rows.length, 4)
    assert.equal(rowCapRes.value.truncated, true)
    assert.ok(rowCapRes.value.bytesRead > 0)

    const exactRes = await withReadOnlyDatabase(dbPath, (db) =>
      queryBoundedRows<{ id: number; payload: string }>(
        db,
        'SELECT id, payload FROM logs ORDER BY id',
        [],
        { maxRows: 10, maxPayloadBytes: 1024 * 1024 }
      )
    )
    assert.equal(exactRes.ok, true)
    assert.equal(exactRes.value.rows.length, 10)
    assert.equal(exactRes.value.truncated, false)

    const byteCapRes = await withReadOnlyDatabase(dbPath, (db) =>
      queryBoundedRows<{ id: number; payload: string }>(
        db,
        'SELECT id, payload FROM logs ORDER BY id',
        [],
        { maxRows: 200, maxPayloadBytes: 500 }
      )
    )
    assert.equal(byteCapRes.ok, true)
    assert.ok(byteCapRes.value.rows.length > 0 && byteCapRes.value.rows.length < 10)
    assert.equal(byteCapRes.value.truncated, true)
    assert.ok(byteCapRes.value.bytesRead <= 500)
  })

  it('never materializes an oversized (maxRows + 1)-th row when detecting truncation', async () => {
    const dir = makeTempDir('orca-no-oversized-read-')
    const dbPath = path.join(dir, 'big-next-row.db')
    const setup = new DatabaseSync(dbPath)
    setup.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT NOT NULL);')
    const insert = setup.prepare('INSERT INTO blobs (id, body) VALUES (?, ?)')
    insert.run(1, 'small-row')
    insert.run(2, 'Z'.repeat(1_024 * 1_024))
    setup.close()

    let observedMaxRowSize = 0
    const res = await withReadOnlyDatabase(dbPath, (realDb) => {
      const spiedDb = {
        prepare(sql: string) {
          const stmt = realDb.prepare(sql)
          return {
            *iterate(...params: Parameters<typeof stmt.iterate>) {
              for (const row of stmt.iterate(...params)) {
                const body = (row as { body?: unknown }).body
                if (typeof body === 'string') {
                  observedMaxRowSize = Math.max(observedMaxRowSize, body.length)
                }
                yield row
              }
            }
          }
        },
        close() {
          realDb.close()
        }
      }
      return queryBoundedRows<{ id: number; body: string }>(
        spiedDb,
        '-- leading line comment\n/* block comment */ SELECT id, body FROM blobs ORDER BY id -- trailing comment',
        [],
        { maxRows: 1, maxPayloadBytes: 1024 }
      )
    })

    assert.equal(res.ok, true)
    assert.equal(res.value.rows.length, 1)
    assert.equal(res.value.rows[0]?.body, 'small-row')
    assert.equal(res.value.truncated, true)
    assert.ok(observedMaxRowSize < 100, `oversized row #2 should never be materialized, got ${observedMaxRowSize}`)
  })
})
