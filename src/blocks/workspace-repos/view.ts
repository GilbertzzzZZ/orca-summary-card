/**
 * Native-DOM view for Block 2 (Workspace Repos).
 * Renders workspace/chat identity rows and each repository in a flat 2-row
 * layout strictly via `document.createElement`, `document.createElementNS`,
 * and `textContent` (no raw HTML injection, zero emoji).
 * Imports ONLY browser-safe modules (zero Node built-ins).
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import { createUiIcon } from '../../panel/components/icons.ts'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  updateExpandedLruMap
} from './expanded-state.ts'
import type { RepoEntryStatus, WorkspaceReposBlockData } from './types.ts'

export interface WorkspaceReposViewOptions {
  readonly documentRef?: Document
  readonly onToggleAdditional?: (
    workspaceId: string,
    expanded: boolean
  ) => Promise<void> | void
}

const COPIED_FEEDBACK_MS = 1_500
const DEFAULT_REMOTE_NOTE = 'Local repository inspection unavailable for remote workspace'

function isSafeExternalUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://')
}

function clearOwnRoot(container: HTMLElement): void {
  const staleNodes: HTMLElement[] = []
  for (let i = 0; i < container.children.length; i += 1) {
    const child = container.children[i] as HTMLElement | undefined
    if (child && child.getAttribute('data-workspace-repos-root') === 'true') {
      staleNodes.push(child)
    }
  }
  for (const node of staleNodes) {
    if (typeof container.removeChild === 'function') {
      container.removeChild(node)
    }
  }
}

function attachCopyFeedback(
  btn: HTMLElement,
  valueToCopy: string,
  defaultTooltip: string,
  helpers: BlockViewHelpers
): void {
  let copySeq = 0
  let resetTimer: ReturnType<typeof setTimeout> | null = null

  btn.addEventListener('click', () => {
    if (typeof helpers.copyText !== 'function' || !valueToCopy) {
      return
    }
    const seq = ++copySeq
    void Promise.resolve(helpers.copyText(valueToCopy)).then(
      (ok) => {
        if (!ok || seq !== copySeq) {
          return
        }
        btn.setAttribute('data-copied', 'true')
        btn.setAttribute('title', 'Copied')
        if (resetTimer !== null) {
          clearTimeout(resetTimer)
        }
        resetTimer = setTimeout(() => {
          resetTimer = null
          if (seq !== copySeq) {
            return
          }
          if (typeof btn.removeAttribute === 'function') {
            btn.removeAttribute('data-copied')
          } else {
            btn.setAttribute('data-copied', 'false')
          }
          btn.setAttribute('title', defaultTooltip)
        }, COPIED_FEEDBACK_MS)
        const timerHandle = resetTimer as unknown as { unref?: () => void }
        if (typeof timerHandle.unref === 'function') {
          timerHandle.unref()
        }
      },
      () => {
        // Clipboard access may fail quietly in restricted environments.
      }
    )
  })
}

function renderIdentityRows(
  doc: Document,
  data: WorkspaceReposBlockData,
  helpers: BlockViewHelpers
): HTMLElement | null {
  const workspaceName = data.workspaceName?.trim() ? data.workspaceName : null
  const chatValue =
    (data.chatTitle?.trim() ? data.chatTitle : null) ??
    (data.sessionId?.trim() ? data.sessionId : null)

  if (!workspaceName && !chatValue) {
    return null
  }

  const identity = doc.createElement('div')
  identity.className = 'sc-wr-identity'
  identity.setAttribute('data-section', 'identity')

  if (workspaceName) {
    const wsRow = doc.createElement('div')
    wsRow.className = 'sc-wr-id-row'
    wsRow.setAttribute('data-identity', 'workspace')

    const wsKey = doc.createElement('span')
    wsKey.className = 'sc-wr-id-key'
    wsKey.textContent = 'Workspace'

    const wsVal = doc.createElement('span')
    wsVal.className = 'sc-wr-id-val'
    wsVal.textContent = workspaceName
    wsVal.setAttribute('title', workspaceName)

    wsRow.appendChild(wsKey)
    wsRow.appendChild(wsVal)
    identity.appendChild(wsRow)
  }

  if (chatValue) {
    const chatRow = doc.createElement('div')
    chatRow.className = 'sc-wr-id-row'
    chatRow.setAttribute('data-identity', 'chat')

    const chatKey = doc.createElement('span')
    chatKey.className = 'sc-wr-id-key'
    chatKey.textContent = 'Chat'

    const chatTooltip = data.agent
      ? `${chatValue} (${data.agent}) — click to copy`
      : `${chatValue} — click to copy`
    const chatBtn = doc.createElement('button')
    chatBtn.className = 'sc-wr-chat-btn'
    chatBtn.setAttribute('type', 'button')
    chatBtn.setAttribute('data-action', 'copy-chat')
    chatBtn.setAttribute('title', chatTooltip)
    chatBtn.textContent = chatValue
    attachCopyFeedback(chatBtn, chatValue, chatTooltip, helpers)

    chatRow.appendChild(chatKey)
    chatRow.appendChild(chatBtn)
    identity.appendChild(chatRow)
  }

  return identity
}

function prPillMeta(state?: string | null): {
  readonly className: string
  readonly icon: 'pr-open' | 'pr-merged' | 'pr-closed'
} {
  const normalized = state ? state.trim().toUpperCase() : ''
  if (normalized === 'MERGED') {
    return { className: 'sc-wr-pr-merged', icon: 'pr-merged' }
  }
  if (normalized === 'CLOSED') {
    return { className: 'sc-wr-pr-closed', icon: 'pr-closed' }
  }
  if (normalized === 'DRAFT') {
    return { className: 'sc-wr-pr-draft', icon: 'pr-open' }
  }
  return { className: 'sc-wr-pr-open', icon: 'pr-open' }
}

function buildWorkingTreeTokens(
  wt: RepoEntryStatus['workingTree']
): {
  readonly tokens: readonly { readonly text: string; readonly cls: string }[]
  readonly tooltip: string
} {
  if (!wt) {
    return { tokens: [], tooltip: '' }
  }
  const tokens: { readonly text: string; readonly cls: string }[] = []
  const tipParts: string[] = []
  if (wt.staged > 0) {
    tokens.push({ text: `${wt.staged}S`, cls: 'sc-wr-wt-staged' })
    tipParts.push(`Staged: ${wt.staged}`)
  }
  if (wt.modified > 0) {
    tokens.push({ text: `${wt.modified}M`, cls: 'sc-wr-wt-mod' })
    tipParts.push(`Modified: ${wt.modified}`)
  }
  if (wt.added > 0) {
    tokens.push({ text: `${wt.added}A`, cls: 'sc-wr-wt-add' })
    tipParts.push(`Added: ${wt.added}`)
  }
  if (wt.deleted > 0) {
    tokens.push({ text: `${wt.deleted}D`, cls: 'sc-wr-wt-del' })
    tipParts.push(`Deleted: ${wt.deleted}`)
  }
  if (wt.renamed > 0) {
    tokens.push({ text: `${wt.renamed}R`, cls: 'sc-wr-wt-ren' })
    tipParts.push(`Renamed: ${wt.renamed}`)
  }
  if (wt.copied > 0) {
    tokens.push({ text: `${wt.copied}C`, cls: 'sc-wr-wt-ren' })
    tipParts.push(`Copied: ${wt.copied}`)
  }
  if (wt.typeChanged > 0) {
    tokens.push({ text: `${wt.typeChanged}T`, cls: 'sc-wr-wt-mod' })
    tipParts.push(`Type-changed: ${wt.typeChanged}`)
  }
  if (wt.unmerged > 0) {
    tokens.push({ text: `${wt.unmerged}U`, cls: 'sc-wr-wt-del' })
    tipParts.push(`Unmerged: ${wt.unmerged}`)
  }
  if (wt.untracked > 0) {
    tokens.push({ text: `${wt.untracked}?`, cls: 'sc-wr-wt-unt' })
    tipParts.push(`Untracked: ${wt.untracked}`)
  }
  if (wt.stash > 0) {
    tokens.push({ text: `${wt.stash}*`, cls: 'sc-wr-wt-stash' })
    tipParts.push(`Stashed: ${wt.stash}`)
  }
  return { tokens, tooltip: tipParts.join(' · ') }
}

function renderRepoEntry(
  doc: Document,
  repo: RepoEntryStatus,
  helpers: BlockViewHelpers
): HTMLElement {
  const item = doc.createElement('div')
  item.className = repo.isPrimary ? 'sc-wr-repo sc-wr-repo-primary' : 'sc-wr-repo'
  item.setAttribute('data-repo-id', repo.repoId)
  item.setAttribute('data-primary', repo.isPrimary ? 'true' : 'false')
  item.setAttribute('data-collected', repo.collected ? 'true' : 'false')

  if (!repo.collected) {
    const topRow = doc.createElement('div')
    topRow.className = 'sc-wr-row sc-wr-row-top'

    const nameEl = doc.createElement('span')
    nameEl.className = 'sc-wr-name'
    nameEl.textContent = repo.name
    topRow.appendChild(nameEl)

    const statusEl = doc.createElement('span')
    statusEl.className = 'sc-wr-branch sc-muted'
    statusEl.textContent = 'Pending...'
    topRow.appendChild(statusEl)

    item.appendChild(topRow)
    return item
  }

  const hasLocalGit = repo.hasLocalGit !== false
  const hasSyncValues = repo.ahead !== null && repo.behind !== null
  const hasAhead = hasSyncValues && repo.ahead! > 0
  const hasBehind = hasSyncValues && repo.behind! > 0
  const hasSyncFallback = hasLocalGit && !hasSyncValues
  const hasSyncSegment = hasAhead || hasBehind || hasSyncFallback

  const wtInfo = buildWorkingTreeTokens(repo.workingTree)
  const hasWorkingTree = wtInfo.tokens.length > 0

  const hasDiffValues = repo.additions !== null && repo.deletions !== null
  const hasDiffError = !hasDiffValues && hasSyncValues && Boolean(repo.errorMessage)
  const hasDiffSegment = hasDiffValues || hasDiffError

  const isClean =
    !repo.branchPr &&
    !hasSyncSegment &&
    !hasWorkingTree &&
    hasDiffValues &&
    repo.additions === 0 &&
    repo.deletions === 0
  if (isClean) {
    item.className += ' sc-wr-repo-clean'
    item.setAttribute('data-clean', 'true')
  }

  // Row 1 (fixed 1:2 grid): left = clickable repo name, right = clickable branch label
  const topRow = doc.createElement('div')
  topRow.className = 'sc-wr-row sc-wr-row-top'

  if (hasLocalGit) {
    const nameBtn = doc.createElement('button')
    nameBtn.className = 'sc-wr-name sc-wr-name-btn'
    nameBtn.setAttribute('type', 'button')
    nameBtn.setAttribute('data-action', 'open-source-control')
    nameBtn.setAttribute('title', `${repo.name} — open Source Control`)
    nameBtn.textContent = repo.name
    nameBtn.addEventListener('click', () => {
      void helpers.runHostCommand?.('sidebar.sourceControl.toggle')
    })
    topRow.appendChild(nameBtn)
  } else {
    const nameEl = doc.createElement('span')
    nameEl.className = 'sc-wr-name'
    nameEl.setAttribute('title', repo.name)
    nameEl.textContent = repo.name
    topRow.appendChild(nameEl)
  }

  const branchValue = repo.branchFull || repo.branchLabel
  const branchTooltip = branchValue
    ? `${branchValue} — click to copy`
    : 'Click to copy branch'
  const branchBtn = doc.createElement('button')
  branchBtn.className = repo.isDetached
    ? 'sc-wr-branch sc-wr-branch-btn sc-wr-detached'
    : 'sc-wr-branch sc-wr-branch-btn'
  branchBtn.setAttribute('type', 'button')
  branchBtn.setAttribute('data-action', 'copy-branch')
  branchBtn.setAttribute('title', branchTooltip)
  branchBtn.textContent = repo.branchLabel
  attachCopyFeedback(branchBtn, branchValue, branchTooltip, helpers)
  topRow.appendChild(branchBtn)

  item.appendChild(topRow)

  const hasBottomRow = Boolean(repo.branchPr) || hasSyncSegment || hasWorkingTree || hasDiffSegment
  if (!hasBottomRow) {
    return item
  }

  // Row 2: left = optimized PR pill, right = non-zero sync + statusline working-tree counters + persistent clickable +N -M
  const bottomRow = doc.createElement('div')
  bottomRow.className = 'sc-wr-row sc-wr-row-bottom'

  if (repo.branchPr) {
    const pr = repo.branchPr
    const pill = prPillMeta(pr.state)
    const prBtn = doc.createElement('button')
    prBtn.className = `sc-wr-pr-btn ${pill.className}`
    prBtn.setAttribute('type', 'button')
    prBtn.setAttribute('data-action', 'open-branch-pr')
    prBtn.setAttribute('data-pr-number', String(pr.number))
    prBtn.appendChild(
      createUiIcon(doc, pill.icon, 11, 'sc-wr-pr-icon') as unknown as HTMLElement
    )
    const prText = doc.createElement('span')
    prText.className = 'sc-wr-pr-label'
    prText.textContent = `PR #${pr.number}`
    prBtn.appendChild(prText)

    let ciLabel: string | null = null
    if (pr.ciStatus) {
      const ciIconName =
        pr.ciStatus === 'OK'
          ? 'check-circle'
          : pr.ciStatus === 'FAIL'
            ? 'x-circle'
            : 'clock'
      ciLabel =
        pr.ciStatus === 'OK'
          ? 'All checks passed'
          : pr.ciStatus === 'FAIL'
            ? 'Some checks failed'
            : 'Checks running'
      const ciSpan = doc.createElement('span')
      ciSpan.className = `sc-wr-pr-ci sc-ip-ci-${pr.ciStatus.toLowerCase()}`
      ciSpan.setAttribute('data-ci', pr.ciStatus)
      ciSpan.appendChild(
        createUiIcon(doc, ciIconName, 11, 'sc-wr-pr-ci-icon') as unknown as HTMLElement
      )
      prBtn.appendChild(ciSpan)
    }

    const basePrTip = pr.state ? `PR #${pr.number} (${pr.state})` : `Open PR #${pr.number}`
    prBtn.setAttribute('title', ciLabel ? `${basePrTip} · ${ciLabel}` : basePrTip)
    prBtn.addEventListener('click', () => {
      // Call openExternal synchronously inside the user-gesture click stack.
      if (isSafeExternalUrl(pr.url)) {
        void helpers.openExternal(pr.url)
      }
    })
    bottomRow.appendChild(prBtn)
  }

  if (hasSyncSegment || hasWorkingTree || hasDiffSegment) {
    // Whole right-side git status & diff block is ONE unified interactive button matching .sc-inline-toggle hover.
    const metricsBtn = doc.createElement('button')
    metricsBtn.className = 'sc-inline-toggle sc-wr-metrics sc-wr-metrics-btn'
    metricsBtn.setAttribute('type', 'button')
    metricsBtn.setAttribute('data-action', 'open-source-control')

    const tipParts: string[] = []
    if (hasSyncValues && (hasAhead || hasBehind) && repo.baseRef) {
      tipParts.push(`vs ${repo.baseRef}`)
    }
    if (hasWorkingTree && wtInfo.tooltip) {
      tipParts.push(wtInfo.tooltip)
    }
    if (hasDiffValues) {
      const fileCount = repo.changedFiles ?? 0
      const baseline = repo.diffBaselineLabel ?? 'uncommitted'
      tipParts.push(`${fileCount} files changed (${baseline})`)
    }
    tipParts.push('open Source Control')
    metricsBtn.setAttribute('title', tipParts.join(' · '))
    metricsBtn.addEventListener('click', () => {
      void helpers.runHostCommand?.('sidebar.sourceControl.toggle')
    })

    if (hasSyncSegment) {
      const syncEl = doc.createElement('span')
      if (hasSyncValues) {
        syncEl.className = 'sc-wr-sync'
        if (hasAhead) {
          const aheadEl = doc.createElement('span')
          aheadEl.className = 'sc-wr-ahead'
          aheadEl.appendChild(
            createUiIcon(doc, 'arrow-up', 11, 'sc-wr-sync-icon') as unknown as HTMLElement
          )
          const aheadCount = doc.createElement('span')
          aheadCount.className = 'sc-wr-sync-num'
          aheadCount.textContent = String(repo.ahead)
          aheadEl.appendChild(aheadCount)
          syncEl.appendChild(aheadEl)
        }
        if (hasBehind) {
          const behindEl = doc.createElement('span')
          behindEl.className = 'sc-wr-behind'
          behindEl.appendChild(
            createUiIcon(doc, 'arrow-down', 11, 'sc-wr-sync-icon') as unknown as HTMLElement
          )
          const behindCount = doc.createElement('span')
          behindCount.className = 'sc-wr-sync-num'
          behindCount.textContent = String(repo.behind)
          behindEl.appendChild(behindCount)
          syncEl.appendChild(behindEl)
        }
        syncEl.setAttribute(
          'title',
          repo.baseRef ? `vs ${repo.baseRef}` : repo.errorMessage ?? 'base unknown'
        )
      } else {
        syncEl.className = repo.errorMessage ? 'sc-wr-sync sc-wr-error' : 'sc-wr-sync sc-muted'
        const fallbackLabel = repo.errorMessage ?? 'base unknown'
        syncEl.textContent = fallbackLabel
        syncEl.setAttribute('title', fallbackLabel)
      }
      metricsBtn.appendChild(syncEl)
    }

    if (hasWorkingTree) {
      const wtEl = doc.createElement('span')
      wtEl.className = 'sc-wr-wt'
      wtEl.setAttribute('title', wtInfo.tooltip)
      for (const tok of wtInfo.tokens) {
        const span = doc.createElement('span')
        span.className = `sc-wr-wt-tok ${tok.cls}`
        span.textContent = tok.text
        wtEl.appendChild(span)
      }
      metricsBtn.appendChild(wtEl)
    }

    if (hasDiffSegment) {
      const diffEl = doc.createElement('span')
      if (hasDiffValues) {
        diffEl.className = 'sc-wr-diff'

        const addEl = doc.createElement('span')
        addEl.className = 'sc-wr-add'
        addEl.textContent = `+${repo.additions}`

        const sepEl = doc.createElement('span')
        sepEl.className = 'sc-wr-diff-sep'
        sepEl.setAttribute('aria-hidden', 'true')
        sepEl.textContent = ' '

        const delEl = doc.createElement('span')
        delEl.className = 'sc-wr-del'
        delEl.textContent = `-${repo.deletions}`

        diffEl.appendChild(addEl)
        diffEl.appendChild(sepEl)
        diffEl.appendChild(delEl)

        const fileCount = repo.changedFiles ?? 0
        const baseline = repo.diffBaselineLabel ?? 'uncommitted'
        diffEl.setAttribute('title', `${fileCount} files changed (${baseline})`)
      } else if (hasDiffError && repo.errorMessage) {
        diffEl.className = 'sc-wr-diff sc-wr-error'
        diffEl.textContent = repo.errorMessage
        diffEl.setAttribute('title', repo.errorMessage)
      }
      metricsBtn.appendChild(diffEl)
    }

    bottomRow.appendChild(metricsBtn)
  }

  item.appendChild(bottomRow)
  return item
}

export function createWorkspaceReposView(
  options: WorkspaceReposViewOptions = {}
): BlockView<WorkspaceReposBlockData> {
  const localExpandedOverrides = new Map<string, boolean>()
  const latestToggleSeqByWorkspace = new Map<string, number>()
  const toggleChainByWorkspace = new Map<string, Promise<void>>()

  return {
    id: 'workspace-repos',
    title: 'Workspace Repos',

    render(
      container: HTMLElement,
      snapshot: BlockSnapshot<WorkspaceReposBlockData>,
      helpers: BlockViewHelpers
    ): void {
      const doc = options.documentRef ?? globalThis.document
      clearOwnRoot(container)

      const data = snapshot.data
      if (!data) {
        return
      }

      const root = doc.createElement('div')
      root.className = 'sc-wr-root'
      root.setAttribute('data-workspace-repos-root', 'true')
      root.setAttribute('data-repo-count', String(data.totalCount))

      const identityEl = renderIdentityRows(doc, data, helpers)
      if (identityEl) {
        root.appendChild(identityEl)
      }

      const drawBody = (bodyContainer: HTMLElement, expanded: boolean): void => {
        while (bodyContainer.firstChild) {
          bodyContainer.removeChild(bodyContainer.firstChild)
        }

        if (data.isRemote) {
          const remoteEl = doc.createElement('div')
          remoteEl.className = 'sc-wr-remote-note'
          remoteEl.setAttribute('data-remote-note', 'true')
          remoteEl.textContent = data.remoteNote ?? DEFAULT_REMOTE_NOTE
          bodyContainer.appendChild(remoteEl)
          return
        }

        if (data.primary) {
          bodyContainer.appendChild(renderRepoEntry(doc, data.primary, helpers))
        }

        if (data.additional.length > 0) {
          if (expanded) {
            const additionalWrap = doc.createElement('div')
            additionalWrap.className = 'sc-wr-additional-list'
            additionalWrap.setAttribute('data-section', 'additional-repos')
            for (const repo of data.additional) {
              additionalWrap.appendChild(renderRepoEntry(doc, repo, helpers))
            }
            bodyContainer.appendChild(additionalWrap)
          }

          const toggleBtn = doc.createElement('button')
          toggleBtn.className = 'sc-inline-toggle sc-wr-toggle'
          toggleBtn.setAttribute('type', 'button')
          toggleBtn.setAttribute('data-action', 'toggle-additional')
          toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
          const labelEl = doc.createElement('span')
          labelEl.className = 'sc-wr-toggle-label'
          const count = data.additional.length
          labelEl.textContent = expanded
            ? 'Hide additional repos'
            : `Show ${count} additional ${count === 1 ? 'repo' : 'repos'}`
          toggleBtn.appendChild(labelEl)
          toggleBtn.addEventListener('click', () => {
            const wsId = data.workspaceId
            const nextExpanded = !expanded
            const seq = (latestToggleSeqByWorkspace.get(wsId) ?? 0) + 1
            latestToggleSeqByWorkspace.set(wsId, seq)
            localExpandedOverrides.set(wsId, nextExpanded)
            drawBody(bodyContainer, nextExpanded)

            const prevChain = toggleChainByWorkspace.get(wsId) ?? Promise.resolve()
            const nextChain = prevChain
              .catch(() => {})
              .then(async () => {
                // Skip superseded toggles so rapid clicks never write out of order.
                if (latestToggleSeqByWorkspace.get(wsId) !== seq) {
                  return
                }

                let syncedToWorker = true
                if (options.onToggleAdditional) {
                  try {
                    await options.onToggleAdditional(wsId, nextExpanded)
                  } catch {
                    syncedToWorker = false
                  }
                }

                if (!syncedToWorker) {
                  // Roll back local optimistic override when worker IPC fails so UI does
                  // not remain stuck on uncollected `Pending...` stubs.
                  if (latestToggleSeqByWorkspace.get(wsId) === seq) {
                    localExpandedOverrides.delete(wsId)
                    drawBody(bodyContainer, data.additionalExpanded)
                  }
                  return
                }

                if (latestToggleSeqByWorkspace.get(wsId) !== seq) {
                  return
                }

                try {
                  const existing = await helpers.getStorage<Record<string, boolean>>(
                    ADDITIONAL_EXPANDED_STORAGE_KEY
                  )
                  if (latestToggleSeqByWorkspace.get(wsId) !== seq) {
                    return
                  }
                  const nextMap = updateExpandedLruMap(
                    existing,
                    wsId,
                    nextExpanded,
                    MAX_EXPANDED_LRU_ENTRIES
                  )
                  await helpers.setStorage(ADDITIONAL_EXPANDED_STORAGE_KEY, nextMap)
                } catch {
                  // Storage persistence is best-effort.
                }

                if (nextExpanded && latestToggleSeqByWorkspace.get(wsId) === seq) {
                  try {
                    await helpers.requestRefresh('workspace-repos')
                  } catch {
                    // Refresh failure is isolated by the shell.
                  }
                }
              })
            toggleChainByWorkspace.set(wsId, nextChain)
          })
          bodyContainer.appendChild(toggleBtn)
        }
      }

      const body = doc.createElement('div')
      body.className = 'sc-wr-body'
      const initialExpanded = localExpandedOverrides.has(data.workspaceId)
        ? localExpandedOverrides.get(data.workspaceId)!
        : data.additionalExpanded

      // Once worker snapshot agrees with an optimistic override, drop the override.
      if (localExpandedOverrides.get(data.workspaceId) === data.additionalExpanded) {
        localExpandedOverrides.delete(data.workspaceId)
      }

      drawBody(body, initialExpanded)
      root.appendChild(body)
      container.appendChild(root)
    }
  }
}
