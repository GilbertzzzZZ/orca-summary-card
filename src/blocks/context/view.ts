/**
 * Native-DOM view for Block 1 (Context). Renders a compact 3-row layout
 * strictly via `document.createElement` and `textContent` (no `innerHTML`).
 */

import type { BlockSnapshot, BlockView } from '../../core/block-contract.ts'
import type { ContextBlockData } from './types.ts'

function tryCopyText(text: string): void {
  try {
    const nav = (
      globalThis as {
        navigator?: {
          clipboard?: { writeText?: (value: string) => unknown }
        }
      }
    ).navigator
    const clipboard = nav?.clipboard
    const writeText = clipboard?.writeText
    if (clipboard && typeof writeText === 'function') {
      const result = writeText.call(clipboard, text)
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {
          // Best-effort copy only.
        })
      }
    }
  } catch {
    // Clipboard API may be unavailable or denied; never throw from view handlers.
  }
}

interface RowOptions {
  readonly muted?: boolean
  readonly tooltip?: string
  readonly copyValue?: string
}

function appendContextRow(
  doc: Document,
  parent: HTMLElement,
  key: string,
  value: string,
  options: RowOptions = {}
): void {
  const row = doc.createElement('div')
  row.className = 'sc-ctx-row'

  const keyEl = doc.createElement('span')
  keyEl.className = 'sc-ctx-key'
  keyEl.textContent = key

  const valEl = doc.createElement('span')
  valEl.className = options.muted ? 'sc-ctx-val sc-ctx-muted' : 'sc-ctx-val'
  valEl.textContent = value
  if (options.tooltip) {
    valEl.setAttribute('title', options.tooltip)
  }
  if (options.copyValue) {
    const copyText = options.copyValue
    valEl.setAttribute('role', 'button')
    valEl.setAttribute('tabindex', '0')
    valEl.addEventListener('click', () => {
      tryCopyText(copyText)
    })
  }

  row.appendChild(keyEl)
  row.appendChild(valEl)
  parent.appendChild(row)
}

export function createContextView(documentRef?: Document): BlockView<ContextBlockData> {
  return {
    id: 'context',
    title: 'Context',

    render(container: HTMLElement, snapshot: BlockSnapshot<ContextBlockData>): void {
      const doc = documentRef ?? globalThis.document
      const staleNodes: HTMLElement[] = []
      for (let i = 0; i < container.children.length; i += 1) {
        const child = container.children[i] as HTMLElement | undefined
        if (child && child.getAttribute('data-context-root') === 'true') {
          staleNodes.push(child)
        }
      }
      for (const node of staleNodes) {
        if (typeof container.removeChild === 'function') {
          container.removeChild(node)
        }
      }

      const rows = doc.createElement('div')
      rows.className = 'sc-ctx-rows'
      rows.setAttribute('data-context-root', 'true')

      const data = snapshot.data
      if (!data) {
        appendContextRow(doc, rows, 'Scope', 'No active workspace', { muted: true })
        container.appendChild(rows)
        return
      }

      appendContextRow(doc, rows, 'Host', data.hostLabel, {
        tooltip: data.hostLabel
      })

      const workspaceDisplay = data.workspaceName ?? 'No active workspace'
      const workspaceTooltip =
        data.workspaceName && data.branch
          ? `${data.workspaceName} (${data.branch})`
          : workspaceDisplay
      appendContextRow(doc, rows, 'Workspace', workspaceDisplay, {
        muted: data.workspaceName === null,
        tooltip: workspaceTooltip
      })

      if (data.mode === 'thread') {
        const displayTitle = data.chatTitle || data.sessionId || 'Active chat'
        const tooltip = data.agent ? `${displayTitle} (${data.agent})` : displayTitle
        appendContextRow(doc, rows, 'Chat', displayTitle, {
          tooltip,
          copyValue: data.chatTitle || data.sessionId || undefined
        })
      } else if (data.mode === 'workspace-remote') {
        appendContextRow(doc, rows, 'Scope', 'Workspace view (remote)', {
          muted: true,
          tooltip: 'Remote workspace: showing workspace-level view'
        })
      } else if (data.mode === 'no-active-chat') {
        const label = data.tabKind === 'editor' ? 'Editor active' : 'No active chat'
        const tooltipParts: string[] = []
        if (data.tabKind) {
          tooltipParts.push(`Active tab: ${data.tabKind}`)
        }
        if (data.degradedNote) {
          tooltipParts.push(data.degradedNote)
        }
        appendContextRow(doc, rows, 'Chat', label, {
          muted: true,
          tooltip: tooltipParts.length > 0 ? tooltipParts.join(' — ') : label
        })
      } else if (data.mode === 'workspace-local') {
        const tooltip = data.degradedNote
          ? `Workspace view (${data.degradedNote})`
          : 'Workspace view'
        appendContextRow(doc, rows, 'Scope', 'Workspace view', {
          muted: true,
          tooltip
        })
      }

      container.appendChild(rows)
    }
  }
}
