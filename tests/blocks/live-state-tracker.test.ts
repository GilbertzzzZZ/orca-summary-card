import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  LiveStateTracker,
  MAX_LIVE_STATE_GROUPS
} from '../../src/blocks/tasks-and-threads/live-state-tracker.ts'
import type {
  TasksAndThreadsData,
  ThreadTreeNode
} from '../../src/blocks/tasks-and-threads/types.ts'

function makeData(
  state: 'working' | 'waiting' | 'done' | 'failed' | 'unknown',
  overrides: {
    readonly sessionId?: string
    readonly resumeSessionId?: string | null
    readonly terminalId?: string | null
    readonly isCurrent?: boolean
    readonly unread?: boolean
    readonly children?: readonly ThreadTreeNode[]
  } = {}
): TasksAndThreadsData {
  const root = {
    sessionId: overrides.sessionId ?? 'orca-1',
    title: 'Worker Thread',
    state,
    ...(overrides.unread !== undefined ? { unread: overrides.unread } : {}),
    ...(overrides.isCurrent !== undefined ? { isCurrent: overrides.isCurrent } : {}),
    kind: 'session' as const,
    terminalId: overrides.terminalId === undefined ? 'term-1' : overrides.terminalId,
    resumeSessionId:
      overrides.resumeSessionId === undefined ? 'native-1' : overrides.resumeSessionId,
    children: overrides.children ?? []
  }
  return {
    currentTask: null,
    sideChats: null,
    threadTree: {
      depth: 1,
      ancestors: [],
      current: root,
      roots: [root]
    }
  }
}

describe('LiveStateTracker', () => {
  it('links native/orca/terminal aliases so focused threads never flash unread green', () => {
    const tracker = new LiveStateTracker()

    // Initial working event carries only provider native sessionId.
    tracker.recordEvent(
      { sessionId: 'native-1', state: 'working', receivedAt: 100 },
      { sessionId: 'orca-other' }
    )

    // Poll links native-1 <-> orca-1 <-> term-1.
    tracker.reconcilePolledStates(
      [
        {
          orcaSessionId: 'orca-1',
          nativeSessionId: 'native-1',
          terminalId: 'term-1',
          state: 'working'
        }
      ],
      100,
      'orca-1'
    )

    // Done event arrives with native-1 while user is focused on orca-1.
    tracker.recordEvent(
      { sessionId: 'native-1', state: 'done', receivedAt: 200 },
      { sessionId: 'orca-1' }
    )

    const overlaid = tracker.applyToData(makeData('working', { isCurrent: true }), 'orca-1')
    assert.ok(overlaid?.threadTree)
    assert.equal(overlaid.threadTree.current.state, 'done')
    assert.equal(overlaid.threadTree.current.unread, false)
  })

  it('marks unfocused working -> done as unread and clears permanently via markRead on any alias', () => {
    const tracker = new LiveStateTracker()

    tracker.recordEvent(
      { sessionId: 'native-1', terminalId: 'term-1', state: 'working', receivedAt: 100 },
      { sessionId: 'orca-other' }
    )
    tracker.recordEvent(
      { sessionId: 'native-1', state: 'done', receivedAt: 200 },
      { sessionId: 'orca-other' }
    )

    // Duplicate done event while still unread must NOT drop unread flag.
    tracker.recordEvent(
      { sessionId: 'native-1', state: 'done', receivedAt: 210 },
      { sessionId: 'orca-other' }
    )

    const unreadData = tracker.applyToData(makeData('working'), 'orca-other')
    assert.ok(unreadData?.threadTree)
    assert.equal(unreadData.threadTree.current.state, 'done')
    assert.equal(unreadData.threadTree.current.unread, true)

    // Calling applyToData again with no change returns null.
    assert.equal(tracker.applyToData(unreadData, 'orca-other'), null)

    // Clearing unread via Orca internal sessionId clears the linked native-1 group permanently.
    assert.equal(tracker.markRead({ sessionId: 'orca-1' }), true)
    assert.equal(tracker.markRead({ nativeSessionId: 'native-1' }), false)

    // Subsequent done events / polls on native-1 must NOT resurrect unread green.
    tracker.recordEvent(
      { sessionId: 'native-1', state: 'done', receivedAt: 300 },
      { sessionId: 'orca-other' }
    )
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-1', nativeSessionId: 'native-1', state: 'done' }],
      310,
      'orca-other'
    )

    const readData = tracker.applyToData(makeData('done', { unread: true }), 'orca-other')
    assert.ok(readData?.threadTree)
    assert.equal(readData.threadTree.current.state, 'done')
    assert.equal(readData.threadTree.current.unread, false)
  })

  it('merges previously separate alias groups preserving the fresher event state', () => {
    const tracker = new LiveStateTracker()

    // Group A created via Orca sessionId with older poll.
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-merge', state: 'working' }],
      50,
      'orca-other'
    )
    // Group B created via native sessionId with newer done event.
    tracker.recordEvent(
      { sessionId: 'native-merge', state: 'working', receivedAt: 100 },
      { sessionId: 'orca-other' }
    )
    tracker.recordEvent(
      { sessionId: 'native-merge', state: 'done', receivedAt: 200 },
      { sessionId: 'orca-other' }
    )

    assert.equal(tracker.groupCount, 2)

    // applyToData links orca-merge and native-merge into one unified group.
    const merged = tracker.applyToData(
      makeData('working', { sessionId: 'orca-merge', resumeSessionId: 'native-merge' }),
      'orca-other'
    )
    assert.equal(tracker.groupCount, 1)
    assert.ok(merged?.threadTree)
    assert.equal(merged.threadTree.current.state, 'done')
    assert.equal(merged.threadTree.current.unread, true)
  })

  it('maps outcome=failure to failed, resists polled done, and clears on working', () => {
    const tracker = new LiveStateTracker()

    tracker.recordEvent(
      { sessionId: 'native-f', state: 'working', receivedAt: 100 },
      { sessionId: 'orca-other' }
    )
    tracker.recordEvent(
      {
        sessionId: 'native-f',
        state: 'done',
        outcome: 'failure',
        receivedAt: 200
      },
      { sessionId: 'orca-other' }
    )

    const failedData = tracker.applyToData(
      makeData('working', { sessionId: 'orca-f', resumeSessionId: 'native-f' }),
      'orca-other'
    )
    assert.ok(failedData?.threadTree)
    assert.equal(failedData.threadTree.current.state, 'failed')
    assert.equal('unread' in failedData.threadTree.current, false)

    // Newer poll from agents.list reports generic `done`; failed must be preserved.
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-f', nativeSessionId: 'native-f', state: 'done' }],
      250,
      'orca-other'
    )
    const stillFailed = tracker.applyToData(
      makeData('done', { sessionId: 'orca-f', resumeSessionId: 'native-f' }),
      'orca-other'
    )
    assert.ok(stillFailed?.threadTree)
    assert.equal(stillFailed.threadTree.current.state, 'failed')

    // Returning to working clears failed.
    tracker.recordEvent(
      { sessionId: 'native-f', state: 'working', receivedAt: 300 },
      { sessionId: 'orca-other' }
    )
    const resumed = tracker.applyToData(
      makeData('failed', { sessionId: 'orca-f', resumeSessionId: 'native-f' }),
      'orca-other'
    )
    assert.ok(resumed?.threadTree)
    assert.equal(resumed.threadTree.current.state, 'working')
  })

  it('guards against stale in-flight polls overwriting newer real-time events', () => {
    const tracker = new LiveStateTracker()

    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-s', nativeSessionId: 'native-s', state: 'working' }],
      50,
      'orca-other'
    )
    tracker.recordEvent(
      { sessionId: 'native-s', state: 'done', receivedAt: 150 },
      { sessionId: 'orca-other' }
    )

    // Poll started at t=100 (< lastEventAt 150) returns stale 'working'.
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-s', nativeSessionId: 'native-s', state: 'working' }],
      100,
      'orca-other'
    )

    const overlaid = tracker.applyToData(
      makeData('working', { sessionId: 'orca-s', resumeSessionId: 'native-s' }),
      'orca-other'
    )
    assert.ok(overlaid?.threadTree)
    assert.equal(overlaid.threadTree.current.state, 'done')
    assert.equal(overlaid.threadTree.current.unread, true)
  })

  it('defaults first-seen historical done threads to read and tracks remote working -> done unread', () => {
    const tracker = new LiveStateTracker()

    // First-seen historical done -> read (unread: false).
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'hist-1', state: 'done' }],
      100,
      'orca-cur'
    )
    const histData = tracker.applyToData(
      makeData('done', { sessionId: 'hist-1', resumeSessionId: null }),
      'orca-cur'
    )
    assert.ok(histData?.threadTree)
    assert.equal(histData.threadTree.current.unread, false)

    // Remote thread observed working then done -> unread: true.
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'remote-1', state: 'working' }],
      100,
      'orca-cur'
    )
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'remote-1', state: 'done' }],
      200,
      'orca-cur'
    )
    const remoteDone = tracker.applyToData(
      makeData('done', { sessionId: 'remote-1', resumeSessionId: null }),
      'orca-cur'
    )
    assert.ok(remoteDone?.threadTree)
    assert.equal(remoteDone.threadTree.current.unread, true)
  })

  it('preserves subagent states independently and clears unread on isCurrent nodes', () => {
    const tracker = new LiveStateTracker()

    tracker.recordEvent(
      { sessionId: 'sub-1', state: 'working', receivedAt: 100 },
      { sessionId: 'orca-other' }
    )
    tracker.recordEvent(
      { sessionId: 'native-cur', state: 'working', receivedAt: 100 },
      { sessionId: 'orca-other' }
    )
    tracker.recordEvent(
      { sessionId: 'native-cur', state: 'done', receivedAt: 200 },
      { sessionId: 'orca-other' }
    )

    const input: TasksAndThreadsData = makeData('working', {
      sessionId: 'orca-cur',
      resumeSessionId: 'native-cur',
      isCurrent: true,
      children: [
        {
          sessionId: 'sub-1',
          title: 'Subagent Helper',
          state: 'failed',
          kind: 'subagent',
          children: []
        }
      ]
    })

    const out = tracker.applyToData(input, null)
    assert.ok(out?.threadTree)
    assert.equal(out.threadTree.current.state, 'done')
    assert.equal(out.threadTree.current.unread, false)
    assert.equal(out.threadTree.current.children[0]?.state, 'failed')
  })

  it('enforces bounded LRU eviction at MAX_LIVE_STATE_GROUPS', () => {
    const tracker = new LiveStateTracker()
    for (let i = 0; i < MAX_LIVE_STATE_GROUPS + 20; i += 1) {
      tracker.recordEvent(
        { sessionId: `sess-${i}`, state: 'working', receivedAt: i + 1 },
        { sessionId: 'other' }
      )
    }
    assert.equal(tracker.groupCount, MAX_LIVE_STATE_GROUPS)

    tracker.clear()
    assert.equal(tracker.groupCount, 0)
  })

  it('rejects out-of-order older polls (pollStartedAt < lastPolledAt) and prioritizes active working/waiting over stale failure outcome', () => {
    const tracker = new LiveStateTracker()

    // Newer poll at t=200 observes done (read); older poll started at t=100 resolves late with working.
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-stale', state: 'done' }],
      200,
      'orca-cur'
    )
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-stale', state: 'working' }],
      100,
      'orca-cur'
    )
    // Next poll at t=300 observes done again: MUST stay read (unread: false), NOT flip to false unread!
    tracker.reconcilePolledStates(
      [{ orcaSessionId: 'orca-stale', state: 'done' }],
      300,
      'orca-cur'
    )
    const afterPolls = tracker.applyToData(
      makeData('done', { sessionId: 'orca-stale', resumeSessionId: null }),
      'orca-cur'
    )
    assert.ok(afterPolls?.threadTree)
    assert.equal(afterPolls.threadTree.current.state, 'done')
    assert.equal(afterPolls.threadTree.current.unread, false)

    // Active working/waiting event carrying stale previous-turn outcome='failure' transitions to working/waiting.
    tracker.recordEvent(
      { sessionId: 'orca-resumed', state: 'working', outcome: 'failure', receivedAt: 400 },
      { sessionId: 'orca-cur' }
    )
    const activeData = tracker.applyToData(
      makeData('failed', { sessionId: 'orca-resumed', resumeSessionId: null }),
      'orca-cur'
    )
    assert.ok(activeData?.threadTree)
    assert.equal(activeData.threadTree.current.state, 'working')
  })
})
