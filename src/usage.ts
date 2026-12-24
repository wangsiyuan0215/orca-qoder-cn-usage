import type { CreditBucket } from './protocol'

type Row = Record<string, unknown>

const isRow = (value: unknown): value is Row =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

function displayUnit(unit: unknown): string {
  if (typeof unit !== 'string' || !unit.trim() || unit.toLowerCase() === 'credits') return 'Credits'
  return unit
}

export type NormalizedUsage = {
  quotaName: string
  unit: string
  quotaUsed: number
  quotaLimit: number | null
  remaining: number | null
  expiresAt: number | null
  isQuotaExceeded: boolean
  buckets: CreditBucket[]
}

export function normalizeEnterpriseUsage(
  usage: unknown,
  account: unknown
): (NormalizedUsage & {
  enterpriseName: string | null
  accountName: string | null
  subscriptionType: string | null
}) | null {
  if (!isRow(usage)) return null

  const org = isRow(usage.orgResourcePackage) ? usage.orgResourcePackage : null
  const plan = isRow(usage.userQuota) ? usage.userQuota : null
  const buckets: CreditBucket[] = []

  let main: { name: string; used: number; total: number | null; remaining: number | null; unit: string } | null = null

  if (org) {
    const cap = finiteOrNull(org.cap)
    const used = finiteOrNull(org.used)
    if (cap != null || used != null) {
      const quotaUsed = used ?? 0
      main = {
        name: 'Org shared credits',
        used: quotaUsed,
        total: cap,
        remaining: finiteOrNull(org.remaining) ?? (cap != null ? Math.max(0, cap - quotaUsed) : null),
        unit: displayUnit(org.unit)
      }
    }
  }

  if (!main && plan) {
    const total = finiteOrNull(plan.total)
    const used = finiteOrNull(plan.used)
    if (total != null || used != null) {
      const quotaUsed = used ?? 0
      main = {
        name: 'Plan credits',
        used: quotaUsed,
        total,
        remaining: finiteOrNull(plan.remaining) ?? (total != null ? Math.max(0, total - quotaUsed) : null),
        unit: displayUnit(plan.unit)
      }
    }
  }

  if (!main) return null

  if (main.name === 'Org shared credits' && plan) {
    const total = finiteOrNull(plan.total)
    const used = finiteOrNull(plan.used)
    if ((total != null && total > 0) || (used != null && used > 0)) {
      const quotaUsed = used ?? 0
      buckets.push({
        id: 'userQuota',
        name: 'Plan credits',
        used: quotaUsed,
        total,
        remaining: finiteOrNull(plan.remaining) ?? (total != null ? Math.max(0, total - quotaUsed) : null),
        unit: displayUnit(plan.unit),
        expiresAt: null
      })
    }
  }

  const addOn = isRow(usage.addOnQuota) ? usage.addOnQuota : null
  if (addOn) {
    const total = finiteOrNull(addOn.total)
    const used = finiteOrNull(addOn.used)
    if ((total != null && total > 0) || (used != null && used > 0)) {
      const quotaUsed = used ?? 0
      buckets.push({
        id: 'addOnQuota',
        name: 'Add-on credits',
        used: quotaUsed,
        total,
        remaining: finiteOrNull(addOn.remaining) ?? (total != null ? Math.max(0, total - quotaUsed) : null),
        unit: displayUnit(addOn.unit),
        expiresAt: null
      })
    }
  }

  if (Array.isArray(usage.dedicatedResourcePackages)) {
    usage.dedicatedResourcePackages.forEach((item, index) => {
      if (!isRow(item)) return
      const total = finiteOrNull(item.total)
      const used = finiteOrNull(item.used)
      if (total == null && used == null) return
      const quotaUsed = used ?? 0
      const label = item.name || item.description
      buckets.push({
        id: typeof item.id === 'string' && item.id ? item.id : `dedicated-${index}`,
        name: typeof label === 'string' && label.trim() ? label.trim() : 'Org shared credits',
        used: quotaUsed,
        total,
        remaining: finiteOrNull(item.remaining) ?? (total != null ? Math.max(0, total - quotaUsed) : null),
        unit: displayUnit(item.unit),
        expiresAt: finiteOrNull(item.expiresAt)
      })
    })
  }

  const acct = isRow(account) ? account : null
  const str = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null

  return {
    quotaName: main.name,
    unit: main.unit,
    quotaUsed: main.used,
    quotaLimit: main.total,
    remaining: main.remaining,
    expiresAt: finiteOrNull(usage.expiresAt),
    isQuotaExceeded: usage.isQuotaExceeded === true,
    buckets,
    enterpriseName: acct ? str(acct.organizationName) : null,
    accountName: acct ? str(acct.name) : null,
    subscriptionType: acct ? str(acct.subscriptionType) : null
  }
}

export function usedPercent(used: number, quotaLimit: number | null): number {
  if (quotaLimit == null || !(quotaLimit > 0)) return 0
  return Math.max(0, (used / quotaLimit) * 100)
}

export function formatCredits(value: number | null | undefined): string {
  return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })
}
