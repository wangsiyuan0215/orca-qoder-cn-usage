import { assert, test } from 'orca/testing'
import { formatCredits, normalizeEnterpriseUsage, usedPercent } from './usage'

test('uses org shared credits and computes exact percentage from used and cap', () => {
  const data = normalizeEnterpriseUsage(
    {
      userType: 'enterprise',
      totalUsagePercentage: 0,
      isQuotaExceeded: false,
      orgResourcePackage: { used: 34, cap: 3000, remaining: 2966, percentage: 1, unit: 'credits' },
      userQuota: { total: 200, used: 50 }
    },
    { organizationName: '  Example Org  ', name: 'user@example.com' }
  )
  assert.deepEqual(data, {
    unit: 'Credits',
    quotaUsed: 34,
    quotaLimit: 3000,
    remaining: 2966,
    isQuotaExceeded: false,
    enterpriseName: 'Example Org'
  })
  assert.ok(Math.abs(usedPercent(34, 3000) - (34 / 3000) * 100) < 1e-9)
  assert.equal(formatCredits(2966), '2,966')
})

test('falls back to plan quota when org package has no numbers', () => {
  const data = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { cap: 'bad', used: NaN },
      userQuota: { total: 200, used: 50, remaining: 150, unit: 'TOKENS' },
      isQuotaExceeded: true
    },
    { organizationName: '   ' }
  )
  assert.deepEqual(data, {
    unit: 'TOKENS',
    quotaUsed: 50,
    quotaLimit: 200,
    remaining: 150,
    isQuotaExceeded: true,
    enterpriseName: null
  })
})

test('fills missing used, cap and remaining values', () => {
  const capOnly = normalizeEnterpriseUsage({ orgResourcePackage: { cap: 500, unit: '  ' } }, 'not-an-object')
  assert.equal(capOnly?.quotaUsed, 0)
  assert.equal(capOnly?.remaining, 500)
  assert.equal(capOnly?.unit, 'Credits')
  assert.equal(capOnly?.enterpriseName, null)

  const usedOnly = normalizeEnterpriseUsage({ userQuota: { total: null, used: 25 } }, { organizationName: 7 })
  assert.equal(usedOnly?.quotaUsed, 25)
  assert.equal(usedOnly?.quotaLimit, null)
  assert.equal(usedOnly?.remaining, null)
  assert.equal(usedOnly?.enterpriseName, null)
})

test('returns null when usage payload has no quota figures', () => {
  assert.equal(normalizeEnterpriseUsage({}, {}), null)
  assert.equal(normalizeEnterpriseUsage({ orgResourcePackage: {}, userQuota: {} }, null), null)
  assert.equal(normalizeEnterpriseUsage(null, null), null)
  assert.equal(normalizeEnterpriseUsage([], []), null)
  assert.equal(normalizeEnterpriseUsage('str', 123), null)
  assert.equal(usedPercent(10, 0), 0)
  assert.equal(usedPercent(10, -5), 0)
  assert.equal(usedPercent(10, null), 0)
  assert.equal(usedPercent(-10, 100), 0)
  assert.equal(formatCredits(null), '0')
  assert.equal(formatCredits(undefined), '0')
  assert.equal(formatCredits(0), '0')
  assert.equal(formatCredits(1234.567), '1,234.57')
})
