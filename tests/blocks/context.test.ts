import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import {
  createContextCollector,
  DEFAULT_CONTEXT_POLL_INTERVAL_MS
} from '../../src/blocks/context/collector.ts'
import {
  CONTEXT_USAGE_QUERY,
  ContextUsageReader
} from '../../src/blocks/context/context-usage-reader.ts'
import { ProfileStateReader } from '../../src/blocks/context/profile-state-reader.ts'
import type { ContextBlockData } from '../../src/blocks/context/types.ts'
import { createContextView } from '../../src/blocks/context/view.ts'
import type { BlockSnapshot, BlockViewHelpers } from '../../src/core/block-contract.ts'
import { ContextBus } from '../../src/core/context-bus.ts'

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

function createSplitPartsDb(dbPath: string, walMode = false): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  if (walMode) {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  db.exec(`
    CREATE TABLE profile_state_document_parts (
      domain TEXT NOT NULL,
      part_key TEXT NOT NULL,
      ordinal INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT ''
    );
  `)
  return db
}

function upsertPart(
  db: DatabaseSync,
  domain: string,
  partKey: string,
  payload: unknown
): void {
  db.prepare(
    'DELETE FROM profile_state_document_parts WHERE domain = ? AND part_key = ?'
  ).run(domain, partKey)
  db.prepare(
    'INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, 0, ?, ?)'
  ).run(domain, partKey, JSON.stringify(payload), 'h')
}

function createSessionDomainDb(
  dbPath: string,
  options: { readonly walMode?: boolean; readonly includeKindIndex?: boolean } = {}
): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  if (options.walMode) {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  db.exec(`
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      epoch TEXT,
      context_boundary INTEGER
    );
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      kind TEXT,
      context_window INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    );
  `)
  if (options.includeKindIndex !== false) {
    db.exec(`
      CREATE INDEX journal_items_kind
      ON journal_items(session_id, epoch, kind, ordinal)
      WHERE hidden = 0;
    `)
  }
  return db
}

function seedTurnRow(
  db: DatabaseSync,
  params: {
    sessionId: string
    epoch: string
    itemId: string
    ordinal: number
    sequence: number
    hidden?: number
    kind?: string
    contextWindow?: number
    payload: unknown
  }
): void {
  const payloadJson =
    typeof params.payload === 'string' ? params.payload : JSON.stringify(params.payload)
  db.prepare(
    `INSERT INTO journal_items (session_id, epoch, item_id, ordinal, sequence, hidden, kind, context_window, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.sessionId,
    params.epoch,
    params.itemId,
    params.ordinal,
    params.sequence,
    params.hidden ?? 0,
    params.kind ?? 'turn',
    params.contextWindow ?? 0,
    payloadJson
  )
}

async function createStartedBus(params: {
  workspaceId: string | null
  workspaceName?: string
  workspacePath?: string
  branch?: string | null
  hostId?: string | null
}): Promise<ContextBus> {
  const bus = new ContextBus('rt-test')
  await bus.start({
    readContext: async () =>
      params.workspaceId
        ? {
            workspaceId: params.workspaceId,
            displayName: params.workspaceName ?? 'acme-app',
            branch: params.branch ?? 'main'
          }
        : null,
    listWorkspaces: async () =>
      params.workspaceId
        ? [
            {
              id: params.workspaceId,
              name: params.workspaceName ?? 'acme-app',
              path: params.workspacePath ?? '/tmp/demo-ws',
              branch: params.branch ?? 'main',
              hostId: params.hostId ?? null
            }
          ]
        : [],
    onWorkspaceChanged: () => () => {}
  })
  return bus
}

class FakeElement {
  readonly tagName: string
  className = ''
  style: Record<string, string> = {}
  children: FakeElement[] = []
  private _textContent = ''
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<() => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent
    }
    return this._textContent + this.children.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.children = []
    this._textContent = String(value)
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child)
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child)
    if (idx !== -1) {
      this.children.splice(idx, 1)
    }
    return child
  }

  addEventListener(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  click(): void {
    for (const fn of this.listeners.get('click') ?? []) {
      fn()
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = []
    if (predicate(this)) {
      out.push(this)
    }
    for (const child of this.children) {
      out.push(...child.findAll(predicate))
    }
    return out
  }
}

function makeFakeDocument(): Document {
  return {
    createElement(tag: string) {
      return new FakeElement(tag)
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag)
    }
  } as unknown as Document
}

function makeViewHelpers(): BlockViewHelpers {
  return {
    openExternal: async () => ({ opened: true }),
    requestRefresh: async () => {},
    getStorage: async () => null,
    setStorage: async () => {}
  }
}

function makeSnapshot(data: ContextBlockData): BlockSnapshot<ContextBlockData> {
  return {
    blockId: 'context',
    status: 'ready',
    scopeKey: 'local::ws::sess',
    generation: 1,
    version: 1,
    updatedAt: 1_700_000_000_000,
    data
  }
}

describe('Block 1: Context', () => {
  it('follows local thread, skips duplicate DB read on updateThreadIdentity, and omits deprecated fields', async () => {
    const dir = makeTempDir('ctx-split-')
    const profileDbPath = path.join(dir, 'profile-state.db')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const worktreeKey = 'repo-1::/tmp/demo-ws'
    const identityId = 'identity:wt2:local:11111111-2222-3333-4444-555555555555'

    const pDb = createSplitPartsDb(profileDbPath)
    upsertPart(pDb, 'worktreeIdentityAliases', JSON.stringify([`local|${worktreeKey}`]), [
      'wt2:local:11111111-2222-3333-4444-555555555555'
    ])
    upsertPart(pDb, 'workspaceSession', JSON.stringify(['activeGroupIdByWorktree', worktreeKey]), 'grp-1')
    upsertPart(pDb, 'workspaceSession', JSON.stringify(['tabGroups', worktreeKey]), [
      { id: 'grp-1', activeTabId: 'tab-chat-1', tabOrder: ['tab-chat-1'] }
    ])
    upsertPart(pDb, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
      {
        id: 'tab-chat-1',
        entityId: 'sess-alpha',
        groupId: 'grp-1',
        contentType: 'agent-session',
        agentSessionAgent: 'codex',
        label: 'Raw thread label',
        customLabel: 'Fix layout glitch'
      }
    ])
    pDb.close()

    const sDb = createSessionDomainDb(sessionDbPath)
    sDb
      .prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)')
      .run('sess-alpha', 'ep-1', 0)
    sDb
      .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      .run(
        'sess-alpha',
        JSON.stringify({ provider: 'codex', options: { model: 'codex-model-5', effort: 'high' } })
      )
    seedTurnRow(sDb, {
      sessionId: 'sess-alpha',
      epoch: 'ep-1',
      itemId: 'turn-1',
      ordinal: 10,
      sequence: 5,
      contextWindow: 0,
      payload: {
        body: {
          durationMs: 12_340,
          contextUsage: {
            used: {
              kind: 'report',
              model: 'unknown',
              usedTokens: 60_000,
              windowTokens: 400_000,
              percentage: 15,
              categories: [],
              capturedAt: 1_700_000_001_000
            }
          }
        }
      }
    })
    sDb.close()

    const bus = await createStartedBus({
      workspaceId: identityId,
      workspaceName: 'acme-app',
      workspacePath: '/tmp/demo-ws',
      branch: 'feat/demo'
    })

    let scopeChanges = 0
    bus.onScopeChange(() => {
      scopeChanges += 1
    })

    const usageReader = new ContextUsageReader({ dbPath: sessionDbPath })
    let usageReadCalls = 0
    const origRead = usageReader.read.bind(usageReader)
    usageReader.read = async (sessionId: string) => {
      usageReadCalls += 1
      return origRead(sessionId)
    }
    let invalidateCalls = 0
    const origInvalidate = usageReader.invalidate.bind(usageReader)
    usageReader.invalidate = () => {
      invalidateCalls += 1
      origInvalidate()
    }

    const collector = createContextCollector({
      dbPath: profileDbPath,
      usageReader
    })

    const controller = new AbortController()
    // Generation 1 updates thread identity on the bus and MUST skip the DB read.
    const first = await collector.collect({
      scope: bus.getScope(),
      signal: controller.signal,
      bus,
      manual: false
    })

    assert.equal(first.status, 'hidden')
    assert.equal(first.data, null)
    assert.equal(usageReadCalls, 0)
    assert.equal(bus.getScope().sessionId, 'sess-alpha')
    assert.equal(bus.getScope().sessionTitle, 'Fix layout glitch')
    assert.equal(bus.getScope().agent, 'codex')
    assert.equal(scopeChanges, 1)

    // Generation 2 (already matching identity) performs the single DB read and emits ready without legacy fields.
    const second = await collector.collect({
      scope: bus.getScope(),
      signal: controller.signal,
      bus,
      manual: false
    })
    assert.equal(second.status, 'ready')
    assert.equal(usageReadCalls, 1)
    assert.equal(scopeChanges, 1)
    assert.ok(second.data)
    assert.equal('hostLabel' in second.data, false)
    assert.equal('workspaceName' in second.data, false)
    assert.equal('branch' in second.data, false)
    assert.equal('chatTitle' in second.data, false)
    assert.equal('tabKind' in second.data, false)
    assert.equal(second.data.mode, 'thread')
    assert.equal(second.data.sessionId, 'sess-alpha')
    assert.equal(second.data.agent, 'codex')
    assert.equal(second.data.usage?.model, 'codex-model-5')
    assert.equal(second.data.usage?.effort, 'high')
    assert.equal(second.data.usage?.durationMs, 12_340)

    const beforeDisposeInvalidates = invalidateCalls
    collector.dispose?.()
    assert.ok(invalidateCalls > beforeDisposeInvalidates)
    bus.dispose()
  })

  it('parses Claude report categories with free_space and deferred split without subtracting usedTokens', async () => {
    const dir = makeTempDir('ctx-claude-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDomainDb(dbPath)
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-claude',
      'ep-c',
      2
    )
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-claude',
      JSON.stringify({ provider: 'claude', options: { model: 'claude-fallback', effort: 'max' } })
    )
    seedTurnRow(db, {
      sessionId: 'sess-claude',
      epoch: 'ep-c',
      itemId: 'turn-claude',
      ordinal: 30,
      sequence: 10,
      contextWindow: 1,
      payload: {
        body: {
          durationMs: 22_005,
          contextUsage: {
            used: {
              kind: 'report',
              model: 'claude-opus-4',
              usedTokens: 180_000,
              windowTokens: 700_000,
              percentage: 26,
              autoCompactAtTokens: 667_000,
              capturedAt: 1_700_000_002_000,
              categories: [
                { id: 'system_prompt', name: 'System prompt', tokens: 3_500 },
                { id: 'messages', name: 'Messages', tokens: 80_500 },
                { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 266_000, deferred: true },
                { id: 'system_tools_deferred', name: 'System tools (deferred)', tokens: 25_000, deferred: true },
                // Deliberately different from windowTokens - usedTokens (520_000) to prove direct usage.
                { id: 'free_space', name: 'Free space', tokens: 500_500 }
              ]
            }
          }
        }
      }
    })
    db.close()

    const reader = new ContextUsageReader({ dbPath })
    const usage = await reader.read('sess-claude')
    assert.ok(usage)
    assert.equal(usage.sourceKind, 'report')
    assert.equal(usage.model, 'claude-opus-4')
    assert.equal(usage.effort, 'max')
    assert.equal(usage.usedTokens, 180_000)
    assert.equal(usage.windowTokens, 700_000)
    assert.equal(usage.percent, 26)
    assert.equal(usage.autoCompactAtTokens, 667_000)
    assert.equal(usage.durationMs, 22_005)
    assert.equal(usage.capturedAt, 1_700_000_002_000)
    assert.equal(usage.freeSpaceTokens, 500_500)
    assert.equal(usage.freeSpacePercent, 71.5)
    assert.deepEqual(
      usage.categories.map((c) => c.id),
      ['system_prompt', 'messages', 'free_space']
    )
    assert.deepEqual(
      usage.deferredCategories.map((c) => c.id),
      ['mcp_tools_deferred', 'system_tools_deferred']
    )
    assert.equal(usage.deferredCategories[0]?.deferred, true)
    assert.equal(usage.categories[0]?.percent, 0.5)
  })

  it('parses Codex report with context_window = 0 and unknown model fallback, plus Antigravity estimate', async () => {
    const dir = makeTempDir('ctx-providers-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDomainDb(dbPath)

    // Codex session (context_window = 0, used.model = 'unknown')
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-codex',
      'ep-x',
      0
    )
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-codex',
      JSON.stringify({ provider: 'codex', options: { model: 'o-series-demo', effort: 'medium' } })
    )
    seedTurnRow(db, {
      sessionId: 'sess-codex',
      epoch: 'ep-x',
      itemId: 'turn-codex',
      ordinal: 12,
      sequence: 3,
      contextWindow: 0,
      payload: {
        body: {
          durationMs: 22_584,
          contextUsage: {
            used: {
              kind: 'report',
              model: 'unknown',
              usedTokens: 62_000,
              windowTokens: 400_000,
              percentage: 15.5,
              categories: [],
              capturedAt: 1_700_000_003_000
            }
          }
        }
      }
    })

    // Antigravity session (estimate)
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-ag',
      'ep-a',
      0
    )
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-ag',
      JSON.stringify({ provider: 'antigravity', options: { model: 'ag-model-demo', effort: 'high' } })
    )
    seedTurnRow(db, {
      sessionId: 'sess-ag',
      epoch: 'ep-a',
      itemId: 'turn-ag',
      ordinal: 8,
      sequence: 2,
      contextWindow: 1,
      payload: {
        body: {
          completedAt: 1_700_000_004_000,
          contextUsage: {
            used: {
              kind: 'estimate',
              usage: {
                inputTokens: 100_000,
                outputTokens: 5_000,
                cacheReadInputTokens: 40_000,
                cacheCreationInputTokens: 15_000
              },
              capturedAt: 1_700_000_004_100
            },
            window: {
              tokens: 1_000_000,
              capturedAt: 1_700_000_004_050
            }
          }
        }
      }
    })
    db.close()

    const reader = new ContextUsageReader({ dbPath })

    const codexUsage = await reader.read('sess-codex')
    assert.ok(codexUsage)
    assert.equal(codexUsage.sourceKind, 'report')
    assert.equal(codexUsage.model, 'o-series-demo')
    assert.equal(codexUsage.effort, 'medium')
    assert.equal(codexUsage.durationMs, 22_584)
    assert.equal(codexUsage.percent, 15.5)
    assert.equal(codexUsage.freeSpaceTokens, 338_000)
    assert.equal(codexUsage.freeSpacePercent, 84.5)

    const agUsage = await reader.read('sess-ag')
    assert.ok(agUsage)
    assert.equal(agUsage.sourceKind, 'estimate')
    assert.equal(agUsage.model, 'ag-model-demo')
    assert.equal(agUsage.effort, 'high')
    assert.equal(agUsage.inputTokens, 100_000)
    assert.equal(agUsage.outputTokens, 5_000)
    assert.equal(agUsage.cacheReadTokens, 40_000)
    assert.equal(agUsage.cacheCreationTokens, 15_000)
    assert.equal(agUsage.usedTokens, 160_000)
    assert.equal(agUsage.windowTokens, 1_000_000)
    assert.equal(agUsage.percent, 16)
    assert.equal(agUsage.freeSpaceTokens, 840_000)
    assert.equal(agUsage.freeSpacePercent, 84)
    assert.equal(agUsage.autoCompactAtTokens, null)
    assert.deepEqual(agUsage.categories, [])
    assert.deepEqual(agUsage.deferredCategories, [])
  })

  it('skips unknown/missing/corrupt turns and enforces index plan with no TEMP B-TREE', async () => {
    const dir = makeTempDir('ctx-plan-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDomainDb(dbPath)
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-skip',
      'ep-s',
      5
    )

    // Verify EXPLAIN QUERY PLAN uses journal_items_kind with NO TEMP B-TREE.
    const planRows = db
      .prepare(`EXPLAIN QUERY PLAN ${CONTEXT_USAGE_QUERY}`)
      .all('sess-skip', 'ep-s', 5) as Array<{ detail?: string }>
    const planText = planRows.map((row) => String(row.detail ?? '')).join('\n')
    assert.match(planText, /SEARCH journal_items USING INDEX journal_items_kind/)
    assert.doesNotMatch(planText, /TEMP B-TREE/i)

    // Valid older turn inside boundary.
    seedTurnRow(db, {
      sessionId: 'sess-skip',
      epoch: 'ep-s',
      itemId: 'turn-valid',
      ordinal: 10,
      sequence: 6,
      payload: {
        body: {
          contextUsage: {
            used: {
              kind: 'report',
              model: 'demo-valid',
              usedTokens: 50_000,
              windowTokens: 200_000,
              percentage: 25
            }
          }
        }
      }
    })
    // Newer unknown turn.
    seedTurnRow(db, {
      sessionId: 'sess-skip',
      epoch: 'ep-s',
      itemId: 'turn-unknown',
      ordinal: 20,
      sequence: 7,
      payload: { body: { contextUsage: { used: { kind: 'unknown' } } } }
    })
    // Newer missing contextUsage turn.
    seedTurnRow(db, {
      sessionId: 'sess-skip',
      epoch: 'ep-s',
      itemId: 'turn-missing',
      ordinal: 30,
      sequence: 8,
      payload: { body: {} }
    })
    // Newer corrupt JSON turn.
    seedTurnRow(db, {
      sessionId: 'sess-skip',
      epoch: 'ep-s',
      itemId: 'turn-corrupt',
      ordinal: 40,
      sequence: 9,
      payload: '{not-valid-json'
    })
    // Turn before context_boundary should be ignored (tested via another session).
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-cleared',
      'ep-s',
      10
    )
    seedTurnRow(db, {
      sessionId: 'sess-cleared',
      epoch: 'ep-s',
      itemId: 'turn-old',
      ordinal: 50,
      sequence: 10,
      payload: {
        body: {
          contextUsage: {
            used: { kind: 'report', usedTokens: 10, windowTokens: 100 }
          }
        }
      }
    })
    db.close()

    const reader = new ContextUsageReader({ dbPath })
    const valid = await reader.read('sess-skip')
    assert.ok(valid)
    assert.equal(valid.model, 'demo-valid')
    assert.equal(valid.usedTokens, 50_000)

    const cleared = await reader.read('sess-cleared')
    assert.equal(cleared, null)
  })

  it('invalidates ContextUsageReader cache on WAL-only writes and enforces byte budget / missing index / driver errors', async () => {
    const dir = makeTempDir('ctx-usage-wal-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const writer = createSessionDomainDb(dbPath, { walMode: true })

    try {
      writer
        .prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)')
        .run('sess-wal', 'ep-w', 0)
      seedTurnRow(writer, {
        sessionId: 'sess-wal',
        epoch: 'ep-w',
        itemId: 'turn-1',
        ordinal: 1,
        sequence: 1,
        payload: {
          body: {
            contextUsage: {
              used: { kind: 'report', model: 'm1', usedTokens: 10_000, windowTokens: 100_000 }
            }
          }
        }
      })

      const reader = new ContextUsageReader({ dbPath, forceRecheckMs: 60_000 })
      const first = await reader.read('sess-wal')
      assert.equal(first?.usedTokens, 10_000)

      // WAL-only insert without checkpoint must invalidate the cache.
      const beforeSize = statSync(dbPath).size
      seedTurnRow(writer, {
        sessionId: 'sess-wal',
        epoch: 'ep-w',
        itemId: 'turn-2',
        ordinal: 2,
        sequence: 2,
        payload: {
          body: {
            contextUsage: {
              used: { kind: 'report', model: 'm2', usedTokens: 45_000, windowTokens: 100_000 }
            }
          }
        }
      })
      assert.equal(statSync(dbPath).size, beforeSize)

      const second = await reader.read('sess-wal')
      assert.equal(second?.usedTokens, 45_000)
      assert.equal(second?.model, 'm2')

      // Oversized payload stops scanning at byte budget and returns null.
      const hugePad = 'x'.repeat(300 * 1024)
      seedTurnRow(writer, {
        sessionId: 'sess-wal',
        epoch: 'ep-w',
        itemId: 'turn-huge',
        ordinal: 3,
        sequence: 3,
        payload: {
          pad: hugePad,
          body: {
            contextUsage: {
              used: { kind: 'report', model: 'm3', usedTokens: 99_000, windowTokens: 100_000 }
            }
          }
        }
      })
      const oversized = await reader.read('sess-wal')
      assert.equal(oversized, null)
    } finally {
      writer.close()
    }

    // Missing journal_items_kind index returns null safely.
    const noIdxPath = path.join(dir, 'no-index.db')
    const noIdxDb = createSessionDomainDb(noIdxPath, { includeKindIndex: false })
    noIdxDb
      .prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)')
      .run('sess-1', 'ep-1', 0)
    seedTurnRow(noIdxDb, {
      sessionId: 'sess-1',
      epoch: 'ep-1',
      itemId: 't1',
      ordinal: 1,
      sequence: 1,
      payload: {
        body: { contextUsage: { used: { kind: 'report', usedTokens: 10, windowTokens: 100 } } }
      }
    })
    noIdxDb.close()
    assert.equal(await new ContextUsageReader({ dbPath: noIdxPath }).read('sess-1'), null)

    // Missing DB and missing node:sqlite return null safely.
    assert.equal(await new ContextUsageReader({ dbPath: path.join(dir, 'missing.db') }).read('sess-1'), null)
    assert.equal(
      await new ContextUsageReader({
        dbPath,
        sqliteLoader: async () => {
          throw new Error('node:sqlite missing')
        }
      }).read('sess-wal'),
      null
    )
  })

  it('detects WAL-only writes in ProfileStateReader without checkpoint', async () => {
    const dir = makeTempDir('ctx-wal-')
    const dbPath = path.join(dir, 'profile-state.db')
    const writer = createSplitPartsDb(dbPath, true)
    const worktreeKey = 'repo-2::/tmp/demo-wal'

    upsertPart(writer, 'workspaceSession', JSON.stringify(['activeTabIdByWorktree', worktreeKey]), 'tab-1')
    upsertPart(writer, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
      {
        id: 'tab-1',
        entityId: 'sess-1',
        contentType: 'agent-session',
        agentSessionAgent: 'claude',
        label: 'Initial thread'
      },
      {
        id: 'tab-2',
        entityId: 'sess-2',
        contentType: 'agent-session',
        agentSessionAgent: 'antigravity',
        label: 'Switched thread in WAL'
      }
    ])

    const reader = new ProfileStateReader({
      dbPath,
      forceRecheckMs: 60_000
    })

    try {
      const first = await reader.resolveActiveThread({
        workspaceId: worktreeKey,
        workspacePath: '/tmp/demo-wal'
      })
      assert.equal(first.status, 'thread')
      assert.equal(first.sessionId, 'sess-1')
      assert.equal(first.sessionTitle, 'Initial thread')

      upsertPart(
        writer,
        'workspaceSession',
        JSON.stringify(['activeTabIdByWorktree', worktreeKey]),
        'tab-2'
      )

      const second = await reader.resolveActiveThread({
        workspaceId: worktreeKey,
        workspacePath: '/tmp/demo-wal'
      })
      assert.equal(second.status, 'thread')
      assert.equal(second.sessionId, 'sess-2')
      assert.equal(second.sessionTitle, 'Switched thread in WAL')
      assert.equal(second.agent, 'antigravity')
    } finally {
      reader.invalidate()
      writer.close()
    }
  })

  it('returns hidden and clears previous sessionId when editor tab active, no usage, or node:sqlite unavailable', async () => {
    const dir = makeTempDir('ctx-editor-')
    const dbPath = path.join(dir, 'profile-state.db')
    const db = createSplitPartsDb(dbPath)
    const worktreeKey = 'repo-3::/tmp/demo-editor'

    upsertPart(db, 'workspaceSession', JSON.stringify(['activeTabIdByWorktree', worktreeKey]), 'tab-ed')
    upsertPart(db, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
      {
        id: 'tab-ed',
        entityId: '/tmp/demo-editor/index.ts',
        contentType: 'editor',
        label: 'index.ts'
      }
    ])
    db.close()

    const bus = await createStartedBus({
      workspaceId: worktreeKey,
      workspaceName: 'acme-editor',
      workspacePath: '/tmp/demo-editor'
    })
    bus.updateThreadIdentity(worktreeKey, bus.getScope().generation, {
      sessionId: 'stale-sess',
      sessionTitle: 'Old chat',
      agent: 'codex'
    })

    const collector = createContextCollector({
      dbPath,
      sessionDbPath: path.join(dir, 'missing-session.db')
    })
    const result = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(result.status, 'hidden')
    assert.equal(result.data, null)
    assert.equal(bus.getScope().sessionId, null)
    assert.equal(bus.getScope().sessionTitle, null)
    assert.equal(bus.getScope().agent, null)

    const noSqliteCollector = createContextCollector({
      dbPath: path.join(dir, 'does-not-matter.db'),
      sessionDbPath: path.join(dir, 'does-not-matter-session.db'),
      sqliteLoader: async () => {
        throw new Error('node:sqlite missing')
      }
    })
    const noSqliteResult = await noSqliteCollector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(noSqliteResult.status, 'hidden')
    assert.equal(noSqliteResult.data, null)

    // Active thread without any session DB usage row also returns hidden.
    const threadDbPath = path.join(dir, 'thread-only.db')
    const tDb = createSplitPartsDb(threadDbPath)
    upsertPart(tDb, 'workspaceSession', JSON.stringify(['activeTabIdByWorktree', worktreeKey]), 'tab-t')
    upsertPart(tDb, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
      {
        id: 'tab-t',
        entityId: 'sess-empty',
        contentType: 'agent-session',
        agentSessionAgent: 'claude',
        label: 'Empty chat'
      }
    ])
    tDb.close()
    bus.updateThreadIdentity(worktreeKey, bus.getScope().generation, {
      sessionId: 'sess-empty',
      sessionTitle: 'Empty chat',
      agent: 'claude'
    })
    const noUsageCollector = createContextCollector({
      dbPath: threadDbPath,
      sessionDbPath: path.join(dir, 'missing-session.db')
    })
    const noUsageResult = await noUsageCollector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(noUsageResult.status, 'hidden')
    assert.equal(noUsageResult.data, null)

    collector.dispose?.()
    noSqliteCollector.dispose?.()
    noUsageCollector.dispose?.()
    bus.dispose()
  })

  it('falls back to legacy profile_state_documents table when split-parts table is absent', async () => {
    const dir = makeTempDir('ctx-legacy-')
    const dbPath = path.join(dir, 'profile-state.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE profile_state_documents (
        domain TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
    `)
    const worktreeKey = 'repo-legacy::/tmp/demo-legacy'
    db.prepare('INSERT INTO profile_state_documents (domain, payload) VALUES (?, ?)').run(
      'workspaceSession',
      JSON.stringify({
        activeTabIdByWorktree: { [worktreeKey]: 'legacy-tab' },
        tabsByWorktree: {
          [worktreeKey]: [
            {
              id: 'legacy-tab',
              entityId: 'legacy-sess',
              contentType: 'agent-session',
              agentSessionAgent: 'claude',
              label: 'Legacy thread'
            }
          ]
        }
      })
    )
    db.close()

    const reader = new ProfileStateReader({ dbPath })
    const res = await reader.resolveActiveThread({
      workspaceId: 'folder:other-id',
      workspacePath: '/tmp/demo-legacy'
    })

    assert.equal(res.status, 'thread')
    assert.equal(res.sessionId, 'legacy-sess')
    assert.equal(res.sessionTitle, 'Legacy thread')
    assert.equal(res.agent, 'claude')
    reader.invalidate()
  })

  it('skips local DB read and returns hidden for remote or empty workspaces', async () => {
    const remoteBus = await createStartedBus({
      workspaceId: 'repo-5::/remote/acme-app',
      workspaceName: 'acme-remote',
      workspacePath: '/remote/acme-app',
      hostId: 'ssh:remote-box'
    })

    let loaderCalled = false
    const collector = createContextCollector({
      dbPath: '/tmp/nonexistent/profile-state.db',
      sessionDbPath: '/tmp/nonexistent/agent-session-domain.db',
      sqliteLoader: async () => {
        loaderCalled = true
        return {}
      }
    })

    const remoteRes = await collector.collect({
      scope: remoteBus.getScope(),
      signal: new AbortController().signal,
      bus: remoteBus,
      manual: false
    })
    assert.equal(loaderCalled, false)
    assert.equal(remoteRes.status, 'hidden')
    assert.equal(remoteRes.data, null)

    const emptyBus = await createStartedBus({ workspaceId: null })
    const emptyRes = await collector.collect({
      scope: emptyBus.getScope(),
      signal: new AbortController().signal,
      bus: emptyBus,
      manual: false
    })
    assert.equal(loaderCalled, false)
    assert.equal(emptyRes.status, 'hidden')
    assert.equal(emptyRes.data, null)

    collector.dispose?.()
    remoteBus.dispose()
    emptyBus.dispose()
  })

  it('renders Claude categories/deferred, Codex & Antigravity summaries, /compact copy at >=80%, and zero-flicker patch()', async () => {
    const viewSource = readFileSync(
      path.join(process.cwd(), 'src/blocks/context/view.ts'),
      'utf8'
    )
    assert.doesNotMatch(viewSource, /['"]node:/)
    assert.doesNotMatch(viewSource, /\binnerHTML\b/)

    const doc = makeFakeDocument()
    const view = createContextView(doc)
    const container = doc.createElement('div') as unknown as HTMLElement
    const fakeContainer = container as unknown as FakeElement

    // Preserve PanelShell degraded banner.
    const banner = new FakeElement('div')
    banner.className = 'sc-block-degraded'
    banner.textContent = 'Notice'
    fakeContainer.appendChild(banner)

    const copiedTexts: string[] = []
    const helpers: BlockViewHelpers = {
      ...makeViewHelpers(),
      copyText: async (text) => {
        copiedTexts.push(text)
        return true
      }
    }

    const claudeData: ContextBlockData = {
      mode: 'thread',
      sessionId: 'sess-claude',
      agent: 'claude',
      usage: {
        usedTokens: 145_600,
        windowTokens: 700_000,
        percent: 21,
        autoCompactAtTokens: 665_000,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheCreationTokens: null,
        durationMs: null,
        model: 'Opus 5.6',
        effort: 'high',
        categories: [
          { id: 'free_space', name: 'Free space', tokens: 521_500, percent: 74.5, deferred: false },
          { id: 'messages', name: 'Messages', tokens: 81_900, percent: 11.7, deferred: false }
        ],
        deferredCategories: [
          { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 266_500, percent: null, deferred: true }
        ],
        freeSpaceTokens: 521_500,
        freeSpacePercent: 74.5,
        sourceKind: 'report',
        capturedAt: 1_700_000_000_000
      }
    }

    view.render(container, makeSnapshot(claudeData), helpers)
    assert.ok(fakeContainer.findAll((el) => el.className === 'sc-block-degraded').length === 1)
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-model')[0]?.textContent, 'Opus 5.6 · High')
    assert.equal(
      fakeContainer.findAll((el) => el.className === 'sc-ctx-usage-text')[0]?.textContent,
      '145.6k / 700k (21%)'
    )
    // Collapsed state keeps sleek 2-line layout (no redundant summary row underneath bar).
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    // Auto-compact marker positioned at 665k / 700k = 95%.
    const marker = fakeContainer.findAll((el) => el.getAttribute('data-meter-part') === 'marker')[0]
    assert.ok(marker)
    assert.equal(marker.style.left, '95%')
    // /compact hidden at 21% usage.
    assert.equal(fakeContainer.findAll((el) => el.getAttribute('data-action') === 'copy-compact').length, 0)
    // Breakdown collapsed by default.
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-breakdown').length, 0)

    // Clicking header expands Claude categories + Loaded on demand deferred section.
    const headBtn = fakeContainer.findAll((el) => el.className === 'sc-ctx-head')[0]
    assert.ok(headBtn)
    headBtn.click()
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-breakdown').length, 1)
    assert.equal(
      fakeContainer.findAll((el) => el.className === 'sc-ctx-deferred-caption')[0]?.textContent,
      'Loaded on demand'
    )
    const detailRows = fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row'))
    assert.equal(detailRows.length, 3)
    assert.equal(detailRows[0]?.textContent, 'Free space74.5%')
    assert.equal(detailRows[2]?.textContent, 'MCP tools (deferred)266.5k')

    // Zero-flicker patch() preserves root DOM node, meter fill node, and expanded state while showing /compact at >=80%.
    const rootBefore = fakeContainer.findAll((el) => el.getAttribute('data-context-root') === 'true')[0]
    const fillBefore = fakeContainer.findAll((el) => el.getAttribute('data-meter-part') === 'fill')[0]
    const highUsageData: ContextBlockData = {
      ...claudeData,
      usage: {
        ...claudeData.usage!,
        usedTokens: 574_000,
        percent: 82,
        freeSpaceTokens: 126_000,
        freeSpacePercent: 18,
        categories: [
          { id: 'free_space', name: 'Free space', tokens: 126_000, percent: 18, deferred: false },
          { id: 'messages', name: 'Messages', tokens: 448_000, percent: 64, deferred: false }
        ]
      }
    }
    const patched = view.patch!(container, { ...makeSnapshot(highUsageData), version: 2 }, helpers)
    assert.equal(patched, true)
    assert.strictEqual(
      fakeContainer.findAll((el) => el.getAttribute('data-context-root') === 'true')[0],
      rootBefore
    )
    assert.strictEqual(
      fakeContainer.findAll((el) => el.getAttribute('data-meter-part') === 'fill')[0],
      fillBefore
    )
    assert.equal(fillBefore?.style.width, '82%')
    assert.equal(
      fakeContainer.findAll((el) => el.className === 'sc-ctx-usage-text')[0]?.textContent,
      '574k / 700k (82%)'
    )
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    // Expanded breakdown stayed open and updated in place.
    const updatedRows = fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row'))
    assert.equal(updatedRows[0]?.textContent, 'Free space18%')

    // /compact button has been removed and does not render even at >=80% usage.
    assert.equal(fakeContainer.findAll((el) => el.getAttribute('data-action') === 'copy-compact').length, 0)
    assert.deepEqual(copiedTexts, [])

    // patch() returns false on scopeKey change; render() resets expanded state.
    assert.equal(
      view.patch!(container, { ...makeSnapshot(highUsageData), scopeKey: 'local::ws::other', version: 3 }, helpers),
      false
    )

    // Codex summary & Antigravity estimate summary + expanded token rows.
    const codexData: ContextBlockData = {
      mode: 'thread',
      sessionId: 'sess-codex',
      agent: 'codex',
      usage: {
        usedTokens: 62_000,
        windowTokens: 400_000,
        percent: 15.5,
        autoCompactAtTokens: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheCreationTokens: null,
        durationMs: 2_400,
        model: null,
        effort: 'medium',
        categories: [],
        deferredCategories: [],
        freeSpaceTokens: 338_000,
        freeSpacePercent: 84.5,
        sourceKind: 'report',
        capturedAt: 1_700_000_003_000
      }
    }
    view.render(container, { ...makeSnapshot(codexData), scopeKey: 'local::ws::codex', version: 4 }, helpers)
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-breakdown').length, 0)
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-model')[0]?.textContent, 'codex · Medium')
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    fakeContainer.findAll((el) => el.className === 'sc-ctx-head')[0]?.click()
    const codexRows = fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row'))
    assert.deepEqual(
      codexRows.map((r) => r.getAttribute('data-metric-key')),
      ['used', 'free-space', 'duration']
    )

    const agData: ContextBlockData = {
      mode: 'thread',
      sessionId: 'sess-ag',
      agent: 'antigravity',
      usage: {
        usedTokens: 160_000,
        windowTokens: 1_000_000,
        percent: 16,
        autoCompactAtTokens: null,
        inputTokens: 100_000,
        outputTokens: 5_000,
        cacheReadTokens: 40_000,
        cacheCreationTokens: 15_000,
        durationMs: null,
        model: '<img src=x onerror=alert(1)>',
        effort: 'high',
        categories: [],
        deferredCategories: [],
        freeSpaceTokens: 840_000,
        freeSpacePercent: 84,
        sourceKind: 'estimate',
        capturedAt: 1_700_000_004_000
      }
    }
    view.render(container, { ...makeSnapshot(agData), scopeKey: 'local::ws::ag', version: 5 }, helpers)
    assert.equal(fakeContainer.findAll((el) => el.tagName === 'IMG').length, 0)
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    fakeContainer.findAll((el) => el.className === 'sc-ctx-head')[0]?.click()
    const agRows = fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row'))
    assert.deepEqual(
      agRows.map((r) => r.getAttribute('data-metric-key')),
      ['input', 'cache-read', 'cache-write', 'output', 'free-space']
    )

    // Near auto-compact threshold also stays clean with no /compact button.
    const nearCompactData: ContextBlockData = {
      ...claudeData,
      usage: {
        ...claudeData.usage!,
        usedTokens: 460_000,
        windowTokens: 700_000,
        percent: 66,
        autoCompactAtTokens: 500_000
      }
    }
    view.render(container, { ...makeSnapshot(nearCompactData), scopeKey: 'local::ws::near', version: 6 }, helpers)
    assert.equal(fakeContainer.findAll((el) => el.getAttribute('data-action') === 'copy-compact').length, 0)
  })

  it('clears stale bus thread identity on unmatched DB and resolves alias beyond 500 historical rows', async () => {
    const dir = makeTempDir('ctx-over500-')
    const dbPath = path.join(dir, 'profile-state.db')
    const db = createSplitPartsDb(dbPath, false)

    const insert = db.prepare(
      'INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, ?, ?, ?)'
    )
    for (let i = 1; i <= 520; i += 1) {
      insert.run(
        'worktreeIdentityAliases',
        JSON.stringify([`local|repo-${i}::/tmp/ws-${i}`]),
        i,
        JSON.stringify([`wt2:local:old-${i}`]),
        'h'
      )
    }
    const targetKey = 'repo-521::/tmp/ws-521'
    insert.run(
      'worktreeIdentityAliases',
      JSON.stringify([`local|${targetKey}`]),
      521,
      JSON.stringify(['wt2:local:newest-521']),
      'h'
    )
    upsertPart(db, 'workspaceSession', JSON.stringify(['activeTabIdByWorktree', targetKey]), 'tab-521')
    upsertPart(db, 'workspaceSession', JSON.stringify(['unifiedTabs', targetKey]), [
      {
        id: 'tab-521',
        entityId: 'sess-521',
        contentType: 'agent-session',
        agentSessionAgent: 'codex',
        label: 'Newest thread 521'
      }
    ])

    const bus = await createStartedBus({
      workspaceId: 'identity:wt2:local:newest-521',
      workspaceName: 'ws-521',
      workspacePath: '/tmp/ws-521'
    })
    const collector = createContextCollector({
      dbPath,
      sessionDbPath: path.join(dir, 'missing-session.db')
    })

    const matched = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(matched.status, 'hidden')
    assert.equal(bus.getScope().sessionId, 'sess-521')
    assert.equal(bus.getScope().agent, 'codex')

    db.exec("DELETE FROM profile_state_document_parts WHERE domain = 'workspaceSession'")
    db.close()

    const unmatched = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: true
    })
    assert.equal(unmatched.status, 'hidden')
    assert.equal(bus.getScope().sessionId, null)
    assert.equal(bus.getScope().agent, null)

    collector.dispose?.()
    bus.dispose()
  })

  it('hides zero split tokens across report and estimate, keeps non-zero splits, and computes durationMs fallback', async () => {
    const dir = makeTempDir('ctx-duration-')
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const db = createSessionDomainDb(dbPath)

    // Session 1: completedAt - startedAt fallback (no durationMs).
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-dur-started',
      'ep-1',
      0
    )
    seedTurnRow(db, {
      sessionId: 'sess-dur-started',
      epoch: 'ep-1',
      itemId: 'turn-1',
      ordinal: 1,
      sequence: 1,
      payload: {
        body: {
          startedAt: 1_700_000_010_000,
          requestedAt: 1_700_000_001_000,
          completedAt: 1_700_000_014_500,
          contextUsage: {
            used: {
              kind: 'estimate',
              usage: { inputTokens: 80_000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
            },
            window: { tokens: 200_000 }
          }
        }
      }
    })

    // Session 2: completedAt - requestedAt fallback when startedAt absent.
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)').run(
      'sess-dur-req',
      'ep-2',
      0
    )
    seedTurnRow(db, {
      sessionId: 'sess-dur-req',
      epoch: 'ep-2',
      itemId: 'turn-2',
      ordinal: 1,
      sequence: 1,
      payload: {
        body: {
          requestedAt: 1_700_000_020_000,
          completedAt: 1_700_000_023_200,
          contextUsage: {
            used: {
              kind: 'report',
              usedTokens: 50_000,
              windowTokens: 200_000,
              percentage: 25,
              categories: [],
              usage: { inputTokens: 50_000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
            }
          }
        }
      }
    })
    db.close()

    const reader = new ContextUsageReader({ dbPath })
    const startedUsage = await reader.read('sess-dur-started')
    assert.ok(startedUsage)
    assert.equal(startedUsage.durationMs, 4_500)
    assert.equal(startedUsage.outputTokens, 0)

    const reqUsage = await reader.read('sess-dur-req')
    assert.ok(reqUsage)
    assert.equal(reqUsage.durationMs, 3_200)
    assert.equal(reqUsage.outputTokens, 0)

    const doc = makeFakeDocument()
    const helpers = makeViewHelpers()
    const container = doc.createElement('div') as unknown as HTMLElement
    const fakeContainer = container as unknown as FakeElement
    const view = createContextView(doc)

    // Antigravity estimate with outputTokens: 0 hides all zero split fields.
    view.render(
      container,
      {
        ...makeSnapshot({ mode: 'thread', sessionId: 'sess-dur-started', agent: 'antigravity', usage: startedUsage }),
        scopeKey: 'local::ws::ag-zero',
        version: 1
      },
      helpers
    )
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    fakeContainer.findAll((el) => el.className === 'sc-ctx-head')[0]?.click()
    const agZeroRows = fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row'))
    assert.deepEqual(
      agZeroRows.map((r) => r.getAttribute('data-metric-key')),
      ['used', 'free-space', 'duration']
    )

    // Codex report with empty categories and outputTokens: 0 also hides zero fields.
    view.render(
      container,
      {
        ...makeSnapshot({ mode: 'thread', sessionId: 'sess-dur-req', agent: 'codex', usage: reqUsage }),
        scopeKey: 'local::ws::codex-zero',
        version: 2
      },
      helpers
    )
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    fakeContainer.findAll((el) => el.className === 'sc-ctx-head')[0]?.click()
    assert.deepEqual(
      fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row')).map((r) => r.getAttribute('data-metric-key')),
      ['used', 'free-space', 'duration']
    )

    // Partial non-zero split (output > 0, cache === 0) displays Output and hides zero Cache rows.
    const partialSplit: ContextBlockData = {
      mode: 'thread',
      sessionId: 'sess-partial',
      agent: 'codex',
      usage: {
        usedTokens: 42_000,
        windowTokens: 200_000,
        percent: 21,
        autoCompactAtTokens: null,
        inputTokens: 40_000,
        outputTokens: 2_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        durationMs: 1_500,
        model: 'codex-model',
        effort: null,
        categories: [],
        deferredCategories: [],
        freeSpaceTokens: 158_000,
        freeSpacePercent: 79,
        sourceKind: 'report',
        capturedAt: 1_700_000_030_000
      }
    }
    view.render(
      container,
      { ...makeSnapshot(partialSplit), scopeKey: 'local::ws::partial', version: 3 },
      helpers
    )
    assert.equal(fakeContainer.findAll((el) => el.className === 'sc-ctx-summary').length, 0)
    fakeContainer.findAll((el) => el.className === 'sc-ctx-head')[0]?.click()
    assert.deepEqual(
      fakeContainer.findAll((el) => el.className.includes('sc-ctx-detail-row')).map((r) => r.getAttribute('data-metric-key')),
      ['input', 'output', 'free-space', 'duration']
    )
  })

  it('uses 5s default pollIntervalMs and syncs mid-thread provider/title switches from agent_session_records without ping-pong', async () => {
    const dir = makeTempDir('ctx-provider-sync-')
    const profileDbPath = path.join(dir, 'profile-state.db')
    const sessionDbPath = path.join(dir, 'agent-session-domain.db')
    const worktreeKey = 'repo-sync::/tmp/demo-sync'

    const pDb = createSplitPartsDb(profileDbPath, true)
    upsertPart(pDb, 'workspaceSession', JSON.stringify(['activeTabIdByWorktree', worktreeKey]), 'tab-auto')
    upsertPart(pDb, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
      {
        id: 'tab-auto',
        entityId: 'sess-sync',
        contentType: 'agent-session',
        agentSessionAgent: 'claude',
        label: 'Stale auto label'
      }
    ])

    const sDb = createSessionDomainDb(sessionDbPath, { walMode: true })
    sDb
      .prepare('INSERT INTO journal_chat_state (session_id, epoch, context_boundary) VALUES (?, ?, ?)')
      .run('sess-sync', 'ep-1', 0)
    sDb
      .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      .run(
        'sess-sync',
        JSON.stringify({
          provider: 'claude',
          conversationName: 'Original thread',
          options: { model: 'claude-model-1', effort: 'medium' }
        })
      )
    seedTurnRow(sDb, {
      sessionId: 'sess-sync',
      epoch: 'ep-1',
      itemId: 'turn-1',
      ordinal: 1,
      sequence: 1,
      payload: {
        body: {
          contextUsage: {
            used: {
              kind: 'report',
              model: 'claude-model-1',
              usedTokens: 20_000,
              windowTokens: 200_000,
              percentage: 10
            }
          }
        }
      }
    })

    const bus = await createStartedBus({
      workspaceId: worktreeKey,
      workspaceName: 'acme-sync',
      workspacePath: '/tmp/demo-sync'
    })

    const collector = createContextCollector({
      dbPath: profileDbPath,
      sessionDbPath,
      forceRecheckMs: 60_000
    })

    assert.equal(collector.pollIntervalMs, 5_000)
    assert.equal(DEFAULT_CONTEXT_POLL_INTERVAL_MS, 5_000)

    try {
      // Seed thread identity matching stale profile-state.db values.
      const initGen = bus.getScope().generation
      const first = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(first.status, 'hidden')
      assert.equal(bus.getScope().sessionId, 'sess-sync')
      assert.equal(bus.getScope().agent, 'claude')
      assert.equal(bus.getScope().sessionTitle, 'Stale auto label')
      assert.equal(bus.getScope().generation, initGen + 1)

      // Mid-thread provider switch updates agent_session_records while profile-state.db stays frozen.
      sDb
        .prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
        .run(
          JSON.stringify({
            provider: 'antigravity',
            conversationName: 'Switched thread',
            options: { model: 'ag-model-2', effort: 'high' }
          }),
          'sess-sync'
        )

      const switched = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(switched.status, 'hidden')
      assert.equal(bus.getScope().agent, 'antigravity')
      assert.equal(bus.getScope().sessionTitle, 'Switched thread')
      const stabilizedGen = bus.getScope().generation

      // Next generation hits 0ms cache and stabilizes with zero ping-pong back to claude.
      const ready = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(ready.status, 'ready')
      assert.equal(ready.data?.agent, 'antigravity')
      assert.equal(bus.getScope().agent, 'antigravity')
      assert.equal(bus.getScope().sessionTitle, 'Switched thread')
      assert.equal(bus.getScope().generation, stabilizedGen)

      // Subsequent poll still stays on antigravity without bumping generation.
      const steady = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(steady.status, 'ready')
      assert.equal(steady.data?.agent, 'antigravity')
      assert.equal(bus.getScope().generation, stabilizedGen)

      // Explicit customLabel must NOT be overwritten by conversationName.
      upsertPart(pDb, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
        {
          id: 'tab-auto',
          entityId: 'sess-sync',
          contentType: 'agent-session',
          agentSessionAgent: 'claude',
          label: 'Stale auto label',
          customLabel: 'Pinned User Title'
        }
      ])
      const customLabelRes = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(customLabelRes.status, 'hidden')
      assert.equal(bus.getScope().agent, 'antigravity')
      assert.equal(bus.getScope().sessionTitle, 'Pinned User Title')
      const customGen = bus.getScope().generation
      const customSteady = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(customSteady.status, 'ready')
      assert.equal(customSteady.data?.agent, 'antigravity')
      assert.equal(bus.getScope().sessionTitle, 'Pinned User Title')
      assert.equal(bus.getScope().generation, customGen)

      // Zero-turn thread (no journal_chat_state row yet, usage === null) still syncs providerSwitchDivider.toAgent.
      upsertPart(pDb, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
        {
          id: 'tab-auto',
          entityId: 'sess-zero-turn',
          contentType: 'agent-session',
          agentSessionAgent: 'claude',
          label: 'Fresh chat'
        }
      ])
      sDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-zero-turn',
          JSON.stringify({
            providerSwitchDivider: { toAgent: 'antigravity' },
            providerConversationTitle: { title: 'Zero-turn switched' }
          })
        )
      const zeroFirst = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(zeroFirst.status, 'hidden')
      assert.equal(bus.getScope().sessionId, 'sess-zero-turn')
      assert.equal(bus.getScope().agent, 'claude')

      const zeroSync = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(zeroSync.status, 'hidden')
      assert.equal(bus.getScope().agent, 'antigravity')
      assert.equal(bus.getScope().sessionTitle, 'Zero-turn switched')
      const zeroGen = bus.getScope().generation

      const zeroSteady = await collector.collect({
        scope: bus.getScope(),
        signal: new AbortController().signal,
        bus,
        manual: false
      })
      assert.equal(zeroSteady.status, 'hidden')
      assert.equal(bus.getScope().agent, 'antigravity')
      assert.equal(bus.getScope().sessionTitle, 'Zero-turn switched')
      assert.equal(bus.getScope().generation, zeroGen)
    } finally {
      collector.dispose?.()
      pDb.close()
      sDb.close()
      bus.dispose()
    }
  })
})
