import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'
import { createContextCollector } from '../../src/blocks/context/collector.ts'
import { ProfileStateReader } from '../../src/blocks/context/profile-state-reader.ts'
import type { ContextBlockData } from '../../src/blocks/context/types.ts'
import { createContextView } from '../../src/blocks/context/view.ts'
import { ContextBus } from '../../src/core/context-bus.ts'
import type { BlockSnapshot, BlockViewHelpers } from '../../src/core/block-contract.ts'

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
  children: FakeElement[] = []
  private _textContent = ''
  private attrs = new Map<string, string>()
  private listeners = new Map<string, Array<() => void>>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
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
  it('follows local agent-session thread via identity alias and avoids feedback loops', async () => {
    const dir = makeTempDir('ctx-split-')
    const dbPath = path.join(dir, 'profile-state.db')
    const db = createSplitPartsDb(dbPath)
    const worktreeKey = 'repo-1::/tmp/demo-ws'
    const identityId = 'identity:wt2:local:11111111-2222-3333-4444-555555555555'

    upsertPart(db, 'worktreeIdentityAliases', JSON.stringify([`local|${worktreeKey}`]), [
      'wt2:local:11111111-2222-3333-4444-555555555555'
    ])
    upsertPart(db, 'workspaceSession', JSON.stringify(['activeGroupIdByWorktree', worktreeKey]), 'grp-1')
    upsertPart(db, 'workspaceSession', JSON.stringify(['tabGroups', worktreeKey]), [
      { id: 'grp-1', activeTabId: 'tab-chat-1', tabOrder: ['tab-chat-1'] }
    ])
    upsertPart(db, 'workspaceSession', JSON.stringify(['unifiedTabs', worktreeKey]), [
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
    db.close()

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

    const collector = createContextCollector({
      dbPath,
      localHostname: 'dev-box.local'
    })

    const controller = new AbortController()
    const first = await collector.collect({
      scope: bus.getScope(),
      signal: controller.signal,
      bus,
      manual: false
    })

    assert.equal(first.status, 'ready')
    assert.deepEqual(first.data, {
      hostLabel: 'dev-box',
      workspaceName: 'acme-app',
      branch: 'feat/demo',
      mode: 'thread',
      chatTitle: 'Fix layout glitch',
      sessionId: 'sess-alpha',
      agent: 'codex',
      tabKind: 'agent-session'
    })
    assert.equal(bus.getScope().sessionId, 'sess-alpha')
    assert.equal(bus.getScope().sessionTitle, 'Fix layout glitch')
    assert.equal(bus.getScope().agent, 'codex')
    assert.equal(scopeChanges, 1)

    // Re-collecting with updated scope must NOT emit another scope change (no infinite loop).
    const second = await collector.collect({
      scope: bus.getScope(),
      signal: controller.signal,
      bus,
      manual: false
    })
    assert.equal(second.status, 'ready')
    assert.equal(scopeChanges, 1)

    collector.dispose?.()
    bus.dispose()
  })

  it('detects WAL-only writes without checkpoint via dual .db + -wal fingerprint', async () => {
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

      // Commit a WAL-only update (keep writer open, no checkpoint).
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

  it('returns no-active-chat and clears previous sessionId when an editor tab is active', async () => {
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
      localHostname: 'dev-box'
    })
    const result = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(result.status, 'ready')
    assert.equal(result.data?.mode, 'no-active-chat')
    assert.equal(result.data?.tabKind, 'editor')
    assert.equal(result.data?.sessionId, null)
    assert.equal(bus.getScope().sessionId, null)
    assert.equal(bus.getScope().sessionTitle, null)
    assert.equal(bus.getScope().agent, null)

    collector.dispose?.()
    bus.dispose()
  })

  it('soft-degrades to workspace-local when node:sqlite is unavailable', async () => {
    const bus = await createStartedBus({
      workspaceId: 'repo-4::/tmp/demo-nosqlite',
      workspaceName: 'acme-app',
      workspacePath: '/tmp/demo-nosqlite'
    })

    const collector = createContextCollector({
      dbPath: '/tmp/does-not-matter/profile-state.db',
      localHostname: 'dev-box',
      sqliteLoader: async () => {
        throw new Error('node:sqlite missing')
      }
    })

    const result = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(result.status, 'ready')
    assert.equal(result.data?.mode, 'workspace-local')
    assert.equal(result.data?.chatTitle, null)
    assert.match(result.data?.degradedNote ?? '', /node:sqlite missing/)

    collector.dispose?.()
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

  it('skips local DB read and returns workspace-remote for remote workspaces', async () => {
    const bus = await createStartedBus({
      workspaceId: 'repo-5::/remote/acme-app',
      workspaceName: 'acme-remote',
      workspacePath: '/remote/acme-app',
      hostId: 'ssh:remote-box'
    })

    let loaderCalled = false
    const collector = createContextCollector({
      dbPath: '/tmp/nonexistent/profile-state.db',
      sqliteLoader: async () => {
        loaderCalled = true
        return {}
      }
    })

    const result = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })

    assert.equal(loaderCalled, false)
    assert.equal(result.status, 'ready')
    assert.equal(result.data?.mode, 'workspace-remote')
    assert.equal(result.data?.hostLabel, 'remote-box')
    assert.equal(result.data?.sessionId, null)

    collector.dispose?.()
    bus.dispose()
  })

  it('handles no active workspace and empty hostname fallback, and escapes text in view', async () => {
    const bus = await createStartedBus({ workspaceId: null })
    const collector = createContextCollector({
      dbPath: '/tmp/nonexistent/profile-state.db',
      localHostname: '   .local  '
    })

    const emptyRes = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(emptyRes.status, 'ready')
    assert.equal(emptyRes.data?.hostLabel, 'local')
    assert.equal(emptyRes.data?.mode, 'no-workspace')
    assert.equal(emptyRes.data?.workspaceName, null)

    // Render XSS payload and confirm textContent-only output.
    const doc = makeFakeDocument()
    const view = createContextView(doc)
    const container = doc.createElement('div') as unknown as HTMLElement
    const xssTitle = '<img src=x onerror=alert(1)>'

    let copied = ''
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copied = text
          }
        }
      }
    })

    try {
      view.render(
        container,
        makeSnapshot({
          hostLabel: 'dev-box',
          workspaceName: 'acme-app',
          branch: 'main',
          mode: 'thread',
          chatTitle: xssTitle,
          sessionId: 'sess-xss',
          agent: 'codex',
          tabKind: 'agent-session'
        }),
        makeViewHelpers()
      )

      const fakeContainer = container as unknown as FakeElement
      const rows = fakeContainer.findAll((el) => el.className === 'sc-ctx-row')
      assert.equal(rows.length, 3)
      const imgEls = fakeContainer.findAll((el) => el.tagName === 'IMG')
      assert.equal(imgEls.length, 0)

      const valEls = fakeContainer.findAll((el) => el.className.includes('sc-ctx-val'))
      assert.equal(valEls[2]?.textContent, xssTitle)
      assert.equal(valEls[2]?.getAttribute('title'), `${xssTitle} (codex)`)

      valEls[2]?.click()
      assert.equal(copied, xssTitle)

      // Check remote view label.
      view.render(
        container,
        makeSnapshot({
          hostLabel: 'remote-box',
          workspaceName: 'acme-remote',
          branch: null,
          mode: 'workspace-remote',
          chatTitle: null,
          sessionId: null,
          agent: null,
          tabKind: null
        }),
        makeViewHelpers()
      )
      const remoteVals = fakeContainer.findAll((el) => el.className.includes('sc-ctx-val'))
      assert.equal(remoteVals[2]?.textContent, 'Workspace view (remote)')

      // Check no-workspace omits row 3.
      view.render(container, makeSnapshot(emptyRes.data!), makeViewHelpers())
      const emptyRows = fakeContainer.findAll((el) => el.className === 'sc-ctx-row')
      assert.equal(emptyRows.length, 2)
      assert.match(fakeContainer.textContent, /No active workspace/)

      // Check editor-active label.
      view.render(
        container,
        makeSnapshot({
          hostLabel: 'dev-box',
          workspaceName: 'acme-app',
          branch: 'main',
          mode: 'no-active-chat',
          chatTitle: null,
          sessionId: null,
          agent: null,
          tabKind: 'editor'
        }),
        makeViewHelpers()
      )
      const editorVals = fakeContainer.findAll((el) => el.className.includes('sc-ctx-val'))
      assert.equal(editorVals[2]?.textContent, 'Editor active')
    } finally {
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator)
      } else {
        delete (globalThis as { navigator?: unknown }).navigator
      }
    }

    collector.dispose?.()
    bus.dispose()
  })

  it('clears stale bus thread identity on unmatched DB and resolves alias beyond 500 historical rows', async () => {
    const dir = makeTempDir('ctx-over500-')
    const dbPath = path.join(dir, 'profile-state.db')
    const db = createSplitPartsDb(dbPath, false)

    // Seed 520 historical aliases plus target alias #521.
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
    const collector = createContextCollector({ dbPath, localHostname: 'dev-box' })

    const matched = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: false
    })
    assert.equal(matched.data?.mode, 'thread')
    assert.equal(bus.getScope().sessionId, 'sess-521')
    assert.equal(bus.getScope().agent, 'codex')

    // Prune workspace session rows so DB becomes unmatched; bus MUST clear stale sessionId & agent.
    db.exec("DELETE FROM profile_state_document_parts WHERE domain = 'workspaceSession'")
    db.close()

    const unmatched = await collector.collect({
      scope: bus.getScope(),
      signal: new AbortController().signal,
      bus,
      manual: true
    })
    assert.equal(unmatched.data?.mode, 'workspace-local')
    assert.equal(bus.getScope().sessionId, null)
    assert.equal(bus.getScope().agent, null)

    collector.dispose?.()
    bus.dispose()
  })
})
