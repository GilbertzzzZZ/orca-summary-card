/**
 * Data contracts for Block 5 (Quota): local active account provider limits,
 * multi-bucket windows, prepaid/API spend rows, and read-only reset credits.
 */

import type { QuotaSummarySnapshot } from '../../core/block-contract.ts'

export type QuotaDisplayMode = 'remaining' | 'used'

export interface QuotaWindowBar {
  readonly id: string
  readonly label: string
  readonly usedPercent: number
  readonly remainingPercent: number
  readonly windowMinutes: number | null
  readonly resetsAt: number | null
  readonly resetDescription: string | null
}

export interface QuotaResetCredits {
  readonly availableCount: number
  readonly nextExpiresAt: number | null
}

export type QuotaProviderStatus = 'ok' | 'error' | 'unavailable'
export type QuotaProviderKind = 'windows' | 'prepaid' | 'api-spend' | 'empty'

export interface QuotaProviderQuota {
  readonly providerKey: string
  readonly displayName: string
  readonly planType: string | null
  readonly accountLabel: string | null
  readonly status: QuotaProviderStatus
  readonly errorMessage: string | null
  readonly kind: QuotaProviderKind
  readonly bars: readonly QuotaWindowBar[]
  readonly summaryText: string | null
  readonly resetCredits: QuotaResetCredits | null
  readonly updatedAt: number | null
}

export interface QuotaSummaryProviderRow {
  readonly providerKey: string
  readonly displayName: string
  readonly tightestRemainingPercent: number | null
  readonly resetsAt: number | null
  readonly summaryText: string | null
}

export type QuotaBlockState =
  | 'provider'
  | 'summary'
  | 'unsupported'
  | 'remote-unavailable'
  | 'loading'

export interface QuotaBlockData {
  readonly state: QuotaBlockState
  readonly scopeHonestyNote: string
  readonly stale: boolean
  readonly fetchedAt: number | null
  readonly activeProvider: QuotaProviderQuota | null
  readonly summaryProviders?: readonly QuotaSummaryProviderRow[]
  readonly unsupportedAgent?: string | null
}

export interface ParsedQuotaCache {
  readonly providers: Record<string, QuotaProviderQuota>
  readonly tightestSummary: QuotaSummarySnapshot
}
