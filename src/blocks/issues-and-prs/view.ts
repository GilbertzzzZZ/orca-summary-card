/**
 * Native-DOM view for Block 3 (Issues & PRs).
 * Strictly uses `document.createElement` and `textContent` (no raw HTML injection).
 * Imports ONLY browser-safe modules (zero Node built-ins).
 *
 * Layout & UX guarantees:
 * - Preserves PanelShell banners by removing only `[data-issues-and-prs-root="true"]`.
 * - Fixed vertical order: Issues group on top, PRs group on bottom (omits empty groups).
 * - Default shows 1 top Issue + `v Show N more` toggle, and 1 top PR + `v Show N more` toggle.
 * - Calls `helpers.openExternal(url)` synchronously inside the user `click` handler.
 * - Updates Issue read-state storage and clears `+K*` ONLY after `{ opened: true }`.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import {
  computeUnreadComments,
  ISSUES_READ_STATE_STORAGE_KEY,
  MAX_READ_STATE_ENTRIES,
  updateReadStateMap
} from './read-state.ts'
import type {
  IssueItemViewModel,
  IssuesAndPrsBlockData,
  PrItemViewModel
} from './types.ts'

export interface IssuesAndPrsViewOptions {
  readonly documentRef?: Document
  readonly onIssueRead?: (readKey: string, commentCount: number) => Promise<void> | void
}

function isSafeExternalUrl(url: string | null): url is string {
  if (!url) {
    return false
  }
  const trimmed = url.trim()
  if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function clearOwnRoot(container: HTMLElement): void {
  const staleNodes: HTMLElement[] = []
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i] as HTMLElement | undefined
    if (child && child.getAttribute('data-issues-and-prs-root') === 'true') {
      staleNodes.push(child)
    }
  }
  for (const node of staleNodes) {
    if (typeof container.removeChild === 'function') {
      container.removeChild(node)
    }
  }
}

function formatPlatformTag(provider: string): string {
  const lower = provider.trim().toLowerCase()
  if (lower === 'github') {
    return 'GH'
  }
  if (lower === 'gitlab') {
    return 'GL'
  }
  if (!lower) {
    return 'EXT'
  }
  return lower.toUpperCase().slice(0, 8)
}

function formatAssigneeInitials(login: string): string {
  const cleaned = login.trim()
  if (!cleaned) {
    return ''
  }
  const parts = cleaned.split(/[-_.\s]+/).filter((p) => p.length > 0)
  if (parts.length >= 2) {
    const first = parts[0]?.[0] ?? ''
    const second = parts[1]?.[0] ?? ''
    return `${first}${second}`.toUpperCase()
  }
  return cleaned.slice(0, 2).toUpperCase()
}

function buildTooltip(title: string | null, label: string, updatedAt: string | null): string {
  const base = title ?? label
  return updatedAt ? `${base} (${updatedAt})` : base
}

function formatIssueBadge(issue: IssueItemViewModel): string {
  if (issue.state === 'OPEN') {
    return 'Open'
  }
  if (issue.state === 'CLOSED') {
    return 'Closed'
  }
  return 'Issue'
}

function formatPrBadge(pr: PrItemViewModel): string {
  if (pr.state === 'OPEN') {
    return 'Open'
  }
  if (pr.state === 'DRAFT') {
    return 'Draft'
  }
  if (pr.state === 'MERGED') {
    return 'Merged'
  }
  if (pr.state === 'CLOSED') {
    return 'Closed'
  }
  return 'PR'
}

function touchBoundedMap<V>(map: Map<string, V>, key: string, value: V, cap: number): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > cap) {
    const oldest = map.keys().next().value
    if (oldest === undefined) {
      break
    }
    map.delete(oldest)
  }
}

const MAX_EXPANDED_SCOPES = 50

export function createIssuesAndPrsView(
  options: IssuesAndPrsViewOptions = {}
): BlockView<IssuesAndPrsBlockData> {
  const issuesExpandedByScope = new Map<string, boolean>()
  const prsExpandedByScope = new Map<string, boolean>()
  const clearedReadCounts = new Map<string, number>()
  let storageWriteChain: Promise<void> = Promise.resolve()
  let activeDraw: (() => void) | null = null
  let refreshInFlight = false

  function getEffectiveUnread(issue: IssueItemViewModel): number {
    if (!issue.readKey || issue.commentCount === null || issue.unreadCount <= 0) {
      return 0
    }
    const cleared = clearedReadCounts.get(issue.readKey)
    if (cleared === undefined) {
      return issue.unreadCount
    }
    const afterClear = computeUnreadComments(issue.commentCount, cleared)
    return Math.min(issue.unreadCount, afterClear)
  }

  function persistIssueRead(
    readKey: string,
    commentCount: number,
    helpers: BlockViewHelpers
  ): Promise<void> {
    const next = storageWriteChain
      .catch(() => {})
      .then(async () => {
        try {
          const existing = await helpers.getStorage<Record<string, number>>(
            ISSUES_READ_STATE_STORAGE_KEY
          )
          const updated = updateReadStateMap(
            existing,
            readKey,
            commentCount,
            MAX_READ_STATE_ENTRIES
          )
          await helpers.setStorage(ISSUES_READ_STATE_STORAGE_KEY, updated)
        } catch {
          // Storage persistence is best-effort.
        }
        if (options.onIssueRead) {
          try {
            await options.onIssueRead(readKey, commentCount)
          } catch {
            // Read-state sync callback is best-effort.
          }
        }
      })
    storageWriteChain = next
    return next
  }

  function createItemShell(
    doc: Document,
    className: string,
    safeUrl: string | null,
    tooltip: string
  ): HTMLElement {
    const el = doc.createElement(safeUrl ? 'button' : 'div')
    el.className = safeUrl ? className : `${className} sc-ip-disabled`
    el.setAttribute('title', tooltip)
    if (safeUrl) {
      el.setAttribute('type', 'button')
    } else {
      el.setAttribute('aria-disabled', 'true')
    }
    return el
  }

  function renderIssueRow(
    doc: Document,
    issue: IssueItemViewModel,
    helpers: BlockViewHelpers
  ): HTMLElement {
    const safeUrl = isSafeExternalUrl(issue.url) ? issue.url : null
    const tooltip = buildTooltip(issue.title, issue.label, issue.updatedAt)
    const item = createItemShell(doc, 'sc-ip-item sc-ip-issue', safeUrl, tooltip)
    item.setAttribute('data-issue-id', issue.id)
    if (issue.readKey) {
      item.setAttribute('data-read-key', issue.readKey)
    }

    const row1 = doc.createElement('div')
    row1.className = 'sc-ip-row sc-ip-row-top'

    const badge = doc.createElement('span')
    const stateSlug = issue.state ? issue.state.toLowerCase() : 'offline'
    badge.className = `sc-ip-badge sc-ip-issue-${stateSlug}`
    badge.textContent = formatIssueBadge(issue)
    row1.appendChild(badge)

    const titleEl = doc.createElement('span')
    titleEl.className = 'sc-ip-title'
    titleEl.textContent = issue.title ?? issue.label
    row1.appendChild(titleEl)

    item.appendChild(row1)

    const row2 = doc.createElement('div')
    row2.className = 'sc-ip-row sc-ip-row-bottom'

    const labelEl = doc.createElement('span')
    labelEl.className = 'sc-ip-label'
    labelEl.textContent = issue.label
    row2.appendChild(labelEl)

    const platformEl = doc.createElement('span')
    platformEl.className = 'sc-ip-platform'
    platformEl.textContent = formatPlatformTag(issue.provider)
    row2.appendChild(platformEl)

    if (issue.assignees.length > 0) {
      const initials = issue.assignees
        .map((a) => formatAssigneeInitials(a))
        .filter((s) => s.length > 0)
        .join(',')
      if (initials) {
        const assigneeEl = doc.createElement('span')
        assigneeEl.className = 'sc-ip-assignees'
        assigneeEl.textContent = initials
        assigneeEl.setAttribute('title', issue.assignees.join(', '))
        row2.appendChild(assigneeEl)
      }
    }

    // Completely omit comment counter when commentCount is null or 0.
    if (issue.commentCount !== null && issue.commentCount > 0) {
      const commentWrap = doc.createElement('span')
      commentWrap.className = 'sc-ip-comments'
      commentWrap.textContent = `Msg ${issue.commentCount}`
      row2.appendChild(commentWrap)

      const unread = getEffectiveUnread(issue)
      if (unread > 0) {
        const unreadEl = doc.createElement('span')
        unreadEl.className = 'sc-ip-unread'
        unreadEl.textContent = `+${unread}*`
        row2.appendChild(unreadEl)
      }
    }

    item.appendChild(row2)

    if (safeUrl) {
      item.addEventListener('click', () => {
        // Must invoke openExternal synchronously inside the user click stack.
        const openPromise = helpers.openExternal(safeUrl)
        if (issue.readKey && issue.commentCount !== null) {
          const readKey = issue.readKey
          const commentCount = issue.commentCount
          void Promise.resolve(openPromise).then(
            (res) => {
              if (res?.opened === true) {
                const prevCleared = clearedReadCounts.get(readKey) ?? 0
                const nextCleared = Math.max(prevCleared, commentCount)
                touchBoundedMap(
                  clearedReadCounts,
                  readKey,
                  nextCleared,
                  MAX_READ_STATE_ENTRIES
                )
                activeDraw?.()
                void persistIssueRead(readKey, nextCleared, helpers)
              }
            },
            () => {
              // Do not clear unread state if openExternal rejects.
            }
          )
        }
      })
    }

    return item
  }

  function renderPrRow(
    doc: Document,
    pr: PrItemViewModel,
    helpers: BlockViewHelpers
  ): HTMLElement {
    const safeUrl = isSafeExternalUrl(pr.url) ? pr.url : null
    const tooltip = buildTooltip(pr.title, pr.label, pr.updatedAt)
    const item = createItemShell(doc, 'sc-ip-item sc-ip-pr', safeUrl, tooltip)
    item.setAttribute('data-pr-id', pr.id)

    const row1 = doc.createElement('div')
    row1.className = 'sc-ip-row sc-ip-row-top'

    const badge = doc.createElement('span')
    const stateSlug = pr.state ? pr.state.toLowerCase() : 'offline'
    badge.className = `sc-ip-badge sc-ip-pr-${stateSlug}`
    badge.textContent = formatPrBadge(pr)
    row1.appendChild(badge)

    const titleEl = doc.createElement('span')
    titleEl.className = 'sc-ip-title'
    titleEl.textContent = pr.title ?? pr.label
    row1.appendChild(titleEl)

    item.appendChild(row1)

    const row2 = doc.createElement('div')
    row2.className = 'sc-ip-row sc-ip-row-bottom'

    const labelEl = doc.createElement('span')
    labelEl.className = 'sc-ip-label'
    labelEl.textContent = pr.label
    row2.appendChild(labelEl)

    if (pr.ciStatus) {
      const ciEl = doc.createElement('span')
      ciEl.className = `sc-ip-ci sc-ip-ci-${pr.ciStatus.toLowerCase()}`
      ciEl.textContent = `CI:${pr.ciStatus}`
      row2.appendChild(ciEl)
    }

    item.appendChild(row2)

    if (safeUrl) {
      item.addEventListener('click', () => {
        // Must invoke openExternal synchronously inside the user click stack.
        void helpers.openExternal(safeUrl)
      })
    }

    return item
  }

  return {
    id: 'issues-and-prs',
    title: 'Issues & PRs',

    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<IssuesAndPrsBlockData>,
      helpers: BlockViewHelpers
    ): void {
      const doc = options.documentRef ?? globalThis.document
      clearOwnRoot(container)

      const data = snapshot.data
      if (!data || (data.issues.length === 0 && data.prs.length === 0)) {
        return
      }

      const root = doc.createElement('div')
      root.className = 'sc-ip-root'
      root.setAttribute('data-issues-and-prs-root', 'true')
      root.setAttribute('data-issue-count', String(data.issues.length))
      root.setAttribute('data-pr-count', String(data.prs.length))

      const scopeKey = snapshot.scopeKey

      const hasShellDegradedBanner = (() => {
        for (let i = 0; i < container.children.length; i += 1) {
          const child = container.children[i] as HTMLElement | undefined
          if (child && typeof child.className === 'string' && child.className.includes('sc-block-degraded')) {
            return true
          }
        }
        return false
      })()

      const draw = (): void => {
        while (root.firstChild) {
          root.removeChild(root.firstChild)
        }

        const toolbar = doc.createElement('div')
        toolbar.className = 'sc-ip-toolbar'

        const refreshBtn = doc.createElement('button')
        refreshBtn.className = 'sc-ip-refresh'
        refreshBtn.setAttribute('type', 'button')
        refreshBtn.setAttribute('data-action', 'refresh')
        refreshBtn.setAttribute('title', 'Refresh Issues & PRs')
        refreshBtn.textContent = data.refreshing ? '…' : '↻'
        refreshBtn.addEventListener('click', () => {
          if (refreshInFlight) {
            return
          }
          refreshInFlight = true
          void Promise.resolve(helpers.requestRefresh('issues-and-prs'))
            .catch(() => {})
            .finally(() => {
              refreshInFlight = false
            })
        })
        toolbar.appendChild(refreshBtn)
        root.appendChild(toolbar)

        if (data.offline && !hasShellDegradedBanner) {
          const offlineEl = doc.createElement('div')
          offlineEl.className = 'sc-ip-offline'
          offlineEl.setAttribute('data-offline-badge', 'true')
          offlineEl.textContent = data.offlineReason ?? 'GitHub offline'
          root.appendChild(offlineEl)
        }

        // Fixed vertical order: Issues group on top.
        if (data.issues.length > 0) {
          const issuesGroup = doc.createElement('div')
          issuesGroup.className = 'sc-ip-group sc-ip-group-issues'
          issuesGroup.setAttribute('data-group', 'issues')

          const expanded = issuesExpandedByScope.get(scopeKey) ?? false
          const visibleIssues = expanded ? data.issues : data.issues.slice(0, 1)
          for (const issue of visibleIssues) {
            issuesGroup.appendChild(renderIssueRow(doc, issue, helpers))
          }

          if (data.issues.length > 1) {
            const hiddenCount = data.issues.length - 1
            const toggleBtn = doc.createElement('button')
            toggleBtn.className = 'sc-ip-toggle'
            toggleBtn.setAttribute('type', 'button')
            toggleBtn.setAttribute('data-action', 'toggle-issues')
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
            toggleBtn.textContent = expanded ? '^ Show less' : `v Show ${hiddenCount} more`
            toggleBtn.addEventListener('click', () => {
              touchBoundedMap(issuesExpandedByScope, scopeKey, !expanded, MAX_EXPANDED_SCOPES)
              draw()
            })
            issuesGroup.appendChild(toggleBtn)
          }

          root.appendChild(issuesGroup)
        }

        // Fixed vertical order: PRs group on bottom.
        if (data.prs.length > 0) {
          const prsGroup = doc.createElement('div')
          prsGroup.className = 'sc-ip-group sc-ip-group-prs'
          prsGroup.setAttribute('data-group', 'prs')

          const expanded = prsExpandedByScope.get(scopeKey) ?? false
          const visiblePrs = expanded ? data.prs : data.prs.slice(0, 1)
          for (const pr of visiblePrs) {
            prsGroup.appendChild(renderPrRow(doc, pr, helpers))
          }

          if (data.prs.length > 1) {
            const hiddenCount = data.prs.length - 1
            const toggleBtn = doc.createElement('button')
            toggleBtn.className = 'sc-ip-toggle'
            toggleBtn.setAttribute('type', 'button')
            toggleBtn.setAttribute('data-action', 'toggle-prs')
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
            toggleBtn.textContent = expanded ? '^ Show less' : `v Show ${hiddenCount} more`
            toggleBtn.addEventListener('click', () => {
              touchBoundedMap(prsExpandedByScope, scopeKey, !expanded, MAX_EXPANDED_SCOPES)
              draw()
            })
            prsGroup.appendChild(toggleBtn)
          }

          root.appendChild(prsGroup)
        }
      }

      activeDraw = draw
      draw()
      container.appendChild(root)
    }
  }
}
