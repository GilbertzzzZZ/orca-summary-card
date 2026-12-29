import type {
  BlockSnapshot,
  BlockView,
  BlockViewHelpers
} from '../../core/block-contract.ts'
import {
  createProviderIcon,
  createUiIcon,
  formatProviderDisplayName,
  type UiIconName
} from '../../panel/components/icons.ts'
import type {
  CurrentTaskData,
  CurrentTaskStep,
  SideChatState,
  TasksAndThreadsData,
  ThreadTreeAncestor,
  ThreadTreeData,
  ThreadTreeNode
} from './types.ts'

export const SIDE_CHATS_COLLAPSED_LIMIT = 5
const MAX_TREE_RENDER_DEPTH = 16

const STATE_LABELS: Record<SideChatState | 'unknown', string> = {
  working: 'Working',
  waiting: 'Waiting',
  done: 'Done',
  failed: 'Failed',
  unknown: 'Unknown'
}

function getStateLabel(state: SideChatState | 'unknown', unread?: boolean): string {
  if (state === 'done' && unread === true) {
    return 'Done · Unread'
  }
  return STATE_LABELS[state]
}

const STEP_STATUS_ICONS: Record<CurrentTaskStep['status'], UiIconName> = {
  done: 'check',
  in_progress: 'play',
  pending: 'circle',
  skipped: 'minus',
  failed: 'alert'
}

interface ActionFeedback {
  readonly status: 'failed' | 'partial-workspace-created' | 'already-running'
  readonly message: string
}

interface ViewUiState {
  scopeKey: string | null
  sideChatsExpanded: boolean
  currentTaskExpanded: boolean
  ancestorsExpanded: boolean
  expandedCompletedParentIds: Set<string>
  inFlightKeys: Set<string>
  feedbackByKey: Map<string, ActionFeedback>
}

interface RenderRuntime {
  readonly helpers: BlockViewHelpers
  readonly state: ViewUiState
  readonly rerenderIfScope: (scopeKey: string | null) => void
  readonly rerender: () => void
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
}

function renderStatusDot(
  doc: Document,
  state: SideChatState | 'unknown',
  options?: {
    readonly unread?: boolean
    readonly extraClass?: string
    readonly includeTitle?: boolean
  }
): HTMLElement {
  const dot = doc.createElement('span')
  const classes = ['sc-dot', `sc-dot-${state}`]
  if (state === 'working') {
    classes.push('sc-working-spinner')
  } else if (state === 'done') {
    classes.push(options?.unread === true ? 'sc-dot-done-unread' : 'sc-dot-done-read')
  }
  if (options?.extraClass) {
    classes.push(options.extraClass)
  }
  dot.className = classes.join(' ')
  dot.setAttribute('data-state', state)
  if (state === 'done') {
    dot.setAttribute('data-unread', options?.unread === true ? 'true' : 'false')
  }
  const label = getStateLabel(state, options?.unread)
  if (options?.includeTitle !== false) {
    dot.setAttribute('title', label)
  }
  dot.setAttribute('aria-label', label)
  return dot
}

function buildProviderModelLine(
  agent: string | null | undefined,
  model: string | null | undefined
): string | null {
  const providerLabel = agent ? formatProviderDisplayName(agent) : ''
  const modelLabel = typeof model === 'string' ? model.trim() : ''
  if (providerLabel && modelLabel) {
    return `${providerLabel} · ${modelLabel}`
  }
  return providerLabel || modelLabel || null
}

function buildNodeTooltip(node: {
  readonly title: string
  readonly state?: SideChatState | 'unknown'
  readonly unread?: boolean
  readonly agent?: string | null
  readonly model?: string | null
  readonly switchedFromAgent?: string | null
  readonly switchedFromModel?: string | null
}): string {
  const lines: string[] = [node.title]
  const currentLine = buildProviderModelLine(node.agent, node.model)
  const stateLabel = node.state ? getStateLabel(node.state, node.unread) : null
  if (currentLine && stateLabel) {
    lines.push(`${currentLine} · ${stateLabel}`)
  } else if (currentLine) {
    lines.push(currentLine)
  } else if (stateLabel) {
    lines.push(stateLabel)
  }
  const switchedLine = buildProviderModelLine(node.switchedFromAgent, node.switchedFromModel)
  if (switchedLine && switchedLine !== currentLine) {
    lines.push(`Switched from ${switchedLine}`)
  }
  return lines.join('\n')
}

function renderTreeMarker(
  doc: Document,
  node: {
    readonly state?: SideChatState | 'unknown'
    readonly unread?: boolean
    readonly agent?: string | null
  }
): HTMLElement | null {
  const agent = typeof node.agent === 'string' ? node.agent.trim() : ''
  if (!agent) {
    if (!node.state) {
      return null
    }
    const markerSlot = doc.createElement('span')
    markerSlot.className = 'sc-tree-marker-slot'
    markerSlot.appendChild(
      renderStatusDot(doc, node.state, { unread: node.unread, includeTitle: false })
    )
    return markerSlot
  }

  const markerSlot = doc.createElement('span')
  markerSlot.className = node.state
    ? 'sc-tree-marker-slot sc-tree-marker-badged'
    : 'sc-tree-marker-slot'
  const providerName = formatProviderDisplayName(agent)
  markerSlot.setAttribute(
    'aria-label',
    node.state ? `${providerName} (${getStateLabel(node.state, node.unread)})` : providerName
  )

  markerSlot.appendChild(
    createProviderIcon(doc, agent, 15, 'sc-tree-provider-icon') as unknown as HTMLElement
  )
  if (node.state) {
    markerSlot.appendChild(
      renderStatusDot(doc, node.state, {
        unread: node.unread,
        extraClass: 'sc-tree-corner-dot sc-tree-icon-status',
        includeTitle: false
      })
    )
  }
  return markerSlot
}

function renderTruncatedIndicator(doc: Document, tooltip: string): HTMLElement {
  const badge = doc.createElement('span')
  badge.className = 'sc-muted sc-truncated-indicator'
  badge.textContent = '+'
  badge.setAttribute('title', tooltip)
  badge.setAttribute('aria-label', tooltip)
  return badge
}

function runGuardedAction(
  runtime: RenderRuntime,
  key: string,
  task: () => Promise<ActionFeedback | null>
): void {
  if (runtime.state.inFlightKeys.has(key)) {
    return
  }
  const activeScope = runtime.state.scopeKey
  runtime.state.inFlightKeys.add(key)
  runtime.state.feedbackByKey.delete(key)
  runtime.rerenderIfScope(activeScope)

  void task()
    .then((feedback) => {
      if (runtime.state.scopeKey !== activeScope) {
        return
      }
      if (feedback) {
        runtime.state.feedbackByKey.set(key, feedback)
      } else {
        runtime.state.feedbackByKey.delete(key)
      }
    })
    .catch((err: unknown) => {
      if (runtime.state.scopeKey !== activeScope) {
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      runtime.state.feedbackByKey.set(key, {
        status: 'failed',
        message: message || 'Action failed'
      })
    })
    .finally(() => {
      if (runtime.state.scopeKey === activeScope) {
        runtime.state.inFlightKeys.delete(key)
        runtime.rerenderIfScope(activeScope)
      }
    })
}

function renderFeedbackBadge(doc: Document, feedback: ActionFeedback): HTMLElement {
  const badge = doc.createElement('span')
  badge.className = 'sc-tree-action-feedback'
  badge.setAttribute('data-feedback', feedback.status)
  badge.setAttribute('title', feedback.message)
  badge.textContent = feedback.message
  return badge
}

function renderResumeActions(
  doc: Document,
  key: string,
  params: {
    readonly agent: string
    readonly resumeSessionId: string
    readonly title?: string | null
  },
  runtime: RenderRuntime,
  options: { readonly includeWorktree: boolean }
): HTMLElement {
  const wrap = doc.createElement('span')
  wrap.className = 'sc-tree-actions'
  const isBusy = runtime.state.inFlightKeys.has(key)
  if (isBusy) {
    wrap.setAttribute('data-busy', 'true')
  }

  const resumeBtn = doc.createElement('button')
  resumeBtn.className = 'sc-icon-btn sc-row-action-btn'
  resumeBtn.setAttribute('type', 'button')
  resumeBtn.setAttribute(
    'data-action',
    options.includeWorktree ? 'resume-thread' : 'resume-chat'
  )
  // Align tooltip naming with Orca's native Agent Session History (`Resume in New Terminal`).
  const resumeTitle = 'Resume in New Terminal'
  resumeBtn.setAttribute('title', resumeTitle)
  resumeBtn.setAttribute('aria-label', resumeTitle)
  if (isBusy) {
    resumeBtn.setAttribute('disabled', 'true')
  }
  resumeBtn.appendChild(createUiIcon(doc, 'play', 13) as unknown as HTMLElement)
  resumeBtn.addEventListener('click', () => {
    runGuardedAction(runtime, key, async () => {
      const fn = runtime.helpers?.resumeSession
      if (typeof fn !== 'function') {
        return null
      }
      const res = await fn({
        agent: params.agent,
        resumeSessionId: params.resumeSessionId
      })
      if (res && !res.ok) {
        return {
          status: 'failed',
          message: res.error ?? 'Failed to resume session'
        }
      }
      return null
    })
  })
  wrap.appendChild(resumeBtn)

  if (options.includeWorktree) {
    const worktreeBtn = doc.createElement('button')
    worktreeBtn.className = 'sc-icon-btn sc-row-action-btn'
    worktreeBtn.setAttribute('type', 'button')
    worktreeBtn.setAttribute('data-action', 'resume-worktree')
    worktreeBtn.setAttribute('title', 'Resume in New Worktree')
    worktreeBtn.setAttribute('aria-label', 'Resume in New Worktree')
    if (isBusy) {
      worktreeBtn.setAttribute('disabled', 'true')
    }
    worktreeBtn.appendChild(createUiIcon(doc, 'plus-square', 13) as unknown as HTMLElement)
    worktreeBtn.addEventListener('click', () => {
      runGuardedAction(runtime, key, async () => {
        const fn = runtime.helpers?.resumeInNewWorktree
        if (typeof fn !== 'function') {
          return null
        }
        const res = await fn({
          agent: params.agent,
          resumeSessionId: params.resumeSessionId,
          title: params.title ?? null
        })
        if (!res) {
          return null
        }
        if (res.status === 'partial-workspace-created') {
          return {
            status: 'partial-workspace-created',
            message: res.error
              ? `Worktree created: ${res.error}`
              : 'Worktree created; resume failed'
          }
        }
        if (res.status === 'already-running') {
          return {
            status: 'already-running',
            message: 'Already running'
          }
        }
        if (!res.ok || res.status === 'failed') {
          return {
            status: 'failed',
            message: res.error ?? 'Failed to resume in new worktree'
          }
        }
        return null
      })
    })
    wrap.appendChild(worktreeBtn)
  }

  return wrap
}

function renderCurrentTaskSection(
  doc: Document,
  data: CurrentTaskData,
  runtime: RenderRuntime
): HTMLElement {
  const { state, rerender } = runtime
  const section = doc.createElement('div')
  section.className = 'sc-current-task'
  section.setAttribute('data-section', 'current-task')

  const headRow = doc.createElement('div')
  headRow.className = 'sc-current-task-head-row'

  const headerBtn = doc.createElement('button')
  headerBtn.className = 'sc-current-task-header'
  headerBtn.setAttribute('type', 'button')
  headerBtn.setAttribute('data-action', 'toggle-current-task')
  headerBtn.setAttribute('aria-expanded', state.currentTaskExpanded ? 'true' : 'false')

  const titleEl = doc.createElement('span')
  titleEl.className = 'sc-tt-subheading'
  titleEl.textContent = 'Current Task'
  headerBtn.appendChild(titleEl)

  const countEl = doc.createElement('span')
  countEl.className = 'sc-current-task-count'
  countEl.textContent = `${data.completed}/${data.total}${data.truncated ? '+' : ''}`
  if (data.incompleteReason) {
    countEl.setAttribute('title', data.incompleteReason)
  }
  headerBtn.appendChild(countEl)

  const arrowEl = doc.createElement('span')
  arrowEl.className = 'sc-current-task-arrow'
  arrowEl.setAttribute('aria-hidden', 'true')
  arrowEl.appendChild(
    createUiIcon(
      doc,
      state.currentTaskExpanded ? 'chevron-down' : 'chevron-right',
      12
    ) as unknown as HTMLElement
  )
  headerBtn.appendChild(arrowEl)

  headerBtn.addEventListener('click', () => {
    state.currentTaskExpanded = !state.currentTaskExpanded
    rerender()
  })
  headRow.appendChild(headerBtn)

  const activeStep = data.steps.find((s) => s.status === 'in_progress') ?? null
  const isAllDone =
    !data.truncated && data.total > 0 && data.completed >= data.total && !activeStep

  // When collapsed with no active in-progress step (e.g. All done), show concise status inline on the right.
  const showHeaderSubtitle =
    (!state.currentTaskExpanded && !activeStep) || data.steps.length === 0
  if (showHeaderSubtitle) {
    const subtitle = doc.createElement('span')
    subtitle.className = isAllDone
      ? 'sc-current-task-subtitle sc-current-task-done'
      : 'sc-current-task-subtitle'
    const subtitleText =
      data.currentStepTitle ??
      (data.truncated
        ? 'Summary incomplete'
        : isAllDone
          ? 'All done'
          : 'No active step')
    subtitle.textContent = subtitleText
    subtitle.setAttribute('title', subtitleText)
    headRow.appendChild(subtitle)
  }

  section.appendChild(headRow)

  const renderStepRow = (step: CurrentTaskStep): HTMLElement => {
    const li = doc.createElement('li')
    li.className = `sc-current-task-step sc-step-${step.status}`
    li.setAttribute('data-status', step.status)

    const marker = doc.createElement('span')
    marker.className = 'sc-step-marker'
    marker.setAttribute('aria-hidden', 'true')
    marker.appendChild(
      createUiIcon(doc, STEP_STATUS_ICONS[step.status], 12) as unknown as HTMLElement
    )

    const label = doc.createElement('span')
    label.className = 'sc-step-title'
    label.textContent = step.title
    label.setAttribute('title', step.title)

    li.appendChild(marker)
    li.appendChild(label)
    return li
  }

  if (state.currentTaskExpanded && data.steps.length > 0) {
    const list = doc.createElement('ul')
    list.className = 'sc-current-task-steps'
    for (const step of data.steps) {
      list.appendChild(renderStepRow(step))
    }
    section.appendChild(list)
  } else if (!state.currentTaskExpanded && activeStep) {
    // Collapsed default: show only the current in-progress step clearly underneath.
    const list = doc.createElement('ul')
    list.className = 'sc-current-task-steps sc-current-task-steps-preview'
    list.appendChild(renderStepRow(activeStep))
    section.appendChild(list)
  }

  return section
}

function isNodeOpen(node: ThreadTreeNode): boolean {
  if (node.isCurrent === true) {
    return true
  }
  if (typeof node.isOpen === 'boolean') {
    return node.isOpen
  }
  return node.state !== 'done'
}

function hasOpenDescendant(
  node: ThreadTreeNode,
  remainingDepth: number = MAX_TREE_RENDER_DEPTH
): boolean {
  if (isNodeOpen(node)) {
    return true
  }
  if (remainingDepth <= 0) {
    return false
  }
  for (const child of node.children) {
    if (hasOpenDescendant(child, remainingDepth - 1)) {
      return true
    }
  }
  return false
}

function appendTreeMain(
  doc: Document,
  row: HTMLElement,
  node: {
    readonly title: string
    readonly state?: SideChatState | 'unknown'
    readonly unread?: boolean
    readonly terminalId?: string | null
    readonly isCurrent?: boolean
    readonly agent?: string | null
    readonly model?: string | null
    readonly switchedFromAgent?: string | null
    readonly switchedFromModel?: string | null
  },
  runtime: RenderRuntime
): void {
  const tooltip = buildNodeTooltip(node)
  const marker = renderTreeMarker(doc, node)

  if (!node.isCurrent && node.terminalId) {
    const terminalId = node.terminalId
    const mainBtn = doc.createElement('button')
    mainBtn.className = 'sc-tree-title-btn'
    mainBtn.setAttribute('type', 'button')
    mainBtn.setAttribute('data-action', 'focus-thread')
    mainBtn.setAttribute('title', tooltip)
    if (marker) {
      mainBtn.appendChild(marker)
    }
    const titleSpan = doc.createElement('span')
    titleSpan.className = 'sc-tree-title'
    titleSpan.textContent = node.title
    mainBtn.appendChild(titleSpan)
    mainBtn.addEventListener('click', () => {
      void runtime.helpers?.focusTerminal?.(terminalId)
    })
    row.appendChild(mainBtn)
    return
  }

  row.setAttribute('title', tooltip)
  if (marker) {
    row.appendChild(marker)
  }
  const titleEl = doc.createElement('span')
  titleEl.className = 'sc-tree-title'
  titleEl.textContent = node.title
  row.appendChild(titleEl)
}

function renderTreeNode(
  doc: Document,
  node: ThreadTreeNode,
  depth: number,
  runtime: RenderRuntime
): HTMLElement {
  const { state, rerender } = runtime
  const actionKey = `node:${node.sessionId}`
  const feedback = state.feedbackByKey.get(actionKey)

  const container = doc.createElement('div')
  container.className = 'sc-tree-node'
  container.setAttribute('data-session-id', node.sessionId)
  container.setAttribute('data-kind', node.kind)
  container.setAttribute('data-depth', String(depth))

  const row = doc.createElement('div')
  row.className = node.isCurrent ? 'sc-tree-row sc-tree-current' : 'sc-tree-row'
  if (feedback) {
    row.setAttribute('data-feedback', feedback.status)
  }

  appendTreeMain(doc, row, node, runtime)

  if (node.isFork) {
    const forkBadge = doc.createElement('span')
    forkBadge.className = 'sc-fork-badge'
    const forkTooltip = node.forkedFromTitle
      ? `Forked from ${node.forkedFromTitle}`
      : 'Forked chat'
    forkBadge.setAttribute('title', forkTooltip)
    forkBadge.setAttribute('aria-label', forkTooltip)
    forkBadge.appendChild(createUiIcon(doc, 'git-fork', 10) as unknown as HTMLElement)
    const forkLabel = doc.createElement('span')
    forkLabel.textContent = 'Fork'
    forkBadge.appendChild(forkLabel)
    row.appendChild(forkBadge)
  }

  if (!node.isCurrent && node.canResume && node.agent && node.resumeSessionId) {
    row.appendChild(
      renderResumeActions(
        doc,
        actionKey,
        {
          agent: node.agent,
          resumeSessionId: node.resumeSessionId,
          title: node.title
        },
        runtime,
        { includeWorktree: true }
      )
    )
  }

  container.appendChild(row)

  if (feedback) {
    container.appendChild(renderFeedbackBadge(doc, feedback))
  }

  if (node.children.length > 0 && depth < MAX_TREE_RENDER_DEPTH) {
    const openChildren: ThreadTreeNode[] = []
    const closedChildren: ThreadTreeNode[] = []
    for (const child of node.children) {
      if (hasOpenDescendant(child, MAX_TREE_RENDER_DEPTH - depth - 1)) {
        openChildren.push(child)
      } else {
        closedChildren.push(child)
      }
    }

    const branchItems: HTMLElement[] = []
    for (const child of openChildren) {
      branchItems.push(renderTreeNode(doc, child, depth + 1, runtime))
    }

    if (closedChildren.length > 0) {
      const isExpanded = state.expandedCompletedParentIds.has(node.sessionId)
      if (isExpanded) {
        for (const child of closedChildren) {
          branchItems.push(renderTreeNode(doc, child, depth + 1, runtime))
        }
      }

      const toggleBtn = doc.createElement('button')
      toggleBtn.className = 'sc-inline-toggle sc-tree-completed-toggle'
      toggleBtn.setAttribute('type', 'button')
      toggleBtn.setAttribute('data-action', 'toggle-completed-children')
      toggleBtn.setAttribute('data-parent-session-id', node.sessionId)
      toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false')
      toggleBtn.textContent = isExpanded
        ? 'Hide closed'
        : `Show ${closedChildren.length} closed`
      toggleBtn.addEventListener('click', () => {
        if (state.expandedCompletedParentIds.has(node.sessionId)) {
          state.expandedCompletedParentIds.delete(node.sessionId)
        } else {
          state.expandedCompletedParentIds.add(node.sessionId)
        }
        rerender()
      })
      branchItems.push(toggleBtn)
    }

    const childrenWrap = doc.createElement('div')
    childrenWrap.className = 'sc-tree-children'
    for (let i = 0; i < branchItems.length; i += 1) {
      const branch = doc.createElement('div')
      branch.className =
        i === branchItems.length - 1
          ? 'sc-tree-branch sc-tree-branch-last'
          : 'sc-tree-branch'
      branch.appendChild(branchItems[i]!)
      childrenWrap.appendChild(branch)
    }

    container.appendChild(childrenWrap)
  }

  return container
}

function renderAncestorRow(
  doc: Document,
  ancestor: ThreadTreeAncestor,
  runtime: RenderRuntime
): HTMLElement {
  const actionKey = `ancestor:${ancestor.sessionId}`
  const feedback = runtime.state.feedbackByKey.get(actionKey)

  const row = doc.createElement('div')
  row.className = 'sc-tree-ancestor-row'
  row.setAttribute('data-session-id', ancestor.sessionId)
  if (feedback) {
    row.setAttribute('data-feedback', feedback.status)
  }

  appendTreeMain(doc, row, ancestor, runtime)

  if (ancestor.canResume && ancestor.agent && ancestor.resumeSessionId) {
    row.appendChild(
      renderResumeActions(
        doc,
        actionKey,
        {
          agent: ancestor.agent,
          resumeSessionId: ancestor.resumeSessionId,
          title: ancestor.title
        },
        runtime,
        { includeWorktree: true }
      )
    )
  }

  if (feedback) {
    row.appendChild(renderFeedbackBadge(doc, feedback))
  }

  return row
}

function renderThreadTreeSection(
  doc: Document,
  data: ThreadTreeData,
  runtime: RenderRuntime
): HTMLElement {
  const { state, rerender } = runtime
  const section = doc.createElement('div')
  section.className = 'sc-thread-tree'
  section.setAttribute('data-section', 'thread-tree')

  const header = doc.createElement('div')
  header.className = 'sc-thread-tree-header'

  const heading = doc.createElement('span')
  heading.className = 'sc-tt-subheading'
  heading.textContent = `Thread Tree (L${data.depth})`
  header.appendChild(heading)

  if (data.truncated) {
    header.appendChild(
      renderTruncatedIndicator(
        doc,
        data.incompleteReason ?? 'Thread tree was truncated to protect performance'
      )
    )
  }

  section.appendChild(header)

  const ancestors = data.ancestors
  const shouldFoldAncestors = ancestors.length > 2 && !state.ancestorsExpanded

  if (ancestors.length > 0) {
    const ancestorsWrap = doc.createElement('div')
    ancestorsWrap.className = 'sc-tree-ancestors'

    if (shouldFoldAncestors) {
      const rootAncestor = ancestors[0]
      const directParent = ancestors[ancestors.length - 1]
      if (rootAncestor) {
        ancestorsWrap.appendChild(renderAncestorRow(doc, rootAncestor, runtime))
      }

      const hiddenAncestors = ancestors.length - 2
      const expandBtn = doc.createElement('button')
      expandBtn.className = 'sc-inline-toggle sc-tree-ancestors-toggle'
      expandBtn.setAttribute('type', 'button')
      expandBtn.setAttribute('data-action', 'toggle-ancestors')
      expandBtn.setAttribute('aria-expanded', 'false')
      expandBtn.textContent = `... (${hiddenAncestors} ancestors, click to expand)`
      expandBtn.addEventListener('click', () => {
        state.ancestorsExpanded = true
        rerender()
      })
      ancestorsWrap.appendChild(expandBtn)

      if (directParent) {
        ancestorsWrap.appendChild(renderAncestorRow(doc, directParent, runtime))
      }
    } else {
      for (const ancestor of ancestors) {
        ancestorsWrap.appendChild(renderAncestorRow(doc, ancestor, runtime))
      }
    }

    section.appendChild(ancestorsWrap)
  }

  const roots = data.roots && data.roots.length > 0 ? data.roots : [data.current]
  for (const rootNode of roots) {
    section.appendChild(renderTreeNode(doc, rootNode, 0, runtime))
  }
  return section
}

/**
 * View for Block 4 (Tasks & Threads).
 * Always writes dynamic strings via `textContent` and vector SVG icons.
 */
export function createTasksAndThreadsView(
  documentRef?: Document
): BlockView<TasksAndThreadsData> {
  const uiState: ViewUiState = {
    scopeKey: null,
    sideChatsExpanded: false,
    currentTaskExpanded: false,
    ancestorsExpanded: false,
    expandedCompletedParentIds: new Set(),
    inFlightKeys: new Set(),
    feedbackByKey: new Map()
  }
  let activeDraw: (() => void) | null = null
  let activeScopeKey: string | null = null

  return {
    id: 'tasks-and-threads',
    title: 'Tasks & Threads',
    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<TasksAndThreadsData>,
      helpers: BlockViewHelpers
    ): void {
      const data = snapshot.data
      if (!data) {
        return
      }

      if (uiState.scopeKey !== snapshot.scopeKey) {
        uiState.scopeKey = snapshot.scopeKey
        uiState.sideChatsExpanded = false
        uiState.currentTaskExpanded = false
        uiState.ancestorsExpanded = false
        uiState.expandedCompletedParentIds.clear()
        uiState.inFlightKeys.clear()
        uiState.feedbackByKey.clear()
      }

      const doc = documentRef ?? globalThis.document
      // Preserve any PanelShell degraded banners by removing only our own wrapper.
      const staleRoots: HTMLElement[] = []
      for (let i = 0; i < container.children.length; i += 1) {
        const child = container.children[i] as HTMLElement | undefined
        if (child && child.getAttribute('data-tasks-and-threads-root') === 'true') {
          staleRoots.push(child)
        }
      }
      for (const stale of staleRoots) {
        if (typeof container.removeChild === 'function') {
          container.removeChild(stale)
        }
      }

      const root = doc.createElement('div')
      root.className = 'sc-tt-root'
      root.setAttribute('data-tasks-and-threads-root', 'true')
      container.appendChild(root)

      const draw = (): void => {
        clearElement(root)

        const runtime: RenderRuntime = {
          helpers,
          state: uiState,
          rerenderIfScope: (scopeKey) => {
            if (scopeKey !== null && activeScopeKey === scopeKey && uiState.scopeKey === scopeKey) {
              activeDraw?.()
            }
          },
          rerender: draw
        }

        const hasThreadTree = data.threadTree !== null
        const hasCurrentTask = data.currentTask !== null

        if (!hasThreadTree && !hasCurrentTask) {
          return
        }

        if (hasThreadTree && data.threadTree !== null) {
          const upper = doc.createElement('div')
          upper.className = 'sc-tt-upper'
          upper.appendChild(renderThreadTreeSection(doc, data.threadTree, runtime))
          root.appendChild(upper)
        }

        if (hasThreadTree && hasCurrentTask) {
          const divider = doc.createElement('hr')
          divider.className = 'sc-divider'
          root.appendChild(divider)
        }

        if (hasCurrentTask && data.currentTask !== null) {
          const lower = doc.createElement('div')
          lower.className = 'sc-tt-lower'
          lower.appendChild(renderCurrentTaskSection(doc, data.currentTask, runtime))
          root.appendChild(lower)
        }
      }

      activeScopeKey = snapshot.scopeKey
      activeDraw = draw
      draw()
    }
  }
}
