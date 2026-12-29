import type {
  BlockSnapshot,
  BlockView,
  BlockViewHelpers
} from '../../core/block-contract.ts'
import { createUiIcon, type UiIconName } from '../../panel/components/icons.ts'
import type {
  CurrentTaskData,
  CurrentTaskStep,
  SideChatState,
  SideChatsData,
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
  unknown: 'Unknown'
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

function renderStatusDot(doc: Document, state: SideChatState | 'unknown'): HTMLElement {
  const dot = doc.createElement('span')
  dot.className = `sc-dot sc-dot-${state}`
  dot.setAttribute('aria-hidden', 'true')
  return dot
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

function renderSideChatsSection(
  doc: Document,
  data: SideChatsData,
  runtime: RenderRuntime
): HTMLElement {
  const { state, rerender } = runtime
  const section = doc.createElement('div')
  section.className = 'sc-side-chats'
  section.setAttribute('data-section', 'side-chats')

  const header = doc.createElement('div')
  header.className = 'sc-side-chats-header'

  const heading = doc.createElement('span')
  heading.className = 'sc-tt-subheading'
  heading.textContent = 'Side chats'
  header.appendChild(heading)

  if (data.truncated) {
    header.appendChild(
      renderTruncatedIndicator(doc, 'Additional chats exist beyond the display cap')
    )
  }

  if (data.scopeNote) {
    header.setAttribute('title', data.scopeNote)
  }

  section.appendChild(header)

  const list = doc.createElement('div')
  list.className = 'sc-side-chats-list'

  const canToggle = data.items.length > SIDE_CHATS_COLLAPSED_LIMIT
  const visibleItems =
    canToggle && !state.sideChatsExpanded
      ? data.items.slice(0, SIDE_CHATS_COLLAPSED_LIMIT)
      : data.items

  for (const item of visibleItems) {
    const actionKey = `chat:${item.id}`
    const feedback = state.feedbackByKey.get(actionKey)
    const row = doc.createElement('div')
    row.className = 'sc-side-chat-row'
    row.setAttribute('data-state', item.state)
    row.setAttribute('data-chat-id', item.id)
    if (feedback) {
      row.setAttribute('data-feedback', feedback.status)
    }

    const mainEl = doc.createElement(item.terminalId ? 'button' : 'div')
    mainEl.className = 'sc-side-chat-main'
    if (item.terminalId) {
      const terminalId = item.terminalId
      mainEl.setAttribute('type', 'button')
      mainEl.setAttribute('data-action', 'focus-chat')
      mainEl.setAttribute('title', item.title)
      mainEl.addEventListener('click', () => {
        void runtime.helpers?.focusTerminal?.(terminalId)
      })
    }

    mainEl.appendChild(renderStatusDot(doc, item.state))

    const titleEl = doc.createElement('span')
    titleEl.className = 'sc-side-chat-title'
    titleEl.textContent = item.title
    titleEl.setAttribute('title', item.title)
    mainEl.appendChild(titleEl)

    if (item.isFork) {
      const forkBadge = doc.createElement('span')
      forkBadge.className = 'sc-fork-badge'
      const forkTooltip = item.forkedFromTitle
        ? `Forked from ${item.forkedFromTitle}`
        : 'Forked chat'
      forkBadge.setAttribute('title', forkTooltip)
      forkBadge.setAttribute('aria-label', forkTooltip)
      forkBadge.appendChild(createUiIcon(doc, 'git-fork', 10) as unknown as HTMLElement)
      const forkLabel = doc.createElement('span')
      forkLabel.textContent = 'Fork'
      forkBadge.appendChild(forkLabel)
      mainEl.appendChild(forkBadge)
    }

    row.appendChild(mainEl)

    const stateEl = doc.createElement('span')
    stateEl.className = 'sc-side-chat-state'
    stateEl.textContent = STATE_LABELS[item.state]
    row.appendChild(stateEl)

    if (!item.terminalId && item.canResume && item.agent && item.resumeSessionId) {
      row.appendChild(
        renderResumeActions(
          doc,
          actionKey,
          {
            agent: item.agent,
            resumeSessionId: item.resumeSessionId,
            title: item.title
          },
          runtime,
          { includeWorktree: false }
        )
      )
    }

    list.appendChild(row)

    if (feedback) {
      list.appendChild(renderFeedbackBadge(doc, feedback))
    }
  }

  section.appendChild(list)

  if (canToggle) {
    const hiddenCount = data.items.length - SIDE_CHATS_COLLAPSED_LIMIT
    const toggleBtn = doc.createElement('button')
    toggleBtn.className = 'sc-inline-toggle sc-side-chats-toggle'
    toggleBtn.setAttribute('type', 'button')
    toggleBtn.setAttribute('data-action', 'toggle-side-chats')
    toggleBtn.setAttribute('aria-expanded', state.sideChatsExpanded ? 'true' : 'false')
    toggleBtn.textContent = state.sideChatsExpanded ? 'Show less' : `Show ${hiddenCount} more`
    toggleBtn.addEventListener('click', () => {
      state.sideChatsExpanded = !state.sideChatsExpanded
      rerender()
    })
    section.appendChild(toggleBtn)
  }

  if (state.sideChatsExpanded && data.truncated && data.totalCount > data.items.length) {
    const capNote = doc.createElement('div')
    capNote.className = 'sc-muted sc-side-chats-cap-note'
    capNote.textContent = `Showing ${data.items.length} of ${data.totalCount}+`
    section.appendChild(capNote)
  }

  return section
}

function isNodeOpen(node: ThreadTreeNode): boolean {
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

function appendTreeTitle(
  doc: Document,
  row: HTMLElement,
  node: { readonly title: string; readonly terminalId?: string | null; readonly isCurrent?: boolean },
  runtime: RenderRuntime
): void {
  if (!node.isCurrent && node.terminalId) {
    const terminalId = node.terminalId
    const titleBtn = doc.createElement('button')
    titleBtn.className = 'sc-tree-title-btn'
    titleBtn.setAttribute('type', 'button')
    titleBtn.setAttribute('data-action', 'focus-thread')
    titleBtn.setAttribute('title', node.title)
    titleBtn.textContent = node.title
    titleBtn.addEventListener('click', () => {
      void runtime.helpers?.focusTerminal?.(terminalId)
    })
    row.appendChild(titleBtn)
    return
  }

  const titleEl = doc.createElement('span')
  titleEl.className = 'sc-tree-title'
  titleEl.textContent = node.title
  titleEl.setAttribute('title', node.title)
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

  if (node.isCurrent) {
    const currentMarker = doc.createElement('span')
    currentMarker.className = 'sc-tree-current-arrow'
    currentMarker.setAttribute('aria-hidden', 'true')
    currentMarker.appendChild(
      createUiIcon(doc, 'triangle-right', 11) as unknown as HTMLElement
    )
    row.appendChild(currentMarker)
  } else {
    row.appendChild(renderStatusDot(doc, node.state))
  }

  appendTreeTitle(doc, row, node, runtime)

  const badgeEl = doc.createElement('span')
  badgeEl.className = 'sc-tree-state'
  badgeEl.textContent = node.isCurrent ? '(Now)' : STATE_LABELS[node.state]
  row.appendChild(badgeEl)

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

  appendTreeTitle(doc, row, ancestor, runtime)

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

  section.appendChild(renderTreeNode(doc, data.current, 0, runtime))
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

        const hasCurrentTask = data.currentTask !== null
        const hasSideChats = data.sideChats !== null && data.sideChats.items.length > 0
        const hasUpper = hasCurrentTask || hasSideChats
        const hasLower = data.threadTree !== null

        if (!hasUpper && !hasLower) {
          return
        }

        if (hasUpper) {
          const upper = doc.createElement('div')
          upper.className = 'sc-tt-upper'

          if (data.currentTask !== null) {
            upper.appendChild(renderCurrentTaskSection(doc, data.currentTask, runtime))
          }
          if (hasSideChats && data.sideChats !== null) {
            upper.appendChild(renderSideChatsSection(doc, data.sideChats, runtime))
          }

          root.appendChild(upper)
        }

        if (hasUpper && hasLower) {
          const divider = doc.createElement('hr')
          divider.className = 'sc-divider'
          root.appendChild(divider)
        }

        if (hasLower && data.threadTree !== null) {
          const lower = doc.createElement('div')
          lower.className = 'sc-tt-lower'
          lower.appendChild(renderThreadTreeSection(doc, data.threadTree, runtime))
          root.appendChild(lower)
        }
      }

      activeScopeKey = snapshot.scopeKey
      activeDraw = draw
      draw()
    }
  }
}
