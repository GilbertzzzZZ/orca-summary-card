/**
 * Lightweight Lucide-style 16x16 stroke SVG icons and 14-provider colored native-style brand SVGs.
 * Strictly browser-safe (zero Node built-ins, zero innerHTML, zero emoji, zero external URLs).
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
  | 'triangle-right'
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
  | 'bar-chart'
  | 'arrow-up'
  | 'arrow-down'
  | 'check-circle'
  | 'x-circle'
  | 'clock'

interface SvgNodeSpec {
  readonly tag: 'path' | 'circle' | 'rect' | 'line' | 'polyline'
  readonly attrs: Readonly<Record<string, string>>
}

interface SvgGradientStopSpec {
  readonly offset: string
  readonly color: string
  readonly opacity?: string
}

interface SvgLinearGradientSpec {
  readonly key: string
  readonly x1: string
  readonly y1: string
  readonly x2: string
  readonly y2: string
  readonly stops: readonly SvgGradientStopSpec[]
}

interface ProviderIconSpec {
  readonly gradients?: readonly SvgLinearGradientSpec[]
  readonly nodes: readonly SvgNodeSpec[]
}

let nextGradientSeq = 0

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
  'triangle-right': [
    { tag: 'path', attrs: { d: 'M5 3.6l6.8 4.4L5 12.4Z', fill: 'currentColor', stroke: 'none' } }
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
  'bar-chart': [
    { tag: 'path', attrs: { d: 'M2.5 2.5v11h11' } },
    { tag: 'path', attrs: { d: 'M5.5 11V8.5' } },
    { tag: 'path', attrs: { d: 'M8.5 11V5.2' } },
    { tag: 'path', attrs: { d: 'M11.5 11V7' } }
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
  ],
  'arrow-up': [
    { tag: 'line', attrs: { x1: '8', y1: '13', x2: '8', y2: '3.2' } },
    { tag: 'polyline', attrs: { points: '4.2 6.8 8 3 11.8 6.8' } }
  ],
  'arrow-down': [
    { tag: 'line', attrs: { x1: '8', y1: '3', x2: '8', y2: '12.8' } },
    { tag: 'polyline', attrs: { points: '4.2 9.2 8 13 11.8 9.2' } }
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
  'triangle-right': '▸',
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
  'bar-chart': '=',
  'arrow-up': '↑',
  'arrow-down': '↓',
  'check-circle': '✓',
  'x-circle': '×',
  clock: 't'
}

const CODEX_LOBE_D = 'M6.58 8.82L6.58 5.15A2.05 2.05 0 0 1 9.76 5.35'
const CODEX_NODES: readonly SvgNodeSpec[] = [0, 60, 120, 180, 240, 300].map((deg) => ({
  tag: 'path',
  attrs: {
    d: CODEX_LOBE_D,
    transform: deg === 0 ? '' : `rotate(${deg} 8 8)`,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.25',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round'
  }
}))

const PROVIDER_ICON_SPECS: Readonly<Record<string, ProviderIconSpec>> = {
  // Smooth Google 4-color gradient arch mark (matches native Antigravity icon)
  antigravity: {
    gradients: [
      {
        key: 'ag',
        x1: '10%',
        y1: '70%',
        x2: '92%',
        y2: '55%',
        stops: [
          { offset: '0%', color: '#EA4335' },
          { offset: '32%', color: '#FBBC04' },
          { offset: '64%', color: '#34A853' },
          { offset: '100%', color: '#4285F4' }
        ]
      }
    ],
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M8 2.2C6.2 2.2 4.2 6.8 1.9 12.2C1.55 13.05 2.35 13.75 3.15 13.2C5.1 11.85 6.25 9.7 8 9.7C9.75 9.7 10.9 11.85 12.85 13.2C13.65 13.75 14.45 13.05 14.1 12.2C11.8 6.8 9.8 2.2 8 2.2Z',
          fill: 'url(#@ag)'
        }
      }
    ]
  },

  // Anthropic terracotta orange (#D97757) 8-ray starburst spark
  claude: {
    nodes: [
      { tag: 'rect', attrs: { x: '6.95', y: '1.6', width: '2.1', height: '12.8', rx: '1.05', fill: '#D97757' } },
      { tag: 'rect', attrs: { x: '1.6', y: '6.95', width: '12.8', height: '2.1', rx: '1.05', fill: '#D97757' } },
      { tag: 'rect', attrs: { x: '6.95', y: '2', width: '2.1', height: '12', rx: '1.05', transform: 'rotate(45 8 8)', fill: '#D97757' } },
      { tag: 'rect', attrs: { x: '6.95', y: '2', width: '2.1', height: '12', rx: '1.05', transform: 'rotate(-45 8 8)', fill: '#D97757' } },
      { tag: 'circle', attrs: { cx: '8', cy: '8', r: '2.35', fill: '#D97757' } }
    ]
  },

  // Google Gemini blue-to-violet gradient 4-point sparkle star
  gemini: {
    gradients: [
      {
        key: 'gem',
        x1: '15%',
        y1: '15%',
        x2: '85%',
        y2: '85%',
        stops: [
          { offset: '0%', color: '#4285F4' },
          { offset: '55%', color: '#7B6FE6' },
          { offset: '100%', color: '#9B72CB' }
        ]
      }
    ],
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M8 1.2C8.4 5.2 10.8 7.6 14.8 8C10.8 8.4 8.4 10.8 8 14.8C7.6 10.8 5.2 8.4 1.2 8C5.2 7.6 7.6 5.2 8 1.2Z',
          fill: 'url(#@gem)'
        }
      }
    ]
  },

  // OpenAI/Codex crisp geometric interlocking knot (adaptive currentColor for light/dark themes)
  codex: {
    nodes: CODEX_NODES
  },

  // DeepSeek blue (#4D6BFE) whale mark
  deepseek: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M14.3 7.6c-.1-2-1.7-3.4-4-3.7-1.9-.2-3.4.5-4.6 1.8-.9 1-1.6 1.5-2.4 1.2-.5-.2-.7-.8-.8-1.5-.1-.4-.5-.5-.8-.2-.7.8-.7 2.2.1 3.3-.6.6-.7 1.4-.3 2.1.3.4.8.4 1.1 0 .3-.3.6-.5 1-.4 1.2 1.8 3.2 2.7 5.6 2.5 3.1-.3 5.2-2.2 5.1-5.1Z',
          fill: '#4D6BFE'
        }
      },
      {
        tag: 'circle',
        attrs: {
          cx: '11.4',
          cy: '7.4',
          r: '0.85',
          fill: '#FFFFFF'
        }
      }
    ]
  },

  // Mistral Vibe stacked signature bars (#FFD800, #FF8205, #F54E42)
  mistralVibe: {
    nodes: [
      { tag: 'rect', attrs: { x: '2', y: '2.5', width: '2.4', height: '2.2', fill: '#FFD800' } },
      { tag: 'rect', attrs: { x: '11.6', y: '2.5', width: '2.4', height: '2.2', fill: '#FFD800' } },
      { tag: 'rect', attrs: { x: '2', y: '4.7', width: '4.8', height: '2.2', fill: '#FFAF00' } },
      { tag: 'rect', attrs: { x: '9.2', y: '4.7', width: '4.8', height: '2.2', fill: '#FFAF00' } },
      { tag: 'rect', attrs: { x: '2', y: '6.9', width: '12', height: '2.2', fill: '#FF8205' } },
      { tag: 'rect', attrs: { x: '2', y: '9.1', width: '2.4', height: '2.2', fill: '#FA5818' } },
      { tag: 'rect', attrs: { x: '6.8', y: '9.1', width: '2.4', height: '2.2', fill: '#FA5818' } },
      { tag: 'rect', attrs: { x: '11.6', y: '9.1', width: '2.4', height: '2.2', fill: '#FA5818' } },
      { tag: 'rect', attrs: { x: '2', y: '11.3', width: '2.4', height: '2.2', fill: '#F54E42' } },
      { tag: 'rect', attrs: { x: '6.8', y: '11.3', width: '2.4', height: '2.2', fill: '#F54E42' } },
      { tag: 'rect', attrs: { x: '11.6', y: '11.3', width: '2.4', height: '2.2', fill: '#F54E42' } }
    ]
  },

  // GitHub Copilot adaptive visor mark
  copilot: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M8 2.4c-2.6 0-4.4 1.6-4.7 3.9H2.2a1 1 0 0 0-1 1v2.2a1 1 0 0 0 1 1h.8c.7 2 2.7 3.1 5 3.1s4.3-1.1 5-3.1h.8a1 1 0 0 0 1-1V7.3a1 1 0 0 0-1-1h-1.1C12.4 4 10.6 2.4 8 2.4Zm0 1.5c1.7 0 2.9 1.1 3.1 2.4H4.9C5.1 5 6.3 3.9 8 3.9Zm-2 4.3a.9.9 0 0 1 .9.9v1.1a.9.9 0 0 1-1.8 0V9.1a.9.9 0 0 1 .9-.9Zm4 0a.9.9 0 0 1 .9.9v1.1a.9.9 0 0 1-1.8 0V9.1a.9.9 0 0 1 .9-.9Z',
          fill: 'currentColor'
        }
      }
    ]
  },

  // Cursor isometric faceted cube (adaptive currentColor shading)
  cursor: {
    nodes: [
      { tag: 'path', attrs: { d: 'M8 1.5L13.8 4.8L8 8.1L2.2 4.8Z', fill: 'currentColor', 'fill-opacity': '0.96' } },
      { tag: 'path', attrs: { d: 'M2.2 4.8L8 8.1V14.5L2.2 11.2Z', fill: 'currentColor', 'fill-opacity': '0.58' } },
      { tag: 'path', attrs: { d: 'M13.8 4.8L8 8.1V14.5L13.8 11.2Z', fill: 'currentColor', 'fill-opacity': '0.32' } }
    ]
  },

  // OpenCode Go emerald code brackets
  opencodeGo: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M5.6 4.4L2.2 8l3.4 3.6M10.4 4.4L13.8 8l-3.4 3.6M9.2 3.4L6.8 12.6',
          fill: 'none',
          stroke: '#10B981',
          'stroke-width': '1.65',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round'
        }
      }
    ]
  },

  // Kimi adaptive bold K with signature blue accent dot
  kimi: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M3.2 2.8h2.2v4.3l4.1-4.3h2.8L7.6 7.7l5 5.5H9.7L5.4 8.4v4.8H3.2Z',
          fill: 'currentColor'
        }
      },
      {
        tag: 'circle',
        attrs: {
          cx: '12.9',
          cy: '3.6',
          r: '1.5',
          fill: '#3B82F6'
        }
      }
    ]
  },

  // MiniMax magenta-to-coral gradient 5-bar wave M
  minimax: {
    gradients: [
      {
        key: 'mm',
        x1: '0%',
        y1: '50%',
        x2: '100%',
        y2: '50%',
        stops: [
          { offset: '0%', color: '#E2167E' },
          { offset: '100%', color: '#FE603C' }
        ]
      }
    ],
    nodes: [
      { tag: 'rect', attrs: { x: '1.6', y: '6.2', width: '1.8', height: '3.8', rx: '0.9', fill: 'url(#@mm)' } },
      { tag: 'rect', attrs: { x: '4.4', y: '3.0', width: '1.8', height: '10.0', rx: '0.9', fill: 'url(#@mm)' } },
      { tag: 'rect', attrs: { x: '7.1', y: '4.8', width: '1.8', height: '6.4', rx: '0.9', fill: 'url(#@mm)' } },
      { tag: 'rect', attrs: { x: '9.8', y: '2.4', width: '1.8', height: '11.2', rx: '0.9', fill: 'url(#@mm)' } },
      { tag: 'rect', attrs: { x: '12.6', y: '5.8', width: '1.8', height: '4.6', rx: '0.9', fill: 'url(#@mm)' } }
    ]
  },

  // Grok bold diagonal-slash orbital ring (adaptive currentColor)
  grok: {
    nodes: [
      {
        tag: 'circle',
        attrs: {
          cx: '8',
          cy: '8',
          r: '5.2',
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '1.75'
        }
      },
      {
        tag: 'line',
        attrs: {
          x1: '2.6',
          y1: '13.4',
          x2: '13.4',
          y2: '2.6',
          stroke: 'currentColor',
          'stroke-width': '1.9',
          'stroke-linecap': 'round'
        }
      }
    ]
  },

  // ZCode geometric Z ribbon (cyan-to-indigo gradient)
  zcode: {
    gradients: [
      {
        key: 'zc',
        x1: '10%',
        y1: '10%',
        x2: '90%',
        y2: '90%',
        stops: [
          { offset: '0%', color: '#38BDF8' },
          { offset: '100%', color: '#6366F1' }
        ]
      }
    ],
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M2.6 3.2h10.8v2.2L6.6 10.6h6.8v2.2H2.6v-2.2l6.8-5.2H2.6Z',
          fill: 'url(#@zc)'
        }
      }
    ]
  },

  // Muse violet-to-pink flowing M-wave
  muse: {
    gradients: [
      {
        key: 'muse',
        x1: '0%',
        y1: '100%',
        x2: '100%',
        y2: '0%',
        stops: [
          { offset: '0%', color: '#8B5CF6' },
          { offset: '100%', color: '#EC4899' }
        ]
      }
    ],
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M2.2 12.2V3.8c0-.9 1.1-1.3 1.7-.7L8 7.2l4.1-4.1c.6-.6 1.7-.2 1.7.7v8.4h-2.1V6.8L8.8 9.7a1.1 1.1 0 0 1-1.6 0L4.3 6.8v5.4Z',
          fill: 'url(#@muse)'
        }
      }
    ]
  }
}

function setAttrs(el: Element, attrs: Readonly<Record<string, string>>): void {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === '') continue
    el.setAttribute(k, v)
  }
}

function buildFallbackSpan(
  doc: Document,
  className: string,
  fallbackText: string,
  dataAttr: { readonly key: string; readonly value: string }
): Element {
  const span = doc.createElement('span')
  span.className = className
  span.setAttribute('aria-hidden', 'true')
  span.setAttribute(dataAttr.key, dataAttr.value)
  span.textContent = fallbackText
  return span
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
    return buildFallbackSpan(doc, className, fallbackText, dataAttr)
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

function resolveGradientRefs(value: string, idMap: ReadonlyMap<string, string>): string {
  if (!value.includes('url(#@')) return value
  return value.replace(/url\(#@([a-zA-Z0-9_-]+)\)/g, (match, key: string) => {
    const id = idMap.get(key)
    return id ? `url(#${id})` : match
  })
}

function buildProviderSvg(
  doc: Document,
  spec: ProviderIconSpec,
  size: number,
  className: string,
  fallbackText: string,
  providerKey: string
): Element {
  const dataAttr = { key: 'data-provider-icon', value: providerKey }
  if (typeof doc.createElementNS !== 'function') {
    return buildFallbackSpan(doc, className, fallbackText, dataAttr)
  }

  const svg = doc.createElementNS(SVG_NS, 'svg')
  setAttrs(svg, {
    class: className,
    width: String(size),
    height: String(size),
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'none',
    'aria-hidden': 'true',
    [dataAttr.key]: dataAttr.value
  })

  const idMap = new Map<string, string>()
  if (spec.gradients && spec.gradients.length > 0) {
    const defs = doc.createElementNS(SVG_NS, 'defs')
    for (const grad of spec.gradients) {
      nextGradientSeq += 1
      const id = `sc-pgrad-${grad.key}-${nextGradientSeq}`
      idMap.set(grad.key, id)

      const gradEl = doc.createElementNS(SVG_NS, 'linearGradient')
      setAttrs(gradEl, {
        id,
        x1: grad.x1,
        y1: grad.y1,
        x2: grad.x2,
        y2: grad.y2
      })
      for (const stop of grad.stops) {
        const stopEl = doc.createElementNS(SVG_NS, 'stop')
        setAttrs(stopEl, {
          offset: stop.offset,
          'stop-color': stop.color,
          ...(stop.opacity ? { 'stop-opacity': stop.opacity } : {})
        })
        gradEl.appendChild(stopEl)
      }
      defs.appendChild(gradEl)
    }
    svg.appendChild(defs)
  }

  for (const node of spec.nodes) {
    const child = doc.createElementNS(SVG_NS, node.tag)
    const attrs: Record<string, string> = {}
    for (const [k, v] of Object.entries(node.attrs)) {
      if (v === '') continue
      attrs[k] = k === 'fill' || k === 'stroke' ? resolveGradientRefs(v, idMap) : v
    }
    setAttrs(child, attrs)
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
  const className = extraClass
    ? `sc-icon sc-provider-icon sc-provider-${providerKey} ${extraClass}`
    : `sc-icon sc-provider-icon sc-provider-${providerKey}`
  const fallback = providerKey.slice(0, 1).toUpperCase() || 'P'
  const spec = PROVIDER_ICON_SPECS[providerKey]
  if (spec) {
    return buildProviderSvg(doc, spec, size, className, fallback, providerKey)
  }
  return buildSvg(doc, UI_ICON_SPECS.bot, size, className, fallback, {
    key: 'data-provider-icon',
    value: providerKey
  })
}
