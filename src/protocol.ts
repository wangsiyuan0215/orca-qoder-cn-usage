export type UsageStatus =
  | 'loading'
  | 'ready'
  | 'stale'
  | 'error'
  | 'needs-auth'
  | 'waiting-auth'
  | 'missing-cli'
  | 'not-enterprise'

export type UsageSnapshot = {
  status: UsageStatus
  reason: string | null
  enterpriseName: string | null
  unit: string
  quotaUsed: number | null
  quotaLimit: number | null
  remaining: number | null
  isQuotaExceeded: boolean
  updatedAt: number | null
  refreshing: boolean
  error: string | null
}
