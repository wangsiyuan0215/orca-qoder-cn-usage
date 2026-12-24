import { assert, test } from 'orca/testing'
import { formatCredits, normalizeEnterpriseUsage, usedPercent } from './usage'

test('uses org shared credits and computes exact percentage from used and cap', () => {
  const data = normalizeEnterpriseUsage(
    {
      userType: 'enterprise',
      totalUsagePercentage: 0,
      expiresAt: 1800374400000,
      isQuotaExceeded: false,
      orgResourcePackage: { used: 34, cap: 3000, remaining: 2966, percentage: 1, unit: 'credits' },
      dedicatedResourcePackages: [
        { id: 'p1', name: 'Dedicated A', total: 500, used: 120, remaining: 380, unit: 'credits' }
      ]
    },
    { organizationName: 'Example Org', name: 'user@example.com', subscriptionType: 'Enterprise' }
  )
  assert.ok(data)
  assert.equal(data.quotaName, 'Org shared credits')
  assert.equal(data.quotaUsed, 34)
  assert.equal(data.quotaLimit, 3000)
  assert.equal(data.remaining, 2966)
  assert.equal(data.unit, 'Credits')
  assert.equal(data.enterpriseName, 'Example Org')
  assert.equal(data.buckets.length, 1)
  assert.equal(data.buckets[0]?.name, 'Dedicated A')
  assert.ok(Math.abs(usedPercent(data.quotaUsed, data.quotaLimit) - (34 / 3000) * 100) < 1e-9)
  assert.equal(formatCredits(2966), '2,966')
})

test('falls back to plan quota and collects add-on buckets', () => {
  const data = normalizeEnterpriseUsage(
    {
      userQuota: { total: 200, used: 50, remaining: 150, unit: 'credits' },
      addOnQuota: { total: 1000, used: 100, remaining: 900 }
    },
    null
  )
  assert.ok(data)
  assert.equal(data.quotaName, 'Plan credits')
  assert.equal(data.quotaLimit, 200)
  assert.equal(data.enterpriseName, null)
  assert.equal(data.buckets.length, 1)
  assert.equal(data.buckets[0]?.name, 'Add-on credits')
})

test('returns null when usage payload has no quota figures', () => {
  assert.equal(normalizeEnterpriseUsage({}, {}), null)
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

test('normalizes partial org and plan fields with fallbacks and unit display rules', () => {
  const usedOnlyOrg = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 40, cap: null, remaining: null, unit: 'TOKENS' },
      userQuota: { total: 100, used: 20, remaining: null, unit: 'CREDITS' }
    },
    { organizationName: '   ', name: 123, subscriptionType: 'Team' }
  )
  assert.ok(usedOnlyOrg)
  assert.equal(usedOnlyOrg.quotaLimit, null)
  assert.equal(usedOnlyOrg.remaining, null)
  assert.equal(usedOnlyOrg.unit, 'TOKENS')
  assert.equal(usedOnlyOrg.enterpriseName, null)
  assert.equal(usedOnlyOrg.accountName, null)
  assert.equal(usedOnlyOrg.subscriptionType, 'Team')
  assert.equal(usedOnlyOrg.expiresAt, null)
  assert.equal(usedOnlyOrg.buckets.length, 1)
  assert.equal(usedOnlyOrg.buckets[0]?.total, 100)
  assert.equal(usedOnlyOrg.buckets[0]?.remaining, 80)
  assert.equal(usedOnlyOrg.buckets[0]?.unit, 'Credits')

  const capOnlyOrg = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: undefined, cap: 500, remaining: undefined, unit: '  ' },
      addOnQuota: { total: 0, used: 0, remaining: 0 }
    },
    'not-an-object'
  )
  assert.ok(capOnlyOrg)
  assert.equal(capOnlyOrg.quotaUsed, 0)
  assert.equal(capOnlyOrg.remaining, 500)
  assert.equal(capOnlyOrg.unit, 'Credits')
  assert.equal(capOnlyOrg.buckets.length, 0)

  const planFallbackUsedOnly = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { cap: 'bad', used: NaN },
      userQuota: { total: null, used: 25, remaining: undefined }
    },
    undefined
  )
  assert.ok(planFallbackUsedOnly)
  assert.equal(planFallbackUsedOnly.quotaName, 'Plan credits')
  assert.equal(planFallbackUsedOnly.quotaUsed, 25)
  assert.equal(planFallbackUsedOnly.quotaLimit, null)
  assert.equal(planFallbackUsedOnly.remaining, null)
})

test('includes plan bucket with org main only when plan has positive figures and covers remaining branches', () => {
  const zeroPlan = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 10, cap: 100 },
      userQuota: { total: 0, used: 0 },
      addOnQuota: { total: null, used: 50, remaining: null, unit: 'tokens' }
    },
    {}
  )
  assert.ok(zeroPlan)
  assert.equal(zeroPlan.buckets.length, 1)
  assert.equal(zeroPlan.buckets[0]?.id, 'addOnQuota')
  assert.equal(zeroPlan.buckets[0]?.remaining, null)
  assert.equal(zeroPlan.buckets[0]?.unit, 'tokens')
  assert.equal(zeroPlan.expiresAt, null)
  assert.equal(zeroPlan.isQuotaExceeded, false)

  const usedOnlyPlan = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 10, cap: 100, remaining: 90 },
      userQuota: { total: 0, used: 12, remaining: 99 },
      isQuotaExceeded: true,
      expiresAt: 'soon'
    },
    { organizationName: 'Org', name: 'me', subscriptionType: null }
  )
  assert.ok(usedOnlyPlan)
  assert.equal(usedOnlyPlan.isQuotaExceeded, true)
  assert.equal(usedOnlyPlan.buckets[0]?.id, 'userQuota')
  assert.equal(usedOnlyPlan.buckets[0]?.total, 0)
  assert.equal(usedOnlyPlan.buckets[0]?.remaining, 99)

  const nullTotalPlanBucket = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 10, cap: 100 },
      userQuota: { total: null, used: 5 }
    },
    null
  )
  assert.ok(nullTotalPlanBucket)
  assert.equal(nullTotalPlanBucket.buckets[0]?.total, null)
})

test('handles dedicated resource package shapes and label fallbacks', () => {
  const data = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 5, cap: 100 },
      dedicatedResourcePackages: [
        null,
        'bad',
        [],
        { name: 'empty-numbers' },
        { id: '', name: '', description: 'Fallback Desc', total: 200, used: undefined, remaining: null, unit: 'credits', expiresAt: 123 },
        { id: '', name: '', description: 456, used: 7, total: null, unit: 'custom' },
        { id: 123, description: '  Desc Two  ', total: Infinity, used: 8 },
        { id: '   ', name: '   ', description: 'Ignored', total: 50, used: 1 }
      ]
    },
    { organizationName: 'Real Org', name: 'a@b.c', subscriptionType: 'Enterprise' }
  )
  assert.ok(data)
  assert.equal(data.buckets.length, 4)
  assert.deepEqual(data.buckets[0], {
    id: 'dedicated-4',
    name: 'Fallback Desc',
    used: 0,
    total: 200,
    remaining: 200,
    unit: 'Credits',
    expiresAt: 123
  })
  assert.deepEqual(data.buckets[1], {
    id: 'dedicated-5',
    name: 'Org shared credits',
    used: 7,
    total: null,
    remaining: null,
    unit: 'custom',
    expiresAt: null
  })
  assert.deepEqual(data.buckets[2], {
    id: 'dedicated-6',
    name: 'Desc Two',
    used: 8,
    total: null,
    remaining: null,
    unit: 'Credits',
    expiresAt: null
  })
  assert.deepEqual(data.buckets[3], {
    id: '   ',
    name: 'Org shared credits',
    used: 1,
    total: 50,
    remaining: 49,
    unit: 'Credits',
    expiresAt: null
  })

  const noPacks = normalizeEnterpriseUsage(
    { orgResourcePackage: { used: 1, cap: 2 }, dedicatedResourcePackages: 'none' },
    null
  )
  assert.ok(noPacks)
  assert.equal(noPacks.buckets.length, 0)
})

test('does not push userQuota into buckets when main quota itself is plan quota', () => {
  const data = normalizeEnterpriseUsage(
    {
      userQuota: { total: 100, used: 10 },
      orgResourcePackage: null
    },
    null
  )
  assert.ok(data)
  assert.equal(data.buckets.length, 0)
})

test('covers null used fallbacks and null/empty numeric combinations across quota groups', () => {
  assert.equal(normalizeEnterpriseUsage({ userQuota: {} }, null), null)
  assert.equal(normalizeEnterpriseUsage({ orgResourcePackage: {}, userQuota: {} }, null), null)

  const planUsedMissing = normalizeEnterpriseUsage({ userQuota: { total: 200 } }, null)
  assert.ok(planUsedMissing)
  assert.equal(planUsedMissing.quotaUsed, 0)
  assert.equal(planUsedMissing.remaining, 200)

  const buckets = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 10, cap: 100 },
      userQuota: { total: 0, used: undefined },
      addOnQuota: { total: 300, used: undefined, remaining: undefined }
    },
    null
  )
  assert.ok(buckets)
  assert.equal(buckets.buckets.length, 1)
  assert.equal(buckets.buckets[0]?.id, 'addOnQuota')
  assert.equal(buckets.buckets[0]?.used, 0)
  assert.equal(buckets.buckets[0]?.remaining, 300)

  const addOnZeroAndNullUsed = normalizeEnterpriseUsage(
    {
      userQuota: { total: 50, used: 10 },
      addOnQuota: { total: 0, used: undefined }
    },
    null
  )
  assert.ok(addOnZeroAndNullUsed)
  assert.equal(addOnZeroAndNullUsed.buckets.length, 0)

  const planBucketUsedMissing = normalizeEnterpriseUsage(
    {
      orgResourcePackage: { used: 10, cap: 100 },
      userQuota: { total: 50, used: undefined }
    },
    null
  )
  assert.ok(planBucketUsedMissing)
  assert.equal(planBucketUsedMissing.buckets[0]?.id, 'userQuota')
  assert.equal(planBucketUsedMissing.buckets[0]?.used, 0)
  assert.equal(planBucketUsedMissing.buckets[0]?.remaining, 50)
})
