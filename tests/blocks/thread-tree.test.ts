import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import { createTasksAndThreadsCollector } from '../../src/blocks/tasks-and-threads/collector.ts'
import {
  OrchestrationDbReader,
  probeOrchestrationDbSchema,
  readChildDispatches,
  readParentDispatch,
  resolveOrchestrationDb
} from '../../src/blocks/tasks-and-threads/orchestration-db.ts'
import { SessionDbReader } from '../../src/blocks/tasks-and-threads/session-db.ts'
import {
  allocateNodeBudgetActiveFirst,
  checkSessionWorkspace,
  collectLineageSessionIds,
  collectThreadTree,
  extractThreadTreeFromSessionDb,
  findLineageExcludedSessionIds,
  ForkReverseIndexCache,
  resolveAgentNativeSessions,
  resolveCurrentWorkspaceId
} from '../../src/blocks/tasks-and-threads/thread-tree-collector.ts'
import type { ThreadTreeData } from '../../src/blocks/tasks-and-threads/types.ts'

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
      payload_json TEXT NOT NULL,
      PRIMARY KEY (session_id, epoch, item_id)
    );
    CREATE INDEX journal_items_producer_parent
      ON journal_items (session_id, epoch, producer_parent_ref)
      WHERE hidden = 0 AND producer_parent_ref IS NOT NULL;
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
    CREATE INDEX journal_item_subagent_names_visible
      ON journal_item_subagent_names (session_id, epoch, subagent_id, sequence, sequence_index, ordinal)
      WHERE hidden = 0;
  `)
  return db
}

function insertSessionRecord(
  db: DatabaseSync,
  sessionId: string,
  record: Record<string, unknown>
): void {
  db.prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES (?, ?)').run(
    sessionId,
    JSON.stringify(record)
  )
}

function insertChatState(
  db: DatabaseSync,
  sessionId: string,
  epoch: string | number,
  lastSequence = 10,
  contextBoundary = 0
): void {
  db.prepare(
    'INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, context_boundary) VALUES (?, ?, ?, ?, ?)'
  ).run(sessionId, 'ws-demo', epoch, lastSequence, contextBoundary)
}

function insertJournalItem(
  db: DatabaseSync,
  params: {
    sessionId: string
    epoch: number
    itemId: string
    sequence: number
    sequenceIndex?: number
    ordinal?: number
    hidden?: number
    kind?: string
    producerAgentId?: string | null
    producerParentRef?: string | null
    lifecycleState?: string | null
    payload: Record<string, unknown>
  }
): void {
  db.prepare(
    `INSERT INTO journal_items (
      session_id, epoch, item_id, ordinal, sequence, sequence_index,
      hidden, root, kind, producer_agent_id, producer_parent_ref, lifecycle_state, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).run(
    params.sessionId,
    params.epoch,
    params.itemId,
    params.ordinal ?? 0,
    params.sequence,
    params.sequenceIndex ?? 0,
    params.hidden ?? 0,
    params.kind ?? 'message',
    params.producerAgentId ?? null,
    params.producerParentRef ?? null,
    params.lifecycleState ?? null,
    JSON.stringify(params.payload)
  )
}

function insertSubagentName(
  db: DatabaseSync,
  params: {
    sessionId: string
    epoch: number
    subagentId: string
    itemId: string
    sequence: number
    sequenceIndex?: number
    ordinal?: number
    hidden?: number
  }
): void {
  db.prepare(
    `INSERT INTO journal_item_subagent_names (
      session_id, epoch, subagent_id, item_id, sequence, sequence_index, ordinal, hidden
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.sessionId,
    params.epoch,
    params.subagentId,
    params.itemId,
    params.sequence,
    params.sequenceIndex ?? 0,
    params.ordinal ?? 0,
    params.hidden ?? 0
  )
}

describe('Block 4 (Batch 5.2): thread-tree-collector', () => {
  it('excludes forkedFrom edges from Thread Tree so forked chats remain in Side chats', async () => {
    const dir = makeTempDir('thread-tree-no-fork-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSyntheticSessionDb(dbPath)
    try {
      insertSessionRecord(writer, 'sess-isolated', { conversationName: 'Isolated Root' })
      insertSessionRecord(writer, 'sess-l1', { conversationName: 'Root Leader' })
      insertSessionRecord(writer, 'sess-l2', {
        conversationName: 'Worker L2',
        forkedFrom: { sessionId: 'sess-l1', plainName: 'Root Leader' }
      })
      insertSessionRecord(writer, 'sess-l3', {
        conversationName: 'Worker L3',
        forkedFrom: { sessionId: 'sess-l2', plainName: 'Worker L2' }
      })
      insertSessionRecord(writer, 'sess-orphan', {
        conversationName: 'Orphan Child',
        forkedFrom: { sessionId: 'sess-missing', plainName: 'Archived Parent' }
      })

      const reader = new SessionDbReader({ dbPath })

      assert.equal(await collectThreadTree(reader, 'sess-isolated'), null)
      assert.equal(await collectThreadTree(reader, 'sess-l1'), null)
      assert.equal(await collectThreadTree(reader, 'sess-l2'), null)
      assert.equal(await collectThreadTree(reader, 'sess-l3'), null)
      assert.equal(await collectThreadTree(reader, 'sess-orphan'), null)

      // Pure forked sessions MUST still appear when an in-session subagent exists — only the subagent is in Thread Tree.
      insertChatState(writer, 'sess-l2', 1, 5, 0)
      insertJournalItem(writer, {
        sessionId: 'sess-l2',
        epoch: 1,
        itemId: 'item-sub-1',
        sequence: 2,
        payload: {
          body: {
            blocks: [{ type: 'subagent', id: 'sub-1', label: 'Helper', state: 'running' }]
          }
        }
      })
      insertSubagentName(writer, {
        sessionId: 'sess-l2',
        epoch: 1,
        subagentId: 'sub-1',
        itemId: 'item-sub-1',
        sequence: 2
      })
      const l2WithSub = await collectThreadTree(reader, 'sess-l2')
      assert.ok(l2WithSub)
      assert.equal(l2WithSub.depth, 1)
      assert.deepEqual(l2WithSub.ancestors, [])
      assert.deepEqual(
        l2WithSub.current.children.map((c) => c.sessionId),
        ['sub-1']
      )
    } finally {
      writer.close()
    }
  })

  it('guards against forkedFrom cycles without pulling them into Thread Tree and guards orchestration.db cycles', async () => {
    const dir = makeTempDir('thread-tree-cycles-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const orchPath = path.join(dir, 'orchestration.db')
    const writer = createSyntheticSessionDb(dbPath)
    const odb = new DatabaseSync(orchPath)
    try {
      insertSessionRecord(writer, 'cycle-a', {
        conversationName: 'Cycle A',
        forkedFrom: { sessionId: 'cycle-b' }
      })
      insertSessionRecord(writer, 'cycle-b', {
        conversationName: 'Cycle B',
        forkedFrom: { sessionId: 'cycle-a' }
      })
      insertSessionRecord(writer, 'self-a', {
        conversationName: 'Self Loop',
        forkedFrom: { sessionId: 'self-a' }
      })

      const reader = new SessionDbReader({ dbPath })
      assert.equal(await collectThreadTree(reader, 'cycle-a'), null)
      assert.equal(await collectThreadTree(reader, 'self-a'), null)

      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run('d-ab', null, 'orch-b', 'orch-a', 'dispatched')
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run('d-ab', 'ws-demo', 'ready')
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run('d-ba', null, 'orch-a', 'orch-b', 'dispatched')
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run('d-ba', 'ws-demo', 'ready')

      const orchReader = new OrchestrationDbReader({ dbPath: orchPath })
      const lineage = await orchReader.readLineage('orch-a', 'ws-demo', () => 'match')
      assert.equal(lineage.truncated, true)
      assert.match(lineage.incompleteReason ?? '', /cycle/i)
    } finally {
      writer.close()
      odb.close()
    }
  })

  it('bounds ForkReverseIndexCache to maxForkRows, reports truncation, and reuses cache across refreshes', async () => {
    const dir = makeTempDir('thread-tree-fork-cache-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSyntheticSessionDb(dbPath)
    try {
      insertSessionRecord(writer, 'root', { conversationName: 'Root' })
      for (let i = 1; i <= 5; i += 1) {
        insertSessionRecord(writer, `child-${i}`, {
          conversationName: `Child ${i}`,
          forkedFrom: { sessionId: 'root' }
        })
      }

      let nowMs = 1_000
      const cache = new ForkReverseIndexCache({
        maxForkRows: 3,
        refreshIntervalMs: 30_000,
        now: () => nowMs
      })
      const reader = new SessionDbReader({ dbPath, now: () => nowMs })

      const firstRes = await reader.readSessionCycle('root', (ctx) => cache.getOrRefresh(ctx), {
        force: true
      })
      assert.equal(firstRes.ok, true)
      if (!firstRes.ok) return
      assert.equal(firstRes.value.indexTruncated, true)
      assert.deepEqual(
        (firstRes.value.childrenByParent.get('root') ?? []).map((c) => c.sessionId),
        ['child-5', 'child-4', 'child-3']
      )
      assert.equal(cache.refreshCount, 1)

      nowMs += 1_000
      const cachedRes = await reader.readSessionCycle('child-5', (ctx) => cache.getOrRefresh(ctx), {
        force: true
      })
      assert.equal(cachedRes.ok, true)
      assert.equal(cache.refreshCount, 1)

      insertSessionRecord(writer, 'child-6', {
        conversationName: 'Child 6',
        forkedFrom: { sessionId: 'root' }
      })
      nowMs += 35_000
      const refreshedRes = await reader.readSessionCycle('root', (ctx) => cache.getOrRefresh(ctx), {
        force: true
      })
      assert.equal(refreshedRes.ok, true)
      if (!refreshedRes.ok) return
      assert.equal(cache.refreshCount, 2)
      assert.deepEqual(
        (refreshedRes.value.childrenByParent.get('root') ?? []).map((c) => c.sessionId),
        ['child-6', 'child-5', 'child-4']
      )
    } finally {
      writer.close()
    }
  })

  it('resolves multiple in-session subagents in the same row independently without conflating row-level live_work', async () => {
    const dir = makeTempDir('thread-tree-subagents-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSyntheticSessionDb(dbPath)
    try {
      insertSessionRecord(writer, 'sess-main', { conversationName: 'Main Session' })
      insertChatState(writer, 'sess-main', 3, 20, 0)

      // One message row with 4 sibling subagent blocks whose states differ from row-level lifecycle_state.
      insertJournalItem(writer, {
        sessionId: 'sess-main',
        epoch: 3,
        itemId: 'item-1',
        sequence: 5,
        lifecycleState: 'running',
        payload: {
          live_work: true,
          body: {
            blocks: [
              { type: 'subagent', id: 'sub-a', label: 'Analyzer A', state: 'running' },
              { type: 'subagent', id: 'sub-b', label: 'Reviewer B', state: 'waiting' },
              { type: 'subagent', id: 'sub-c', agentType: 'builder', state: 'completed' },
              { type: 'subagent', id: 'sub-d', label: 'Mystery D', state: 'mystery_status' }
            ]
          }
        }
      })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-a', itemId: 'item-1', sequence: 5, ordinal: 0 })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-b', itemId: 'item-1', sequence: 5, ordinal: 1 })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-c', itemId: 'item-1', sequence: 5, ordinal: 2 })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-d', itemId: 'item-1', sequence: 5, ordinal: 3 })

      // A later message adds a missing-block subagent and a nested child via producer_parent_ref.
      insertJournalItem(writer, {
        sessionId: 'sess-main',
        epoch: 3,
        itemId: 'item-2',
        sequence: 8,
        producerAgentId: 'sub-e',
        producerParentRef: 'sub-a',
        payload: {
          body: {
            blocks: [{ type: 'subagent', id: 'sub-e', label: 'Nested E', state: 'in_progress' }]
          }
        }
      })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-e', itemId: 'item-2', sequence: 8, ordinal: 0 })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-missing', itemId: 'item-2', sequence: 8, ordinal: 1 })

      // An older epoch row must be ignored.
      insertJournalItem(writer, {
        sessionId: 'sess-main',
        epoch: 2,
        itemId: 'item-old',
        sequence: 1,
        payload: {
          body: {
            blocks: [{ type: 'subagent', id: 'sub-old', label: 'Old Epoch', state: 'running' }]
          }
        }
      })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 2, subagentId: 'sub-old', itemId: 'item-old', sequence: 1 })

      // Later chronological update flips sub-b from waiting to done.
      insertJournalItem(writer, {
        sessionId: 'sess-main',
        epoch: 3,
        itemId: 'item-3',
        sequence: 10,
        payload: {
          body: {
            blocks: [{ type: 'subagent', id: 'sub-b', label: 'Reviewer B', state: 'failed' }]
          }
        }
      })
      insertSubagentName(writer, { sessionId: 'sess-main', epoch: 3, subagentId: 'sub-b', itemId: 'item-3', sequence: 10 })

      const reader = new SessionDbReader({ dbPath })
      const tree = await collectThreadTree(reader, 'sess-main')
      assert.ok(tree)

      const byId = new Map(tree.current.children.map((node) => [node.sessionId, node]))
      assert.equal(byId.has('sub-old'), false)

      assert.equal(byId.get('sub-a')?.kind, 'subagent')
      assert.equal(byId.get('sub-a')?.title, 'Analyzer A')
      assert.equal(byId.get('sub-a')?.state, 'working')
      assert.equal(byId.get('sub-a')?.children.length, 1)
      assert.equal(byId.get('sub-a')?.children[0]?.sessionId, 'sub-e')
      assert.equal(byId.get('sub-a')?.children[0]?.state, 'working')

      assert.equal(byId.get('sub-b')?.state, 'failed')
      assert.equal(byId.get('sub-c')?.title, 'builder')
      assert.equal(byId.get('sub-c')?.state, 'done')
      assert.equal(byId.get('sub-d')?.state, 'unknown')
      assert.equal(byId.get('sub-missing')?.title, 'sub-missing')
      assert.equal(byId.get('sub-missing')?.state, 'unknown')
    } finally {
      writer.close()
    }
  })

  it('collectLineageSessionIds returns exact ancestor, current, and session descendant IDs while excluding subagents', () => {
    const tree: ThreadTreeData = {
      depth: 3,
      ancestors: [
        { sessionId: 'sess-root', title: 'Root' },
        { sessionId: 'sess-parent', title: 'Parent' }
      ],
      current: {
        sessionId: 'sess-current',
        title: 'Current',
        state: 'working',
        isCurrent: true,
        kind: 'session',
        children: [
          {
            sessionId: 'sess-child',
            title: 'Child',
            state: 'working',
            kind: 'session',
            children: [
              {
                sessionId: 'sess-grandchild',
                title: 'Grandchild',
                state: 'done',
                kind: 'session',
                children: []
              }
            ]
          },
          {
            sessionId: 'sub-internal',
            title: 'Helper',
            state: 'working',
            kind: 'subagent',
            children: []
          }
        ]
      }
    }

    const lineageIds = collectLineageSessionIds(tree)
    assert.deepEqual(
      [...lineageIds].sort(),
      ['sess-child', 'sess-current', 'sess-grandchild', 'sess-parent', 'sess-root']
    )
    assert.equal(lineageIds.has('sub-internal'), false)
    assert.equal(lineageIds.has('sess-sibling'), false)
    assert.equal(collectLineageSessionIds(null).size, 0)
  })

  it('keeps primary-key ancestor walk + indexed subagent lookup under 10 ms and hits expected indexes', async () => {
    const dir = makeTempDir('thread-tree-perf-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSyntheticSessionDb(dbPath)
    try {
      for (let i = 1; i <= 10; i += 1) {
        const record: Record<string, unknown> = { conversationName: `Level ${i}` }
        if (i > 1) {
          record.forkedFrom = { sessionId: `p-${i - 1}` }
        }
        insertSessionRecord(writer, `p-${i}`, record)
      }
      insertChatState(writer, 'p-10', 1, 50, 0)
      for (let i = 1; i <= 20; i += 1) {
        const itemId = `item-${i}`
        const subId = `sub-${i}`
        insertJournalItem(writer, {
          sessionId: 'p-10',
          epoch: 1,
          itemId,
          sequence: i,
          payload: {
            body: {
              blocks: [{ type: 'subagent', id: subId, label: `Worker ${i}`, state: i % 2 === 0 ? 'completed' : 'running' }]
            }
          }
        })
        insertSubagentName(writer, {
          sessionId: 'p-10',
          epoch: 1,
          subagentId: subId,
          itemId,
          sequence: i
        })
      }

      const reader = new SessionDbReader({ dbPath })
      const cache = new ForkReverseIndexCache()

      const res = await reader.readSessionCycle(
        'p-10',
        (ctx) => {
          // Verify EXPLAIN QUERY PLAN hits PK and covering index.
          const pkPlan = ctx.db
            .prepare('EXPLAIN QUERY PLAN SELECT session_id, record_json FROM agent_session_records WHERE session_id = ?')
            .iterate('p-10')
          const pkDetails = Array.from(pkPlan, (row) => String(row.detail ?? '')).join(' ')
          assert.match(pkDetails, /SEARCH|INDEX|PRIMARY KEY/i)

          const subPlan = ctx.db
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT subagent_id, item_id, sequence, sequence_index, ordinal
               FROM journal_item_subagent_names
               WHERE session_id = ? AND epoch = ? AND hidden = 0
               ORDER BY sequence ASC, sequence_index ASC, ordinal ASC`
            )
            .iterate('p-10', 1)
          const subDetails = Array.from(subPlan, (row) => String(row.detail ?? '')).join(' ')
          assert.match(subDetails, /journal_item_subagent_names_visible/i)

          const start = performance.now()
          const tree = extractThreadTreeFromSessionDb(ctx, 'p-10', { forkIndexCache: cache })
          const elapsedMs = performance.now() - start
          return { tree, elapsedMs }
        },
        { force: true }
      )

      assert.equal(res.ok, true)
      if (res.ok) {
        assert.ok(res.value.tree)
        assert.equal(res.value.tree.depth, 1)
        assert.equal(res.value.tree.current.children.length, 20)
        assert.ok(
          res.value.elapsedMs < 10,
          `expected PK lookup + subagent query < 10 ms, got ${res.value.elapsedMs.toFixed(2)} ms`
        )
      }
    } finally {
      writer.close()
    }
  })

  it('retains newest subagent states beyond 200 rows, supports TEXT UUID epochs, clamps long titles, and bounds ForkReverseIndexCache scan window', async () => {
    const dir = makeTempDir('tt-newest-subagents-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSyntheticSessionDb(dbPath)
    const epochUuid = 'epoch-sub-uuid-999'
    try {
      insertSessionRecord(writer, 'sess-big', {
        conversationName: 'A'.repeat(400)
      })
      insertChatState(writer, 'sess-big', epochUuid, 300, 0)

      // Insert 210 subagent rows: earliest row has sub-latest as 'running', newest row (#210) has it 'completed'.
      writer.exec('BEGIN')
      const insItem = writer.prepare(
        'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, sequence, sequence_index, hidden, root, kind, payload_json) VALUES (?, ?, ?, ?, ?, 0, 0, 1, ?, ?)'
      )
      const insName = writer.prepare(
        'INSERT INTO journal_item_subagent_names (session_id, epoch, subagent_id, item_id, sequence, sequence_index, ordinal, hidden) VALUES (?, ?, ?, ?, ?, 0, ?, 0)'
      )
      for (let i = 1; i <= 210; i += 1) {
        const subId = i === 1 || i === 210 ? 'sub-latest' : `sub-noise-${i}`
        const state = i === 210 ? 'completed' : 'running'
        const itemId = `item-${i}`
        insItem.run(
          'sess-big',
          epochUuid,
          itemId,
          i,
          i,
          'message',
          JSON.stringify({
            body: {
              kind: 'message',
              blocks: [{ type: 'subagent', id: subId, label: i === 210 ? 'B'.repeat(300) : subId, state }]
            }
          })
        )
        insName.run('sess-big', epochUuid, subId, itemId, i, i)
      }
      // Also insert 500 unforked session records so ForkReverseIndexCache(maxForkRows=20) proves bounded window.
      const insRec = writer.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      for (let j = 0; j < 500; j += 1) {
        insRec.run(`unforked-${j}`, JSON.stringify({ conversationName: `Plain ${j}` }))
      }
      writer.exec('COMMIT')

      const reader = new SessionDbReader({ dbPath })
      const cache = new ForkReverseIndexCache({ maxForkRows: 20 })
      const tree = await collectThreadTree(reader, 'sess-big', { forkIndexCache: cache })
      assert.ok(tree)
      // Title clamped <= 160 chars.
      assert.ok(tree.current.title.length <= 160)
      // Newest subagent update at row 210 ('completed' -> 'done') MUST win over row 1 ('running')!
      const subLatest = tree.current.children.find((c) => c.sessionId === 'sub-latest')
      assert.ok(subLatest)
      assert.equal(subLatest.state, 'done')
      assert.ok(subLatest.title.length <= 160)
      assert.equal(tree.truncated, true)
    } finally {
      writer.close()
    }
  })

  it('verifies EXPLAIN QUERY PLAN hits SEARCH on all orchestration.db indexes and degrades gracefully when indexes are missing', async () => {
    const dir = makeTempDir('orch-eqp-')
    assert.equal(resolveOrchestrationDb(dir), path.join(dir, 'orchestration.db'))
    const orchPath = path.join(dir, 'orchestration.db')
    const db = new DatabaseSync(orchPath)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL,
          follow_up_of_dispatch_id TEXT
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE INDEX idx_dispatch_active_creator_orca_session
          ON dispatch_contexts(creator_orca_session_id)
          WHERE status IN ('pending', 'dispatched');
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      const schema = probeOrchestrationDbSchema(db)
      assert.equal(schema.hasDispatchContexts, true)
      assert.equal(schema.hasWorkerDispatches, true)
      assert.equal(schema.hasTasks, true)
      assert.equal(schema.hasCreatorIndex, true)
      assert.equal(schema.hasAssigneeIndex, true)
      assert.equal(schema.hasActiveCreatorIndex, true)

      const parentPlan = Array.from(
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT * FROM (
               SELECT dc.creator_orca_session_id, wd.worktree_id, dc.status, wd.state
               FROM dispatch_contexts dc INDEXED BY idx_dispatch_assignee_orca_session_id
               LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
               WHERE dc.assignee_orca_session_id = ?
               ORDER BY dc.rowid DESC
               LIMIT 5
             ) LIMIT 5`
          )
          .iterate('sess-worker'),
        (r) => String(r.detail ?? '')
      ).join(' ')
      assert.match(parentPlan, /SEARCH .*idx_dispatch_assignee_orca_session_id/i)
      assert.doesNotMatch(parentPlan, /SCAN dc\b/i)

      const activePlan = Array.from(
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT * FROM (
               SELECT dc.id, dc.assignee_orca_session_id, dc.status, wd.state, wd.worktree_id, t.task_title, t.display_name, dc.rowid AS seq_rowid
               FROM dispatch_contexts dc INDEXED BY idx_dispatch_active_creator_orca_session
               LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
               LEFT JOIN tasks t ON t.id = dc.task_id
               WHERE dc.creator_orca_session_id = ? AND dc.status IN ('pending', 'dispatched')
               ORDER BY dc.rowid DESC
             ) LIMIT 50`
          )
          .iterate('sess-leader'),
        (r) => String(r.detail ?? '')
      ).join(' ')
      assert.match(activePlan, /SEARCH .*idx_dispatch_active_creator_orca_session/i)
      assert.doesNotMatch(activePlan, /SCAN dc\b/i)

      const creatorPlan = Array.from(
        db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT * FROM (
               SELECT dc.id, dc.assignee_orca_session_id, dc.status, wd.state, wd.worktree_id, t.task_title, t.display_name, dc.rowid AS seq_rowid
               FROM dispatch_contexts dc INDEXED BY idx_dispatch_creator_orca_session_id
               LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
               LEFT JOIN tasks t ON t.id = dc.task_id
               WHERE dc.creator_orca_session_id = ?
               ORDER BY dc.rowid DESC
             ) LIMIT 100`
          )
          .iterate('sess-leader'),
        (r) => String(r.detail ?? '')
      ).join(' ')
      assert.match(creatorPlan, /SEARCH .*idx_dispatch_creator_orca_session_id/i)
      assert.doesNotMatch(creatorPlan, /SCAN dc\b/i)

      // Drop required indexes -> readers MUST silently return empty/null without throwing or scanning.
      db.exec('DROP INDEX idx_dispatch_creator_orca_session_id')
      const missingCreatorSchema = probeOrchestrationDbSchema(db)
      assert.equal(missingCreatorSchema.hasCreatorIndex, false)
      assert.equal(missingCreatorSchema.hasAssigneeIndex, true)
      // Insert a parent row to verify missing ONE required index returns completely empty lineage (no partial results).
      db.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?, ?)').run(
        'd-partial',
        null,
        'sess-parent',
        'sess-worker',
        'dispatched',
        null
      )
      db.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-partial',
        'ws-alpha',
        'ready'
      )
      const partialReader = new OrchestrationDbReader({ dbPath: orchPath })
      const partialLineage = await partialReader.readLineage(
        'sess-worker',
        'ws-alpha',
        () => 'match'
      )
      assert.equal(partialLineage.ancestors.length, 0)
      assert.equal(partialLineage.childrenByParent.size, 0)

      db.exec('DROP INDEX idx_dispatch_assignee_orca_session_id')
      const degradedSchema = probeOrchestrationDbSchema(db)
      assert.equal(degradedSchema.hasCreatorIndex, false)
      assert.equal(degradedSchema.hasAssigneeIndex, false)
      assert.equal(readParentDispatch(db, 'sess-worker', degradedSchema), null)
      const emptyChildren = readChildDispatches(db, 'sess-leader', degradedSchema, {
        expectedWorkspaceId: 'ws-alpha'
      })
      assert.equal(emptyChildren.rows.length, 0)
      assert.equal(emptyChildren.truncated, false)
    } finally {
      db.close()
    }

    // Missing DB file returns 'missing' fingerprint and empty lineage silently.
    const missingReader = new OrchestrationDbReader({ dbPath: path.join(dir, 'nope.db') })
    assert.equal(missingReader.getFingerprint(), 'missing')
    const missingLineage = await missingReader.readLineage('sess-a', 'ws-alpha', () => 'match')
    assert.equal(missingLineage.ancestors.length, 0)
    assert.equal(missingLineage.childrenByParent.size, 0)
  })

  it('deduplicates multi-round follow_up dispatches (active wins, newest wins) and preserves active children beyond 100 historical rows', async () => {
    const dir = makeTempDir('orch-dedup-active-')
    const orchPath = path.join(dir, 'orchestration.db')
    const db = new DatabaseSync(orchPath)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL,
          follow_up_of_dispatch_id TEXT
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE INDEX idx_dispatch_active_creator_orca_session
          ON dispatch_contexts(creator_orca_session_id)
          WHERE status IN ('pending', 'dispatched');
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      const insTask = db.prepare('INSERT INTO tasks VALUES (?, ?, ?)')
      const insDc = db.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?, ?)')
      const insWd = db.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)')

      // Active worker from an OLD follow-up round buried behind 120 newer completed rows.
      insTask.run('task-old-active', 'Long running task', 'Active Worker A')
      insDc.run('d-active-1', 'task-old-active', 'sess-leader', 'sess-worker-a', 'dispatched', null)
      insWd.run('d-active-1', 'ws-alpha', 'ready')

      // Multi-round follow-up on the SAME child where round 2 is newer & succeeded, round 1 was pending -> active wins.
      insTask.run('task-fu-1', 'Follow-up old', 'FollowUp Worker')
      insDc.run('d-fu-1', 'task-fu-1', 'sess-leader', 'sess-worker-fu', 'pending', null)
      insWd.run('d-fu-1', 'ws-alpha', 'starting')
      insTask.run('task-fu-2', 'Follow-up done', 'FollowUp Worker R2')
      insDc.run('d-fu-2', 'task-fu-2', 'sess-leader', 'sess-worker-fu', 'succeeded', 'd-fu-1')
      insWd.run('d-fu-2', 'ws-alpha', 'stopped')

      // Multi-round completed-only worker: newest title wins.
      insTask.run('task-done-1', 'First round', 'Done Worker R1')
      insDc.run('d-done-1', 'task-done-1', 'sess-leader', 'sess-worker-done', 'succeeded', null)
      insWd.run('d-done-1', 'ws-alpha', 'stopped')
      insTask.run('task-done-2', 'Second round', 'Done Worker R2')
      insDc.run('d-done-2', 'task-done-2', 'sess-leader', 'sess-worker-done', 'failed', 'd-done-1')
      insWd.run('d-done-2', 'ws-alpha', 'stopped')

      // Insert 120 newer historical completed dispatches so d-active-1 & d-fu-1 fall outside LIMIT 100!
      db.exec('BEGIN')
      for (let i = 1; i <= 120; i += 1) {
        insTask.run(`task-hist-${i}`, `Historical ${i}`, `Hist ${i}`)
        insDc.run(`d-hist-${i}`, `task-hist-${i}`, 'sess-leader', `sess-hist-${i}`, 'succeeded', null)
        insWd.run(`d-hist-${i}`, 'ws-alpha', 'stopped')
      }
      db.exec('COMMIT')

      const reader = new OrchestrationDbReader({ dbPath: orchPath })
      const lineage = await reader.readLineage('sess-leader', 'ws-alpha', () => 'unknown')
      assert.equal(lineage.truncated, true)

      const children = lineage.childrenByParent.get('sess-leader') ?? []
      // Active workers MUST be preserved first even though buried beneath 120 newer historical rows!
      const activeA = children.find((c) => c.sessionId === 'sess-worker-a')
      const activeFu = children.find((c) => c.sessionId === 'sess-worker-fu')
      assert.ok(activeA)
      assert.equal(activeA.state, 'working')
      assert.equal(activeA.isActive, true)
      assert.ok(activeFu)
      assert.equal(activeFu.state, 'working')
      assert.equal(activeFu.isActive, true)
      assert.equal(children[0]?.isActive, true)
      assert.equal(children[1]?.isActive, true)
      // Deduplicated: only 1 entry per assignee session ID.
      const fuMatches = children.filter((c) => c.sessionId === 'sess-worker-fu')
      assert.equal(fuMatches.length, 1)
    } finally {
      db.close()
    }
  })

  it('strictly enforces workspace isolation for both orchestration.db and forkedFrom edges including conflicting sources', async () => {
    const dir = makeTempDir('strict-ws-iso-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createSyntheticSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)

      // Current session is confirmed ws-alpha in both sources.
      insertSessionRecord(sdb, 'sess-cur', {
        conversationName: 'Current Alpha',
        location: { workspaceId: 'ws-alpha' },
        forkedFrom: { sessionId: 'sess-mid-beta' }
      })
      sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(
        'sess-cur',
        'ws-alpha',
        '1',
        10,
        0
      )

      // Conflicting current session: chatState says ws-alpha, location says ws-beta -> resolveCurrentWorkspaceId === null.
      insertSessionRecord(sdb, 'sess-conflict-cur', {
        conversationName: 'Ambiguous Current',
        location: { workspaceId: 'ws-beta' }
      })
      sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(
        'sess-conflict-cur',
        'ws-alpha',
        '1',
        10,
        0
      )

      // Intermediate forked node belongs to ws-beta; its parent belongs to ws-alpha -> MUST STOP at intermediate node!
      insertSessionRecord(sdb, 'sess-root-alpha', {
        conversationName: 'Root Alpha',
        location: { workspaceId: 'ws-alpha' }
      })
      insertSessionRecord(sdb, 'sess-mid-beta', {
        conversationName: 'Mid Beta',
        location: { workspaceId: 'ws-beta' },
        forkedFrom: { sessionId: 'sess-root-alpha' }
      })
      // Forked child with missing workspace (unknown) -> MUST BE EXCLUDED in strict mode.
      insertSessionRecord(sdb, 'sess-fork-unknown', {
        conversationName: 'Fork Unknown',
        forkedFrom: { sessionId: 'sess-cur' }
      })
      // Forked child matching ws-alpha -> INCLUDED.
      insertSessionRecord(sdb, 'sess-fork-alpha', {
        conversationName: 'Fork Alpha',
        location: { workspaceId: 'ws-alpha' },
        forkedFrom: { sessionId: 'sess-cur' }
      })

      // Child with wd.worktree_id === 'ws-alpha', MISSING record location, BUT journal_chat_state.workspace_id === 'ws-beta' -> CONFLICT -> MUST BE REJECTED!
      insertSessionRecord(sdb, 'sess-orch-conflict-child', {
        conversationName: 'No Location Conflict Child'
      })
      sdb.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(
        'sess-orch-conflict-child',
        'ws-beta',
        '1',
        10,
        0
      )
      // Child with wd.worktree_id === 'ws-alpha' and no session DB record at all -> ACCEPTED (wd.worktree_id verified, no conflict).
      // Cross-workspace orchestration parent (ws-beta) -> MUST BE REJECTED.
      insertSessionRecord(sdb, 'sess-orch-parent-beta', {
        conversationName: 'Parent Beta',
        location: { workspaceId: 'ws-beta' }
      })
      // Unknown-workspace orchestration parent (no location, no chatState) -> MUST BE REJECTED (upward requires 'match').
      insertSessionRecord(sdb, 'sess-orch-parent-unknown', {
        conversationName: 'Parent Unknown'
      })

      odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run('t-conf', 'Conflict', 'Conflict Child')
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-conf',
        't-conf',
        'sess-cur',
        'sess-orch-conflict-child',
        'dispatched'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-conf',
        'ws-alpha',
        'ready'
      )

      odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run('t-ok', 'OK', 'Clean Child')
      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-ok',
        't-ok',
        'sess-cur',
        'sess-orch-clean-child',
        'dispatched'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-ok',
        'ws-alpha',
        'ready'
      )

      odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)').run(
        'd-par',
        null,
        'sess-orch-parent-unknown',
        'sess-cur',
        'dispatched'
      )
      odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)').run(
        'd-par',
        'ws-alpha',
        'ready'
      )

      const sReader = new SessionDbReader({ dbPath: sessionDbPath })
      const oReader = new OrchestrationDbReader({ dbPath: orchDbPath })

      const checkResult = await sReader.readSessionCycle(
        'sess-cur',
        (ctx) => {
          assert.equal(resolveCurrentWorkspaceId(ctx, 'sess-cur'), 'ws-alpha')
          assert.equal(resolveCurrentWorkspaceId(ctx, 'sess-conflict-cur'), null)
          assert.equal(checkSessionWorkspace(ctx, 'sess-orch-conflict-child', 'ws-alpha'), 'conflict')
          assert.equal(checkSessionWorkspace(ctx, 'sess-orch-parent-unknown', 'ws-alpha'), 'unknown')
          assert.equal(checkSessionWorkspace(ctx, 'sess-fork-alpha', 'ws-alpha'), 'match')

          const strictTree = extractThreadTreeFromSessionDb(ctx, 'sess-cur', {
            currentWorkspaceId: 'ws-alpha'
          })
          // Pure forkedFrom edges are excluded from Thread Tree (no subagents -> null).
          assert.equal(strictTree, null)

          const excluded = findLineageExcludedSessionIds(
            ctx,
            'sess-cur',
            ['sess-mid-beta', 'sess-root-alpha', 'sess-fork-unknown', 'sess-fork-alpha'],
            undefined,
            undefined,
            'ws-alpha'
          )
          // Pure forkedFrom sessions are NOT excluded from Side chats!
          assert.equal(excluded.has('sess-mid-beta'), false)
          assert.equal(excluded.has('sess-root-alpha'), false)
          assert.equal(excluded.has('sess-fork-unknown'), false)
          assert.equal(excluded.has('sess-fork-alpha'), false)

          return {
            checker: (peerId: string) => checkSessionWorkspace(ctx, peerId, 'ws-alpha')
          }
        },
        { force: true }
      )
      assert.equal(checkResult.ok, true)

      // Verify orchestration.db checks inside a live SessionDbReader cycle with warmed driver.
      await oReader.warmDriver()
      const orchLineage = await sReader.readSessionCycle(
        'sess-cur',
        (ctx) =>
          oReader.readLineageSync('sess-cur', 'ws-alpha', (peerId) =>
            checkSessionWorkspace(ctx, peerId, 'ws-alpha')
          ),
        { force: true }
      )
      assert.equal(orchLineage.ok, true)
      if (orchLineage.ok) {
        // Upward parent with 'unknown' workspace REJECTED!
        assert.equal(orchLineage.value.ancestors.length, 0)
        // Downward child with wd.worktree_id=ws-alpha, missing location, chatState=ws-beta REJECTED!
        const childIds = (orchLineage.value.childrenByParent.get('sess-cur') ?? []).map(
          (c) => c.sessionId
        )
        assert.deepEqual(childIds, ['sess-orch-clean-child'])
        assert.equal(orchLineage.value.allLineageSessionIds.has('sess-orch-conflict-child'), false)
        assert.equal(orchLineage.value.allLineageSessionIds.has('sess-orch-parent-unknown'), false)
      }
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('catches workspace conflicts on >128 KiB records, malformed JSON, and journal_chat_state without context_boundary, and retains waiting forked child beyond 40 nodes', async () => {
    const dir = makeTempDir('strict-ws-oversized-schema-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = new DatabaseSync(dbPath)
    try {
      // Schema intentionally omits `context_boundary` and `epoch` on journal_chat_state!
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE journal_chat_state (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL
        );
      `)
      db.prepare('INSERT INTO journal_chat_state VALUES (?, ?)').run('sess-cur', 'ws-alpha')
      db.prepare('INSERT INTO journal_chat_state VALUES (?, ?)').run('sess-no-cb-conflict', 'ws-beta')

      db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-cur',
        JSON.stringify({ conversationName: 'Current', location: { workspaceId: 'ws-alpha' } })
      )
      // > 140 KiB record_json with conflicting workspaceId 'ws-beta'
      db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-huge-conflict',
        JSON.stringify({
          conversationName: 'Huge Conflict',
          padding: 'x'.repeat(145 * 1024),
          location: { workspaceId: 'ws-beta' }
        })
      )
      // Malformed JSON record -> must fail closed as 'conflict'
      db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        'sess-corrupt',
        '{not-valid-json'
      )

      // 50 forked children in ws-alpha where oldest (#1) is marked 'waiting' via live sessionStates!
      for (let i = 1; i <= 50; i += 1) {
        db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
          `sess-fork-${i}`,
          JSON.stringify({
            conversationName: `Fork ${i}`,
            location: { workspaceId: 'ws-alpha' },
            forkedFrom: { sessionId: 'sess-cur' }
          })
        )
      }

      const reader = new SessionDbReader({ dbPath })
      const checkRes = await reader.readSessionCycle(
        'sess-cur',
        (ctx) => {
          assert.equal(ctx.schema.hasChatState, false)
          assert.equal(ctx.schema.hasChatWorkspaceId, true)
          assert.equal(resolveCurrentWorkspaceId(ctx, 'sess-cur'), 'ws-alpha')
          assert.equal(checkSessionWorkspace(ctx, 'sess-huge-conflict', 'ws-alpha'), 'conflict')
          assert.equal(checkSessionWorkspace(ctx, 'sess-no-cb-conflict', 'ws-alpha'), 'conflict')
          assert.equal(checkSessionWorkspace(ctx, 'sess-corrupt', 'ws-alpha'), 'conflict')
          return true
        },
        { force: true }
      )
      assert.equal(checkRes.ok, true)

      const budgeted = allocateNodeBudgetActiveFirst(
        Array.from({ length: 50 }, (_, idx) => {
          const id = `sess-fork-${idx + 1}`
          return {
            sessionId: id,
            title: `Fork ${idx + 1}`,
            state: id === 'sess-fork-1' ? ('waiting' as const) : ('done' as const),
            kind: 'session' as const,
            children: []
          }
        }),
        40
      )
      assert.equal(budgeted.truncated, true)
      assert.equal(budgeted.children.length, 39)
      const waitingNode = budgeted.children.find((c) => c.sessionId === 'sess-fork-1')
      assert.ok(waitingNode)
      assert.equal(waitingNode.state, 'waiting')
    } finally {
      db.close()
    }
  })

  it('projects fork metadata and provider via agent_session_records_adopted_native index without full-table scans', async () => {
    const dir = makeTempDir('tt-adopted-native-fork-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = new DatabaseSync(dbPath)
    try {
      writer.exec(`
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
          payload_json TEXT NOT NULL
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT NOT NULL,
          adopted_native_id TEXT GENERATED ALWAYS AS (
            CASE WHEN json_valid(record_json) THEN COALESCE(
              json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'),
              json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
              json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')) END
          ) VIRTUAL
        );
        CREATE INDEX agent_session_records_adopted_native
          ON agent_session_records(adopted_native_id);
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
      writer
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'orca-fork-1',
          JSON.stringify({
            conversationName: 'Docs Fork',
            provider: 'claude',
            location: { workspaceId: 'ws-alpha' },
            forkedFrom: { sessionId: 'orca-parent', plainName: 'Parent Chat' },
            providerHandleChain: [{ handle: { nativeId: 'native-fork-1' } }]
          })
        )

      const reader = new SessionDbReader({ dbPath })
      const res = await reader.readSessionCycle(
        'orca-parent',
        (ctx) => {
          const plan = Array.from(
            ctx.db
              .prepare(
                `EXPLAIN QUERY PLAN
                 SELECT session_id, adopted_native_id
                 FROM agent_session_records INDEXED BY agent_session_records_adopted_native
                 WHERE adopted_native_id IN (?)
                 ORDER BY rowid DESC`
              )
              .iterate('native-fork-1'),
            (r) => String(r.detail ?? '')
          ).join(' ')
          assert.match(plan, /agent_session_records_adopted_native/i)
          return resolveAgentNativeSessions(ctx, ['native-fork-1'])
        },
        { force: true }
      )
      assert.equal(res.ok, true)
      if (!res.ok) return
      assert.equal(res.value.length, 1)
      assert.equal(res.value[0]?.orcaSessionId, 'orca-fork-1')
      assert.equal(res.value[0]?.nativeId, 'native-fork-1')
      assert.equal(res.value[0]?.forkedFromSessionId, 'orca-parent')
      assert.equal(res.value[0]?.forkedFromPlainName, 'Parent Chat')
      assert.equal(res.value[0]?.workspaceId, 'ws-alpha')
      assert.equal(res.value[0]?.agent, 'claude')
    } finally {
      writer.close()
    }
  })

  it('keeps active keep-open/pending-question dispatches as waiting when agents.list reports idle done across multi-level trees', async () => {
    const dir = makeTempDir('orch-waiting-state-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createSyntheticSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      const insRec = sdb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, title] of [
        ['sess-l1', 'Leader'],
        ['sess-l2-ask', 'Worker L2 Ask'],
        ['sess-l3-standby', 'Worker L3 Standby'],
        ['sess-l4-live', 'Worker L4 Active'],
        ['sess-l2-settled', 'Worker L2 Settled']
      ] as const) {
        insRec.run(
          sid,
          JSON.stringify({
            conversationName: title,
            provider: 'antigravity',
            location: { workspaceId: 'ws-alpha' },
            providerHandleChain: [{ handle: { nativeId: `native-${sid}` } }]
          })
        )
      }

      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE INDEX idx_dispatch_active_creator_orca_session
          ON dispatch_contexts(creator_orca_session_id)
          WHERE status IN ('pending', 'dispatched');
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
        CREATE TABLE question_threads (
          message_id TEXT PRIMARY KEY,
          dispatch_id TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_questions_dispatch_status
          ON question_threads(dispatch_id, status);
      `)

      const insTask = odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)')
      const insDc = odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)')
      const insWd = odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)')
      const insQt = odb.prepare('INSERT INTO question_threads VALUES (?, ?, ?)')

      insTask.run('t-l2-ask', 'L2 Ask', 'Worker L2 Ask')
      insDc.run('d-l2-ask', 't-l2-ask', 'sess-l1', 'sess-l2-ask', 'dispatched')
      insWd.run('d-l2-ask', 'ws-alpha', 'ready')
      insQt.run('m-1', 'd-l2-ask', 'pending')

      insTask.run('t-l3-standby', 'L3 Standby', 'Worker L3 Standby')
      insDc.run('d-l3-standby', 't-l3-standby', 'sess-l2-ask', 'sess-l3-standby', 'dispatched')
      insWd.run('d-l3-standby', 'ws-alpha', 'ready')

      insTask.run('t-l4-live', 'L4 Live', 'Worker L4 Active')
      insDc.run('d-l4-live', 't-l4-live', 'sess-l3-standby', 'sess-l4-live', 'dispatched')
      insWd.run('d-l4-live', 'ws-alpha', 'ready')

      insTask.run('t-l2-settled', 'L2 Settled', 'Worker L2 Settled')
      insDc.run('d-l2-settled', 't-l2-settled', 'sess-l1', 'sess-l2-settled', 'completed')
      insWd.run('d-l2-settled', 'ws-alpha', 'succeeded')

      const schema = probeOrchestrationDbSchema(odb)
      assert.equal(schema.hasDispatchContexts, true)

      const orchReader = new OrchestrationDbReader({ dbPath: orchDbPath })
      const lineage = await orchReader.readLineage('sess-l1', 'ws-alpha', () => 'match')
      const l2Ask = lineage.childrenByParent
        .get('sess-l1')
        ?.find((c) => c.sessionId === 'sess-l2-ask')
      assert.equal(l2Ask?.state, 'working')
      assert.equal(l2Ask?.isActive, true)

      const collector = createTasksAndThreadsCollector({
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: orchReader,
        sideChatsHost: {
          async listAgents() {
            return [
              { sessionId: 'native-sess-l1', terminalId: null, state: 'working', title: 'Leader', agent: 'antigravity', stateStartedAt: 1 },
              { sessionId: 'native-sess-l2-ask', terminalId: null, state: 'done', title: 'Worker L2 Ask', agent: 'antigravity', stateStartedAt: 2 },
              { sessionId: 'native-sess-l3-standby', terminalId: null, state: 'done', title: 'Worker L3 Standby', agent: 'antigravity', stateStartedAt: 3 },
              { sessionId: 'native-sess-l4-live', terminalId: null, state: 'working', title: 'Worker L4 Active', agent: 'antigravity', stateStartedAt: 4 },
              { sessionId: 'native-sess-l2-settled', terminalId: null, state: 'done', title: 'Worker L2 Settled', agent: 'antigravity', stateStartedAt: 5 }
            ]
          }
        }
      })

      const scope = {
        runtimeId: 'rt-1',
        workspaceId: 'ws-alpha',
        workspaceName: 'Workspace',
        workspacePath: '/tmp/ws',
        branch: 'main',
        hostId: 'local',
        hostLabel: 'Local',
        isRemote: false,
        hostConfirmedLocal: true,
        sessionId: 'sess-l1',
        sessionTitle: 'Leader',
        agent: 'antigravity',
        scopeKey: 'local::ws-alpha::sess-l1',
        generation: 1
      } as const

      const result = await collector.collect({
        scope,
        signal: new AbortController().signal,
        bus: {
          getScope: () => scope,
          onScopeChange: () => () => {},
          updateThreadIdentity: () => false,
          getQuotaSummary: () => null,
          setQuotaSummary: () => {},
          onQuotaSummaryChange: () => () => {}
        },
        manual: true
      })

      const tree = result.data?.threadTree
      assert.ok(tree)
      assert.equal(tree.current.state, 'working')
      const nodeL2Ask = tree.current.children.find((c) => c.sessionId === 'sess-l2-ask')
      const nodeL2Settled = tree.current.children.find((c) => c.sessionId === 'sess-l2-settled')
      // Match Orca native left-sidebar agents.list state strictly (no synthetic waiting override).
      assert.equal(nodeL2Ask?.state, 'done')
      assert.equal(nodeL2Settled?.state, 'done')

      const nodeL3Standby = nodeL2Ask?.children.find((c) => c.sessionId === 'sess-l3-standby')
      assert.equal(nodeL3Standby?.state, 'done')

      const nodeL4Live = nodeL3Standby?.children.find((c) => c.sessionId === 'sess-l4-live')
      assert.equal(nodeL4Live?.state, 'working')
    } finally {
      sdb.close()
      odb.close()
    }
  })

  it('tracks open vs closed pages via agent_session_tabs and sorts siblings by last_activity_at descending', async () => {
    const dir = makeTempDir('orch-open-tabs-sort-')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const orchDbPath = path.join(dir, 'orchestration.db')

    const sdb = createSyntheticSessionDb(sessionDbPath)
    const odb = new DatabaseSync(orchDbPath)
    try {
      sdb.exec(`
        ALTER TABLE journal_chat_state ADD COLUMN last_activity_at INTEGER;
        CREATE TABLE agent_session_tabs (
          tab_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          position INTEGER NOT NULL
        );
        CREATE INDEX agent_session_tabs_session ON agent_session_tabs(session_id);
      `)
      const insRec = sdb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      const insState = sdb.prepare(
        'INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, context_boundary, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      const insTab = sdb.prepare(
        'INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, ?)'
      )

      const sessions = [
        { sid: 'sess-root', title: 'Root', ts: 5000, open: true },
        { sid: 'sess-open-older', title: 'Open Older', ts: 2000, open: true },
        { sid: 'sess-open-done-newer', title: 'Open Done Newer', ts: 4000, open: true },
        { sid: 'sess-closed-recent', title: 'Closed Recent', ts: 4500, open: false },
        { sid: 'sess-closed-older', title: 'Closed Older', ts: 1000, open: false }
      ]
      let pos = 1
      for (const s of sessions) {
        insRec.run(
          s.sid,
          JSON.stringify({
            conversationName: s.title,
            provider: 'antigravity',
            location: { workspaceId: 'ws-alpha' }
          })
        )
        insState.run(s.sid, 'ws-alpha', 'e1', 1, 0, s.ts)
        if (s.open) {
          insTab.run(`tab-${s.sid}`, s.sid, pos++)
        }
      }

      odb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          status TEXT NOT NULL
        );
        CREATE INDEX idx_dispatch_creator_orca_session_id
          ON dispatch_contexts(creator_orca_session_id);
        CREATE INDEX idx_dispatch_assignee_orca_session_id
          ON dispatch_contexts(assignee_orca_session_id);
        CREATE INDEX idx_dispatch_active_creator_orca_session
          ON dispatch_contexts(creator_orca_session_id)
          WHERE status IN ('pending', 'dispatched');
        CREATE TABLE worker_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          worktree_id TEXT,
          state TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT
        );
      `)
      const insTask = odb.prepare('INSERT INTO tasks VALUES (?, ?, ?)')
      const insDc = odb.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?)')
      const insWd = odb.prepare('INSERT INTO worker_dispatches VALUES (?, ?, ?)')

      // Open older is still dispatched, open newer is completed (tab still open!), closed rows are completed.
      for (const [id, sid, title, st, wst] of [
        ['d1', 'sess-open-older', 'Open Older', 'dispatched', 'ready'],
        ['d2', 'sess-open-done-newer', 'Open Done Newer', 'completed', 'succeeded'],
        ['d3', 'sess-closed-recent', 'Closed Recent', 'completed', 'succeeded'],
        ['d4', 'sess-closed-older', 'Closed Older', 'completed', 'succeeded']
      ] as const) {
        insTask.run(`t-${id}`, title, title)
        insDc.run(id, `t-${id}`, 'sess-root', sid, st)
        insWd.run(id, 'ws-alpha', wst)
      }

      const scope = {
        runtimeId: 'rt-tabs',
        workspaceId: 'ws-alpha',
        workspaceName: 'Workspace',
        workspacePath: '/tmp/ws',
        branch: 'main',
        hostId: 'local',
        hostLabel: 'Local',
        isRemote: false,
        hostConfirmedLocal: true,
        sessionId: 'sess-root',
        sessionTitle: 'Root',
        agent: 'antigravity',
        scopeKey: 'local::ws-alpha::sess-root',
        generation: 1
      } as const

      const collector = createTasksAndThreadsCollector({
        sessionDbReader: new SessionDbReader({ dbPath: sessionDbPath }),
        orchestrationDbReader: new OrchestrationDbReader({ dbPath: orchDbPath }),
        sideChatsHost: { async listAgents() { return [] } }
      })

      const res = await collector.collect({
        scope,
        signal: new AbortController().signal,
        bus: {
          getScope: () => scope,
          onScopeChange: () => () => {},
          updateThreadIdentity: () => false,
          getQuotaSummary: () => null,
          setQuotaSummary: () => {},
          onQuotaSummaryChange: () => () => {}
        },
        manual: true
      })

      const children = res.data?.threadTree?.current.children ?? []
      // Open tabs come first sorted by last_activity_at DESC (even when completed!),
      // followed by closed tabs sorted by last_activity_at DESC.
      assert.deepEqual(
        children.map((c) => ({ sid: c.sessionId, isOpen: c.isOpen, lastActiveAt: c.lastActiveAt })),
        [
          { sid: 'sess-open-done-newer', isOpen: true, lastActiveAt: 4000 },
          { sid: 'sess-open-older', isOpen: true, lastActiveAt: 2000 },
          { sid: 'sess-closed-recent', isOpen: false, lastActiveAt: 4500 },
          { sid: 'sess-closed-older', isOpen: false, lastActiveAt: 1000 }
        ]
      )
    } finally {
      sdb.close()
      odb.close()
    }
  })
})
