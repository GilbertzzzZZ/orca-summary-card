/**
 * Native-DOM view for Block 2 (Workspace Repos).
 * Renders each repository in a compact 2-row layout strictly via
 * `document.createElement` and `textContent` (zero `innerHTML`).
 */

import type { BlockSnapshot, BlockView, BlockViewHelpers } from '../../core/block-contract.ts'
import {
  ADDITIONAL_EXPANDED_STORAGE_KEY,
  MAX_EXPANDED_LRU_ENTRIES,
  updateExpandedLruMap
} from './collector.ts'
import type { RepoEntryStatus, WorkspaceReposBlockData } from './types.ts'

export interface WorkspaceReposViewOptions {
  readonly documentRef?: Document
  readonly onToggleAdditional?: (
    workspaceId: string,
    expanded: boolean
  ) => Promise<void> | void
}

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

  // Row 1: left = repo name, right = branch label (tooltip = full branch or SHA)
  const topRow = doc.createElement('div')
  topRow.className = 'sc-wr-row sc-wr-row-top'

  const nameEl = doc.createElement('span')
  nameEl.className = 'sc-wr-name'
  nameEl.textContent = repo.name
  nameEl.setAttribute('title', repo.name)
  topRow.appendChild(nameEl)

  const branchEl = doc.createElement('span')
  branchEl.className = repo.isDetached ? 'sc-wr-branch sc-wr-detached' : 'sc-wr-branch'
  branchEl.textContent = repo.branchLabel
  if (repo.branchFull) {
    branchEl.setAttribute('title', repo.branchFull)
  }
  topRow.appendChild(branchEl)
  item.appendChild(topRow)

  // Row 2: left = ahead/behind or degraded label, middle = optional [PR #N], right = +add -del
  const bottomRow = doc.createElement('div')
  bottomRow.className = 'sc-wr-row sc-wr-row-bottom'

  const syncEl = doc.createElement('span')
  if (repo.ahead !== null && repo.behind !== null) {
    syncEl.className = 'sc-wr-sync'
    syncEl.textContent = `↑${repo.ahead} ↓${repo.behind}`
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
  bottomRow.appendChild(syncEl)

  if (repo.branchPr) {
    const pr = repo.branchPr
    const prBtn = doc.createElement('button')
    prBtn.className = 'sc-wr-pr-btn'
    prBtn.setAttribute('type', 'button')
    prBtn.setAttribute('data-action', 'open-branch-pr')
    prBtn.setAttribute('data-pr-number', String(pr.number))
    prBtn.textContent = `[PR #${pr.number}]`
    prBtn.setAttribute('title', pr.state ? `PR #${pr.number} (${pr.state})` : `Open PR #${pr.number}`)
    prBtn.addEventListener('click', () => {
      // Call openExternal synchronously inside the user-gesture click stack.
      if (isSafeExternalUrl(pr.url)) {
        void helpers.openExternal(pr.url)
      }
    })
    bottomRow.appendChild(prBtn)
  }

  if (repo.additions !== null && repo.deletions !== null) {
    const diffEl = doc.createElement('span')
    diffEl.className = 'sc-wr-diff'
    diffEl.textContent = `+${repo.additions} -${repo.deletions}`
    const fileCount = repo.changedFiles ?? 0
    const baseline = repo.diffBaselineLabel ?? 'uncommitted'
    diffEl.setAttribute('title', `${fileCount} files changed (${baseline})`)
    bottomRow.appendChild(diffEl)
  }

  item.appendChild(bottomRow)
  return item
}

export function createWorkspaceReposView(
  options: WorkspaceReposViewOptions = {}
): BlockView<WorkspaceReposBlockData> {
  const localExpandedOverrides = new Map<string, boolean>()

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

      const header = doc.createElement('div')
      header.className = 'sc-wr-header'
      header.textContent = `WORKSPACE REPOS (${data.totalCount})`
      root.appendChild(header)

      const drawBody = (
        bodyContainer: HTMLElement,
        expanded: boolean
      ): void => {
        while (bodyContainer.firstChild) {
          bodyContainer.removeChild(bodyContainer.firstChild)
        }

        bodyContainer.appendChild(renderRepoEntry(doc, data.primary, helpers))

        if (data.additional.length > 0) {
          const toggleBtn = doc.createElement('button')
          toggleBtn.className = 'sc-wr-toggle'
          toggleBtn.setAttribute('type', 'button')
          toggleBtn.setAttribute('data-action', 'toggle-additional')
          toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
          toggleBtn.textContent = `${expanded ? 'v' : '>'} Additional Repos (${data.additional.length})`
          toggleBtn.addEventListener('click', () => {
            const nextExpanded = !expanded
            localExpandedOverrides.set(data.workspaceId, nextExpanded)
            drawBody(bodyContainer, nextExpanded)

            void (async () => {
              try {
                const existing = await helpers.getStorage<Record<string, boolean>>(
                  ADDITIONAL_EXPANDED_STORAGE_KEY
                )
                const nextMap = updateExpandedLruMap(
                  existing,
                  data.workspaceId,
                  nextExpanded,
                  MAX_EXPANDED_LRU_ENTRIES
                )
                await helpers.setStorage(ADDITIONAL_EXPANDED_STORAGE_KEY, nextMap)
              } catch {
                // Storage persistence is best-effort.
              }

              try {
                await options.onToggleAdditional?.(data.workspaceId, nextExpanded)
              } catch {
                // Callback error must not break view interaction.
              }

              if (nextExpanded) {
                try {
                  await helpers.requestRefresh('workspace-repos')
                } catch {
                  // Refresh failure is isolated by the shell.
                }
              }
            })()
          })
          bodyContainer.appendChild(toggleBtn)

          if (expanded) {
            const additionalWrap = doc.createElement('div')
            additionalWrap.className = 'sc-wr-additional-list'
            additionalWrap.setAttribute('data-section', 'additional-repos')
            for (const repo of data.additional) {
              additionalWrap.appendChild(renderRepoEntry(doc, repo, helpers))
            }
            bodyContainer.appendChild(additionalWrap)
          }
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
