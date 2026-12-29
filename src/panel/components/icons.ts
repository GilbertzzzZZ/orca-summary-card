/**
 * Lightweight Lucide-style 16x16 stroke SVG icons and 14-provider vector marks.
 * Strictly browser-safe (zero Node built-ins, zero innerHTML, zero emoji).
 */

const SVG_NS = 'http://www.w3.org/2000/svg'

export type UiIconName =
  | 'issue-open'
  | 'issue-closed'
  | 'issue-unknown'
  | 'pr-open'
  | 'pr-merged'
  | 'pr-closed'
  | 'pr-unknown'
  | 'comment'
  | 'refresh'
  | 'chevron-down'
  | 'chevron-right'
  | 'check'
  | 'play'
  | 'circle'
  | 'minus'
  | 'alert'
  | 'copy'
  | 'external-link'
  | 'git-branch'
  | 'git-fork'
  | 'folder'
  | 'list-todo'
  | 'activity'
  | 'terminal'
  | 'plus-square'
  | 'bot'
  | 'trending-up'
  | 'check-circle'
  | 'x-circle'
  | 'clock'

interface SvgNodeSpec {
  readonly tag: 'path' | 'circle' | 'rect' | 'line' | 'polyline'
  readonly attrs: Readonly<Record<string, string>>
}

const UI_ICON_SPECS: Readonly<Record<UiIconName, readonly SvgNodeSpec[]>> = {
  'issue-open': [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '1.8', fill: 'currentColor', stroke: 'none' } }
  ],
  'issue-closed': [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6' } },
    { tag: 'path', attrs: { d: 'M5.4 8.2L7.2 10L10.8 6.2' } }
  ],
  'issue-unknown': [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.5', 'stroke-dasharray': '2 2' } }
  ],
  'pr-open': [
    { tag: 'circle', attrs: { cx: '4.6', cy: '3.6', r: '1.7' } },
    { tag: 'circle', attrs: { cx: '4.6', cy: '12.4', r: '1.7' } },
    { tag: 'circle', attrs: { cx: '11.4', cy: '12.4', r: '1.7' } },
    { tag: 'path', attrs: { d: 'M4.6 5.4v5.2M8.4 3.6h1.2a1.8 1.8 0 0 1 1.8 1.8v5.2' } }
  ],
  'pr-merged': [
    { tag: 'circle', attrs: { cx: '4.6', cy: '3.6', r: '1.7' } },
    { tag: 'circle', attrs: { cx: '4.6', cy: '12.4', r: '1.7' } },
    { tag: 'circle', attrs: { cx: '11.4', cy: '9.5', r: '1.7' } },
    { tag: 'path', attrs: { d: 'M4.6 5.4v5.2M4.6 5.4c0 2.5 2.4 4.1 5 4.1' } }
  ],
  'pr-closed': [
    { tag: 'circle', attrs: { cx: '4.6', cy: '12.4', r: '1.7' } },
    { tag: 'circle', attrs: { cx: '11.4', cy: '12.4', r: '1.7' } },
    { tag: 'path', attrs: { d: 'M4.6 6.4v4.2M11.4 6.2v4.4M3.2 2.4l2.8 2.8M6 2.4L3.2 5.2' } }
  ],
  'pr-unknown': [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '4.2' } }
  ],
  comment: [
    { tag: 'path', attrs: { d: 'M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v5.1A1.7 1.7 0 0 1 11.3 11H6.6L3.5 13.5V11H4.7A1.7 1.7 0 0 1 3 9.3Z' } }
  ],
  refresh: [
    { tag: 'path', attrs: { d: 'M13.2 8a5.2 5.2 0 1 1-1.4-3.6' } },
    { tag: 'polyline', attrs: { points: '13.2 2.6 13.2 5.6 10.2 5.6' } }
  ],
  'chevron-down': [
    { tag: 'polyline', attrs: { points: '4 6 8 10 12 6' } }
  ],
  'chevron-right': [
    { tag: 'polyline', attrs: { points: '6 4 10 8 6 12' } }
  ],
  check: [
    { tag: 'polyline', attrs: { points: '3.5 8.5 6.6 11.4 12.6 4.8' } }
  ],
  play: [
    { tag: 'path', attrs: { d: 'M5 3.6l7.2 4.4L5 12.4Z' } }
  ],
  circle: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.2' } }
  ],
  minus: [
    { tag: 'line', attrs: { x1: '3.8', y1: '8', x2: '12.2', y2: '8' } }
  ],
  alert: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.8' } },
    { tag: 'line', attrs: { x1: '8', y1: '5', x2: '8', y2: '8.4' } },
    { tag: 'circle', attrs: { cx: '8', cy: '11', r: '0.9', fill: 'currentColor', stroke: 'none' } }
  ],
  copy: [
    { tag: 'rect', attrs: { x: '6', y: '6', width: '7.2', height: '7.2', rx: '1.2' } },
    { tag: 'path', attrs: { d: 'M3.8 10H3.2A1.2 1.2 0 0 1 2 8.8V3.2A1.2 1.2 0 0 1 3.2 2h5.6A1.2 1.2 0 0 1 10 3.2v.6' } }
  ],
  'external-link': [
    { tag: 'path', attrs: { d: 'M9.6 2.8h3.6v3.6M6.8 9.2l6.4-6.4M12.4 9.6v2.6a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V4.6a1 1 0 0 1 1-1h2.6' } }
  ],
  'git-branch': [
    { tag: 'circle', attrs: { cx: '4.5', cy: '3.6', r: '1.6' } },
    { tag: 'circle', attrs: { cx: '4.5', cy: '12.4', r: '1.6' } },
    { tag: 'circle', attrs: { cx: '11.5', cy: '6.2', r: '1.6' } },
    { tag: 'path', attrs: { d: 'M4.5 5.2v5.6M11.5 7.8c0 2-1.8 3-4.6 3H4.5' } }
  ],
  'git-fork': [
    { tag: 'circle', attrs: { cx: '4.5', cy: '3.6', r: '1.6' } },
    { tag: 'circle', attrs: { cx: '11.5', cy: '3.6', r: '1.6' } },
    { tag: 'circle', attrs: { cx: '8', cy: '12.4', r: '1.6' } },
    { tag: 'path', attrs: { d: 'M4.5 5.2v1.2a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2V5.2M8 8.4v2.4' } }
  ],
  folder: [
    { tag: 'path', attrs: { d: 'M2.4 4.2a1.2 1.2 0 0 1 1.2-1.2h3l1.4 1.6h4.4a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H3.6a1.2 1.2 0 0 1-1.2-1.2Z' } }
  ],
  'list-todo': [
    { tag: 'polyline', attrs: { points: '2.5 4.8 3.8 6 6 3.6' } },
    { tag: 'line', attrs: { x1: '8', y1: '4.8', x2: '13.5', y2: '4.8' } },
    { tag: 'rect', attrs: { x: '2.6', y: '9.4', width: '3', height: '3', rx: '0.6' } },
    { tag: 'line', attrs: { x1: '8', y1: '10.9', x2: '13.5', y2: '10.9' } }
  ],
  activity: [
    { tag: 'polyline', attrs: { points: '1.8 8.4 4.6 8.4 6.4 3.4 9.6 12.6 11.4 8.4 14.2 8.4' } }
  ],
  terminal: [
    { tag: 'polyline', attrs: { points: '3.2 5.2 6.4 8 3.2 10.8' } },
    { tag: 'line', attrs: { x1: '8', y1: '11', x2: '13', y2: '11' } }
  ],
  'plus-square': [
    { tag: 'rect', attrs: { x: '2.5', y: '2.5', width: '11', height: '11', rx: '2' } },
    { tag: 'line', attrs: { x1: '8', y1: '5.2', x2: '8', y2: '10.8' } },
    { tag: 'line', attrs: { x1: '5.2', y1: '8', x2: '10.8', y2: '8' } }
  ],
  bot: [
    { tag: 'rect', attrs: { x: '2.8', y: '5.2', width: '10.4', height: '7.6', rx: '1.8' } },
    { tag: 'line', attrs: { x1: '8', y1: '2.5', x2: '8', y2: '5.2' } },
    { tag: 'circle', attrs: { cx: '6', cy: '9', r: '0.9', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '10', cy: '9', r: '0.9', fill: 'currentColor', stroke: 'none' } }
  ],
  'trending-up': [
    { tag: 'polyline', attrs: { points: '2.2 11.5 6.2 7.5 9 10.2 13.8 4.8' } },
    { tag: 'polyline', attrs: { points: '10.2 4.8 13.8 4.8 13.8 8.4' } }
  ],
  'check-circle': [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.8' } },
    { tag: 'polyline', attrs: { points: '5.4 8.2 7.2 10 10.8 6.2' } }
  ],
  'x-circle': [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.8' } },
    { tag: 'line', attrs: { x1: '5.6', y1: '5.6', x2: '10.4', y2: '10.4' } },
    { tag: 'line', attrs: { x1: '10.4', y1: '5.6', x2: '5.6', y2: '10.4' } }
  ],
  clock: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.8' } },
    { tag: 'polyline', attrs: { points: '8 4.8 8 8.2 10.4 9.6' } }
  ]
}

const UI_ICON_FALLBACK: Readonly<Record<UiIconName, string>> = {
  'issue-open': 'o',
  'issue-closed': 'v',
  'issue-unknown': '.',
  'pr-open': 'p',
  'pr-merged': 'm',
  'pr-closed': 'x',
  'pr-unknown': '.',
  comment: '#',
  refresh: 'R',
  'chevron-down': '▾',
  'chevron-right': '▸',
  check: '✓',
  play: '▸',
  circle: '○',
  minus: '-',
  alert: '!',
  copy: 'C',
  'external-link': '↗',
  'git-branch': 'B',
  'git-fork': 'Y',
  folder: 'D',
  'list-todo': 'T',
  activity: '~',
  terminal: '>',
  'plus-square': '+',
  bot: 'A',
  'trending-up': '^',
  'check-circle': '✓',
  'x-circle': '×',
  clock: 't'
}

const PROVIDER_ICON_SPECS: Readonly<Record<string, readonly SvgNodeSpec[]>> = {
  claude: [
    { tag: 'line', attrs: { x1: '8', y1: '2', x2: '8', y2: '14' } },
    { tag: 'line', attrs: { x1: '2', y1: '8', x2: '14', y2: '8' } },
    { tag: 'line', attrs: { x1: '3.6', y1: '3.6', x2: '12.4', y2: '12.4' } },
    { tag: 'line', attrs: { x1: '12.4', y1: '3.6', x2: '3.6', y2: '12.4' } }
  ],
  codex: [
    { tag: 'path', attrs: { d: 'M8 2.2 13 5.1v5.8L8 13.8 3 10.9V5.1Z' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '2' } }
  ],
  gemini: [
    { tag: 'path', attrs: { d: 'M8 1.8C8.6 5.2 10.8 7.4 14.2 8 10.8 8.6 8.6 10.8 8 14.2 7.4 10.8 5.2 8.6 1.8 8 5.2 7.4 7.4 5.2 8 1.8Z' } }
  ],
  antigravity: [
    { tag: 'path', attrs: { d: 'M3.2 12.8 8 2.8l4.8 10' } },
    { tag: 'path', attrs: { d: 'M5.2 9.2c1.8-1 3.8-1 5.6 0' } }
  ],
  copilot: [
    { tag: 'rect', attrs: { x: '2.2', y: '4.5', width: '11.6', height: '7', rx: '3.2' } },
    { tag: 'circle', attrs: { cx: '6', cy: '8', r: '1.1', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '10', cy: '8', r: '1.1', fill: 'currentColor', stroke: 'none' } }
  ],
  cursor: [
    { tag: 'path', attrs: { d: 'M3.2 2.6 13.2 6.8 8.8 8.6 7 13.2Z' } }
  ],
  opencodeGo: [
    { tag: 'polyline', attrs: { points: '5.5 4.8 2.5 8 5.5 11.2' } },
    { tag: 'polyline', attrs: { points: '10.5 4.8 13.5 8 10.5 11.2' } },
    { tag: 'line', attrs: { x1: '9.2', y1: '3.8', x2: '6.8', y2: '12.2' } }
  ],
  kimi: [
    { tag: 'path', attrs: { d: 'M10.8 3.2A5.2 5.2 0 1 0 12.8 11 4.2 4.2 0 0 1 10.8 3.2Z' } }
  ],
  minimax: [
    { tag: 'polyline', attrs: { points: '2.4 11.8 4.8 4.4 8 9.2 11.2 4.4 13.6 11.8' } }
  ],
  grok: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.4' } },
    { tag: 'line', attrs: { x1: '4.5', y1: '11.5', x2: '11.8', y2: '4.2' } }
  ],
  zcode: [
    { tag: 'polyline', attrs: { points: '3.5 4 12.5 4 3.5 12 12.5 12' } }
  ],
  muse: [
    { tag: 'path', attrs: { d: 'M4 12V4l4 4 4-4v8' } }
  ],
  deepseek: [
    { tag: 'path', attrs: { d: 'M2.6 9.2c1.6-3.4 4.2-4.8 7.8-4.4 1.6.2 2.8 1.2 3 2.8-.2 2.4-2.4 4.2-5.4 4.2-2.2 0-4-.8-5.4-2.6Z' } }
  ],
  mistralVibe: [
    { tag: 'path', attrs: { d: 'M3 4h2v2h2v2h2V6h2V4h2v8h-2V8H9v2H7V8H5v4H3Z' } }
  ]
}

function setAttrs(el: Element, attrs: Readonly<Record<string, string>>): void {
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v)
  }
}

function buildSvg(
  doc: Document,
  specs: readonly SvgNodeSpec[],
  size: number,
  className: string,
  fallbackText: string,
  dataAttr: { readonly key: string; readonly value: string }
): Element {
  if (typeof doc.createElementNS !== 'function') {
    const span = doc.createElement('span')
    span.className = className
    span.setAttribute('aria-hidden', 'true')
    span.setAttribute(dataAttr.key, dataAttr.value)
    span.textContent = fallbackText
    return span
  }

  const svg = doc.createElementNS(SVG_NS, 'svg')
  setAttrs(svg, {
    class: className,
    width: String(size),
    height: String(size),
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    [dataAttr.key]: dataAttr.value
  })

  for (const spec of specs) {
    const child = doc.createElementNS(SVG_NS, spec.tag)
    setAttrs(child, spec.attrs)
    svg.appendChild(child)
  }
  return svg
}

export function createUiIcon(
  doc: Document,
  name: UiIconName,
  size: number = 12,
  extraClass?: string
): Element {
  const className = extraClass ? `sc-icon ${extraClass}` : 'sc-icon'
  return buildSvg(doc, UI_ICON_SPECS[name], size, className, UI_ICON_FALLBACK[name], {
    key: 'data-icon',
    value: name
  })
}

export function createProviderIcon(
  doc: Document,
  providerKey: string,
  size: number = 14,
  extraClass?: string
): Element {
  const specs = PROVIDER_ICON_SPECS[providerKey] ?? UI_ICON_SPECS.bot
  const className = extraClass
    ? `sc-icon sc-provider-icon sc-provider-${providerKey} ${extraClass}`
    : `sc-icon sc-provider-icon sc-provider-${providerKey}`
  const fallback = providerKey.slice(0, 1).toUpperCase() || 'P'
  return buildSvg(doc, specs, size, className, fallback, {
    key: 'data-provider-icon',
    value: providerKey
  })
}
