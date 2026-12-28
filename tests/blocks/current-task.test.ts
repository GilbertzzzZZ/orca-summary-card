import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import {
  CURRENT_TASK_STATUS_SQL,
  CURRENT_TASK_TOOL_CALL_SQL,
  collectCurrentTask,
  extractCurrentTaskFromSessionDb
} from '../../src/blocks/tasks-and-threads/current-task-collector.ts'
import { SessionDbReader } from '../../src/blocks/tasks-and-threads/session-db.ts'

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

function createSessionDbWithIndexes(dbPath: string): DatabaseSync {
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
      payload_json TEXT NOT NULL
    );
    CREATE INDEX journal_items_root_position
      ON journal_items(session_id, epoch, sequence, sequence_index, ordinal)
      WHERE hidden = 0 AND root = 1;
    CREATE INDEX journal_items_visible_position
      ON journal_items(session_id, epoch, sequence, sequence_index, ordinal)
      WHERE hidden = 0;
    CREATE INDEX journal_items_status_tool
      ON journal_items(session_id, epoch, sequence, sequence_index, ordinal)
      WHERE hidden = 0 AND root = 1 AND kind IN ('tool-call', 'diff');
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

interface InsertItemOptions {
  readonly sessionId?: string
  readonly epoch?: string | number
  readonly itemId?: string
  readonly sequence: number
  readonly sequenceIndex?: number
  readonly ordinal?: number
  readonly hidden?: number
  readonly root?: number
  readonly kind: string
  readonly payload: unknown
}

let autoItemCounter = 0

function insertChatState(
  db: DatabaseSync,
  sessionId: string,
  epoch: string | number | null,
  contextBoundary: number,
  lastSequence = 100
): void {
  db.prepare(
    'INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, context_boundary) VALUES (?, ?, ?, ?, ?)'
  ).run(sessionId, 'ws-demo', epoch, lastSequence, contextBoundary)
}

function insertItem(db: DatabaseSync, opts: InsertItemOptions): void {
  autoItemCounter += 1
  db.prepare(
    `INSERT INTO journal_items(
      session_id, epoch, item_id, ordinal, sequence, sequence_index, hidden, root, kind, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    opts.sessionId ?? 'sess-main',
    opts.epoch ?? 1,
    opts.itemId ?? `item-${autoItemCounter}`,
    opts.ordinal ?? 0,
    opts.sequence,
    opts.sequenceIndex ?? 0,
    opts.hidden ?? 0,
    opts.root ?? 1,
    opts.kind,
    JSON.stringify(opts.payload)
  )
}

describe('Block 4 (Batch 5.2): current-task-collector', () => {
  it('normalizes todowrite, update_plan, and update_steps including JSON-string-encoded steps', async () => {
    const dir = makeTempDir('current-task-tools-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      insertChatState(db, 'sess-todo', 1, 0)
      insertItem(db, {
        sessionId: 'sess-todo',
        sequence: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'todowrite',
            state: 'completed',
            input: {
              todos: [
                { content: 'Read schema', status: 'completed' },
                { title: 'Write parser', status: 'active' },
                { text: 'Verify plan', status: 'pending' },
                { content: 'Drop old draft', status: 'cancelled' }
              ]
            }
          }
        }
      })

      insertChatState(db, 'sess-plan', 1, 0)
      insertItem(db, {
        sessionId: 'sess-plan',
        sequence: 2,
        kind: 'tool-call',
        payload: {
          name: 'update_plan',
          state: 'done',
          input: {
            plan: JSON.stringify([
              { step: 'Inspect index', status: 'done' },
              { description: 'Add unit tests', status: 'running' },
              { title: 'Review output', status: 'error' }
            ])
          }
        }
      })

      insertChatState(db, 'sess-steps', 1, 0)
      insertItem(db, {
        sessionId: 'sess-steps',
        sequence: 3,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'default_api:update_steps',
            state: 'completed',
            input: {
              steps: JSON.stringify([
                { title: 'Setup fixture', status: 'done' },
                { title: 'Run assertions', status: 'in-progress' },
                { title: 'Clean temp dir', status: 'pending' }
              ])
            }
          }
        }
      })

      // Also verify `todo_write` alias and title/step clamping.
      const longTitle = 'A'.repeat(200)
      insertChatState(db, 'sess-alias', 1, 0)
      insertItem(db, {
        sessionId: 'sess-alias',
        sequence: 4,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'todo_write',
            state: 'completed',
            input: {
              todos: Array.from({ length: 55 }, (_, i) => ({
                content: i === 0 ? longTitle : `Step ${i + 1}`,
                status: i < 2 ? 'done' : 'pending'
              }))
            }
          }
        }
      })

      const reader = new SessionDbReader({ dbPath })

      const todoTask = await collectCurrentTask(reader, 'sess-todo')
      assert.ok(todoTask)
      assert.equal(todoTask.completed, 1)
      assert.equal(todoTask.total, 4)
      assert.equal(todoTask.currentStepTitle, 'Write parser')
      assert.deepEqual(
        todoTask.steps.map((s) => s.status),
        ['done', 'in_progress', 'pending', 'skipped']
      )

      const planTask = await collectCurrentTask(reader, 'sess-plan')
      assert.ok(planTask)
      assert.equal(planTask.completed, 1)
      assert.equal(planTask.total, 3)
      assert.equal(planTask.currentStepTitle, 'Add unit tests')
      assert.deepEqual(
        planTask.steps.map((s) => s.status),
        ['done', 'in_progress', 'failed']
      )

      const stepsTask = await collectCurrentTask(reader, 'sess-steps')
      assert.ok(stepsTask)
      assert.equal(stepsTask.completed, 1)
      assert.equal(stepsTask.total, 3)
      assert.equal(stepsTask.currentStepTitle, 'Run assertions')

      const aliasTask = await collectCurrentTask(reader, 'sess-alias')
      assert.ok(aliasTask)
      assert.equal(aliasTask.total, 50)
      assert.equal(aliasTask.steps.length, 50)
      assert.equal(aliasTask.completed, 2)
      assert.equal(aliasTask.steps[0]?.title.length, 160)
      assert.equal(aliasTask.truncated, true)
      assert.ok(aliasTask.incompleteReason)
    } finally {
      db.close()
    }
  })

  it('supports Codex notification:turn/plan/updated, Antigravity plan/plan_update, and plan_removed', async () => {
    const dir = makeTempDir('current-task-frames-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      insertChatState(db, 'sess-codex', 1, 0)
      insertItem(db, {
        sessionId: 'sess-codex',
        sequence: 1,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'notification:turn/plan/updated',
              payload: {
                plan: [
                  { step: 'Check branch', status: 'completed' },
                  { step: 'Implement collector', status: 'in_progress' }
                ]
              }
            }
          }
        }
      })

      insertChatState(db, 'sess-ag', 1, 0)
      insertItem(db, {
        sessionId: 'sess-ag',
        sequence: 1,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'plan',
              payload: {
                steps: [{ title: 'Initial plan', status: 'pending' }]
              }
            }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-ag',
        sequence: 2,
        kind: 'status',
        payload: {
          providerFrame: {
            kind: 'plan_update',
            payload: {
              steps: JSON.stringify([
                { title: 'Updated A', status: 'done' },
                { title: 'Updated B', status: 'done' }
              ])
            }
          }
        }
      })

      insertChatState(db, 'sess-removed', 1, 0)
      insertItem(db, {
        sessionId: 'sess-removed',
        sequence: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Old step', status: 'in_progress' }] }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-removed',
        sequence: 2,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'plan_removed',
              payload: {}
            }
          }
        }
      })

      const reader = new SessionDbReader({ dbPath })

      const codexTask = await collectCurrentTask(reader, 'sess-codex')
      assert.ok(codexTask)
      assert.equal(codexTask.completed, 1)
      assert.equal(codexTask.total, 2)
      assert.equal(codexTask.currentStepTitle, 'Implement collector')

      const agTask = await collectCurrentTask(reader, 'sess-ag')
      assert.ok(agTask)
      assert.equal(agTask.completed, 2)
      assert.equal(agTask.total, 2)
      assert.equal(agTask.currentStepTitle, null)

      const removedTask = await collectCurrentTask(reader, 'sess-removed')
      assert.equal(removedTask, null)
    } finally {
      db.close()
    }
  })

  it('enforces /clear context_boundary, epoch, hidden=0, and root=1 subagent isolation', async () => {
    const dir = makeTempDir('current-task-isolation-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      insertChatState(db, 'sess-iso', 2, 10)

      // Old epoch (ignored)
      insertItem(db, {
        sessionId: 'sess-iso',
        epoch: 1,
        sequence: 50,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Old epoch step', status: 'in_progress' }] }
          }
        }
      })

      // Before /clear boundary (sequence <= 10 ignored)
      insertItem(db, {
        sessionId: 'sess-iso',
        epoch: 2,
        sequence: 10,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Pre-clear step', status: 'in_progress' }] }
          }
        }
      })

      // Valid main session task after boundary
      insertItem(db, {
        sessionId: 'sess-iso',
        epoch: 2,
        sequence: 11,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Main active step', status: 'in_progress' }] }
          }
        }
      })

      // Subagent task (root = 0) must never leak
      insertItem(db, {
        sessionId: 'sess-iso',
        epoch: 2,
        sequence: 20,
        root: 0,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Subagent leak', status: 'in_progress' }] }
          }
        }
      })

      // Hidden item (hidden = 1) must never leak
      insertItem(db, {
        sessionId: 'sess-iso',
        epoch: 2,
        sequence: 21,
        hidden: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Hidden leak', status: 'in_progress' }] }
          }
        }
      })

      // Diff row sharing the status_tool index must be ignored safely
      insertItem(db, {
        sessionId: 'sess-iso',
        epoch: 2,
        sequence: 22,
        kind: 'diff',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Diff spoof', status: 'in_progress' }] }
          }
        }
      })

      const reader = new SessionDbReader({ dbPath })
      const task = await collectCurrentTask(reader, 'sess-iso')
      assert.ok(task)
      assert.equal(task.steps.length, 1)
      assert.equal(task.steps[0]?.title, 'Main active step')

      // Boundary after all tasks hides Current Task
      db.prepare('UPDATE journal_chat_state SET context_boundary = 30 WHERE session_id = ?').run('sess-iso')
      const cleared = await collectCurrentTask(reader, 'sess-iso')
      assert.equal(cleared, null)
    } finally {
      db.close()
    }
  })

  it('tie-breaks chronologically by (sequence, sequence_index, ordinal) and skips failed tool calls', async () => {
    const dir = makeTempDir('current-task-order-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      insertChatState(db, 'sess-order', 1, 0)

      insertItem(db, {
        sessionId: 'sess-order',
        sequence: 5,
        sequenceIndex: 0,
        ordinal: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'First', status: 'pending' }] }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-order',
        sequence: 5,
        sequenceIndex: 0,
        ordinal: 2,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'plan_update',
              payload: { steps: [{ title: 'Second by ordinal', status: 'pending' }] }
            }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-order',
        sequence: 5,
        sequenceIndex: 1,
        ordinal: 0,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Third by sequence_index', status: 'in_progress' }] }
          }
        }
      })
      // Failed calls must not clobber earlier valid plan
      insertItem(db, {
        sessionId: 'sess-order',
        sequence: 5,
        sequenceIndex: 2,
        ordinal: 0,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'failed',
            input: { steps: [{ title: 'Failed override', status: 'pending' }] }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-order',
        sequence: 5,
        sequenceIndex: 2,
        ordinal: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'todowrite',
            state: 'error',
            input: { todos: [{ content: 'Errored override', status: 'pending' }] }
          }
        }
      })

      const reader = new SessionDbReader({ dbPath })
      const task = await collectCurrentTask(reader, 'sess-order')
      assert.ok(task)
      assert.equal(task.steps.length, 1)
      assert.equal(task.steps[0]?.title, 'Third by sequence_index')
      assert.equal(task.currentStepTitle, 'Third by sequence_index')
    } finally {
      db.close()
    }
  })

  it('preserves latest valid steps and reports incompleteReason on truncated frames and row/byte budget hits', async () => {
    const dir = makeTempDir('current-task-trunc-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      // Case 1: truncated Codex provider frame after valid plan
      insertChatState(db, 'sess-frame', 1, 0)
      insertItem(db, {
        sessionId: 'sess-frame',
        sequence: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_plan',
            state: 'completed',
            input: { plan: [{ step: 'Preserved step', status: 'in_progress' }] }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-frame',
        sequence: 2,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'notification:turn/plan/updated',
              payload: { truncated: true }
            }
          }
        }
      })

      // Case 2: row budget hit on older superseded tool-calls does NOT falsely mark latest snapshot incomplete
      insertChatState(db, 'sess-rows', 1, 0)
      for (let seq = 1; seq <= 5; seq += 1) {
        insertItem(db, {
          sessionId: 'sess-rows',
          sequence: seq,
          kind: 'tool-call',
          payload: {
            body: {
              kind: 'tool-call',
              name: 'update_steps',
              state: 'completed',
              input: { steps: [{ title: `Plan ${seq}`, status: 'pending' }] }
            }
          }
        })
      }

      // Case 3: byte budget hit on older superseded tool-call does NOT falsely mark newest compact snapshot incomplete
      insertChatState(db, 'sess-bytes', 1, 0)
      insertItem(db, {
        sessionId: 'sess-bytes',
        sequence: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: `Earlier ${'X'.repeat(400)}`, status: 'pending' }] }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-bytes',
        sequence: 2,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Newest compact plan', status: 'in_progress' }] }
          }
        }
      })

      // Case 4: cross-stream row budget gap AFTER latest plan DOES mark truncated
      insertChatState(db, 'sess-cross-row-gap', 1, 0)
      insertItem(db, {
        sessionId: 'sess-cross-row-gap',
        sequence: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: 'Older tool plan', status: 'in_progress' }] }
          }
        }
      })
      for (let seq = 2; seq <= 5; seq += 1) {
        insertItem(db, {
          sessionId: 'sess-cross-row-gap',
          sequence: seq,
          kind: 'status',
          payload: { body: { providerFrame: { kind: 'heartbeat', payload: {} } } }
        })
      }

      // Case 5: cross-stream byte budget drops a newer giant tool-call above a status plan -> truncated
      insertChatState(db, 'sess-cross-byte-gap', 1, 0)
      insertItem(db, {
        sessionId: 'sess-cross-byte-gap',
        sequence: 1,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'plan',
              payload: { steps: [{ title: 'Status plan', status: 'in_progress' }] }
            }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-cross-byte-gap',
        sequence: 2,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: { steps: [{ title: `Giant newer ${'Y'.repeat(500)}`, status: 'pending' }] }
          }
        }
      })

      const reader = new SessionDbReader({ dbPath })

      const frameTask = await collectCurrentTask(reader, 'sess-frame')
      assert.ok(frameTask)
      assert.equal(frameTask.steps[0]?.title, 'Preserved step')
      assert.equal(frameTask.truncated, true)
      assert.equal(frameTask.incompleteReason, 'Plan frame truncated')

      const rowTask = await reader.readSessionCycle(
        'sess-rows',
        (ctx) => extractCurrentTaskFromSessionDb(ctx, 'sess-rows', { maxRows: 2 }),
        { force: true }
      )
      assert.equal(rowTask.ok, true)
      if (rowTask.ok) {
        assert.ok(rowTask.value)
        assert.equal(rowTask.value.steps[0]?.title, 'Plan 5')
        assert.equal(rowTask.value.truncated, undefined)
      }

      const byteTask = await reader.readSessionCycle(
        'sess-bytes',
        (ctx) => extractCurrentTaskFromSessionDb(ctx, 'sess-bytes', { maxPayloadBytes: 350 }),
        { force: true }
      )
      assert.equal(byteTask.ok, true)
      if (byteTask.ok) {
        assert.ok(byteTask.value)
        assert.equal(byteTask.value.steps[0]?.title, 'Newest compact plan')
        assert.equal(byteTask.value.truncated, undefined)
      }

      const crossRowGap = await reader.readSessionCycle(
        'sess-cross-row-gap',
        (ctx) => extractCurrentTaskFromSessionDb(ctx, 'sess-cross-row-gap', { maxRows: 2 }),
        { force: true }
      )
      assert.equal(crossRowGap.ok, true)
      if (crossRowGap.ok) {
        assert.ok(crossRowGap.value)
        assert.equal(crossRowGap.value.steps[0]?.title, 'Older tool plan')
        assert.equal(crossRowGap.value.truncated, true)
        assert.equal(crossRowGap.value.incompleteReason, 'Task history exceeded read budget')
      }

      const crossByteGap = await reader.readSessionCycle(
        'sess-cross-byte-gap',
        (ctx) => extractCurrentTaskFromSessionDb(ctx, 'sess-cross-byte-gap', { maxPayloadBytes: 350 }),
        { force: true }
      )
      assert.equal(crossByteGap.ok, true)
      if (crossByteGap.ok) {
        assert.ok(crossByteGap.value)
        assert.equal(crossByteGap.value.steps[0]?.title, 'Status plan')
        assert.equal(crossByteGap.value.truncated, true)
        assert.equal(crossByteGap.value.incompleteReason, 'Task history exceeded read budget')
      }

      // Case 6: status plan at seq 2 + older giant diff at seq 1 dropped by maxPayloadBytes
      // MUST NOT falsely report truncation because first dropped row (seq 1) < latest plan (seq 2).
      insertChatState(db, 'sess-older-diff-bytes', 1, 0)
      insertItem(db, {
        sessionId: 'sess-older-diff-bytes',
        sequence: 1,
        kind: 'diff',
        payload: { patch: 'D'.repeat(600) }
      })
      insertItem(db, {
        sessionId: 'sess-older-diff-bytes',
        sequence: 2,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'plan',
              payload: { steps: [{ title: 'Plan at seq 2', status: 'in_progress' }] }
            }
          }
        }
      })
      const olderDiffBytes = await reader.readSessionCycle(
        'sess-older-diff-bytes',
        (ctx) => extractCurrentTaskFromSessionDb(ctx, 'sess-older-diff-bytes', { maxPayloadBytes: 350 }),
        { force: true }
      )
      assert.equal(olderDiffBytes.ok, true)
      if (olderDiffBytes.ok) {
        assert.ok(olderDiffBytes.value)
        assert.equal(olderDiffBytes.value.steps[0]?.title, 'Plan at seq 2')
        assert.equal(olderDiffBytes.value.truncated, undefined)
      }

      // Case 7: status plan at seq 2 + 2 newer tool-calls at seq 3,4 + 1 older diff at seq 1 (maxRows: 2)
      // First dropped row is seq 1 (< seq 2), so no gap exists after seq 2 -> truncated is undefined.
      insertChatState(db, 'sess-older-diff-rows', 1, 0)
      insertItem(db, {
        sessionId: 'sess-older-diff-rows',
        sequence: 1,
        kind: 'diff',
        payload: { patch: 'small' }
      })
      insertItem(db, {
        sessionId: 'sess-older-diff-rows',
        sequence: 2,
        kind: 'status',
        payload: {
          body: {
            providerFrame: {
              kind: 'plan',
              payload: { steps: [{ title: 'Complete plan', status: 'in_progress' }] }
            }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-older-diff-rows',
        sequence: 3,
        kind: 'tool-call',
        payload: { body: { kind: 'tool-call', name: 'read_file', state: 'completed', input: {} } }
      })
      insertItem(db, {
        sessionId: 'sess-older-diff-rows',
        sequence: 4,
        kind: 'tool-call',
        payload: { body: { kind: 'tool-call', name: 'read_file', state: 'completed', input: {} } }
      })
      const olderDiffRows = await reader.readSessionCycle(
        'sess-older-diff-rows',
        (ctx) => extractCurrentTaskFromSessionDb(ctx, 'sess-older-diff-rows', { maxRows: 2 }),
        { force: true }
      )
      assert.equal(olderDiffRows.ok, true)
      if (olderDiffRows.ok) {
        assert.ok(olderDiffRows.value)
        assert.equal(olderDiffRows.value.steps[0]?.title, 'Complete plan')
        assert.equal(olderDiffRows.value.truncated, undefined)
      }
    } finally {
      db.close()
    }
  })

  it('returns null when there are no active tasks or missing chat state', async () => {
    const dir = makeTempDir('current-task-empty-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      insertChatState(db, 'sess-empty', 1, 0)
      insertItem(db, {
        sessionId: 'sess-empty',
        sequence: 1,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'read_file',
            state: 'completed',
            input: { path: 'README.md' }
          }
        }
      })

      insertChatState(db, 'sess-null-epoch', null, 0)

      const reader = new SessionDbReader({ dbPath })
      assert.equal(await collectCurrentTask(reader, null), null)
      assert.equal(await collectCurrentTask(reader, 'sess-missing'), null)
      assert.equal(await collectCurrentTask(reader, 'sess-null-epoch'), null)
      assert.equal(await collectCurrentTask(reader, 'sess-empty'), null)
    } finally {
      db.close()
    }
  })

  it('uses partial indexes per EXPLAIN QUERY PLAN and executes single-session read under 10 ms', async () => {
    const dir = makeTempDir('current-task-plan-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    try {
      insertChatState(db, 'sess-hot', 1, 0, 2_000)
      db.exec('BEGIN')
      const stmt = db.prepare(
        `INSERT INTO journal_items(
          session_id, epoch, item_id, ordinal, sequence, sequence_index, hidden, root, kind, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      for (let i = 1; i <= 1_500; i += 1) {
        const isTarget = i === 1_494
        stmt.run(
          isTarget || i % 3 === 0 ? 'sess-hot' : `sess-other-${i % 10}`,
          1,
          `bulk-${i}`,
          0,
          i,
          0,
          0,
          1,
          isTarget ? 'tool-call' : i % 5 === 0 ? 'status' : 'tool-call',
          JSON.stringify(
            isTarget
              ? {
                  body: {
                    kind: 'tool-call',
                    name: 'update_steps',
                    state: 'completed',
                    input: { steps: [{ title: 'Indexed hot task', status: 'in_progress' }] }
                  }
                }
              : { body: { kind: 'tool-call', name: 'noop', state: 'completed', input: {} } }
          )
        )
      }
      db.exec('COMMIT')

      const toolPlanRows = db
        .prepare(`EXPLAIN QUERY PLAN SELECT * FROM (\n${CURRENT_TASK_TOOL_CALL_SQL}\n) LIMIT ?`)
        .all('sess-hot', 1, 0, 200) as Array<{ detail?: string }>
      const statusPlanRows = db
        .prepare(`EXPLAIN QUERY PLAN SELECT * FROM (\n${CURRENT_TASK_STATUS_SQL}\n) LIMIT ?`)
        .all('sess-hot', 1, 0, 200) as Array<{ detail?: string }>

      const toolDetails = toolPlanRows.map((r) => String(r.detail ?? '')).join(' | ')
      const statusDetails = statusPlanRows.map((r) => String(r.detail ?? '')).join(' | ')

      assert.equal(toolDetails.includes('SCAN journal_items'), false, `Unexpected scan: ${toolDetails}`)
      assert.equal(statusDetails.includes('SCAN journal_items'), false, `Unexpected scan: ${statusDetails}`)
      assert.equal(
        toolDetails.includes('journal_items_status_tool'),
        true,
        `Expected journal_items_status_tool index, got: ${toolDetails}`
      )
      assert.equal(
        statusDetails.includes('journal_items_root_position') ||
          statusDetails.includes('journal_items_visible_position'),
        true,
        `Expected indexed lookup on journal_items, got: ${statusDetails}`
      )

      const reader = new SessionDbReader({ dbPath })
      const start = performance.now()
      const res = await collectCurrentTask(reader, 'sess-hot')
      const elapsedMs = performance.now() - start

      assert.ok(elapsedMs < 10, `Expected < 10 ms single-session query, got ${elapsedMs.toFixed(2)} ms`)
      assert.ok(res)
      assert.equal(res.steps[0]?.title, 'Indexed hot task')
    } finally {
      db.close()
    }
  })

  it('decodes real Orca v1.4.324 TEXT UUID epoch, providerFrame.payload.head JSON, entries, planId-scoped plan_removed, and inProgress', async () => {
    const dir = makeTempDir('ct-orca-host-format-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDbWithIndexes(dbPath)
    const epochUuid = 'epoch-uuid-a1b2c3d4'
    try {
      insertChatState(db, 'sess-real', epochUuid, 0, 20)

      // 1. Antigravity `plan_update` encoded in `providerFrame.payload.head` with `entries` and camelCase `inProgress`.
      insertItem(db, {
        sessionId: 'sess-real',
        epoch: epochUuid,
        sequence: 2,
        kind: 'status',
        payload: {
          body: {
            kind: 'status',
            providerFrame: {
              provider: 'antigravity',
              kind: 'plan_update',
              payload: {
                truncated: false,
                head: JSON.stringify({
                  plan: {
                    planId: 'plan-alpha',
                    type: 'items',
                    entries: [
                      { content: 'Step one', status: 'completed' },
                      { content: 'Step two', status: 'inProgress' }
                    ]
                  }
                })
              }
            }
          }
        }
      })

      // 2. Unrelated `plan_removed` for `plan-other` MUST NOT clear `plan-alpha`!
      insertItem(db, {
        sessionId: 'sess-real',
        epoch: epochUuid,
        sequence: 3,
        kind: 'status',
        payload: {
          body: {
            kind: 'status',
            providerFrame: {
              provider: 'antigravity',
              kind: 'plan_removed',
              payload: {
                truncated: false,
                head: JSON.stringify({ planId: 'plan-other' })
              }
            }
          }
        }
      })

      const reader = new SessionDbReader({ dbPath })
      const active = await collectCurrentTask(reader, 'sess-real')
      assert.ok(active)
      assert.equal(active.completed, 1)
      assert.equal(active.total, 2)
      assert.equal(active.currentStepTitle, 'Step two')
      assert.equal(active.steps[1]?.status, 'in_progress')

      // 3. Matching `plan_removed` for `plan-alpha` clears it to null!
      insertItem(db, {
        sessionId: 'sess-real',
        epoch: epochUuid,
        sequence: 4,
        kind: 'status',
        payload: {
          body: {
            kind: 'status',
            providerFrame: {
              provider: 'antigravity',
              kind: 'plan_removed',
              payload: {
                truncated: false,
                head: JSON.stringify({ planId: 'plan-alpha' })
              }
            }
          }
        }
      })
      reader.invalidate()
      const cleared = await collectCurrentTask(reader, 'sess-real')
      assert.equal(cleared, null)

      // 4. Codex `notification:turn/plan/updated` encoded inside `payload.head`.
      insertItem(db, {
        sessionId: 'sess-real',
        epoch: epochUuid,
        sequence: 5,
        kind: 'status',
        payload: {
          body: {
            kind: 'status',
            providerFrame: {
              provider: 'codex',
              kind: 'notification:turn/plan/updated',
              payload: {
                truncated: false,
                head: JSON.stringify({
                  plan: [{ step: 'Codex head step', status: 'inProgress' }]
                })
              }
            }
          }
        }
      })
      reader.invalidate()
      const codexPlan = await collectCurrentTask(reader, 'sess-real')
      assert.ok(codexPlan)
      assert.equal(codexPlan.currentStepTitle, 'Codex head step')

      // 5. Host `update_steps` carrying `input.planId` is cleared by a subsequent matching `plan_removed` frame.
      insertItem(db, {
        sessionId: 'sess-real',
        epoch: epochUuid,
        sequence: 6,
        kind: 'tool-call',
        payload: {
          body: {
            kind: 'tool-call',
            name: 'update_steps',
            state: 'completed',
            input: {
              planId: 'acp-plan:shared-42',
              steps: [{ title: 'Tool plan step', status: 'in_progress' }]
            }
          }
        }
      })
      insertItem(db, {
        sessionId: 'sess-real',
        epoch: epochUuid,
        sequence: 7,
        kind: 'status',
        payload: {
          body: {
            kind: 'status',
            providerFrame: {
              provider: 'antigravity',
              kind: 'plan_removed',
              payload: {
                truncated: false,
                head: JSON.stringify({ planId: 'shared-42' })
              }
            }
          }
        }
      })
      reader.invalidate()
      const afterCrossClear = await collectCurrentTask(reader, 'sess-real')
      // Tool plan `acp-plan:shared-42` was removed, leaving earlier Codex plan intact rather than stuck on Tool plan step.
      assert.equal(afterCrossClear?.currentStepTitle, 'Codex head step')
    } finally {
      db.close()
    }
  })
})
