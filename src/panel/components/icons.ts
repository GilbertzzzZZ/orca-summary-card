/**
 * Lightweight Lucide-style 16x16 stroke SVG icons and 14-provider native Orca brand icons.
 * Strictly browser-safe (zero Node built-ins, zero innerHTML, zero emoji, zero external URLs).
 */

import { PROVIDER_RASTER_DATA_URIS } from './provider-icon-data.ts'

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
  readonly tag: 'path' | 'circle' | 'rect' | 'line' | 'polyline' | 'image'
  readonly attrs: Readonly<Record<string, string>>
}

interface ProviderVectorIconSpec {
  readonly viewBox: string
  readonly nodes: readonly SvgNodeSpec[]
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

// Exact native vector SVGs matching Orca's AgentIcon component.
const PROVIDER_VECTOR_SPECS: Readonly<Record<string, ProviderVectorIconSpec>> = {
  // Official Anthropic Claude starburst (#D97757, 24x24)
  claude: {
    viewBox: '0 0 24 24',
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z',
          fill: '#D97757',
          'fill-rule': 'nonzero'
        }
      }
    ]
  },

  // Official OpenAI / Codex blossom (adaptive currentColor, 24x24)
  codex: {
    viewBox: '0 0 24 24',
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z',
          fill: 'currentColor',
          'fill-rule': 'evenodd'
        }
      }
    ]
  },

  // Official GitHub Copilot Octicon (adaptive currentColor, 16x16)
  copilot: {
    viewBox: '0 0 16 16',
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z',
          fill: 'currentColor'
        }
      },
      {
        tag: 'path',
        attrs: {
          d: 'M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z',
          fill: 'currentColor'
        }
      }
    ]
  },

  // Official xAI Grok mark (adaptive currentColor, 35x33)
  grok: {
    viewBox: '0 0 35 33',
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M13.2371 21.0407L24.3186 12.8506C24.8619 12.4491 25.6384 12.6057 25.8973 13.2294C27.2597 16.5185 26.651 20.4712 23.9403 23.1851C21.2297 25.8989 17.4581 26.4941 14.0108 25.1386L10.2449 26.8843C15.6463 30.5806 22.2053 29.6665 26.304 25.5601C29.5551 22.3051 30.562 17.8683 29.6205 13.8673L29.629 13.8758C28.2637 7.99809 29.9647 5.64871 33.449 0.844576C33.5314 0.730667 33.6139 0.616757 33.6964 0.5L29.1113 5.09055V5.07631L13.2343 21.0436',
          fill: 'currentColor'
        }
      },
      {
        tag: 'path',
        attrs: {
          d: 'M10.9503 23.0313C7.07343 19.3235 7.74185 13.5853 11.0498 10.2763C13.4959 7.82722 17.5036 6.82767 21.0021 8.2971L24.7595 6.55998C24.0826 6.07017 23.215 5.54334 22.2195 5.17313C17.7198 3.31926 12.3326 4.24192 8.67479 7.90126C5.15635 11.4239 4.0499 16.8403 5.94992 21.4622C7.36924 24.9165 5.04257 27.3598 2.69884 29.826C1.86829 30.7002 1.0349 31.5745 0.36364 32.5L10.9474 23.0341',
          fill: 'currentColor'
        }
      }
    ]
  },

  // Official OpenCode frame mark (adaptive currentColor, 512x512)
  opencodeGo: {
    viewBox: '0 0 512 512',
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M320 224V352H192V224H320Z',
          fill: 'currentColor',
          'fill-opacity': '0.28'
        }
      },
      {
        tag: 'path',
        attrs: {
          'fill-rule': 'evenodd',
          'clip-rule': 'evenodd',
          d: 'M384 416H128V96H384V416ZM320 160H192V352H320V160Z',
          fill: 'currentColor'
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

function buildProviderVectorSvg(
  doc: Document,
  spec: ProviderVectorIconSpec,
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
    viewBox: spec.viewBox,
    preserveAspectRatio: 'xMidYMid meet',
    fill: 'none',
    stroke: 'none',
    'aria-hidden': 'true',
    [dataAttr.key]: dataAttr.value
  })

  for (const node of spec.nodes) {
    const child = doc.createElementNS(SVG_NS, node.tag)
    setAttrs(child, node.attrs)
    svg.appendChild(child)
  }
  return svg
}

function buildProviderRasterSvg(
  doc: Document,
  dataUri: string,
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
    preserveAspectRatio: 'xMidYMid meet',
    fill: 'none',
    stroke: 'none',
    'aria-hidden': 'true',
    [dataAttr.key]: dataAttr.value
  })

  const img = doc.createElementNS(SVG_NS, 'image')
  setAttrs(img, {
    href: dataUri,
    x: '0',
    y: '0',
    width: '16',
    height: '16',
    preserveAspectRatio: 'xMidYMid meet'
  })
  svg.appendChild(img)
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

const PROVIDER_KEY_ALIASES: Readonly<Record<string, string>> = {
  claude: 'claude',
  'claude-code': 'claude',
  claudeagent: 'claude',
  anthropic: 'claude',
  codex: 'codex',
  openai: 'codex',
  antigravity: 'antigravity',
  gemini: 'gemini',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  cursor: 'cursor',
  grok: 'grok',
  xai: 'grok',
  deepseek: 'deepseek',
  kimi: 'kimi',
  minimax: 'minimax',
  'mistral-vibe': 'mistralVibe',
  mistralvibe: 'mistralVibe',
  opencode: 'opencodeGo',
  opencode2: 'opencodeGo',
  'opencode-go': 'opencodeGo',
  opencodego: 'opencodeGo',
  zcode: 'zcode',
  muse: 'muse'
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  copilot: 'Copilot',
  cursor: 'Cursor',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  mistralVibe: 'Mistral Vibe',
  opencodeGo: 'OpenCode',
  zcode: 'ZCode',
  muse: 'Muse'
}

export function normalizeProviderIconKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }
  const lower = trimmed.toLowerCase()
  return PROVIDER_KEY_ALIASES[lower] ?? trimmed
}

export function formatProviderDisplayName(raw: string): string {
  const normalized = normalizeProviderIconKey(raw)
  if (!normalized) {
    return ''
  }
  const known = PROVIDER_DISPLAY_NAMES[normalized]
  if (known) {
    return known
  }
  return raw
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(' ')
}

export function createProviderIcon(
  doc: Document,
  providerKey: string,
  size: number = 16,
  extraClass?: string
): Element {
  const resolvedKey = normalizeProviderIconKey(providerKey) || providerKey
  const className = extraClass
    ? `sc-icon sc-provider-icon sc-provider-${resolvedKey} ${extraClass}`
    : `sc-icon sc-provider-icon sc-provider-${resolvedKey}`
  const fallback = resolvedKey.slice(0, 1).toUpperCase() || 'P'
  const vectorSpec = PROVIDER_VECTOR_SPECS[resolvedKey]
  if (vectorSpec) {
    return buildProviderVectorSvg(doc, vectorSpec, size, className, fallback, resolvedKey)
  }
  const rasterUri = PROVIDER_RASTER_DATA_URIS[resolvedKey]
  if (rasterUri) {
    return buildProviderRasterSvg(doc, rasterUri, size, className, fallback, resolvedKey)
  }
  return buildSvg(doc, UI_ICON_SPECS.bot, size, className, fallback, {
    key: 'data-provider-icon',
    value: resolvedKey
  })
}
