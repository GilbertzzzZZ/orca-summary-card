import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../src/core/block-contract.ts'
import { IPC_EVENTS, IPC_METHODS } from '../../src/core/ipc.ts'
import { createProviderIcon, createUiIcon, type UiIconName } from '../../src/panel/components/icons.ts'
import {
  renderMeterBar,
  renderSparkline,
  updateMeterBar,
  updateSparkline
} from '../../src/panel/components/meter-bar.ts'
import { PanelShell, type PanelBridge } from '../../src/panel/index.ts'

class FakeEl {
  tagName: string
  className = ''
  textContent = ''
  hidden = false
  inert = false
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeEl[] = []
  parentNode: FakeEl | null = null
  listeners = new Map<string, Array<() => void>>()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get firstChild(): FakeEl | null {
    return this.children[0] ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    if (name === 'class') this.className = value
    if (name === 'hidden') this.hidden = true
    if (name === 'inert') this.inert = true
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
    if (name === 'hidden') this.hidden = false
    if (name === 'inert') this.inert = false
  }

  appendChild(child: FakeEl): FakeEl {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  insertBefore(child: FakeEl, ref: FakeEl | null): FakeEl {
    child.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx < 0) this.children.push(child)
    else this.children.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeEl): FakeEl {
    const idx = this.children.indexOf(child)
    if (idx >= 0) this.children.splice(idx, 1)
    child.parentNode = null
    return child
  }

  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  click(): void {
    for (const fn of this.listeners.get('click') ?? []) fn()
  }
}

function makeDoc(withSvg = true): Document {
  const doc: Record<string, unknown> = {
    createElement: (tag: string) => new FakeEl(tag)
  }
  if (withSvg) {
    doc.createElementNS = (_ns: string, tag: string) => new FakeEl(tag)
  }
  return doc as unknown as Document
}

describe('Vector icon library', () => {
  it('creates lightweight Lucide SVG icons and 14-provider marks with zero emoji', () => {
    const doc = makeDoc(true)
    const names: UiIconName[] = ['comment', 'refresh', 'git-fork', 'list-todo', 'check', 'play', 'trending-up']
    for (const name of names) {
      const icon = createUiIcon(doc, name, 12) as unknown as FakeEl
      assert.equal(icon.tagName, 'SVG')
      assert.equal(icon.getAttribute('data-icon'), name)
      assert.ok(icon.children.length >= 1)
    }

    const claude = createProviderIcon(doc, 'claude', 14) as unknown as FakeEl
    assert.equal(claude.tagName, 'SVG')
    assert.equal(claude.getAttribute('data-provider-icon'), 'claude')

    // Fallback when createElementNS is unavailable never uses emoji.
    const fallbackDoc = makeDoc(false)
    const fb = createUiIcon(fallbackDoc, 'comment') as unknown as FakeEl
    assert.equal(fb.tagName, 'SPAN')
    assert.equal(fb.textContent, '#')
  })
})

describe('MeterBar structured values, in-place updates, and sparkline', () => {
  it('renders and patches dual and ratio fixed-width slots in place without replacing nodes', () => {
    const doc = makeDoc(true)
    const dualRow = renderMeterBar({
      label: '5H',
      percent: 100,
      valueText: '100%',
      structuredValue: { kind: 'dual', percentText: '100%', countdownText: null },
      documentRef: doc
    }) as unknown as FakeEl
    const fillBefore = dualRow.children[1]!.children[0]
    assert.equal(dualRow.children[2]!.children[0]!.textContent, '100%')
    assert.equal(dualRow.children[2]!.children[2]!.textContent, '')

    const patched = updateMeterBar(dualRow as unknown as HTMLElement, {
      label: '5H',
      percent: 46,
      valueText: '46% · 1D 17H',
      structuredValue: { kind: 'dual', percentText: '46%', countdownText: '1D 17H' },
      markerPercent: 60,
      tone: 'warning',
      documentRef: doc
    })
    assert.equal(patched, true)
    assert.strictEqual(dualRow.children[1]!.children[0], fillBefore)
    assert.equal(fillBefore!.style.width, '46%')
    assert.equal(dualRow.children[2]!.children[0]!.textContent, '46%')
    assert.equal(dualRow.children[2]!.children[2]!.textContent, '1D 17H')

    const ratioRow = renderMeterBar({
      label: 'Memory',
      percent: 71,
      valueText: '11.4 / 16 GB',
      structuredValue: { kind: 'ratio', usedText: '11.4', totalText: '16', unitText: 'GB' },
      clickable: true,
      expanded: false,
      documentRef: doc
    }) as unknown as FakeEl
    assert.equal(ratioRow.tagName, 'BUTTON')
    assert.equal(ratioRow.children[2]!.children[1]!.textContent, ' / ')
    assert.equal(ratioRow.children[2]!.children[3]!.textContent, ' GB')

    const spark = renderSparkline(doc, [10, 25, 18, 42], 'normal', '30m') as unknown as FakeEl
    assert.equal(spark.getAttribute('data-sparkline'), 'true')
    const svgBefore = spark.children[0]
    assert.equal(updateSparkline(spark as unknown as HTMLElement, [12, 30, 55, 85], 'warning', '32m'), true)
    assert.strictEqual(spark.children[0], svgBefore)
    assert.equal(spark.getAttribute('data-tone'), 'warning')
  })
})

describe('PanelShell zero-jitter SWR, inert stale guard, dedupe, and ready-only patch', () => {
  it('marks stale blocks inert on scope switch, rejects stale-bound actions, clears on fallback timer, and patches ready->ready', async () => {
    const doc = makeDoc(true)
    const root = doc.createElement('div') as unknown as FakeEl
    const listeners = new Map<string, (p: unknown) => void>()
    const bridgeCalls: Array<{ name: string; input: unknown }> = []

    const bridge: PanelBridge = {
      async request(name, input) {
        bridgeCalls.push({ name, input })
        if (name === IPC_METHODS.SNAPSHOT_GET_ALL) {
          return {
            runtimeId: 'rt-1',
            scope: {
              runtimeId: 'rt-1',
              workspaceId: 'ws-a',
              workspaceName: 'A',
              workspacePath: '/tmp/a',
              branch: 'main',
              hostId: 'local',
              hostLabel: 'dev-mac',
              isRemote: false,
              hostConfirmedLocal: true,
              sessionId: 's1',
              sessionTitle: 'Chat 1',
              agent: 'claude',
              scopeKey: 'local::ws-a::s1',
              generation: 1
            },
            snapshots: {}
          }
        }
        if (name === IPC_METHODS.PRESENCE) {
          return new Promise(() => {})
        }
        return { ok: true, ran: true }
      },
      on(event, handler) {
        listeners.set(event, handler)
        return { dispose() {} }
      }
    }

    let renderCalls = 0
    let patchCalls = 0
    let capturedHelpers: BlockViewHelpers | null = null
    const mockView: BlockView<{ val: number; sampledAt?: number }> = {
      id: 'machine',
      title: 'Host',
      render(container, snap, helpers) {
        renderCalls += 1
        capturedHelpers = helpers
        const el = doc.createElement('div')
        el.textContent = `val=${snap.data?.val}`
        container.appendChild(el)
      },
      patch(container, snap, helpers) {
        patchCalls += 1
        capturedHelpers = helpers
        if (container.firstChild) {
          container.firstChild.textContent = `patched=${snap.data?.val}`
          return true
        }
        return false
      }
    }

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: { machine: mockView },
      documentRef: doc,
      blockIds: ['machine'],
      staleClearMs: 40
    })

    await shell.start()

    const snap1: BlockSnapshot<{ val: number; sampledAt: number }> = {
      blockId: 'machine',
      status: 'ready',
      scopeKey: 'local::ws-a::s1',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: { val: 14, sampledAt: 1000 }
    }
    shell.renderBlock('machine', snap1)
    assert.equal(renderCalls, 1)
    assert.equal(patchCalls, 0)

    // Timestamp-only tick with identical business data skips both render and patch.
    shell.renderBlock('machine', { ...snap1, version: 2, updatedAt: 9000, data: { val: 14, sampledAt: 9000 } })
    assert.equal(renderCalls, 1)
    assert.equal(patchCalls, 0)

    // Changed data on same ready scope invokes in-place patch().
    shell.renderBlock('machine', { ...snap1, version: 3, updatedAt: 17000, data: { val: 22, sampledAt: 17000 } })
    assert.equal(renderCalls, 1)
    assert.equal(patchCalls, 1)

    const staleHelpersFromGen1 = capturedHelpers!

    // Scope switch to ws-b marks block stale + inert without immediate collapse.
    listeners.get(IPC_EVENTS.SCOPE_CHANGED)!({
      runtimeId: 'rt-1',
      scope: {
        runtimeId: 'rt-1',
        workspaceId: 'ws-b',
        workspaceName: 'B',
        workspacePath: '/tmp/b',
        branch: 'main',
        hostId: 'local',
        hostLabel: 'dev-mac',
        isRemote: false,
        hostConfirmedLocal: true,
        sessionId: 's2',
        sessionTitle: 'Chat 2',
        agent: 'claude',
        scopeKey: 'local::ws-b::s2',
        generation: 2
      }
    })

    const section = root.children[0]!
    assert.equal(section.hidden, false)
    assert.equal(section.getAttribute('data-stale'), 'true')
    assert.equal(section.inert, true)

    // Calling action helper captured from gen 1 MUST be rejected client-side without hitting worker.
    const callsBefore = bridgeCalls.length
    const staleCmd = await staleHelpersFromGen1.runHostCommand!('view.tasks')
    assert.equal(staleCmd.ok, false)
    assert.equal(bridgeCalls.length, callsBefore)

    // After staleClearMs with no new snapshot, fallback timer clears and hides the stale block.
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(section.hidden, true)
    assert.equal(section.inert, false)

    shell.dispose()
  })

  it('hydrates scope before presence, refreshes same-scope binding on dedupe, recovers after render throw, and patches quota on minute boundary', async () => {
    const doc = makeDoc(true)
    const root = doc.createElement('div') as unknown as FakeEl
    const listeners = new Map<string, (p: unknown) => void>()
    const requestOrder: string[] = []
    const actionPayloads: unknown[] = []

    const bridge: PanelBridge = {
      async request(name, input) {
        requestOrder.push(name)
        if (name === IPC_METHODS.SNAPSHOT_GET_ALL) {
          return {
            runtimeId: 'rt-1',
            scope: {
              runtimeId: 'rt-1',
              workspaceId: 'ws-a',
              workspaceName: 'A',
              workspacePath: '/tmp/a',
              branch: 'main',
              hostId: 'local',
              hostLabel: 'dev-mac',
              isRemote: false,
              hostConfirmedLocal: true,
              sessionId: 's1',
              sessionTitle: 'Chat 1',
              agent: 'claude',
              scopeKey: 'local::ws-a::s1',
              generation: 1
            },
            snapshots: {}
          }
        }
        if (name === IPC_METHODS.PRESENCE) {
          return new Promise(() => {})
        }
        actionPayloads.push({ name, input })
        return { ok: true, focused: true }
      },
      on(event, handler) {
        listeners.set(event, handler)
        return { dispose() {} }
      }
    }

    let ttCapturedHelpers: BlockViewHelpers | null = null
    let shouldThrowNext = true
    let ttRenders = 0
    const ttView: BlockView<{ label: string }> = {
      id: 'tasks-and-threads',
      title: 'Tasks & Threads',
      render(container, snap, helpers) {
        ttRenders += 1
        if (shouldThrowNext) {
          shouldThrowNext = false
          throw new Error('transient render crash')
        }
        ttCapturedHelpers = helpers
        const el = doc.createElement('div')
        el.textContent = snap.data?.label ?? ''
        container.appendChild(el)
      }
    }

    let quotaPatches = 0
    const quotaView: BlockView<{ pct: number }> = {
      id: 'quota',
      title: 'Quota',
      render(container, snap) {
        const el = doc.createElement('div')
        el.textContent = `pct=${snap.data?.pct}`
        container.appendChild(el)
      },
      patch(container, snap) {
        quotaPatches += 1
        if (container.firstChild) {
          container.firstChild.textContent = `patched=${snap.data?.pct}`
          return true
        }
        return false
      }
    }

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: { 'tasks-and-threads': ttView, quota: quotaView },
      documentRef: doc,
      blockIds: ['tasks-and-threads', 'quota']
    })

    await shell.start()

    // 1. snapshot.getAll must complete BEFORE ui.presence starts.
    assert.equal(requestOrder[0], IPC_METHODS.SNAPSHOT_GET_ALL)
    assert.equal(requestOrder[1], IPC_METHODS.PRESENCE)

    // 2. First render throws; next snapshot with IDENTICAL data must NOT be skipped and recovers cleanly.
    const ttSnap1: BlockSnapshot<{ label: string }> = {
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-a::s1',
      generation: 1,
      version: 1,
      updatedAt: 10_000,
      data: { label: 'same' }
    }
    assert.equal(shell.renderBlock('tasks-and-threads', ttSnap1), false)
    assert.equal(ttRenders, 1)
    assert.equal(shell.renderBlock('tasks-and-threads', { ...ttSnap1, version: 2, updatedAt: 11_000 }), true)
    assert.equal(ttRenders, 2)
    assert.ok(ttCapturedHelpers)

    // 3. Same-scopeKey generation bump (e.g. session title update) with identical data refreshes binding generation.
    listeners.get(IPC_EVENTS.SCOPE_CHANGED)!({
      runtimeId: 'rt-1',
      scope: {
        runtimeId: 'rt-1',
        workspaceId: 'ws-a',
        workspaceName: 'A',
        workspacePath: '/tmp/a',
        branch: 'main',
        hostId: 'local',
        hostLabel: 'dev-mac',
        isRemote: false,
        hostConfirmedLocal: true,
        sessionId: 's1',
        sessionTitle: 'Renamed Chat 1',
        agent: 'claude',
        scopeKey: 'local::ws-a::s1',
        generation: 2
      }
    })
    shell.renderBlock('tasks-and-threads', { ...ttSnap1, generation: 2, version: 3, updatedAt: 12_000 })
    // Retained DOM handler (ttCapturedHelpers) stays usable with updated generation 2 and workspaceId ws-a.
    const capturedHelpers = ttCapturedHelpers as BlockViewHelpers | null
    assert.ok(capturedHelpers)
    const focusRes = await capturedHelpers.focusTerminal!('term-1')
    assert.equal(focusRes.ok, true)
    assert.deepEqual(actionPayloads[0], {
      name: IPC_METHODS.ACTION_FOCUS_TERMINAL,
      input: {
        expectedGeneration: 2,
        targetWorkspaceId: 'ws-a',
        terminalId: 'term-1'
      }
    })

    // 4. Quota updates via patch() across minute boundaries even when percentage is unchanged.
    const quotaSnap1: BlockSnapshot<{ pct: number }> = {
      blockId: 'quota',
      status: 'ready',
      scopeKey: 'global',
      generation: 2,
      version: 1,
      updatedAt: 60_000,
      data: { pct: 100 }
    }
    shell.renderBlock('quota', quotaSnap1)
    // Same minute bucket -> skipped.
    shell.renderBlock('quota', { ...quotaSnap1, version: 2, updatedAt: 85_000 })
    assert.equal(quotaPatches, 0)
    // Next minute bucket -> patches in place so countdown stays live.
    shell.renderBlock('quota', { ...quotaSnap1, version: 3, updatedAt: 125_000 })
    assert.equal(quotaPatches, 1)

    // 5. Block rendered for a new scope BEFORE SCOPE_CHANGED arrives still gets workspaceId hydrated once SCOPE_CHANGED lands.
    const snapBeforeScope: BlockSnapshot<{ label: string }> = {
      blockId: 'tasks-and-threads',
      status: 'ready',
      scopeKey: 'local::ws-c::s3',
      generation: 3,
      version: 4,
      updatedAt: 130_000,
      data: { label: 'ws-c' }
    }
    shell.renderBlock('tasks-and-threads', snapBeforeScope)
    listeners.get(IPC_EVENTS.SCOPE_CHANGED)!({
      runtimeId: 'rt-1',
      scope: {
        runtimeId: 'rt-1',
        workspaceId: 'ws-c',
        workspaceName: 'C',
        workspacePath: '/tmp/c',
        branch: 'main',
        hostId: 'local',
        hostLabel: 'dev-mac',
        isRemote: false,
        hostConfirmedLocal: true,
        sessionId: 's3',
        sessionTitle: 'Chat 3',
        agent: 'claude',
        scopeKey: 'local::ws-c::s3',
        generation: 3
      }
    })
    const hydratedHelpers = ttCapturedHelpers as BlockViewHelpers | null
    assert.ok(hydratedHelpers)
    const hydratedRes = await hydratedHelpers.focusTerminal!('term-c')
    assert.equal(hydratedRes.ok, true)
    assert.deepEqual(actionPayloads[1], {
      name: IPC_METHODS.ACTION_FOCUS_TERMINAL,
      input: {
        expectedGeneration: 3,
        targetWorkspaceId: 'ws-c',
        terminalId: 'term-c'
      }
    })

    shell.dispose()
  })

  it('uses AI Provider title for quota, invokes onTick on deduplicated skips without render/patch, and drops mismatched runtimeId in getHostHistory', async () => {
    const doc = makeDoc(true)
    const root = doc.createElement('div') as unknown as FakeEl
    let responseRuntimeId = 'rt-1'
    const bridge: PanelBridge = {
      async request(name) {
        if (name === IPC_METHODS.SNAPSHOT_GET_ALL) {
          return {
            runtimeId: 'rt-1',
            scope: {
              runtimeId: 'rt-1',
              workspaceId: 'ws-a',
              workspaceName: 'A',
              workspacePath: '/tmp/a',
              branch: 'main',
              hostId: 'local',
              hostLabel: 'dev-mac',
              isRemote: false,
              hostConfirmedLocal: true,
              sessionId: 's1',
              sessionTitle: 'Chat 1',
              agent: 'claude',
              scopeKey: 'local::ws-a::s1',
              generation: 1
            },
            snapshots: {}
          }
        }
        if (name === IPC_METHODS.HOST_GET_HISTORY) {
          return {
            ok: true,
            runtimeId: responseRuntimeId,
            scopeKey: 'local::ws-a::s1',
            generation: 1,
            hostLabel: 'dev-mac',
            diskVolumeKey: 'dev:1',
            history: {
              range: '1h',
              stepSec: 60,
              windowSec: 3600,
              startMs: 1000,
              endMs: 3601000,
              recordedSec: 60,
              diskVolumeKey: 'dev:1',
              memTotalBytes: null,
              diskTotalBytes: null,
              timestamps: [3601000],
              cpu: { avg: [20], max: [20] },
              gpu: { avg: [null], max: [null] },
              memory: { avg: [50], max: [50] },
              disk: { avg: [40], max: [40] }
            }
          }
        }
        if (name === IPC_METHODS.PRESENCE) {
          return new Promise(() => {})
        }
        return { ok: true }
      },
      on() {
        return { dispose() {} }
      }
    }

    let renders = 0
    let patches = 0
    let ticks = 0
    let capturedHelpers: BlockViewHelpers | null = null
    const hostView: BlockView<{ val: number; sampledAt: number }> = {
      id: 'machine',
      title: 'Host',
      render(container, snap, helpers) {
        renders += 1
        capturedHelpers = helpers
        const el = doc.createElement('div')
        el.textContent = `v=${snap.data?.val}`
        container.appendChild(el)
      },
      patch() {
        patches += 1
        return true
      },
      onTick(_snap, helpers) {
        ticks += 1
        capturedHelpers = helpers
        throw new Error('non-fatal tick error')
      }
    }

    const shell = new PanelShell({
      rootElement: root as unknown as HTMLElement,
      bridge,
      views: { machine: hostView },
      documentRef: doc,
      blockIds: ['quota', 'machine']
    })

    await shell.start()

    // BLOCK_TITLES.quota === 'AI Provider'
    const quotaSection = root.children[0]!
    const quotaTitle = quotaSection.children[0]!.children[0]!
    assert.equal(quotaTitle.textContent, 'AI Provider')

    // onTick fires on deduplicated skip without calling render or patch, and errors stay isolated.
    const snap1: BlockSnapshot<{ val: number; sampledAt: number }> = {
      blockId: 'machine',
      status: 'ready',
      scopeKey: 'local::ws-a::s1',
      generation: 1,
      version: 1,
      updatedAt: 1000,
      data: { val: 42, sampledAt: 1000 }
    }
    shell.renderBlock('machine', snap1)
    assert.equal(renders, 1)
    assert.equal(patches, 0)
    assert.equal(ticks, 0)

    const accepted = shell.renderBlock('machine', {
      ...snap1,
      version: 2,
      updatedAt: 9000,
      data: { val: 42, sampledAt: 9000 }
    })
    assert.equal(accepted, true)
    assert.equal(renders, 1)
    assert.equal(patches, 0)
    assert.equal(ticks, 1)

    // getHostHistory accepts matching runtimeId and discards mismatched runtimeId.
    const helpers = capturedHelpers as BlockViewHelpers | null
    assert.ok(helpers?.getHostHistory)
    const okRes = await helpers.getHostHistory('1h')
    assert.ok(okRes)
    assert.equal(okRes.runtimeId, 'rt-1')

    responseRuntimeId = 'rt-old'
    const staleRes = await helpers.getHostHistory('1h')
    assert.equal(staleRes, null)

    shell.dispose()
  })
})
