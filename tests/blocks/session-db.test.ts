import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import {
  probeSessionDbSchema,
  readJournalChatState,
  SessionDbReader
} from '../../src/blocks/tasks-and-threads/session-db.ts'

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

function createSyntheticSessionDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      workspace_id TEXT,
      epoch TEXT,
      last_sequence INTEGER,
      context_boundary INTEGER
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      sequence_index INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      root INTEGER NOT NULL DEFAULT 1,
      kind TEXT,
      producer_agent_id TEXT,
      producer_parent_ref TEXT,
      lifecycle_state TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE journal_item_subagent_names (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      subagent_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      sequence_index INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0
    );
  `)
  return db
}

describe('Block 4 (Batch 5.1): SessionDbReader', () => {
  it('opens read-only, probes schema, reads journal_chat_state, and invalidates on WAL-only writes without creating locks', async () => {
    const dir = makeTempDir('session-db-test-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSyntheticSessionDb(dbPath)
    try {
      writer
        .prepare(
          'INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, context_boundary) VALUES (?, ?, ?, ?, ?)'
        )
        .run('sess-1', 'ws-1', '01a2bd70-0da6-7362-87e9-0fbd732f6737', 14, 5)

      let readerCalls = 0
      let nowMs = 1_000
      const reader = new SessionDbReader({
        dbPath,
        now: () => nowMs
      })

      const first = await reader.readSessionCycle('sess-1', (ctx) => {
        readerCalls += 1
        assert.equal(ctx.schema.hasChatState, true)
        assert.equal(ctx.schema.hasJournalItems, true)
        assert.equal(ctx.schema.hasSessionRecords, true)
        assert.equal(ctx.schema.hasSubagentNames, true)
        assert.equal(ctx.schema.hasProducerParent, true)
        return ctx.chatState
      })

      assert.equal(first.ok, true)
      if (first.ok) {
        assert.equal(first.fromCache, false)
        assert.equal(first.value?.epoch, '01a2bd70-0da6-7362-87e9-0fbd732f6737')
        assert.equal(first.value?.contextBoundary, 5)
        assert.equal(first.value?.lastSequence, 14)
      }
      assert.equal(readerCalls, 1)

      // Second read with unchanged main + WAL fingerprint hits cache in 0 ms.
      nowMs += 2_500
      const second = await reader.readSessionCycle('sess-1', (ctx) => {
        readerCalls += 1
        return ctx.chatState
      })
      assert.equal(second.ok, true)
      if (second.ok) {
        assert.equal(second.fromCache, true)
        assert.equal(second.value?.contextBoundary, 5)
      }
      assert.equal(readerCalls, 1)

      // WAL-only commit (no checkpoint) updates -wal fingerprint and invalidates cache.
      const beforeMainSize = statSync(dbPath).size
      writer
        .prepare('UPDATE journal_chat_state SET context_boundary = ?, last_sequence = ? WHERE session_id = ?')
        .run(10, 20, 'sess-1')
      assert.equal(statSync(dbPath).size, beforeMainSize)

      nowMs += 2_500
      const third = await reader.readSessionCycle('sess-1', (ctx) => {
        readerCalls += 1
        return ctx.chatState
      })
      assert.equal(third.ok, true)
      if (third.ok) {
        assert.equal(third.fromCache, false)
        assert.equal(third.value?.contextBoundary, 10)
        assert.equal(third.value?.lastSequence, 20)
      }
      assert.equal(readerCalls, 2)

      // Ensure read-only connection strictly forbids writes.
      const writeAttempt = await reader.readSessionCycle(
        'sess-1',
        (ctx) => {
          for (const _row of ctx.db.prepare('DELETE FROM journal_chat_state').iterate()) {
            // Execute lazy iterator to trigger SQLite readonly error.
          }
          return true
        },
        { force: true }
      )
      assert.equal(writeAttempt.ok, false)
    } finally {
      writer.close()
    }

    // After the last writer closes (leaving only `.db`), a read-only open MUST NOT create -wal/-shm files!
    const beforeFiles = readdirSync(dir).sort()
    assert.deepEqual(beforeFiles, ['agent-session-domain.db'])
    const closedReader = new SessionDbReader({ dbPath })
    const closedRead = await closedReader.readSessionCycle('sess-1', (ctx) => ctx.chatState)
    assert.equal(closedRead.ok, true)
    if (closedRead.ok) {
      assert.equal(closedRead.value?.epoch, '01a2bd70-0da6-7362-87e9-0fbd732f6737')
    }
    const afterFiles = readdirSync(dir).sort()
    assert.deepEqual(afterFiles, ['agent-session-domain.db'])
  })

  it('soft-degrades on schema mismatch, missing DB file, or missing node:sqlite driver', async () => {
    const dir = makeTempDir('session-db-schema-')
    const missingReader = new SessionDbReader({
      dbPath: path.join(dir, 'nonexistent.db')
    })
    const missingRes = await missingReader.readSessionCycle('sess-1', () => 'nope')
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) {
      assert.equal(missingRes.unavailable, true)
    }

    // Minimal DB with incompatible schema probes cleanly without throwing.
    const partialDbPath = path.join(dir, 'partial.db')
    const writer = new DatabaseSync(partialDbPath)
    writer.exec('CREATE TABLE unrelated_table (id INTEGER PRIMARY KEY);')
    writer.close()

    const partialReader = new SessionDbReader({ dbPath: partialDbPath })
    const probed = await partialReader.readSessionCycle('sess-1', (ctx) => ({
      schema: ctx.schema,
      chatState: ctx.chatState,
      directProbe: probeSessionDbSchema(ctx.db),
      directState: readJournalChatState(ctx.db, 'sess-1')
    }))
    assert.equal(probed.ok, true)
    if (probed.ok) {
      assert.equal(probed.value.schema.hasChatState, false)
      assert.equal(probed.value.schema.hasJournalItems, false)
      assert.equal(probed.value.schema.hasSessionRecords, false)
      assert.equal(probed.value.schema.hasSubagentNames, false)
      assert.equal(probed.value.chatState, null)
    }

    // Driver unavailable degrades cleanly with unavailable: true.
    const noDriverReader = new SessionDbReader({
      dbPath: partialDbPath,
      loader: async () => {
        throw new Error('node:sqlite disabled')
      }
    })
    const noDriverRes = await noDriverReader.readSessionCycle('sess-1', () => true)
    assert.equal(noDriverRes.ok, false)
    if (!noDriverRes.ok) {
      assert.equal(noDriverRes.unavailable, true)
    }
  })
})
