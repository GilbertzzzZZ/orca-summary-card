/**
 * Native-DOM view for Block 3 (Issues & PRs).
 * Strictly uses `document.createElement`, `document.createElementNS`, and `textContent`
 * (no raw HTML injection).
 * Imports ONLY browser-safe modules (zero Node built-ins).
 *
 * Layout & UX guarantees:
 * - Preserves PanelShell banners by removing only `[data-issues-and-prs-root="true"]`.
 * - Fixed vertical order: Issues group on top, PRs group on bottom (omits empty groups).
 * - Single-row 3-column layout per item: left SVG icon + state badge, middle truncated
 *   title + pinned `#N`, right comment/unread or CI metadata (omitted when empty).
 * - Always displays all open/draft/offline items; folds only closed/merged items behind
 *   a clean `Show N closed` / `Hide closed` toggle per scopeKey.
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

const SVG_NS = 'http://www.w3.org/2000/svg'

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

function buildTooltip(item: {
  readonly title: string | null
  readonly label: string
  readonly provider: string
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly assignees?: readonly string[]
}): string {
  const lines: string[] = []
  const headline =
    item.title && item.title !== item.label ? `${item.title} (${item.label})` : item.label
  lines.push(headline)
  lines.push(`Platform: ${formatPlatformTag(item.provider)}`)
  if (item.createdAt) {
    lines.push(`Created: ${item.createdAt}`)
  }
  if (item.updatedAt) {
    lines.push(`Updated: ${item.updatedAt}`)
  }
  if (item.assignees && item.assignees.length > 0) {
    lines.push(`Assignees: ${item.assignees.join(', ')}`)
  }
  return lines.join('\n')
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

function getFallbackSymbol(kind: ReferenceKind, state: IssueState | PrState | null): string {
  if (kind === 'issue') {
    if (state === 'OPEN') return '⊙'
    if (state === 'CLOSED') return '✓'
    return '•'
  }
  if (state === 'OPEN' || state === 'DRAFT') return '⎇'
  if (state === 'MERGED') return '⑂'
  if (state === 'CLOSED') return '✕'
  return '•'
}

function setSvgAttrs(el: Element, attrs: Record<string, string>): void {
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value)
  }
}

function createStatusIcon(
  doc: Document,
  kind: ReferenceKind,
  state: IssueState | PrState | null
): Element {
  if (typeof doc.createElementNS !== 'function') {
    const fallback = doc.createElement('span')
    fallback.className = 'sc-ip-icon'
    fallback.setAttribute('aria-hidden', 'true')
    fallback.textContent = getFallbackSymbol(kind, state)
    return fallback
  }

  const svg = doc.createElementNS(SVG_NS, 'svg')
  setSvgAttrs(svg, {
    class: 'sc-ip-icon',
    width: '12',
    height: '12',
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true'
  })

  if (kind === 'issue') {
    if (state === 'OPEN') {
      const circle = doc.createElementNS(SVG_NS, 'circle')
      setSvgAttrs(circle, {
        cx: '8',
        cy: '8',
        r: '6',
        stroke: 'currentColor',
        'stroke-width': '1.6'
      })
      const dot = doc.createElementNS(SVG_NS, 'circle')
      setSvgAttrs(dot, { cx: '8', cy: '8', r: '2', fill: 'currentColor' })
      svg.appendChild(circle)
      svg.appendChild(dot)
      return svg
    }
    if (state === 'CLOSED') {
      const circle = doc.createElementNS(SVG_NS, 'circle')
      setSvgAttrs(circle, {
        cx: '8',
        cy: '8',
        r: '6',
        stroke: 'currentColor',
        'stroke-width': '1.6'
      })
      const check = doc.createElementNS(SVG_NS, 'path')
      setSvgAttrs(check, {
        d: 'M5.3 8.2L7.2 10.1L10.8 6.1',
        stroke: 'currentColor',
        'stroke-width': '1.6',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round'
      })
      svg.appendChild(circle)
      svg.appendChild(check)
      return svg
    }
    const unknownCircle = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(unknownCircle, {
      cx: '8',
      cy: '8',
      r: '5.5',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-dasharray': '2 2'
    })
    svg.appendChild(unknownCircle)
    return svg
  }

  // PR icons
  if (state === 'MERGED') {
    const stem = doc.createElementNS(SVG_NS, 'path')
    setSvgAttrs(stem, {
      d: 'M4.8 5.4v5.2M4.8 5.4c0 2.5 2.4 4.1 4.9 4.1',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round'
    })
    const topDot = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(topDot, {
      cx: '4.8',
      cy: '3.6',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    const bottomDot = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(bottomDot, {
      cx: '4.8',
      cy: '12.4',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    const rightDot = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(rightDot, {
      cx: '11.4',
      cy: '9.5',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    svg.appendChild(stem)
    svg.appendChild(topDot)
    svg.appendChild(bottomDot)
    svg.appendChild(rightDot)
    return svg
  }

  if (state === 'CLOSED') {
    const lines = doc.createElementNS(SVG_NS, 'path')
    setSvgAttrs(lines, {
      d: 'M4.8 6.4v4.2M11.4 6.2v4.4M3.3 2.3l3 3M6.3 2.3l-3 3',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round'
    })
    const leftDot = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(leftDot, {
      cx: '4.8',
      cy: '12.4',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    const rightDot = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(rightDot, {
      cx: '11.4',
      cy: '12.4',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    svg.appendChild(lines)
    svg.appendChild(leftDot)
    svg.appendChild(rightDot)
    return svg
  }

  if (state === 'OPEN' || state === 'DRAFT') {
    const lines = doc.createElementNS(SVG_NS, 'path')
    setSvgAttrs(lines, {
      d: 'M4.8 5.4v5.2M8.4 3.6h1.2a1.8 1.8 0 0 1 1.8 1.8v5.2',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round'
    })
    const topLeft = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(topLeft, {
      cx: '4.8',
      cy: '3.6',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    const bottomLeft = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(bottomLeft, {
      cx: '4.8',
      cy: '12.4',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    const bottomRight = doc.createElementNS(SVG_NS, 'circle')
    setSvgAttrs(bottomRight, {
      cx: '11.4',
      cy: '12.4',
      r: '1.7',
      stroke: 'currentColor',
      'stroke-width': '1.5'
    })
    svg.appendChild(lines)
    svg.appendChild(topLeft)
    svg.appendChild(bottomLeft)
    svg.appendChild(bottomRight)
    return svg
  }

  const unknownDot = doc.createElementNS(SVG_NS, 'circle')
  setSvgAttrs(unknownDot, {
    cx: '8',
    cy: '8',
    r: '4',
    stroke: 'currentColor',
    'stroke-width': '1.5'
  })
  svg.appendChild(unknownDot)
  return svg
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
    badge.appendChild(createStatusIcon(doc, kind, state))
    const textEl = doc.createElement('span')
    textEl.className = 'sc-ip-badge-text'
    textEl.textContent = labelText
    badge.appendChild(textEl)
    parent.appendChild(badge)
  }

  function appendMain(
    doc: Document,
    parent: HTMLElement,
    title: string | null,
    label: string
  ): void {
    const main = doc.createElement('span')
    main.className = 'sc-ip-main'

    const titleEl = doc.createElement('span')
    titleEl.className = 'sc-ip-title'
    titleEl.textContent = title ?? label
    main.appendChild(titleEl)

    if (title && title !== label) {
      const numEl = doc.createElement('span')
      numEl.className = 'sc-ip-num'
      numEl.textContent = label
      main.appendChild(numEl)
    }

    parent.appendChild(main)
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
    appendMain(doc, item, issue.title, issue.label)

    // Right column: omit entirely when commentCount is null or 0.
    if (issue.commentCount !== null && issue.commentCount > 0) {
      const meta = doc.createElement('span')
      meta.className = 'sc-ip-meta'

      const commentEl = doc.createElement('span')
      commentEl.className = 'sc-ip-comments'
      commentEl.textContent = String(issue.commentCount)
      meta.appendChild(commentEl)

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
    appendMain(doc, item, pr.title, pr.label)

    // Right column: omit entirely when ciStatus is null.
    if (pr.ciStatus) {
      const meta = doc.createElement('span')
      meta.className = 'sc-ip-meta'

      const ciEl = doc.createElement('span')
      ciEl.className = `sc-ip-ci sc-ip-ci-${pr.ciStatus.toLowerCase()}`
      ciEl.setAttribute('data-ci', pr.ciStatus)
      ciEl.textContent = `CI:${pr.ciStatus}`
      meta.appendChild(ciEl)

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

          const openIssues = data.issues.filter(isOpenIssue)
          const closedIssues = data.issues.filter((issue) => !isOpenIssue(issue))
          const expanded = issuesExpandedByScope.get(scopeKey) ?? false

          for (const issue of openIssues) {
            issuesGroup.appendChild(renderIssueRow(doc, issue, helpers))
          }
          if (expanded) {
            for (const issue of closedIssues) {
              issuesGroup.appendChild(renderIssueRow(doc, issue, helpers))
            }
          }

          if (closedIssues.length > 0) {
            const toggleBtn = doc.createElement('button')
            toggleBtn.className = 'sc-ip-toggle'
            toggleBtn.setAttribute('type', 'button')
            toggleBtn.setAttribute('data-action', 'toggle-issues')
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
            toggleBtn.textContent = expanded
              ? 'Hide closed issues'
              : `Show ${closedIssues.length} closed ${closedIssues.length === 1 ? 'issue' : 'issues'}`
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

          for (const pr of openPrs) {
            prsGroup.appendChild(renderPrRow(doc, pr, helpers))
          }
          if (expanded) {
            for (const pr of closedPrs) {
              prsGroup.appendChild(renderPrRow(doc, pr, helpers))
            }
          }

          if (closedPrs.length > 0) {
            const toggleBtn = doc.createElement('button')
            toggleBtn.className = 'sc-ip-toggle'
            toggleBtn.setAttribute('type', 'button')
            toggleBtn.setAttribute('data-action', 'toggle-prs')
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
            toggleBtn.textContent = expanded
              ? 'Hide closed PRs'
              : `Show ${closedPrs.length} closed ${closedPrs.length === 1 ? 'PR' : 'PRs'}`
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
