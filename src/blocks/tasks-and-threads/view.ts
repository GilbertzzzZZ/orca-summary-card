import type { BlockSnapshot, BlockView } from '../../core/block-contract.ts'
import type {
  CurrentTaskData,
  CurrentTaskStep,
  SideChatState,
  SideChatsData,
  TasksAndThreadsData,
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

const STEP_STATUS_MARKERS: Record<CurrentTaskStep['status'], string> = {
  done: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
  skipped: '[-]',
  failed: '[!]'
}

interface ViewUiState {
  scopeKey: string | null
  sideChatsExpanded: boolean
  currentTaskExpanded: boolean
  ancestorsExpanded: boolean
  expandedCompletedParentIds: Set<string>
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

function renderCurrentTaskSection(
  doc: Document,
  data: CurrentTaskData,
  state: ViewUiState,
  rerender: () => void
): HTMLElement {
  const section = doc.createElement('div')
  section.className = 'sc-current-task'
  section.setAttribute('data-section', 'current-task')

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
  arrowEl.textContent = state.currentTaskExpanded ? '▾' : '▸'
  headerBtn.appendChild(arrowEl)

  headerBtn.addEventListener('click', () => {
    state.currentTaskExpanded = !state.currentTaskExpanded
    rerender()
  })
  section.appendChild(headerBtn)

  const subtitle = doc.createElement('div')
  subtitle.className = 'sc-current-task-subtitle'
  const subtitleText =
    data.currentStepTitle ??
    (data.truncated
      ? 'Summary incomplete'
      : data.total > 0 && data.completed >= data.total
        ? 'All done'
        : 'No active step')
  subtitle.textContent = subtitleText
  subtitle.setAttribute('title', subtitleText)
  section.appendChild(subtitle)

  if (state.currentTaskExpanded && data.steps.length > 0) {
    const list = doc.createElement('ul')
    list.className = 'sc-current-task-steps'
    for (const step of data.steps) {
      const li = doc.createElement('li')
      li.className = `sc-current-task-step sc-step-${step.status}`
      li.setAttribute('data-status', step.status)

      const marker = doc.createElement('span')
      marker.className = 'sc-step-marker'
      marker.setAttribute('aria-hidden', 'true')
      marker.textContent = STEP_STATUS_MARKERS[step.status]

      const label = doc.createElement('span')
      label.className = 'sc-step-title'
      label.textContent = step.title
      label.setAttribute('title', step.title)

      li.appendChild(marker)
      li.appendChild(label)
      list.appendChild(li)
    }
    section.appendChild(list)
  }

  return section
}

function renderSideChatsSection(
  doc: Document,
  data: SideChatsData,
  state: ViewUiState,
  rerender: () => void
): HTMLElement {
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
    const row = doc.createElement('div')
    row.className = 'sc-side-chat-row'
    row.setAttribute('data-state', item.state)
    row.setAttribute('data-chat-id', item.id)

    row.appendChild(renderStatusDot(doc, item.state))

    const titleEl = doc.createElement('span')
    titleEl.className = 'sc-side-chat-title'
    titleEl.textContent = item.title
    titleEl.setAttribute('title', item.title)
    row.appendChild(titleEl)

    const stateEl = doc.createElement('span')
    stateEl.className = 'sc-side-chat-state'
    stateEl.textContent = STATE_LABELS[item.state]
    row.appendChild(stateEl)

    list.appendChild(row)
  }

  section.appendChild(list)

  if (canToggle) {
    const hiddenCount = data.items.length - SIDE_CHATS_COLLAPSED_LIMIT
    const toggleBtn = doc.createElement('button')
    toggleBtn.className = 'sc-side-chats-toggle'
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

function hasActiveDescendant(node: ThreadTreeNode, remainingDepth: number = MAX_TREE_RENDER_DEPTH): boolean {
  if (node.state !== 'done') {
    return true
  }
  if (remainingDepth <= 0) {
    return false
  }
  for (const child of node.children) {
    if (hasActiveDescendant(child, remainingDepth - 1)) {
      return true
    }
  }
  return false
}

function renderTreeNode(
  doc: Document,
  node: ThreadTreeNode,
  depth: number,
  state: ViewUiState,
  rerender: () => void
): HTMLElement {
  const container = doc.createElement('div')
  container.className = 'sc-tree-node'
  container.setAttribute('data-session-id', node.sessionId)
  container.setAttribute('data-kind', node.kind)
  container.setAttribute('data-depth', String(depth))

  const row = doc.createElement('div')
  row.className = node.isCurrent ? 'sc-tree-row sc-tree-current' : 'sc-tree-row'

  if (node.isCurrent) {
    const currentMarker = doc.createElement('span')
    currentMarker.className = 'sc-tree-current-dot'
    currentMarker.setAttribute('aria-hidden', 'true')
    currentMarker.textContent = '●'
    row.appendChild(currentMarker)
  } else {
    row.appendChild(renderStatusDot(doc, node.state))
  }

  const titleEl = doc.createElement('span')
  titleEl.className = 'sc-tree-title'
  titleEl.textContent = node.title
  titleEl.setAttribute('title', node.title)
  row.appendChild(titleEl)

  const badgeEl = doc.createElement('span')
  badgeEl.className = 'sc-tree-state'
  badgeEl.textContent = node.isCurrent ? '(Now)' : STATE_LABELS[node.state]
  row.appendChild(badgeEl)

  container.appendChild(row)

  if (node.children.length > 0 && depth < MAX_TREE_RENDER_DEPTH) {
    const activeChildren: ThreadTreeNode[] = []
    const completedChildren: ThreadTreeNode[] = []
    for (const child of node.children) {
      if (hasActiveDescendant(child, MAX_TREE_RENDER_DEPTH - depth - 1)) {
        activeChildren.push(child)
      } else {
        completedChildren.push(child)
      }
    }

    const childrenWrap = doc.createElement('div')
    childrenWrap.className = 'sc-tree-children'
    for (const child of activeChildren) {
      childrenWrap.appendChild(renderTreeNode(doc, child, depth + 1, state, rerender))
    }

    if (completedChildren.length > 0) {
      const isExpanded = state.expandedCompletedParentIds.has(node.sessionId)
      if (isExpanded) {
        for (const child of completedChildren) {
          childrenWrap.appendChild(renderTreeNode(doc, child, depth + 1, state, rerender))
        }
      }

      const toggleBtn = doc.createElement('button')
      toggleBtn.className = 'sc-tree-completed-toggle'
      toggleBtn.setAttribute('type', 'button')
      toggleBtn.setAttribute('data-action', 'toggle-completed-children')
      toggleBtn.setAttribute('data-parent-session-id', node.sessionId)
      toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false')
      toggleBtn.textContent = isExpanded
        ? 'Hide completed'
        : `Show ${completedChildren.length} completed`
      toggleBtn.addEventListener('click', () => {
        if (state.expandedCompletedParentIds.has(node.sessionId)) {
          state.expandedCompletedParentIds.delete(node.sessionId)
        } else {
          state.expandedCompletedParentIds.add(node.sessionId)
        }
        rerender()
      })
      childrenWrap.appendChild(toggleBtn)
    }

    container.appendChild(childrenWrap)
  }

  return container
}

function renderThreadTreeSection(
  doc: Document,
  data: ThreadTreeData,
  state: ViewUiState,
  rerender: () => void
): HTMLElement {
  const section = doc.createElement('div')
  section.className = 'sc-thread-tree'
  section.setAttribute('data-section', 'thread-tree')

  const header = doc.createElement('div')
  header.className = 'sc-thread-tree-header'

  const heading = doc.createElement('span')
  heading.className = 'sc-tt-subheading'
  heading.textContent = `THREAD TREE (L${data.depth})`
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

    const appendAncestor = (ancestor: { readonly sessionId: string; readonly title: string }): void => {
      const row = doc.createElement('div')
      row.className = 'sc-tree-ancestor-row'
      row.setAttribute('data-session-id', ancestor.sessionId)
      row.textContent = ancestor.title
      row.setAttribute('title', ancestor.title)
      ancestorsWrap.appendChild(row)
    }

    if (shouldFoldAncestors) {
      const rootAncestor = ancestors[0]
      const directParent = ancestors[ancestors.length - 1]
      if (rootAncestor) {
        appendAncestor(rootAncestor)
      }

      const hiddenAncestors = ancestors.length - 2
      const expandBtn = doc.createElement('button')
      expandBtn.className = 'sc-tree-ancestors-toggle'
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
        appendAncestor(directParent)
      }
    } else {
      for (const ancestor of ancestors) {
        appendAncestor(ancestor)
      }
    }

    section.appendChild(ancestorsWrap)
  }

  section.appendChild(renderTreeNode(doc, data.current, 0, state, rerender))
  return section
}

/**
 * Read-only view for Block 4 (Tasks & Threads).
 * Always writes dynamic strings via `textContent` and never uses `innerHTML`.
 */
export function createTasksAndThreadsView(
  documentRef?: Document
): BlockView<TasksAndThreadsData> {
  const uiState: ViewUiState = {
    scopeKey: null,
    sideChatsExpanded: false,
    currentTaskExpanded: false,
    ancestorsExpanded: false,
    expandedCompletedParentIds: new Set()
  }

  return {
    id: 'tasks-and-threads',
    title: 'Tasks & Threads',
    render(container: HTMLElement, snapshot: BlockSnapshot<TasksAndThreadsData>): void {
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
            upper.appendChild(renderCurrentTaskSection(doc, data.currentTask, uiState, draw))
          }
          if (hasSideChats && data.sideChats !== null) {
            upper.appendChild(renderSideChatsSection(doc, data.sideChats, uiState, draw))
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
          lower.appendChild(renderThreadTreeSection(doc, data.threadTree, uiState, draw))
          root.appendChild(lower)
        }
      }

      draw()
    }
  }
}
