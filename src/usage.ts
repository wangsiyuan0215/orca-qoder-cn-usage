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
  enterpriseName: string | null
  unit: string
  quotaUsed: number
  quotaLimit: number | null
  remaining: number | null
  isQuotaExceeded: boolean
}

function readQuota(row: unknown, totalKey: 'cap' | 'total') {
  if (!isRow(row)) return null
  const total = finiteOrNull(row[totalKey])
  const used = finiteOrNull(row.used)
  if (total == null && used == null) return null
  const quotaUsed = used ?? 0
  return {
    unit: displayUnit(row.unit),
    quotaUsed,
    quotaLimit: total,
    remaining: finiteOrNull(row.remaining) ?? (total != null ? Math.max(0, total - quotaUsed) : null)
  }
}

export function normalizeEnterpriseUsage(usage: unknown, account: unknown): NormalizedUsage | null {
  if (!isRow(usage)) return null
  const main = readQuota(usage.orgResourcePackage, 'cap') ?? readQuota(usage.userQuota, 'total')
  if (!main) return null
  const name = isRow(account) ? account.organizationName : null
  return {
    ...main,
    isQuotaExceeded: usage.isQuotaExceeded === true,
    enterpriseName: typeof name === 'string' && name.trim() ? name.trim() : null
  }
}

export function usedPercent(used: number, quotaLimit: number | null): number {
  if (quotaLimit == null || !(quotaLimit > 0)) return 0
  return Math.max(0, (used / quotaLimit) * 100)
}

export function formatCredits(value: number | null | undefined): string {
  return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })
}
