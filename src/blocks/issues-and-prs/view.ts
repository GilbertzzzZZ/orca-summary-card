/**
 * Native-DOM view for Block 3 (Issues & PRs).
 * Strictly uses `document.createElement`, `document.createElementNS`, and `textContent`
 * (no raw HTML injection, zero emoji).
 * Imports ONLY browser-safe modules (zero Node built-ins).
 *
 * Layout & UX guarantees:
 * - Preserves PanelShell banners by removing only `[data-issues-and-prs-root="true"]`.
 * - Fixed vertical order: Issues group on top, PRs group on bottom (omits empty groups).
 * - Single-row 4-column layout per item:
 *   1. `.sc-ip-badge` (shared SVG status icon + compact label)
 *   2. `.sc-ip-num` (fixed-width `#N`, placed strictly BEFORE `.sc-ip-title`)
 *   3. `.sc-ip-title` (flexible single-line ellipsis title)
 *   4. `.sc-ip-meta` (right-aligned SVG comment icon + count [+unread], and PR CI status)
 * - Always displays all open/draft/offline items; folds only closed/merged items behind
 *   a clean `Show N closed` / `Hide closed` toggle per scopeKey.
 * - Calls `helpers.openExternal(url)` synchronously inside the user `click` handler.
 * - Updates Issue read-state storage and clears `+K*` ONLY after `{ opened: true }`.
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import { createUiIcon, type UiIconName } from '../../panel/components/icons.ts'
import {
  computeUnreadComments,
  ISSUES_READ_STATE_STORAGE_KEY,
  MAX_READ_STATE_ENTRIES,
  updateReadStateMap
} from './read-state.ts'
import {
  isOpenIssue,
  isOpenPr,
  type IssueItemViewModel,
  type IssuesAndPrsBlockData,
  type IssueState,
  type PrItemViewModel,
  type PrState,
  type ReferenceKind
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

function formatLocalDateTime(raw: string): string {
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    return raw
  }
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function buildTooltip(item: {
  readonly title: string | null
  readonly label: string
  readonly createdAt: string | null
  readonly updatedAt: string | null
}): string {
  const lines: string[] = []
  const headline =
    item.title && item.title !== item.label ? `${item.title} (${item.label})` : item.label
  lines.push(headline)
  if (item.createdAt) {
    lines.push(`Created: ${formatLocalDateTime(item.createdAt)}`)
  }
  if (item.updatedAt) {
    lines.push(`Updated: ${formatLocalDateTime(item.updatedAt)}`)
  }
  return lines.join('\n')
}

function resolveCiPresentation(ciStatus: 'OK' | 'FAIL' | 'PEND'): {
  readonly icon: UiIconName
  readonly label: string
} {
  if (ciStatus === 'OK') {
    return { icon: 'check-circle', label: 'All checks passed' }
  }
  if (ciStatus === 'FAIL') {
    return { icon: 'x-circle', label: 'Some checks failed' }
  }
  return { icon: 'clock', label: 'Checks running' }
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

function resolveStatusIconName(
  kind: ReferenceKind,
  state: IssueState | PrState | null
): UiIconName {
  if (kind === 'issue') {
    if (state === 'OPEN') return 'issue-open'
    if (state === 'CLOSED') return 'issue-closed'
    return 'issue-unknown'
  }
  if (state === 'OPEN' || state === 'DRAFT') return 'pr-open'
  if (state === 'MERGED') return 'pr-merged'
  if (state === 'CLOSED') return 'pr-closed'
  return 'pr-unknown'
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

function createCommentsBadge(doc: Document, commentCount: number): HTMLElement {
  const commentEl = doc.createElement('span')
  commentEl.className = 'sc-ip-comments'
  commentEl.appendChild(createUiIcon(doc, 'comment', 11, 'sc-ip-comment-icon') as unknown as HTMLElement)
  const countEl = doc.createElement('span')
  countEl.className = 'sc-ip-comment-count'
  countEl.textContent = String(commentCount)
  commentEl.appendChild(countEl)
  return commentEl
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

  function appendBadge(
    doc: Document,
    parent: HTMLElement,
    kind: ReferenceKind,
    state: IssueState | PrState | null,
    badgeClass: string,
    labelText: string
  ): void {
    const badge = doc.createElement('span')
    badge.className = `sc-ip-badge ${badgeClass}`
    const iconName = resolveStatusIconName(kind, state)
    badge.appendChild(createUiIcon(doc, iconName, 12, 'sc-ip-icon') as unknown as HTMLElement)
    const textEl = doc.createElement('span')
    textEl.className = 'sc-ip-badge-text'
    textEl.textContent = labelText
    badge.appendChild(textEl)
    parent.appendChild(badge)
  }

  function appendNumAndTitle(
    doc: Document,
    parent: HTMLElement,
    title: string | null,
    label: string
  ): void {
    const numEl = doc.createElement('span')
    numEl.className = 'sc-ip-num'
    numEl.textContent = label
    parent.appendChild(numEl)

    const trimmedTitle = title?.trim() ? title : null
    const titleEl = doc.createElement('span')
    titleEl.className = 'sc-ip-title'
    titleEl.textContent = trimmedTitle && trimmedTitle !== label ? trimmedTitle : ''
    parent.appendChild(titleEl)
  }

  function renderIssueRow(
    doc: Document,
    issue: IssueItemViewModel,
    helpers: BlockViewHelpers
  ): HTMLElement {
    const safeUrl = isSafeExternalUrl(issue.url) ? issue.url : null
    const tooltip = buildTooltip(issue)
    const item = createItemShell(doc, 'sc-ip-item sc-ip-issue', safeUrl, tooltip)
    item.setAttribute('data-issue-id', issue.id)
    if (issue.readKey) {
      item.setAttribute('data-read-key', issue.readKey)
    }

    const stateSlug = issue.state ? issue.state.toLowerCase() : 'offline'
    appendBadge(
      doc,
      item,
      'issue',
      issue.state,
      `sc-ip-issue-${stateSlug}`,
      formatIssueBadge(issue)
    )
    appendNumAndTitle(doc, item, issue.title, issue.label)

    // Right column: omit entirely when commentCount is null or 0.
    if (issue.commentCount !== null && issue.commentCount > 0) {
      const meta = doc.createElement('span')
      meta.className = 'sc-ip-meta'
      meta.appendChild(createCommentsBadge(doc, issue.commentCount))

      const unread = getEffectiveUnread(issue)
      if (unread > 0) {
        const unreadEl = doc.createElement('span')
        unreadEl.className = 'sc-ip-unread'
        unreadEl.textContent = `+${unread}*`
        meta.appendChild(unreadEl)
      }

      item.appendChild(meta)
    }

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
    const tooltip = buildTooltip(pr)
    const item = createItemShell(doc, 'sc-ip-item sc-ip-pr', safeUrl, tooltip)
    item.setAttribute('data-pr-id', pr.id)

    const stateSlug = pr.state ? pr.state.toLowerCase() : 'offline'
    appendBadge(doc, item, 'pr', pr.state, `sc-ip-pr-${stateSlug}`, formatPrBadge(pr))
    appendNumAndTitle(doc, item, pr.title, pr.label)

    // Right column: show comment count and/or CI status; omit only when both are empty.
    const hasComments = pr.commentCount !== null && pr.commentCount > 0
    const hasCi = pr.ciStatus !== null && pr.ciStatus !== undefined
    if (hasComments || hasCi) {
      const meta = doc.createElement('span')
      meta.className = 'sc-ip-meta'

      if (hasComments) {
        meta.appendChild(createCommentsBadge(doc, pr.commentCount!))
      }

      if (hasCi) {
        const ciStatus = pr.ciStatus!
        const ciInfo = resolveCiPresentation(ciStatus)
        const ciEl = doc.createElement('span')
        ciEl.className = `sc-ip-ci sc-ip-ci-${ciStatus.toLowerCase()}`
        ciEl.setAttribute('data-ci', ciStatus)
        ciEl.setAttribute('title', ciInfo.label)
        ciEl.setAttribute('aria-label', ciInfo.label)
        ciEl.appendChild(
          createUiIcon(doc, ciInfo.icon, 12, 'sc-ip-ci-icon') as unknown as HTMLElement
        )
        meta.appendChild(ciEl)
      }

      item.appendChild(meta)
    }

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

      let maxNumLen = 0
      for (const issue of data.issues) {
        if (issue.label.length > maxNumLen) {
          maxNumLen = issue.label.length
        }
      }
      for (const pr of data.prs) {
        if (pr.label.length > maxNumLen) {
          maxNumLen = pr.label.length
        }
      }
      const numWidthCh = Math.min(8.5, Math.max(4.5, maxNumLen + 0.5))
      const rootStyle = (root as { style?: { setProperty?: (k: string, v: string) => void } }).style
      if (rootStyle && typeof rootStyle.setProperty === 'function') {
        rootStyle.setProperty('--sc-ip-num-width', `${numWidthCh}ch`)
      } else {
        root.setAttribute('style', `--sc-ip-num-width:${numWidthCh}ch`)
      }

      const scopeKey = snapshot.scopeKey

      const hasShellDegradedBanner = (() => {
        for (let i = 0; i < container.children.length; i += 1) {
          const child = container.children[i] as HTMLElement | undefined
          if (
            child &&
            typeof child.className === 'string' &&
            child.className.includes('sc-block-degraded')
          ) {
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
        refreshBtn.className = 'sc-icon-btn sc-ip-refresh'
        if (data.refreshing) {
          refreshBtn.setAttribute('data-refreshing', 'true')
        }
        refreshBtn.setAttribute('type', 'button')
        refreshBtn.setAttribute('data-action', 'refresh')
        refreshBtn.setAttribute('title', 'Refresh Issues & PRs')
        refreshBtn.setAttribute('aria-label', 'Refresh Issues & PRs')
        refreshBtn.appendChild(
          createUiIcon(
            doc,
            'refresh',
            12,
            data.refreshing ? 'sc-ip-refresh-icon sc-spinning' : 'sc-ip-refresh-icon'
          ) as unknown as HTMLElement
        )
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

        // Prevent initial flash-and-shrink when GraphQL metadata has not resolved yet:
        // unenriched items all have state=null and would temporarily render fully expanded.
        const isInitialUnenrichedLoad =
          data.refreshing &&
          !data.offline &&
          data.issues.every((item) => !item.githubEnriched && item.state === null) &&
          data.prs.every((item) => !item.githubEnriched && item.state === null)
        if (isInitialUnenrichedLoad) {
          const loadingEl = doc.createElement('div')
          loadingEl.className = 'sc-muted sc-ip-loading'
          loadingEl.setAttribute('data-loading', 'true')
          loadingEl.textContent = 'Loading Issues & PRs…'
          root.appendChild(loadingEl)
          return
        }

        // Fixed vertical order: Issues group on top.
        if (data.issues.length > 0) {
          const issuesGroup = doc.createElement('div')
          issuesGroup.className = 'sc-ip-group sc-ip-group-issues'
          issuesGroup.setAttribute('data-group', 'issues')

          const openIssues = data.issues.filter(isOpenIssue)
          const closedIssues = data.issues.filter((issue) => !isOpenIssue(issue))
          const expanded = issuesExpandedByScope.get(scopeKey) ?? false
          const fallbackToLatestClosed = openIssues.length === 0 && closedIssues.length > 0
          const visibleIssues = fallbackToLatestClosed ? [closedIssues[0]!] : openIssues
          const collapsibleIssues = fallbackToLatestClosed ? closedIssues.slice(1) : closedIssues

          for (const issue of visibleIssues) {
            issuesGroup.appendChild(renderIssueRow(doc, issue, helpers))
          }
          if (expanded) {
            for (const issue of collapsibleIssues) {
              issuesGroup.appendChild(renderIssueRow(doc, issue, helpers))
            }
          }

          if (collapsibleIssues.length > 0) {
            const toggleBtn = doc.createElement('button')
            toggleBtn.className = 'sc-inline-toggle sc-ip-toggle'
            toggleBtn.setAttribute('type', 'button')
            toggleBtn.setAttribute('data-action', 'toggle-issues')
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
            const count = collapsibleIssues.length
            const noun = count === 1 ? 'issue' : 'issues'
            toggleBtn.textContent = expanded
              ? 'Hide closed issues'
              : fallbackToLatestClosed
                ? `Show ${count} more closed ${noun}`
                : `Show ${count} closed ${noun}`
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

          const openPrs = data.prs.filter(isOpenPr)
          const closedPrs = data.prs.filter((pr) => !isOpenPr(pr))
          const expanded = prsExpandedByScope.get(scopeKey) ?? false
          const fallbackToLatestClosed = openPrs.length === 0 && closedPrs.length > 0
          const visiblePrs = fallbackToLatestClosed ? [closedPrs[0]!] : openPrs
          const collapsiblePrs = fallbackToLatestClosed ? closedPrs.slice(1) : closedPrs

          for (const pr of visiblePrs) {
            prsGroup.appendChild(renderPrRow(doc, pr, helpers))
          }
          if (expanded) {
            for (const pr of collapsiblePrs) {
              prsGroup.appendChild(renderPrRow(doc, pr, helpers))
            }
          }

          if (collapsiblePrs.length > 0) {
            const toggleBtn = doc.createElement('button')
            toggleBtn.className = 'sc-inline-toggle sc-ip-toggle'
            toggleBtn.setAttribute('type', 'button')
            toggleBtn.setAttribute('data-action', 'toggle-prs')
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
            const count = collapsiblePrs.length
            const noun = count === 1 ? 'PR' : 'PRs'
            toggleBtn.textContent = expanded
              ? 'Hide closed PRs'
              : fallbackToLatestClosed
                ? `Show ${count} more closed ${noun}`
                : `Show ${count} closed ${noun}`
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
