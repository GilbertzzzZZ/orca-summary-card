/**
 * Reads workspace-linked Issue and PR references from Orca via:
 *   `orca reference list --worktree <selector> --json`
 *
 * Remote workspaces never pass `--environment` in v1.
 * Missing `origins` / `sessionId` gracefully fall back to workspace scope (`inCurrentThread = false`).
 * Missing / invalid URLs are normalized to `null` while keeping the read-only label.
 */

import type { ActiveScope } from '../../core/block-contract.ts'
import { isValidGitHubSlug, parseGitHubReferenceUrl } from '../../core/github-cache.ts'
import {
  runOrcaJson as defaultRunOrcaJson,
  withEnvironmentArgs
} from '../../core/orca-cli.ts'
import type {
  GitHubRefTarget,
  NormalizedReference,
  RawOrcaReference,
  RawOrcaReferenceListResponse,
  RawOrcaReferenceOrigin,
  ReferenceKind
} from './types.ts'

export const DEFAULT_REFERENCE_READER_TIMEOUT_MS = 3_000

export interface ReferenceReaderOptions {
  readonly runOrcaJson?: <T>(
    args: readonly string[],
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ) => Promise<T>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export function normalizeWorktreeSelector(workspaceId: string): string {
  if (
    workspaceId.startsWith('identity:') ||
    workspaceId.startsWith('folder:') ||
    workspaceId.startsWith('id:')
  ) {
    return workspaceId
  }
  return `id:${workspaceId}`
}

function sanitizeHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null
    }
    return trimmed
  } catch {
    return null
  }
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string') {
    const match = /^#?(\d+)$/.exec(raw.trim())
    if (match && match[1]) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed
      }
    }
  }
  return null
}

function nonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function inferKind(raw: RawOrcaReference, url: string | null): ReferenceKind | null {
  const candidates = [nonEmptyString(raw.kind), nonEmptyString(raw.type)]
  for (const candidate of candidates) {
    if (!candidate) {
      continue
    }
    const lower = candidate.toLowerCase()
    if (lower === 'issue') {
      return 'issue'
    }
    if (
      lower === 'pr' ||
      lower === 'pull_request' ||
      lower === 'pull-request' ||
      lower === 'pullrequest' ||
      lower === 'mr' ||
      lower === 'merge_request' ||
      lower === 'merge-request'
    ) {
      return 'pr'
    }
  }

  if (url) {
    const ghRef = parseGitHubReferenceUrl(url)
    if (ghRef) {
      return ghRef.kind
    }
    try {
      const pathname = new URL(url).pathname.toLowerCase()
      if (/\/issues\/\d+/.test(pathname)) {
        return 'issue'
      }
      if (/\/pull\/\d+/.test(pathname) || /\/merge_requests\/\d+/.test(pathname)) {
        return 'pr'
      }
    } catch {
      // Ignore URL parsing errors already guarded by sanitizeHttpUrl.
    }
  }

  return null
}

function inferProvider(
  raw: RawOrcaReference,
  url: string | null,
  githubRef: GitHubRefTarget | null
): string {
  const explicit =
    nonEmptyString(raw.provider) ?? nonEmptyString(raw.source) ?? nonEmptyString(raw.platform)
  if (explicit) {
    return explicit.toLowerCase()
  }
  if (githubRef) {
    return 'github'
  }
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase()
      if (host === 'github.com' || host === 'www.github.com') {
        return 'github'
      }
      if (host === 'gitlab.com' || host.includes('gitlab')) {
        return 'gitlab'
      }
      if (host === 'linear.app' || host.endsWith('.linear.app')) {
        return 'linear'
      }
      if (host.endsWith('.atlassian.net') || host.includes('jira')) {
        return 'jira'
      }
      return host
    } catch {
      // Fall through to external.
    }
  }
  return 'external'
}

function extractGitHubSlugFromFields(raw: RawOrcaReference): { owner: string; repo: string } | null {
  const owner = nonEmptyString(raw.owner)
  const repo = nonEmptyString(raw.repo)
  if (owner && repo && isValidGitHubSlug(owner, repo)) {
    return { owner, repo }
  }
  const repository = nonEmptyString(raw.repository) ?? nonEmptyString(raw.repo)
  if (repository && repository.includes('/')) {
    const parts = repository.split('/')
    if (parts.length === 2) {
      const slugOwner = parts[0]?.trim() ?? ''
      const slugRepo = parts[1]?.trim() ?? ''
      if (isValidGitHubSlug(slugOwner, slugRepo)) {
        return { owner: slugOwner, repo: slugRepo }
      }
    }
  }
  return null
}

function extractNumberFromUrl(url: string | null): number | null {
  if (!url) {
    return null
  }
  try {
    const pathname = new URL(url).pathname
    const match = /\/(?:issues|pull|merge_requests)\/(\d+)(?:\/|$)/i.exec(pathname)
    if (match && match[1]) {
      const num = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(num) && num > 0) {
        return num
      }
    }
  } catch {
    // Ignore invalid URL.
  }
  return null
}

function extractGitHubRef(
  raw: RawOrcaReference,
  kind: ReferenceKind,
  url: string | null,
  number: number | null
): GitHubRefTarget | null {
  if (url) {
    const parsed = parseGitHubReferenceUrl(url)
    if (parsed) {
      return parsed
    }
  }

  const explicitProvider = (
    nonEmptyString(raw.provider) ??
    nonEmptyString(raw.source) ??
    nonEmptyString(raw.platform) ??
    ''
  ).toLowerCase()
  const isGitHub =
    explicitProvider === 'github' ||
    (url !== null && /^https?:\/\/(?:www\.)?github\.com\//i.test(url))
  if (!isGitHub || number === null) {
    return null
  }

  const slug = extractGitHubSlugFromFields(raw)
  if (!slug) {
    return null
  }

  return {
    owner: slug.owner,
    repo: slug.repo,
    kind,
    number
  }
}

function matchesCurrentThread(raw: RawOrcaReference, currentSessionId: string | null): boolean {
  if (!currentSessionId || !Array.isArray(raw.origins)) {
    return false
  }
  for (const entry of raw.origins) {
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const origin = entry as RawOrcaReferenceOrigin
    const originSessionId =
      nonEmptyString(origin.sessionId) ??
      nonEmptyString(origin.chatSessionId) ??
      nonEmptyString(origin.threadId)
    if (originSessionId === currentSessionId) {
      return true
    }
  }
  return false
}

function isSerializedTupleOrObject(text: string): boolean {
  return text.startsWith('[') || text.startsWith('{')
}

function buildLabel(
  raw: RawOrcaReference,
  kind: ReferenceKind,
  number: number | null,
  title: string | null,
  fallbackId: string
): string {
  const identifier = nonEmptyString(raw.identifier)
  if (identifier && !isSerializedTupleOrObject(identifier)) {
    if (/^\d+$/.test(identifier)) {
      return `#${identifier}`
    }
    return identifier
  }
  if (number !== null) {
    return `#${number}`
  }
  const keyText = nonEmptyString(raw.key)
  if (keyText && !isSerializedTupleOrObject(keyText)) {
    if (/^\d+$/.test(keyText)) {
      return `#${keyText}`
    }
    return keyText
  }
  if (title) {
    return title
  }
  if (fallbackId && !isSerializedTupleOrObject(fallbackId)) {
    return fallbackId
  }
  return kind === 'pr' ? 'PR' : 'Issue'
}

function buildCanonicalKey(
  kind: ReferenceKind,
  provider: string,
  label: string,
  url: string | null,
  githubRef: GitHubRefTarget | null
): string {
  if (githubRef) {
    return `gh:${githubRef.owner.toLowerCase()}/${githubRef.repo.toLowerCase()}#${githubRef.kind}:${githubRef.number}`
  }
  if (url) {
    return `url:${kind}:${url.toLowerCase()}`
  }
  return `ref:${kind}:${provider.toLowerCase()}:${label.toLowerCase()}`
}

function normalizeSingleReference(
  rawValue: unknown,
  currentSessionId: string | null,
  index: number
): NormalizedReference | null {
  if (!rawValue || typeof rawValue !== 'object') {
    return null
  }
  const raw = rawValue as RawOrcaReference
  const url = sanitizeHttpUrl(raw.url)
  const kind = inferKind(raw, url)
  if (!kind) {
    return null
  }

  const ghFromUrl = url ? parseGitHubReferenceUrl(url) : null
  const number =
    ghFromUrl?.number ??
    parsePositiveInt(raw.number) ??
    parsePositiveInt(raw.identifier) ??
    parsePositiveInt(raw.key) ??
    extractNumberFromUrl(url)

  const githubRef = ghFromUrl ?? extractGitHubRef(raw, kind, url, number)
  const provider = inferProvider(raw, url, githubRef)
  const title = nonEmptyString(raw.title)
  const rawId = nonEmptyString(raw.id) ?? ''
  const label = buildLabel(raw, kind, number, title, rawId)
  const canonicalKey = buildCanonicalKey(kind, provider, label, url, githubRef)
  const id = rawId || canonicalKey || `${kind}-${index}`
  const inCurrentThread = matchesCurrentThread(raw, currentSessionId)

  return {
    id,
    canonicalKey,
    kind,
    provider,
    number,
    label,
    title,
    url,
    inCurrentThread,
    githubRef
  }
}

export async function readWorkspaceReferences(
  scope: ActiveScope,
  options: ReferenceReaderOptions = {}
): Promise<readonly NormalizedReference[]> {
  if (!scope.workspaceId) {
    return []
  }

  const isRemoteHost = scope.isRemote || !scope.hostConfirmedLocal
  if (isRemoteHost && !scope.environmentId) {
    return []
  }

  const runJson = options.runOrcaJson ?? defaultRunOrcaJson
  const selector = scope.worktreeSelector ?? normalizeWorktreeSelector(scope.workspaceId)
  const timeoutMs = options.timeoutMs ?? DEFAULT_REFERENCE_READER_TIMEOUT_MS

  const response = await runJson<RawOrcaReferenceListResponse>(
    withEnvironmentArgs(
      ['reference', 'list', '--worktree', selector, '--json'],
      isRemoteHost ? scope.environmentId : null
    ),
    {
      timeoutMs,
      signal: options.signal
    }
  )

  if (response && typeof response === 'object' && response.ok === false) {
    let errText = nonEmptyString(response.error)
    if (!errText && response.error && typeof response.error === 'object') {
      const errObj = response.error as { message?: unknown; code?: unknown }
      errText = nonEmptyString(errObj.message) ?? nonEmptyString(errObj.code)
    }
    throw new Error(errText ?? 'orca reference list failed')
  }

  const rawList = response?.result?.references
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return []
  }

  const currentSessionId = nonEmptyString(scope.sessionId)
  const deduped = new Map<string, NormalizedReference>()

  for (let i = 0; i < rawList.length; i += 1) {
    const normalized = normalizeSingleReference(rawList[i], currentSessionId, i)
    if (!normalized) {
      continue
    }
    const existing = deduped.get(normalized.canonicalKey)
    if (!existing) {
      deduped.set(normalized.canonicalKey, normalized)
      continue
    }
    deduped.set(normalized.canonicalKey, {
      ...existing,
      inCurrentThread: existing.inCurrentThread || normalized.inCurrentThread,
      url: existing.url ?? normalized.url,
      title: existing.title ?? normalized.title,
      number: existing.number ?? normalized.number,
      githubRef: existing.githubRef ?? normalized.githubRef,
      provider:
        existing.provider !== 'external' ? existing.provider : normalized.provider
    })
  }

  return Array.from(deduped.values())
}
