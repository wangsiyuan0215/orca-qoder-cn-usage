export type UsageStatus =
  | 'loading'
  | 'ready'
  | 'stale'
  | 'error'
  | 'needs-auth'
  | 'waiting-auth'
  | 'missing-cli'
  | 'not-enterprise'

export type CreditBucket = {
  id: string
  name: string
  used: number
  total: number | null
  remaining: number | null
  unit: string
  expiresAt: number | null
}

export type UsageSnapshot = {
  status: UsageStatus
  reason: string | null
  enterpriseName: string | null
  accountName: string | null
  subscriptionType: string | null
  quotaName: string
  unit: string
  quotaUsed: number | null
  quotaLimit: number | null
  remaining: number | null
  expiresAt: number | null
  isQuotaExceeded: boolean
  buckets: CreditBucket[]
  loginUrl: string | null
  updatedAt: number | null
  refreshing: boolean
  error: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'usage.get': { output: UsageSnapshot }
    'usage.refresh': { output: UsageSnapshot }
    'usage.authorize': { output: UsageSnapshot }
    'usage.cancelAuthorize': { output: UsageSnapshot }
  }
  interface PluginPanelEvents {
    'usage.changed': UsageSnapshot
  }
}
