/**
 * Pure parser and formatting helpers for Orca `orca account list --json` output.
 * Normalizes all 14 native providers into unified QuotaProviderQuota records.
 */

import type { QuotaSummarySnapshot } from '../../core/block-contract.ts'
import { clampPercent } from '../../panel/components/meter-bar.ts'
import type {
  ParsedQuotaCache,
  QuotaProviderKind,
  QuotaProviderQuota,
  QuotaProviderStatus,
  QuotaResetCredits,
  QuotaWindowBar
} from './types.ts'

export const CANONICAL_PROVIDER_KEYS = [
  'claude',
  'codex',
  'gemini',
  'opencodeGo',
  'kimi',
  'minimax',
  'grok',
  'antigravity',
  'cursor',
  'copilot',
  'zcode',
  'muse',
  'deepseek',
  'mistralVibe'
] as const

export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  opencodeGo: 'OpenCode Go',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  grok: 'Grok',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  copilot: 'Copilot',
  zcode: 'ZCode',
  muse: 'Muse',
  deepseek: 'DeepSeek',
  mistralVibe: 'Mistral Vibe'
}

export const AGENT_TO_PROVIDER_KEY: Readonly<Record<string, string>> = {
  claude: 'claude',
  'claude-code': 'claude',
  claude_code: 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  gemini_cli: 'gemini',
  opencodego: 'opencodeGo',
  opencodeGo: 'opencodeGo',
  'opencode-go': 'opencodeGo',
  opencode_go: 'opencodeGo',
  opencode: 'opencodeGo',
  kimi: 'kimi',
  minimax: 'minimax',
  grok: 'grok',
  antigravity: 'antigravity',
  cursor: 'cursor',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  zcode: 'zcode',
  muse: 'muse',
  deepseek: 'deepseek',
  mistralvibe: 'mistralVibe',
  mistralVibe: 'mistralVibe',
  'mistral-vibe': 'mistralVibe',
  mistral_vibe: 'mistralVibe',
  mistral: 'mistralVibe'
}

const STANDARD_WINDOWS: ReadonlyArray<{ readonly key: string; readonly defaultLabel: string }> = [
  { key: 'session', defaultLabel: '5H' },
  { key: 'weekly', defaultLabel: '7D' },
  { key: 'fableWeekly', defaultLabel: 'Fable Weekly' },
  { key: 'monthly', defaultLabel: 'Monthly' }
]

const MAX_ACCOUNT_LABEL_CHARS = 120
const MAX_ERROR_MESSAGE_CHARS = 240
const SECONDS_TO_MS_THRESHOLD = 1e12

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text
  }
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`
}

export function resolveProviderKey(agent: string | null | undefined): string | null {
  const normalized = readNonEmptyString(agent)
  if (!normalized) {
    return null
  }
  return AGENT_TO_PROVIDER_KEY[normalized] ?? AGENT_TO_PROVIDER_KEY[normalized.toLowerCase()] ?? null
}

export function getProviderDisplayName(providerKey: string): string {
  return PROVIDER_DISPLAY_NAMES[providerKey] ?? providerKey
}

/**
 * Normalizes epoch timestamps that may arrive in seconds (< 1e12) or milliseconds.
 */
export function normalizeEpochMs(value: unknown): number | null {
  const num = readFiniteNumber(value)
  if (num !== null && num > 0) {
    return num < SECONDS_TO_MS_THRESHOLD ? num * 1000 : num
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) {
      return null
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return null
}

/**
 * Preserves the full email or account identifier for CSS-based truncation.
 */
export function formatAccountLabel(raw: string | null | undefined): string | null {
  const trimmed = readNonEmptyString(raw)
  if (!trimmed) {
    return null
  }
  return truncateText(trimmed, MAX_ACCOUNT_LABEL_CHARS)
}

/**
 * Formats a provider window label into a compact uppercase form (`5H` / `7D`)
 * while callers keep the original `bar.label` for tooltips and aria-labels.
 */
export function formatCompactQuotaWindowLabel(label: string): string {
  const compact = label
    .replace(/\s*·\s*Five Hour$/i, ' 5H')
    .replace(/\s*·\s*Weekly$/i, ' 7D')
    .replace(/\s+models\b/gi, '')
    .replace(/\s+and\s+/gi, '/')
    .replace(/\b(\d+)h\b/g, '$1H')
    .replace(/\b(\d+)d\b/g, '$1D')
    .replace(/\bweekly\b/gi, '7D')
    .replace(/\bfive\s+hour\b/gi, '5H')
    .replace(/\s+/g, ' ')
    .trim()
  return compact || label.trim()
}

function formatDurationLabel(windowMinutes: number | null, defaultLabel: string): string {
  if (windowMinutes === null || windowMinutes <= 0) {
    return defaultLabel
  }
  if (windowMinutes === 10_080) {
    return '7D'
  }
  if (windowMinutes === 43_200) {
    return 'Monthly'
  }
  if (windowMinutes >= 1440 && windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}D`
  }
  if (windowMinutes >= 60 && windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}H`
  }
  return `${Math.round(windowMinutes)}m`
}

function extractBarGroupKey(label: string): string {
  const compact = formatCompactQuotaWindowLabel(label)
  const stripped = compact
    .replace(/\s+(?:5H|7D|Monthly|Daily|\d+[HDm])$/i, '')
    .trim()
  return stripped.toLowerCase()
}

function getWindowSortRank(bar: QuotaWindowBar): number {
  if (bar.windowMinutes !== null && bar.windowMinutes > 0) {
    if (bar.windowMinutes <= 360) {
      return 0
    }
    if (bar.windowMinutes <= 1440) {
      return 1
    }
    if (bar.windowMinutes <= 10_080) {
      return 2
    }
    if (bar.windowMinutes <= 43_200) {
      return 3
    }
    return 4
  }
  const lower = formatCompactQuotaWindowLabel(bar.label).toLowerCase()
  if (/\b5h\b|session/.test(lower)) {
    return 0
  }
  if (/\bdaily\b|\b1d\b/.test(lower)) {
    return 1
  }
  if (/\b7d\b|weekly/.test(lower)) {
    return 2
  }
  if (/monthly/.test(lower)) {
    return 3
  }
  return 4
}

function sortQuotaBars(bars: readonly QuotaWindowBar[]): QuotaWindowBar[] {
  if (bars.length <= 1) {
    return [...bars]
  }
  const groupOrder = new Map<string, number>()
  const indexed = bars.map((bar, index) => {
    const groupKey = extractBarGroupKey(bar.label)
    let order = groupOrder.get(groupKey)
    if (order === undefined) {
      order = groupOrder.size
      groupOrder.set(groupKey, order)
    }
    return {
      bar,
      index,
      groupOrder: order,
      windowRank: getWindowSortRank(bar)
    }
  })
  indexed.sort((a, b) => {
    if (a.groupOrder !== b.groupOrder) {
      return a.groupOrder - b.groupOrder
    }
    if (a.windowRank !== b.windowRank) {
      return a.windowRank - b.windowRank
    }
    return a.index - b.index
  })
  return indexed.map((entry) => entry.bar)
}

function parseWindowBar(
  id: string,
  label: string,
  raw: Record<string, unknown>
): QuotaWindowBar | null {
  const rawUsed = readFiniteNumber(raw.usedPercent)
  if (rawUsed === null) {
    return null
  }
  const usedPercent = roundOneDecimal(clampPercent(rawUsed))
  const remainingPercent = roundOneDecimal(100 - usedPercent)
  const rawMinutes = readFiniteNumber(raw.windowMinutes)
  const windowMinutes = rawMinutes !== null && rawMinutes > 0 ? rawMinutes : null
  const resetsAt = normalizeEpochMs(raw.resetsAt)
  const resetDescription = readNonEmptyString(raw.resetDescription)

  return {
    id,
    label,
    usedPercent,
    remainingPercent,
    windowMinutes,
    resetsAt,
    resetDescription
  }
}

function sanitizeIdFragment(value: string, fallback: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || fallback
}

function parseBuckets(rawBuckets: unknown): QuotaWindowBar[] {
  if (!Array.isArray(rawBuckets)) {
    return []
  }
  const bars: QuotaWindowBar[] = []
  for (let i = 0; i < rawBuckets.length; i += 1) {
    const item = rawBuckets[i]
    if (!isRecord(item)) {
      continue
    }
    const name = readNonEmptyString(item.name)
    const group = readNonEmptyString(item.group)
    const windowName = readNonEmptyString(item.windowName)
    const idRaw = readNonEmptyString(item.id)
    const label =
      name ??
      (group && windowName ? `${group} ${windowName}` : (group ?? windowName ?? idRaw ?? `Quota ${i + 1}`))
    const id = idRaw ?? sanitizeIdFragment(label, `bucket-${i}`)
    const parsed = parseWindowBar(id, label, item)
    if (parsed) {
      bars.push(parsed)
    }
  }
  return bars
}

function parseStandardWindows(entry: Record<string, unknown>): QuotaWindowBar[] {
  const bars: QuotaWindowBar[] = []
  for (const spec of STANDARD_WINDOWS) {
    const rawWindow = entry[spec.key]
    if (!isRecord(rawWindow)) {
      continue
    }
    const rawMinutes = readFiniteNumber(rawWindow.windowMinutes)
    const windowMinutes = rawMinutes !== null && rawMinutes > 0 ? rawMinutes : null
    const label =
      spec.key === 'session' || spec.key === 'weekly'
        ? formatDurationLabel(windowMinutes, spec.defaultLabel)
        : spec.defaultLabel
    const parsed = parseWindowBar(spec.key, label, rawWindow)
    if (parsed) {
      bars.push(parsed)
    }
  }
  return bars
}

function formatMoney(amount: number, currency: string | null): string {
  const code = (currency ?? 'USD').toUpperCase()
  const fixed = amount.toFixed(2)
  if (code === 'USD') {
    return `$${fixed}`
  }
  if (code === 'CNY' || code === 'RMB') {
    return `¥${fixed}`
  }
  if (code === 'EUR') {
    return `€${fixed}`
  }
  if (code === 'GBP') {
    return `£${fixed}`
  }
  return `${fixed} ${code}`
}

function parsePrepaidBalance(raw: unknown): string | null {
  const numeric = readFiniteNumber(raw)
  if (numeric !== null) {
    return `Balance: ${formatMoney(numeric, 'USD')}`
  }
  if (!isRecord(raw)) {
    return null
  }
  const formatted = readNonEmptyString(raw.formatted)
  if (formatted) {
    return formatted.toLowerCase().includes('balance') ? formatted : `Balance: ${formatted}`
  }
  const amount = readFiniteNumber(raw.balance) ?? readFiniteNumber(raw.amount)
  if (amount === null) {
    return null
  }
  const currency = readNonEmptyString(raw.currency)
  return `Balance: ${formatMoney(amount, currency)}`
}

function parseApiSpend(raw: unknown): string | null {
  const numeric = readFiniteNumber(raw)
  if (numeric !== null) {
    return `API spend: ${formatMoney(numeric, 'USD')}`
  }
  if (!isRecord(raw)) {
    return null
  }
  const formatted = readNonEmptyString(raw.formatted)
  if (formatted) {
    return formatted.toLowerCase().includes('spend') ? formatted : `API spend: ${formatted}`
  }
  const todayUsd = readFiniteNumber(raw.todayUsd)
  if (todayUsd !== null) {
    return `Today API spend: ${formatMoney(todayUsd, 'USD')}`
  }
  const amount = readFiniteNumber(raw.amount)
  if (amount === null) {
    return null
  }
  const currency = readNonEmptyString(raw.currency)
  return `API spend: ${formatMoney(amount, currency)}`
}

function parseResetCredits(raw: unknown): QuotaResetCredits | null {
  if (!isRecord(raw)) {
    return null
  }
  const availableCount = readFiniteNumber(raw.availableCount)
  if (availableCount === null || availableCount <= 0) {
    return null
  }
  return {
    availableCount: Math.floor(availableCount),
    nextExpiresAt: normalizeEpochMs(raw.nextExpiresAt)
  }
}

function findActiveAccountInList(section: Record<string, unknown>): string | null {
  const activeId = readNonEmptyString(section.activeAccountId)
  if (!activeId || !Array.isArray(section.accounts)) {
    return null
  }
  for (const item of section.accounts) {
    if (!isRecord(item)) {
      continue
    }
    const id = readNonEmptyString(item.id)
    if (id !== activeId) {
      continue
    }
    return (
      readNonEmptyString(item.email) ??
      readNonEmptyString(item.label) ??
      readNonEmptyString(item.name) ??
      id
    )
  }
  return activeId
}

function resolveAccountLabel(
  result: Record<string, unknown>,
  providerKey: string,
  entry: Record<string, unknown>
): string | null {
  const sectionKey = providerKey === 'opencodeGo' ? 'opencode' : providerKey
  const section = result[sectionKey] ?? result[providerKey]
  if (isRecord(section)) {
    const currentAccount = isRecord(section.currentAccount) ? section.currentAccount : null
    const systemDefault = isRecord(section.systemDefault) ? section.systemDefault : null
    const candidate =
      readNonEmptyString(currentAccount?.email) ??
      readNonEmptyString(section.systemDefaultEmail) ??
      readNonEmptyString(systemDefault?.email) ??
      findActiveAccountInList(section)
    const formatted = formatAccountLabel(candidate)
    if (formatted) {
      return formatted
    }
  }

  const usageMetadata = isRecord(entry.usageMetadata) ? entry.usageMetadata : null
  const account = isRecord(usageMetadata?.account) ? usageMetadata.account : null
  const readingAccount = isRecord(usageMetadata?.readingAccount) ? usageMetadata.readingAccount : null
  const metaCandidate =
    readNonEmptyString(account?.email) ??
    readNonEmptyString(account?.id) ??
    readNonEmptyString(readingAccount?.accountId)
  return formatAccountLabel(metaCandidate)
}

function normalizeProviderStatus(
  rawStatus: string | null,
  hasData: boolean
): QuotaProviderStatus {
  if (rawStatus === 'ok' || rawStatus === 'ready') {
    return 'ok'
  }
  if (rawStatus === 'error') {
    return 'error'
  }
  if (rawStatus === 'unavailable') {
    return 'unavailable'
  }
  return hasData ? 'ok' : 'unavailable'
}

function parseProviderEntry(
  result: Record<string, unknown>,
  rawKey: string,
  entry: Record<string, unknown>
): QuotaProviderQuota {
  const providerKey = resolveProviderKey(readNonEmptyString(entry.provider) ?? rawKey) ?? rawKey
  const displayName = getProviderDisplayName(providerKey)
  const planType = readNonEmptyString(entry.planType)
  const accountLabel = resolveAccountLabel(result, providerKey, entry)

  const bucketBars = parseBuckets(entry.buckets)
  const bars = sortQuotaBars(bucketBars.length > 0 ? bucketBars : parseStandardWindows(entry))

  const prepaidText = parsePrepaidBalance(entry.prepaidBalance)
  const apiSpendText = parseApiSpend(entry.apiSpend)
  const usageMetadata = isRecord(entry.usageMetadata) ? entry.usageMetadata : null
  const apiKeyBilling = usageMetadata?.apiKeyBilling === true

  let kind: QuotaProviderKind = 'empty'
  let summaryText: string | null = null
  if (bars.length > 0) {
    kind = 'windows'
    summaryText = prepaidText ?? apiSpendText ?? (apiKeyBilling ? 'API key billing' : null)
  } else if (prepaidText !== null) {
    kind = 'prepaid'
    summaryText = prepaidText
  } else if (apiSpendText !== null) {
    kind = 'api-spend'
    summaryText = apiSpendText
  } else if (apiKeyBilling) {
    kind = 'api-spend'
    summaryText = 'API key billing'
  }

  const hasData = bars.length > 0 || summaryText !== null
  const status = normalizeProviderStatus(readNonEmptyString(entry.status), hasData)
  const rawError = readNonEmptyString(entry.error)
  const errorMessage = rawError ? truncateText(rawError, MAX_ERROR_MESSAGE_CHARS) : null
  const resetCredits = parseResetCredits(entry.rateLimitResetCredits)
  const updatedAt = normalizeEpochMs(entry.updatedAt)

  return {
    providerKey,
    displayName,
    planType,
    accountLabel,
    status,
    errorMessage,
    kind,
    bars,
    summaryText,
    resetCredits,
    updatedAt
  }
}

export function computeTightestSummary(
  providers: Record<string, QuotaProviderQuota>,
  updatedAt: number
): QuotaSummarySnapshot {
  let winnerProvider: QuotaProviderQuota | null = null
  let winnerBar: QuotaWindowBar | null = null

  const orderedKeys = [
    ...CANONICAL_PROVIDER_KEYS.filter((key) => key in providers),
    ...Object.keys(providers).filter(
      (key) => !(CANONICAL_PROVIDER_KEYS as readonly string[]).includes(key)
    )
  ]

  for (const key of orderedKeys) {
    const provider = providers[key]
    if (!provider || provider.status !== 'ok') {
      continue
    }
    for (const bar of provider.bars) {
      if (winnerBar === null) {
        winnerProvider = provider
        winnerBar = bar
        continue
      }
      if (bar.remainingPercent < winnerBar.remainingPercent) {
        winnerProvider = provider
        winnerBar = bar
        continue
      }
      if (
        bar.remainingPercent === winnerBar.remainingPercent &&
        bar.resetsAt !== null &&
        (winnerBar.resetsAt === null || bar.resetsAt < winnerBar.resetsAt)
      ) {
        winnerProvider = provider
        winnerBar = bar
      }
    }
  }

  if (!winnerProvider || !winnerBar) {
    return {
      available: false,
      provider: null,
      windowLabel: null,
      remainingPercent: null,
      resetsAt: null,
      stale: false,
      updatedAt
    }
  }

  return {
    available: true,
    provider: winnerProvider.displayName,
    windowLabel: winnerBar.label,
    remainingPercent: winnerBar.remainingPercent,
    resetsAt: winnerBar.resetsAt,
    stale: false,
    updatedAt
  }
}

/**
 * Parses `orca account list --json` output into normalized provider records and
 * a compact tightest-quota summary for the Status Bar block.
 */
export function parseAccountListRateLimits(
  raw: unknown,
  fetchedAt: number = Date.now()
): ParsedQuotaCache {
  const providers: Record<string, QuotaProviderQuota> = {}
  if (!isRecord(raw)) {
    throw new Error('Invalid quota payload: expected JSON object')
  }
  if (raw.ok === false) {
    const errRec = isRecord(raw.error) ? raw.error : null
    const errMsg =
      (errRec && readNonEmptyString(errRec.message)) ||
      readNonEmptyString(raw.error) ||
      'orca account list returned ok: false'
    throw new Error(errMsg)
  }

  const result = isRecord(raw.result) ? raw.result : raw
  const rateLimits = isRecord(result.rateLimits) ? result.rateLimits : null
  if (!rateLimits) {
    throw new Error('Invalid quota payload: missing rateLimits object')
  }

  const canonicalSet = new Set<string>(CANONICAL_PROVIDER_KEYS)
  for (const [rawKey, entry] of Object.entries(rateLimits)) {
    if (!isRecord(entry)) {
      continue
    }
    // Ignore non-provider metadata objects (e.g. claudeTarget, codexTarget, antigravityTarget).
    const hasProviderField = typeof entry.provider === 'string' && entry.provider.trim().length > 0
    if (!hasProviderField && !canonicalSet.has(rawKey)) {
      continue
    }
    const parsed = parseProviderEntry(result, rawKey, entry)
    providers[parsed.providerKey] = parsed
  }

  return {
    providers,
    tightestSummary: computeTightestSummary(providers, fetchedAt)
  }
}

/**
 * Formats a compact reset countdown such as '3D 18H', '4H 12m', or '28m'.
 */
export function formatCountdown(resetsAt: number | null, nowMs: number): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt) || !Number.isFinite(nowMs)) {
    return null
  }
  const diffMs = resetsAt - nowMs
  if (diffMs < 60_000) {
    return '<1m'
  }
  const totalMinutes = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60

  if (days > 0) {
    return hours > 0 ? `${days}D ${hours}H` : `${days}D`
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}H ${minutes}m` : `${hours}H`
  }
  return `${minutes}m`
}

/**
 * Computes the remaining percentage of a rate-limit cycle (0-100) for the
 * vertical countdown marker `|` on MeterBar.
 */
export function computeTimeRemainingPercent(
  resetsAt: number | null,
  windowMinutes: number | null,
  nowMs: number
): number | null {
  if (
    resetsAt === null ||
    windowMinutes === null ||
    !Number.isFinite(resetsAt) ||
    !Number.isFinite(windowMinutes) ||
    windowMinutes <= 0 ||
    !Number.isFinite(nowMs)
  ) {
    return null
  }
  const windowMs = windowMinutes * 60_000
  const remainingMs = resetsAt - nowMs
  return roundOneDecimal(clampPercent((remainingMs / windowMs) * 100))
}
