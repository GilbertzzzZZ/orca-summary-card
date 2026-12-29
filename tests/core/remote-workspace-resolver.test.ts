import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {
  readRemoteActiveSessionId,
  resolveUnindexedRemoteHostId
} from '../../src/core/remote-workspace-resolver.ts'

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'summary-card-remote-resolver-'))
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true })
  })
}

function createProfileStateDb(
  dbPath: string,
  options: {
    readonly parts?: ReadonlyArray<{ readonly domain: string; readonly key: string; readonly value: unknown }>
    readonly docs?: ReadonlyArray<{ readonly domain: string; readonly value: unknown }>
  } = {}
): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE profile_state_documents (
        domain TEXT PRIMARY KEY NOT NULL,
        payload TEXT NOT NULL,
        domain_version INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        content_hash TEXT NOT NULL
      );
      CREATE TABLE profile_state_document_parts (
        domain TEXT NOT NULL,
        part_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        payload TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (domain, part_key)
      );
    `)
    const insertPart = db.prepare(
      `INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash)
       VALUES (?, ?, ?, ?, 'h')`
    )
    let ord = 0
    for (const part of options.parts ?? []) {
      insertPart.run(part.domain, part.key, ord++, JSON.stringify(part.value))
    }
    const insertDoc = db.prepare(
      `INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
       VALUES (?, ?, 1, 1, 1000, 'h')`
    )
    for (const doc of options.docs ?? []) {
      insertDoc.run(doc.domain, JSON.stringify(doc.value))
    }
  } finally {
    db.close()
  }
}

describe('remote-workspace-resolver', () => {
  it('resolves authoritative active remote hostId from profile_state_document_parts', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'profile-state.db')
      createProfileStateDb(dbPath, {
        parts: [
          {
            domain: 'workspaceSession',
            key: '["activeWorkspaceExecutionHostId"]',
            value: 'runtime:env-remote-1'
          },
          {
            domain: 'workspaceSession',
            key: '["activeWorktreeId"]',
            value: 'repo-alpha::/srv/projects/demo-repo'
          }
        ]
      })

      const resolved = await resolveUnindexedRemoteHostId('repo-alpha::/srv/projects/demo-repo', {
        userDataDir: dir,
        profileDbPath: dbPath
      })
      assert.equal(resolved, 'runtime:env-remote-1')

      // Unrelated workspace must NOT inherit active remote host.
      const unrelated = await resolveUnindexedRemoteHostId('repo-other::/srv/projects/other', {
        userDataDir: dir,
        profileDbPath: dbPath
      })
      assert.equal(unrelated, null)
    })
  })

  it('never returns local as an unindexed remote hostId', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'profile-state.db')
      createProfileStateDb(dbPath, {
        parts: [
          {
            domain: 'workspaceSession',
            key: '["activeWorkspaceExecutionHostId"]',
            value: 'local'
          },
          {
            domain: 'workspaceSession',
            key: '["activeWorktreeId"]',
            value: 'repo-local::/tmp/local-repo'
          }
        ]
      })

      const resolved = await resolveUnindexedRemoteHostId('repo-local::/tmp/local-repo', {
        userDataDir: dir,
        profileDbPath: dbPath
      })
      assert.equal(resolved, null)
    })
  })

  it('falls back to remote-server-tab-selection.json and fails closed on ambiguous entries', async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        path.join(dir, 'remote-server-tab-selection.json'),
        JSON.stringify({
          version: 1,
          servers: {
            'env-1': {
              'repo-alpha::/srv/projects/demo-repo': {
                activeGroupId: 'g1',
                groups: {
                  g1: { activeTabId: 'structured-agent-session-sess-101' }
                }
              },
              'repo-shared::/shared/path': { activeGroupId: 'g1', groups: {} }
            },
            'env-2': {
              'repo-shared::/shared/path': { activeGroupId: 'g2', groups: {} }
            }
          }
        }),
        'utf8'
      )

      const unique = await resolveUnindexedRemoteHostId('repo-alpha::/srv/projects/demo-repo', {
        userDataDir: dir,
        profileDbPath: path.join(dir, 'missing.db')
      })
      assert.equal(unique, 'runtime:env-1')

      const ambiguous = await resolveUnindexedRemoteHostId('repo-shared::/shared/path', {
        userDataDir: dir,
        profileDbPath: path.join(dir, 'missing.db')
      })
      assert.equal(ambiguous, null)

      const activeSid = await readRemoteActiveSessionId(
        'env-1',
        'repo-alpha::/srv/projects/demo-repo',
        { userDataDir: dir }
      )
      assert.equal(activeSid, 'sess-101')
    })
  })

  it('falls back to hostRepoCatalogSnapshots and disambiguates duplicate repoIds by remote path', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'profile-state.db')
      createProfileStateDb(dbPath, {
        docs: [
          {
            domain: 'hostRepoCatalogSnapshots',
            value: {
              'env-linux': {
                repos: [
                  { id: 'repo-unique', path: '/home/dev/demo', displayName: 'Demo' },
                  { id: 'repo-dup', path: '/home/dev/shared', displayName: 'Shared' }
                ]
              },
              'env-win': {
                repos: [
                  { id: 'repo-dup', path: 'D:/projects/shared', displayName: 'Shared' }
                ]
              }
            }
          }
        ]
      })

      assert.equal(
        await resolveUnindexedRemoteHostId('repo-unique::/home/dev/demo', {
          userDataDir: dir,
          profileDbPath: dbPath
        }),
        'runtime:env-linux'
      )

      assert.equal(
        await resolveUnindexedRemoteHostId('repo-dup::D:\\projects\\shared', {
          userDataDir: dir,
          profileDbPath: dbPath
        }),
        'runtime:env-win'
      )

      // Path does not match either repo root when repoId is duplicated -> fail closed.
      assert.equal(
        await resolveUnindexedRemoteHostId('repo-dup::/other/worktree/shared', {
          userDataDir: dir,
          profileDbPath: dbPath
        }),
        null
      )
    })
  })

  it('returns null from readRemoteActiveSessionId when active tab is not a structured agent session', async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        path.join(dir, 'remote-server-tab-selection.json'),
        JSON.stringify({
          version: 1,
          servers: {
            'env-1': {
              'repo-alpha::/srv/projects/demo-repo': {
                activeGroupId: 'g1',
                groups: {
                  g1: { activeTabId: 'terminal-tab-42' }
                }
              }
            }
          }
        }),
        'utf8'
      )

      assert.equal(
        await readRemoteActiveSessionId('env-1', 'repo-alpha::/srv/projects/demo-repo', {
          userDataDir: dir
        }),
        null
      )
    })
  })
})
