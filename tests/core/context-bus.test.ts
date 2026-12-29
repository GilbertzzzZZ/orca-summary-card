import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ContextBus,
  type ContextBusHostAdapter,
  type WorkspaceContextInput,
  type WorkspaceListEntryInput
} from '../../src/core/context-bus.ts'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ContextBus', () => {
  it('fails closed for unindexed workspaces (isRemote: true, hostConfirmedLocal: false, workspacePath: null)', () => {
    const bus = new ContextBus()
    bus.applyWorkspaceContext({
      workspaceId: 'proj::/remote/workspace/path',
      displayName: 'remote-ws',
      branch: 'main'
    })

    const scope = bus.getScope()
    assert.equal(scope.workspaceId, 'proj::/remote/workspace/path')
    assert.equal(scope.hostConfirmedLocal, false)
    assert.equal(scope.isRemote, true)
    assert.equal(scope.workspacePath, null)
    assert.equal(scope.hostId, null)
    assert.equal(scope.hostLabel, 'remote')

    // Unconfirmed/remote scope must reject local thread identity injection.
    const updated = bus.updateThreadIdentity(scope.workspaceId!, scope.generation, {
      sessionId: 'sess-1',
      sessionTitle: 'Local thread',
      agent: null
    })
    assert.equal(updated, false)
    assert.equal(bus.getScope().sessionId, null)
    bus.dispose()
  })

  it('treats indexed hostId: null as local and decodes ssh:/runtime: host labels safely', async () => {
    const bus = new ContextBus()
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null

    const adapter: ContextBusHostAdapter = {
      async readContext() {
        return {
          workspaceId: 'proj::/tmp/local-ws',
          displayName: 'local-ws',
          branch: 'main'
        }
      },
      async listWorkspaces(): Promise<readonly WorkspaceListEntryInput[]> {
        return [
          {
            id: 'proj::/tmp/local-ws',
            name: 'local-ws',
            path: '/tmp/local-ws',
            branch: 'main',
            hostId: null
          },
          {
            id: 'proj::/srv/remote-ws',
            name: 'remote-ws',
            path: '/srv/remote-ws',
            branch: 'dev',
            hostId: 'ssh:dev%20box'
          },
          {
            id: 'proj::/srv/bad-uri',
            name: 'bad-uri',
            path: '/srv/bad-uri',
            branch: 'dev',
            hostId: 'runtime:%E0%A4%A'
          }
        ]
      },
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      },
      onWorkspaceRemoved() {
        return () => undefined
      }
    }

    await bus.start(adapter)
    const localScope = bus.getScope()
    assert.equal(localScope.hostId, 'local')
    assert.equal(localScope.hostLabel, 'local')
    assert.equal(localScope.hostConfirmedLocal, true)
    assert.equal(localScope.isRemote, false)
    assert.equal(localScope.workspacePath, '/tmp/local-ws')

    onChanged!({ workspaceId: 'proj::/srv/remote-ws', displayName: 'remote-ws', branch: 'dev' })
    const sshScope = bus.getScope()
    assert.equal(sshScope.hostId, 'ssh:dev%20box')
    assert.equal(sshScope.hostLabel, 'dev box')
    assert.equal(sshScope.isRemote, true)
    assert.equal(sshScope.hostConfirmedLocal, false)
    assert.equal(sshScope.workspacePath, null)

    // Malformed percent-encoding must not throw.
    onChanged!({ workspaceId: 'proj::/srv/bad-uri', displayName: 'bad-uri', branch: 'dev' })
    const badUriScope = bus.getScope()
    assert.equal(badUriScope.hostLabel, 'remote (%E0%A4%A)')
    assert.equal(badUriScope.isRemote, true)
    assert.match(badUriScope.scopeKey, /^runtime:%E0%A4%A::/)

    bus.dispose()
  })

  it('prevents stale async workspace.list responses from resurrecting a removed workspace or mutating after dispose', async () => {
    const bus = new ContextBus()
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null
    let onRemoved: ((payload: { workspaceId?: string; workspaceListId?: string }) => void) | null = null
    let listCalls = 0
    const slowRefresh = createDeferred<readonly WorkspaceListEntryInput[]>()

    const adapter: ContextBusHostAdapter = {
      async readContext() {
        return { workspaceId: 'ws-a', displayName: 'A', branch: 'main' }
      },
      async listWorkspaces() {
        listCalls += 1
        if (listCalls === 1) {
          return [{ id: 'ws-a', name: 'A', path: '/tmp/a', branch: 'main', hostId: 'local' }]
        }
        return slowRefresh.promise
      },
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      },
      onWorkspaceRemoved(listener) {
        onRemoved = listener
        return () => undefined
      }
    }

    await bus.start(adapter)
    assert.equal(bus.getScope().workspaceId, 'ws-a')

    // Trigger an unindexed workspace change so ContextBus launches an async listWorkspaces refresh.
    onChanged!({ workspaceId: 'ws-b', displayName: 'B', branch: 'feat' })
    assert.equal(bus.getScope().workspaceId, 'ws-b')
    assert.equal(bus.getScope().hostConfirmedLocal, false)

    // Before listWorkspaces settles, workspace ws-b is removed.
    onRemoved!({ workspaceId: 'ws-b' })
    assert.equal(bus.getScope().workspaceId, null)

    // Now the stale listWorkspaces resolves with ws-b; it must NOT resurrect ws-b.
    slowRefresh.resolve([{ id: 'ws-b', name: 'B', path: '/tmp/b', branch: 'feat', hostId: 'local' }])
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(bus.getScope().workspaceId, null)
    assert.equal(bus.getScope().workspaceName, null)

    bus.dispose()
    const genAfterDispose = bus.getScope().generation
    onChanged!({ workspaceId: 'ws-c', displayName: 'C', branch: 'main' })
    assert.equal(bus.getScope().generation, genAfterDispose)
  })

  it('rejects stale-generation updateThreadIdentity writes and accepts matching local generation', async () => {
    const bus = new ContextBus()
    await bus.start({
      async readContext() {
        return { workspaceId: 'ws-local', displayName: 'local', branch: 'main' }
      },
      async listWorkspaces() {
        return [{ id: 'ws-local', name: 'local', path: '/tmp/local', branch: 'main', hostId: 'local' }]
      },
      onWorkspaceChanged: () => () => undefined,
      onWorkspaceRemoved: () => () => undefined
    })

    const initial = bus.getScope()
    assert.equal(initial.hostConfirmedLocal, true)

    // Wrong generation must be rejected.
    assert.equal(
      bus.updateThreadIdentity('ws-local', initial.generation - 1, {
        sessionId: 'stale-sess',
        sessionTitle: 'Stale',
        agent: null
      }),
      false
    )
    assert.equal(bus.getScope().sessionId, null)

    // Matching generation succeeds and increments generation.
    assert.equal(
      bus.updateThreadIdentity('ws-local', initial.generation, {
        sessionId: 'sess-1',
        sessionTitle: 'Active chat',
        agent: 'codex'
      }),
      true
    )
    const after = bus.getScope()
    assert.equal(after.sessionId, 'sess-1')
    assert.equal(after.sessionTitle, 'Active chat')
    assert.equal(after.agent, 'codex')
    assert.equal(after.generation, initial.generation + 1)

    // Reusing the old generation again is rejected.
    assert.equal(
      bus.updateThreadIdentity('ws-local', initial.generation, {
        sessionId: 'sess-2',
        sessionTitle: 'Second',
        agent: null
      }),
      false
    )
    assert.equal(bus.getScope().sessionId, 'sess-1')
    bus.dispose()
  })

  it('removing unrelated workspace A never cancels workspace B pending index refresh', async () => {
    const bus = new ContextBus()
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null
    let onRemoved: ((payload: { workspaceId?: string; workspaceListId?: string }) => void) | null = null
    let listCalls = 0
    const refreshForB = createDeferred<readonly WorkspaceListEntryInput[]>()

    await bus.start({
      async readContext() {
        return { workspaceId: 'ws-a', displayName: 'A', branch: 'main' }
      },
      async listWorkspaces() {
        listCalls += 1
        if (listCalls === 1) {
          return [{ id: 'ws-a', name: 'A', path: '/tmp/a', branch: 'main', hostId: 'local' }]
        }
        return refreshForB.promise
      },
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      },
      onWorkspaceRemoved(listener) {
        onRemoved = listener
        return () => undefined
      }
    })

    // Switch to unindexed workspace B (starts async index refresh).
    onChanged!({ workspaceId: 'ws-b', displayName: 'B', branch: 'feat' })
    assert.equal(bus.getScope().workspaceId, 'ws-b')
    assert.equal(bus.getScope().hostConfirmedLocal, false)

    // Remove unrelated workspace A while B's refresh is still in flight.
    onRemoved!({ workspaceId: 'ws-a' })
    assert.equal(bus.getScope().workspaceId, 'ws-b')

    // B's refresh completes (even if stale list still mentions A): B becomes confirmed local, A stays removed.
    refreshForB.resolve([
      { id: 'ws-a', name: 'A', path: '/tmp/a', branch: 'main', hostId: 'local' },
      { id: 'ws-b', name: 'B', path: '/tmp/b', branch: 'feat', hostId: 'local' }
    ])
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(bus.getScope().workspaceId, 'ws-b')
    assert.equal(bus.getScope().hostConfirmedLocal, true)
    assert.equal(bus.getScope().isRemote, false)
    assert.equal(bus.getScope().workspacePath, '/tmp/b')

    // Switching back to removed ws-a treats it as unindexed (not resurrected from stale list).
    onChanged!({ workspaceId: 'ws-a', displayName: 'A', branch: 'main' })
    assert.equal(bus.getScope().hostConfirmedLocal, false)
    bus.dispose()
  })

  it('uses localHostname and resolves remote runtime environment names safely with syncToken race guard', async () => {
    const envDeferred = createDeferred<string | null>()
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null

    const bus = new ContextBus({
      localHostname: 'dev-mac.local',
      resolveRemoteEnvironmentName: async (envId) => {
        if (envId === 'env-123') {
          return envDeferred.promise
        }
        return null
      }
    })

    await bus.start({
      async readContext() {
        return { workspaceId: 'ws-local', displayName: 'local', branch: 'main' }
      },
      async listWorkspaces() {
        return [
          { id: 'ws-local', name: 'local', path: '/tmp/local', branch: 'main', hostId: 'local' },
          { id: 'ws-remote', name: 'remote', path: '/srv/remote', branch: 'main', hostId: 'runtime:env-123' }
        ]
      },
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      },
      onWorkspaceRemoved: () => () => undefined
    })

    assert.equal(bus.getScope().hostLabel, 'dev-mac')

    onChanged!({ workspaceId: 'ws-remote', displayName: 'remote', branch: 'main' })
    assert.equal(bus.getScope().hostLabel, 'remote (env-123)')

    envDeferred.resolve('Remote Build Box')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(bus.getScope().hostLabel, 'Remote Build Box')
    assert.equal(bus.getScope().environmentId, 'env-123')
    assert.equal(bus.getScope().worktreeSelector, 'path:/srv/remote')

    // Switching back to local never lets a stale remote lookup clobber hostLabel.
    onChanged!({ workspaceId: 'ws-local', displayName: 'local', branch: 'main' })
    assert.equal(bus.getScope().hostLabel, 'dev-mac')
    assert.equal(bus.getScope().environmentId, null)
    bus.dispose()
  })

  it('normalizes remote runtime identity selector to identity:wt2:local and resolves canonical envId', async () => {
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null
    const bus = new ContextBus({
      localHostname: 'dev-mac.local',
      resolveRemoteEnvironmentName: async (rawId) =>
        rawId === 'rt-remote-99' ? { envId: 'env-real-1', name: 'Remote Box' } : null
    })

    await bus.start({
      async readContext() {
        return null
      },
      async listWorkspaces() {
        return [
          {
            id: 'identity:wt2:runtime:rt-remote-99:uuid-abc',
            name: 'Worker R1',
            path: '/srv/work/r1',
            branch: 'feat/remote',
            hostId: 'runtime:rt-remote-99'
          }
        ]
      },
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      }
    })

    onChanged!({
      workspaceId: 'identity:wt2:runtime:rt-remote-99:uuid-abc',
      displayName: 'Worker R1',
      branch: 'feat/remote'
    })
    assert.equal(bus.getScope().worktreeSelector, 'identity:wt2:local:uuid-abc')
    assert.equal(bus.getScope().workspacePath, null)

    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(bus.getScope().hostLabel, 'Remote Box')
    assert.equal(bus.getScope().environmentId, 'env-real-1')
    assert.equal(bus.getScope().worktreeSelector, 'identity:wt2:local:uuid-abc')
    bus.dispose()
  })

  it('resolves unindexed paired remote workspace hostId via resolveUnindexedWorkspaceHost and accepts remote thread identity', async () => {
    const hostDeferred = createDeferred<string | null>()
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null
    const bus = new ContextBus({
      localHostname: 'dev-mac.local',
      resolveUnindexedWorkspaceHost: async (wsId) =>
        wsId === 'repo-remote::/srv/projects/demo' ? hostDeferred.promise : null,
      resolveRemoteEnvironmentName: async (envId) =>
        envId === 'env-remote-7' ? { envId: 'env-remote-7', name: 'Remote Studio' } : null
    })

    await bus.start({
      async readContext() {
        return { workspaceId: 'ws-local', displayName: 'local', branch: 'main' }
      },
      async listWorkspaces() {
        // Orca workspace.list() only returns local workspaces.
        return [{ id: 'ws-local', name: 'local', path: '/tmp/local', branch: 'main', hostId: 'local' }]
      },
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      }
    })

    onChanged!({
      workspaceId: 'repo-remote::/srv/projects/demo',
      displayName: 'main',
      branch: 'main'
    })
    assert.equal(bus.getScope().isRemote, true)
    assert.equal(bus.getScope().hostConfirmedLocal, false)
    assert.equal(bus.getScope().environmentId, null)

    hostDeferred.resolve('runtime:env-remote-7')
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    const resolved = bus.getScope()
    assert.equal(resolved.hostId, 'runtime:env-remote-7')
    assert.equal(resolved.hostLabel, 'Remote Studio')
    assert.equal(resolved.environmentId, 'env-remote-7')
    assert.equal(resolved.worktreeSelector, 'id:repo-remote::/srv/projects/demo')
    assert.equal(resolved.workspacePath, null)

    // Paired remote scope accepts thread identity updates while unpaired remote scopes still reject them.
    assert.equal(
      bus.updateThreadIdentity(resolved.workspaceId, resolved.generation, {
        sessionId: 'remote-sess-1',
        sessionTitle: 'Remote Chat',
        agent: 'claude'
      }),
      true
    )
    assert.equal(bus.getScope().sessionId, 'remote-sess-1')
    assert.equal(bus.getScope().sessionTitle, 'Remote Chat')
    assert.equal(bus.getScope().agent, 'claude')
    bus.dispose()
  })

  it('extracts runtime hostId directly from unindexed identity:wt2:runtime workspaceId', async () => {
    const bus = new ContextBus({
      localHostname: 'dev-mac.local',
      resolveRemoteEnvironmentName: async (envId) =>
        envId === 'env-direct-9' ? { envId: 'env-direct-9', name: 'Direct Remote' } : null
    })

    bus.applyWorkspaceContext({
      workspaceId: 'identity:wt2:runtime:env-direct-9:inst-42',
      displayName: 'Worker R9',
      branch: 'feat/direct'
    })
    assert.equal(bus.getScope().hostId, 'runtime:env-direct-9')
    assert.equal(bus.getScope().worktreeSelector, 'identity:wt2:local:inst-42')

    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(bus.getScope().hostLabel, 'Direct Remote')
    assert.equal(bus.getScope().environmentId, 'env-direct-9')
    bus.dispose()
  })

  it('matchesActiveWorkspace enforces exact ID, local-only normalized ::path matching, and sibling/remote rejection', async () => {
    let onChanged: ((ctx: WorkspaceContextInput | null) => void) | null = null
    const bus = new ContextBus({ localHostname: 'dev-mac.local' })
    await bus.start({
      readContext: async () => null,
      listWorkspaces: async () => [
        { id: 'identity:wt2:local:abc', name: 'Repo', path: '/tmp/repo', branch: 'main', hostId: 'local' },
        { id: 'identity:wt2:local:win', name: 'WinRepo', path: 'C:\\Work\\Repo\\', branch: 'main', hostId: 'local' },
        { id: 'identity:wt2:runtime:env-1:xyz', name: 'RemoteRepo', path: '/srv/repo', branch: 'main', hostId: 'runtime:env-1' }
      ],
      onWorkspaceChanged(listener) {
        onChanged = listener
        return () => undefined
      }
    })

    // No active workspace -> always false.
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'identity:wt2:local:abc' }), false)

    // Local POSIX workspace.
    onChanged!({ workspaceId: 'identity:wt2:local:abc', displayName: 'Repo', branch: 'main' })
    assert.equal(bus.matchesActiveWorkspace({}), false)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: '', workspaceListId: null }), false)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'identity:wt2:local:abc' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceListId: 'identity:wt2:local:abc' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'repo-uuid::/tmp/repo' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'id:repo-uuid::/tmp/repo/' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'repo-uuid::/tmp/repo-2' }), false)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'repo-uuid::/tmp/repo/sub' }), false)

    // Local Windows workspace drive-letter and slash normalization.
    onChanged!({ workspaceId: 'identity:wt2:local:win', displayName: 'WinRepo', branch: 'main' })
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'repo-uuid::c:/Work/Repo' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'repo-uuid::c:/Work/Repo-2' }), false)

    // Remote workspace: exact ID / selector matches, but ::path NEVER matches on remote.
    onChanged!({ workspaceId: 'identity:wt2:runtime:env-1:xyz', displayName: 'RemoteRepo', branch: 'main' })
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'identity:wt2:runtime:env-1:xyz' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'identity:wt2:local:xyz' }), true)
    assert.equal(bus.matchesActiveWorkspace({ workspaceId: 'repo-uuid::/srv/repo' }), false)

    bus.dispose()
  })
})
