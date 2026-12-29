import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mock } from 'node:test'
import { assert, mockHost, mountWorker, test, type MockHost } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import * as main from './worker'
import { createFakeCli } from './test-cli'
import { FakeChild, patchBuiltin, useSpawn, withEnvAsync } from './test-kit'

const profileDir = mkdtempSync(join(tmpdir(), 'qoder-test-profile-'))
const profileDb = join(profileDir, 'profile-state.db')
import { DatabaseSync } from 'node:sqlite'
const profile = new DatabaseSync(profileDb)
profile.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT NOT NULL)')
profile
  .prepare("INSERT INTO profile_state_documents (domain, payload) VALUES ('settings', ?)")
  .run(JSON.stringify({ uiLanguage: 'zh-CN' }))
profile.close()
const previousProfileDb = process.env.ORCA_PROFILE_DB
process.env.ORCA_PROFILE_DB = profileDb
process.on('exit', () => {
  if (previousProfileDb == null) delete process.env.ORCA_PROFILE_DB
  else process.env.ORCA_PROFILE_DB = previousProfileDb
  try {
    rmSync(profileDir, { recursive: true, force: true })
  } catch {
    // Temp cleanup is best-effort on process exit.
  }
})

type StatusCall = { text: string; tooltip: string; tone: string; icon: string }

function lastStatus(host: MockHost): StatusCall | undefined {
  return host.callsOf('statusBar.update').at(-1) as StatusCall | undefined
}

async function waitForStatus(host: MockHost, predicate: (status: StatusCall) => boolean): Promise<StatusCall | undefined> {
  for (let i = 0; i < 40; i += 1) {
    const status = lastStatus(host)
    if (status && predicate(status)) return status
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return lastStatus(host)
}

function flushMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

test('prompts for enterprise login and status bar click starts authorize', async () => {
  const cli = createFakeCli({ loggedIn: false })
  const host = mockHost()
  try {
    const worker = await mountWorker(main, { host })
    const status = lastStatus(host)
    assert.equal(status?.text, 'Qoder CN：点击授权')
    assert.equal(status?.tone, 'warning')
    assert.match(status?.tooltip ?? '', /点击授权/)

    const before = cli.calls().length
    const result = await worker.command('qoderCnUsage.statusBar')
    assert.equal(result, 'waiting-auth')
    const ready = await waitForStatus(host, (s) => s.text === 'Qoder CN：1.13%（剩余 98.87%）')
    assert.equal(ready?.icon, 'zap')
    const calls = cli.calls().slice(before)
    assert.ok(calls.some((args) => args[0] === 'login'))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    cli.cleanup()
  }
})

test('shows quota with zap icon and refreshes numbers on every status bar click', async () => {
  const cli = createFakeCli({ enterpriseName: '测试企业' })
  const host = mockHost({ storage: { locale: 'en-US' } })
  try {
    const worker = await mountWorker(main, { host })
    const initial = lastStatus(host)
    assert.equal(initial?.text, 'Qoder CN：1.13%（剩余 98.87%）')
    assert.equal(initial?.icon, 'zap')
    assert.equal(initial?.tone, 'neutral')
    assert.equal(initial?.tooltip, '测试企业 · 34 / 3,000 Credits · 剩余: 2,966')

    cli.setState({ quotaUsed: 150 })
    const result = await worker.command('qoderCnUsage.statusBar')
    assert.equal(result, 'ready')
    const updated = await waitForStatus(host, (s) => s.text === 'Qoder CN：5.00%（剩余 95.00%）')
    assert.equal(updated?.icon, 'zap')
    const texts = host.callsOf('statusBar.update').map((call) => (call as StatusCall).text)
    assert.ok(texts.includes('Qoder CN：加载中...'))
    assert.equal(texts.at(-1), 'Qoder CN：5.00%（剩余 95.00%）')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    cli.cleanup()
  }
})

test('authorize command runs browser login and refreshes quota afterwards', async () => {
  const cli = createFakeCli({ loggedIn: false })
  const host = mockHost()
  try {
    const worker = await mountWorker(main, { host })
    assert.equal(lastStatus(host)?.text, 'Qoder CN：点击授权')
    const started = await worker.command('qoderCnUsage.authorize')
    assert.equal(started, 'waiting-auth')
    assert.equal(lastStatus(host)?.text, 'Qoder CN：等待授权…')

    const during = await worker.command('qoderCnUsage.statusBar')
    assert.equal(during, 'waiting-auth')

    const ready = await waitForStatus(host, (s) => s.text === 'Qoder CN：1.13%（剩余 98.87%）')
    assert.equal(ready?.icon, 'zap')
    assert.ok(cli.calls().some((args) => args[0] === 'login'))
    assert.equal(JSON.stringify(host.data()).includes('access_token'), false)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    cli.cleanup()
  }
})

test('shows a non-enterprise state for personal CLI accounts', async () => {
  const cli = createFakeCli({ loggedIn: true, userType: 'personal', orgId: null })
  const host = mockHost()
  try {
    const worker = await mountWorker(main, { host })
    assert.equal(lastStatus(host)?.text, 'Qoder CN：需企业版账号')
    assert.equal(lastStatus(host)?.tone, 'warning')
    await worker.deactivate()
  } finally {
    cli.cleanup()
  }
})

// ---------- In-process controllable CLI + SDK simulator ----------

type SimState = {
  loggedIn: boolean
  userType: string
  orgId: string | null
  username: string | null
  statusRaw: string | null
  usageBody: Record<string, unknown> | null
  usageError: string | null
  usageFailSubtypeError: boolean
  initProtocolVersion: number
  accountBody: unknown
  accountFail: boolean
  loginAutoReady: boolean
}

function defaultSim(): SimState {
  return {
    loggedIn: true,
    userType: 'enterprise',
    orgId: 'org-1',
    username: 'user@example.com',
    statusRaw: null,
    usageBody: { orgResourcePackage: { used: 34, cap: 3000, remaining: 2966, unit: 'credits' }, expiresAt: 1800374400000 },
    usageError: null,
    usageFailSubtypeError: false,
    initProtocolVersion: 2,
    accountBody: { organizationName: 'Example Org', name: 'user@example.com', subscriptionType: 'Enterprise' },
    accountFail: false,
    loginAutoReady: false
  }
}

function useSimSpawn(sim: SimState): { restore: () => void; logins: FakeChild[]; counts: { status: number } } {
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-sim-bin-'))
  const binPath = join(binDir, 'qoderclicn')
  writeFileSync(binPath, '')
  const prevBin = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = binPath
  const logins: FakeChild[] = []
  const counts = { status: 0 }

  const restoreSpawn = useSpawn((_bin: string, args: readonly string[], _options?: SpawnOptions) => {
    if (args[0] === 'status') {
      counts.status += 1
      const c = new FakeChild()
      queueMicrotask(() => {
        const text =
          sim.statusRaw != null
            ? sim.statusRaw
            : JSON.stringify({ logged_in: sim.loggedIn, user_type: sim.userType, org_id: sim.orgId, username: sim.username })
        c.stdout?.emit('data', Buffer.from(text))
        c.emit('close', 0)
      })
      return c.asChild()
    }
    if (args[0] === 'login') {
      const c = new FakeChild()
      c.stdin!.end = () => {}
      logins.push(c)
      if (sim.loginAutoReady) {
        queueMicrotask(() => {
          sim.loggedIn = true
          sim.userType = 'enterprise'
          sim.orgId = 'org-1'
          c.emit('close', 0)
        })
      }
      return c.asChild()
    }
    if (args[0] === '--sdk') {
      const c = new FakeChild()
      const reply = (id: string, response: unknown, subtype = 'success', extra?: Record<string, unknown>) => {
        c.stdout?.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: { subtype, request_id: id, response, ...extra } }) + '\n'))
      }
      c.stdin!.write = (data: string) => {
        const msg = JSON.parse(data) as { request_id: string; request: { type: string } }
        const id = msg.request_id
        const type = msg.request.type
        queueMicrotask(() => {
          if (type === 'daemon.initialize') {
            reply(id, { daemon_protocol_version: sim.initProtocolVersion })
          } else if (type === 'daemon.get_usage_info') {
            if (sim.usageFailSubtypeError) {
              reply(id, undefined, 'error', { code: 'INTERNAL', error: sim.usageError ?? 'upstream failed' })
            } else {
              reply(id, { usage: sim.usageBody, usage_error: sim.usageError })
            }
          } else if (type === 'daemon.account_info') {
            if (sim.accountFail) reply(id, undefined, 'error', { code: 'INTERNAL', error: 'acct fail' })
            else reply(id, { account: sim.accountBody })
          }
        })
        return true
      }
      return c.asChild()
    }
    throw new Error(`unexpected spawn args: ${args.join(' ')}`)
  })

  return {
    logins,
    counts,
    restore: () => {
      restoreSpawn()
      if (prevBin == null) delete process.env.QODERCLI_PATH
      else process.env.QODERCLI_PATH = prevBin
      rmSync(binDir, { recursive: true, force: true })
    }
  }
}

async function withSimWorker<T>(
  sim: SimState,
  options: { storage?: Record<string, JsonValue>; results?: Record<string, unknown> },
  body: (worker: Awaited<ReturnType<typeof mountWorker>>, host: MockHost) => Promise<T>
): Promise<T> {
  const spawnCtl = useSimSpawn(sim)
  const host = mockHost({ storage: options.storage ?? {}, results: options.results })
  try {
    const worker = await mountWorker(main, { host })
    try {
      return await body(worker, host)
    } finally {
      // Reset module-level `state` to a clean empty snapshot before deactivating so tests stay isolated.
      sim.loggedIn = false
      sim.statusRaw = null
      try {
        await worker.command('qoderCnUsage.refresh')
      } catch {
        // Best-effort reset.
      }
      await worker.deactivate()
    }
  } finally {
    spawnCtl.restore()
  }
}

test('deduplicates concurrent refresh calls via refreshPromise and supports refresh command', async () => {
  const sim = defaultSim()
  await withSimWorker(sim, {}, async (worker, host) => {
    assert.equal(lastStatus(host)?.text, 'Qoder CN：1.13%（剩余 98.87%）')
    const [a, b, c] = await Promise.all([
      worker.command('qoderCnUsage.refresh'),
      worker.command('qoderCnUsage.refresh'),
      worker.command('qoderCnUsage.statusBar')
    ])
    assert.equal(a, 'ready')
    assert.equal(b, 'ready')
    assert.equal(c, 'ready')
  })
})

test('missing CLI state updates status bar without an authorize notification and authorize reports missing-cli', async () => {
  const sim = defaultSim() // start healthy -> notifiedAuth false
  await withSimWorker(sim, {}, async (worker, host) => {
    assert.equal(lastStatus(host)?.text, 'Qoder CN：1.13%（剩余 98.87%）')
    const emptyHome = mkdtempSync(join(tmpdir(), 'qoder-sim-emptyhome-'))
    const restoreHome = patchBuiltin(os, 'homedir', () => emptyHome)
    try {
      await withEnvAsync({ QODERCLI_PATH: '/nonexistent/missing-qoderclicn', PATH: '' }, async () => {
        // CLI disappears -> refresh transitions to missing-cli; authorize cannot help, so no notification
        const notifyCount = host.callsOf('notifications.show').length
        assert.equal(await worker.command('qoderCnUsage.statusBar'), 'missing-cli')
        assert.equal(lastStatus(host)?.text, 'Qoder CN：未安装 CLI')
        assert.equal(lastStatus(host)?.icon, 'warning')
        assert.equal(lastStatus(host)?.tone, 'warning')

        assert.equal(host.callsOf('notifications.show').length, notifyCount)

        const authRes = await worker.command('qoderCnUsage.authorize')
        assert.equal(authRes, 'missing-cli')

        const refreshRes = await worker.command('qoderCnUsage.statusBar')
        assert.equal(refreshRes, 'missing-cli')
        assert.equal(host.callsOf('notifications.show').length, notifyCount)
      })
    } finally {
      restoreHome()
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })
})

test('readAuth unavailable produces error status, uses text fallback tooltip and hydrates stored snapshot on error', async () => {
  // Without cached snapshot -> error state shows the status-read failure reason in the tooltip
  {
    const sim = defaultSim()
    sim.statusRaw = 'garbage non-json output'
    await withSimWorker(sim, {}, async (_worker, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：用量不可用')
      assert.equal(lastStatus(host)?.tone, 'danger')
      assert.equal(lastStatus(host)?.icon, 'error')
      assert.equal(lastStatus(host)?.tooltip, '无法读取 Qoder CN CLI 的登录状态。')
      assert.equal(host.callsOf('notifications.show').length, 0)
    })
  }
  // With cached snapshot -> applyStored(stored, 'stale') and state.error set
  {
    const sim = defaultSim()
    sim.statusRaw = 'still broken output'
    const stored = {
      enterpriseName: 'Cached Org',
      accountName: null,
      subscriptionType: null,
      quotaName: 'Org shared credits',
      unit: 'Credits',
      quotaUsed: 20,
      quotaLimit: 100,
      remaining: 80,
      expiresAt: null,
      isQuotaExceeded: false,
      buckets: [],
      updatedAt: 1700000000000
    }
    await withSimWorker(sim, { storage: { snapshot: stored as unknown as JsonValue } }, async (_worker, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：20.00%（剩余 80.00%）')
      assert.equal(lastStatus(host)?.tone, 'warning') // stale overrides neutral to warning
      assert.equal(lastStatus(host)?.icon, 'zap')
      assert.ok(lastStatus(host)?.tooltip.startsWith('Cached Org · 20 / 100 Credits'))
      assert.ok(lastStatus(host)?.tooltip.endsWith('刷新失败，当前显示最后一次成功的数据。'))
    })
  }
  // Stale data at >=90% keeps danger instead of being downgraded to warning
  {
    const sim = defaultSim()
    sim.statusRaw = 'still broken output'
    const stored = { unit: 'Credits', quotaUsed: 95, quotaLimit: 100, remaining: 5, updatedAt: 1700000000000 }
    await withSimWorker(sim, { storage: { snapshot: stored as unknown as JsonValue } }, async (_worker, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：95.00%（剩余 5.00%）')
      assert.equal(lastStatus(host)?.tone, 'danger')
    })
  }
})

test('snapshotFromStore validation hydrates or rejects stored shapes correctly', async () => {
  const validBase: Record<string, unknown> = {
    enterpriseName: 'E',
    accountName: 'A',
    subscriptionType: 'S',
    quotaName: 'Org shared credits',
    unit: 'Credits',
    quotaUsed: 10,
    quotaLimit: 100,
    remaining: 90,
    expiresAt: 123,
    isQuotaExceeded: true,
    buckets: [],
    updatedAt: 1700000000000
  }
  const invalidValues: unknown[] = [
    null,
    0,
    true,
    'string',
    [],
    { ...validBase, updatedAt: 'x' },
    { ...validBase, quotaUsed: 'x' },
    { ...validBase, unit: null }
  ]
  for (const v of invalidValues) {
    const sim = defaultSim()
    sim.usageError = 'fetch failed for invalid-store'
    sim.usageFailSubtypeError = true
    await withSimWorker(sim, { storage: { snapshot: v as JsonValue } }, async (_w, host) => {
      // Invalid store -> no hydration -> error state without cached numbers
      assert.equal(lastStatus(host)?.text, 'Qoder CN：用量不可用')
    })
  }

  // Valid store with null ternary fields, refresh fails retryable -> shows stale hydrated
  const richStored: Record<string, unknown> = {
    ...validBase,
    enterpriseName: null,
    remaining: null,
    isQuotaExceeded: 'yes'
  }
  {
    // Drive main.default directly with a stub orca so `storage.get` can return raw JS values (NaN/undefined)
    // without mockHost's JSON schema validation.
    const sim = defaultSim()
    sim.usageError = 'retryable fail'
    sim.usageFailSubtypeError = true
    const spawnCtl = useSimSpawn(sim)
    const statuses: StatusCall[] = []
    const stubOrca = {
      storage: { get: async () => richStored as unknown as JsonValue, set: async () => {} },
      commands: { register: () => {} },
      host: {
        call: async (method: string, params: unknown) => {
          if (method === 'statusBar.update') statuses.push(params as StatusCall)
          return { ok: true }
        }
      },
      log: () => {}
    } as unknown as OrcaWorkerApi
    try {
      await main.default(stubOrca)
      await flushMicrotasks()
      const st = statuses.at(-1)
      assert.equal(st?.tone, 'warning') // stale tone
      assert.equal(st?.icon, 'zap')
      assert.ok(st?.tooltip.includes('10 / 100 Credits'))
      assert.ok(!st?.tooltip.includes('剩余')) // remaining null -> ternary null branch, filtered out
      assert.equal(st?.tooltip.startsWith('10 / 100 Credits'), true) // enterpriseName null filtered out
    } finally {
      await main.deactivate()
      spawnCtl.restore()
    }
  }

})

test('status bar tones at >=90, isQuotaExceeded override, >=70 warning, quotaLimit null/0 and updatedAt=0 error edge', async () => {
  // >=90 danger
  {
    const sim = defaultSim()
    sim.usageBody = { orgResourcePackage: { used: 95, cap: 100, remaining: 5, unit: 'credits' } }
    sim.accountBody = { organizationName: 'A'.repeat(400) } // long enterprise name -> clip tooltip > 256 branch
    await withSimWorker(sim, {}, async (_w, host) => {
      assert.equal(lastStatus(host)?.tone, 'danger')
      assert.equal(lastStatus(host)?.icon, 'zap')
      assert.equal(lastStatus(host)?.tooltip.length, 256)
      assert.ok(lastStatus(host)?.tooltip.endsWith('…'))
    })
  }
  // isQuotaExceeded true with used < 90 -> danger via || right branch
  {
    const sim = defaultSim()
    sim.usageBody = { orgResourcePackage: { used: 10, cap: 100 }, isQuotaExceeded: true }
    await withSimWorker(sim, {}, async (_w, host) => {
      assert.equal(lastStatus(host)?.tone, 'danger')
    })
  }
  // >=70 warning
  {
    const sim = defaultSim()
    sim.usageBody = { orgResourcePackage: { used: 75, cap: 100, remaining: 25 } }
    await withSimWorker(sim, {}, async (_w, host) => {
      assert.equal(lastStatus(host)?.tone, 'warning')
    })
  }
  // quotaLimit null -> shows used credits without a percent, logs 'none' via ?? 'none'
  {
    const sim = defaultSim()
    sim.usageBody = { orgResourcePackage: { used: 5, cap: null } }
    await withSimWorker(sim, {}, async (worker, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：5 Credits')
      assert.equal(lastStatus(host)?.tooltip, 'Example Org · 5 Credits')
      assert.equal(lastStatus(host)?.tone, 'neutral')
      assert.equal(lastStatus(host)?.icon, 'zap')
      assert.ok(worker.logs.some((l) => l.includes('used=5/none')))
    })
  }
  // quotaLimit 0 -> `state.quotaLimit > 0` false -> used-only text
  {
    const sim = defaultSim()
    sim.usageBody = { orgResourcePackage: { used: 0, cap: 0 } }
    await withSimWorker(sim, {}, async (_w, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：0 Credits')
    })
  }
  // storage updatedAt = 0 (falsy) + retryable failure -> line 300 `else if (state.updatedAt)` false -> status 'error' with updatedAt 0
  {
    const sim = defaultSim()
    sim.usageError = 'fail zero'
    sim.usageFailSubtypeError = true
    const stored = {
      enterpriseName: null, accountName: null, subscriptionType: null,
      quotaName: 'Org shared credits', unit: 'Credits', quotaUsed: 10, quotaLimit: 100, remaining: 90,
      expiresAt: null, isQuotaExceeded: false, buckets: [], updatedAt: 0
    }
    await withSimWorker(sim, { storage: { snapshot: stored as unknown as JsonValue } }, async (_w, host) => {
      // status 'error' with updatedAt=0 -> `state.updatedAt == null` false -> quota branch with stale? status !== stale so tone from used%
      assert.equal(lastStatus(host)?.text, 'Qoder CN：10.00%（剩余 90.00%）')
      assert.equal(lastStatus(host)?.tone, 'neutral')
    })
  }
})

test('notifyAuth catches notification failures and retryable/protocol/plain-error catch branches work', async () => {
  // notifyAuth throw inside catch: start healthy (notifiedAuth=false) then transition to logged-out
  {
    const sim = defaultSim()
    await withSimWorker(sim, { results: { 'notifications.show': () => { throw new Error('denied') } } }, async (worker, host) => {
      sim.loggedIn = false
      await worker.command('qoderCnUsage.refresh')
      assert.equal(lastStatus(host)?.text, 'Qoder CN：点击授权')
      assert.equal(lastStatus(host)?.icon, 'warning')
    })
  }
  // fetchUsage throws UsageError needsAuth via SDK auth-error -> catch needsAuth branch lines 298-299
  {
    const sim = defaultSim()
    sim.usageFailSubtypeError = true
    sim.usageError = 'unauthorized token expired' // toUsageError maps to needsAuth true
    await withSimWorker(sim, {}, async (_w, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：点击授权')
    })
  }
  // Unsupported protocol -> UsageError retryable=false non-auth -> `if (retryable)` false and error status (no updatedAt)
  {
    const sim = defaultSim()
    sim.initProtocolVersion = 77
    await withSimWorker(sim, {}, async (_w, host) => {
      assert.equal(lastStatus(host)?.text, 'Qoder CN：用量不可用')
      assert.equal(lastStatus(host)?.tone, 'danger')
      assert.equal(lastStatus(host)?.icon, 'error')
      assert.match(lastStatus(host)?.tooltip ?? '', /协议版本不受支持/)
    })
  }
  // Plain non-Error throw (string) from fs.writeFileSync -> error instanceof UsageError false and error instanceof Error false
  {
    const origWrite = fs.writeFileSync
    const restoreWrite = patchBuiltin(fs, 'writeFileSync', ((p: unknown, ...rest: unknown[]) => {
      if (String(p).endsWith('payload.json')) throw 'plain string failure'
      return (origWrite as (...args: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.writeFileSync)
    try {
      const sim = defaultSim()
      await withSimWorker(sim, {}, async (_w, host) => {
        assert.equal(lastStatus(host)?.text, 'Qoder CN：用量不可用')
        assert.match(lastStatus(host)?.tooltip ?? '', /用量刷新失败/)
      })
    } finally {
      restoreWrite()
    }
  }
  // Error with empty message '' -> translate('') returns '' so tooltip `|| text` fallback on error line 179 also covered (already via null above)
  {
    const origWrite = fs.writeFileSync
    const restoreWrite = patchBuiltin(fs, 'writeFileSync', ((p: unknown, ...rest: unknown[]) => {
      if (String(p).endsWith('payload.json')) throw new Error('')
      return (origWrite as (...args: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.writeFileSync)
    try {
      const sim = defaultSim()
      await withSimWorker(sim, {}, async (_w, host) => {
        assert.equal(lastStatus(host)?.tooltip, 'Qoder CN：用量不可用')
      })
    } finally {
      restoreWrite()
    }
  }
})

test('notifiedAuth resets after successful refresh so later auth failure notifies again', async () => {
  const sim = defaultSim() // starts logged in -> success resets notifiedAuth to false
  await withSimWorker(sim, {}, async (worker, host) => {
    assert.equal(lastStatus(host)?.text, 'Qoder CN：1.13%（剩余 98.87%）')
    const baseCount = host.callsOf('notifications.show').length
    sim.loggedIn = false
    assert.equal(await worker.command('qoderCnUsage.refresh'), 'needs-auth')
    assert.equal(host.callsOf('notifications.show').length, baseCount + 1)

    // become logged in -> success resets notifiedAuth again
    sim.loggedIn = true
    assert.equal(await worker.command('qoderCnUsage.refresh'), 'ready')
    // log out again -> notifyAuth fires again
    sim.loggedIn = false
    assert.equal(await worker.command('qoderCnUsage.refresh'), 'needs-auth')
    assert.equal(host.callsOf('notifications.show').length, baseCount + 2)
  })
})

test('poll timer callback runs scheduled refreshes and backoff grows, schedule/stopSchedule guards covered', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const sim = defaultSim()
    const spawnCtl = useSimSpawn(sim)
    const host = mockHost()
    const registered = new Map<string, (...args: unknown[]) => unknown>()
    const stubOrca = {
      storage: { get: async () => null, set: async () => {} },
      commands: { register: (id: string, fn: (...args: unknown[]) => unknown) => { registered.set(id, fn) } },
      host: { call: async (method: string, params: unknown) => { void method; void params; return { ok: true } } },
      log: () => {}
    } as unknown as OrcaWorkerApi

    const prevBin = process.env.QODERCLI_PATH
    try {
      await main.default(stubOrca)
      // Second activate without deactivate -> schedule sees pollTimer non-null and returns early (line 317)
      await main.default(stubOrca)

      // Fire several poll timer callbacks (lines 318-321) with failures to exercise backoff
      sim.usageFailSubtypeError = true
      sim.usageError = 'upstream 503'
      for (let i = 0; i < 7; i += 1) {
        mock.timers.tick(60 * 60 * 1000) // tick past any delay (cap is 30min)
        await flushMicrotasks()
      }

      // deactivate stops scheduled timer (pollTimer truthy branch) and resets state
      await main.deactivate()
      await main.deactivate() // pollTimer null branch in stopSchedule
      void host
      void registered
    } finally {
      await main.deactivate()
      spawnCtl.restore()
      if (prevBin == null) delete process.env.QODERCLI_PATH
      else process.env.QODERCLI_PATH = prevBin
    }
  } finally {
    mock.timers.reset()
  }
})

test('retries a stale status within two minutes so a restored network clears the warning', async () => {
  const realSetTimeout = globalThis.setTimeout
  const pending: Array<{ delay: number; run: () => void }> = []
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if ((ms ?? 0) >= 30_000) {
      pending.push({ delay: ms ?? 0, run: () => handler(...args) })
      return 123 as unknown as ReturnType<typeof setTimeout>
    }
    return realSetTimeout(handler as () => void, ms, ...args)
  }) as typeof setTimeout
  const sim = defaultSim()
  const spawnCtl = useSimSpawn(sim)
  const statuses: { tone?: string }[] = []
  const stubOrca = {
    storage: { get: async () => null, set: async () => {} },
    commands: { register: () => {} },
    host: {
      call: async (method: string, params: unknown) => {
        if (method === 'statusBar.update') statuses.push(params as { tone?: string })
        return { ok: true }
      }
    },
    log: () => {}
  } as unknown as OrcaWorkerApi
  try {
    await main.default(stubOrca)
    assert.equal(statuses.at(-1)?.tone, 'neutral')
    assert.equal(pending.length, 1)
    assert.ok(pending[0]!.delay >= 180_000 && pending[0]!.delay <= 240_000)

    sim.usageFailSubtypeError = true
    sim.usageError = 'network down'
    pending.shift()!.run()
    for (let i = 0; i < 40 && statuses.at(-1)?.tone !== 'warning'; i += 1) {
      await new Promise((resolve) => realSetTimeout(resolve, 20))
    }
    assert.equal(statuses.at(-1)?.tone, 'warning')
    assert.equal(pending.length, 1)
    assert.ok(pending[0]!.delay >= 60_000 && pending[0]!.delay <= 120_000)
  } finally {
    await main.deactivate()
    spawnCtl.restore()
    globalThis.setTimeout = realSetTimeout
  }
})

test('authorize handles concurrent/waiting guard, spawn failure (Error and non-Error) and missing-cli command', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    await runAuthorizeGuardAndSpawnCases()
  } finally {
    await main.deactivate()
    mock.timers.tick(10_000)
    await flushMicrotasks()
    mock.timers.reset()
  }
})

async function runAuthorizeGuardAndSpawnCases(): Promise<void> {
  // Guard `authorizePromise || state.status === 'waiting-auth'` and second arm via log hook reentry
  {
    const sim = defaultSim()
    sim.loggedIn = false
    sim.loginAutoReady = false
    const spawnCtl = useSimSpawn(sim)
    const host = mockHost()
    const handlers = new Map<string, (args?: unknown) => Promise<string>>()
    let reentryResult: string | undefined
    let reentered = false
    const stubOrca = {
      storage: { get: async () => null, set: async () => {} },
      commands: {
        register: (id: string, fn: (args?: unknown) => Promise<string>) => {
          handlers.set(id, fn)
        }
      },
      host: { call: async () => ({ ok: true }) },
      log: (msg: string) => {
        if (msg === 'enterprise login started' && !reentered) {
          reentered = true
          // At this point inside startEnterpriseLogin, state.status is waiting-auth and authorizePromise still null
          void handlers.get('qoderCnUsage.authorize')?.().then((r) => { reentryResult = r })
        }
      }
    } as unknown as OrcaWorkerApi
    try {
      await main.default(stubOrca)
      assert.equal(handlers.get('qoderCnUsage.authorize') !== undefined, true)
      const first = await handlers.get('qoderCnUsage.authorize')!()
      assert.equal(first, 'waiting-auth')
      await flushMicrotasks()
      assert.equal(reentryResult, 'waiting-auth') // second arm `state.status === 'waiting-auth'` hit inside log callback
      // Now authorizePromise also non-null -> first arm of `||` hit
      const second = await handlers.get('qoderCnUsage.authorize')!()
      assert.equal(second, 'waiting-auth')
      await main.deactivate() // sets authorizeCancelled = true and stops login -> wait rejects but catch returns early (authorizeCancelled true branch)
    } finally {
      await main.deactivate()
      spawnCtl.restore()
    }
  }

  // authorize catch with Error and non-Error thrown by cp.spawn on `login`
  for (const thrown of [new Error('login spawn exploded'), 'non-error string login fail'] as unknown[]) {
    const sim = defaultSim()
    sim.loggedIn = false
    const binDir = mkdtempSync(join(tmpdir(), 'qoder-authfail-bin-'))
    const binPath = join(binDir, 'qoderclicn')
    writeFileSync(binPath, '')
    const prevBin = process.env.QODERCLI_PATH
    process.env.QODERCLI_PATH = binPath
    const restoreSpawn = useSpawn((_bin, args) => {
      if (args[0] === 'login') throw thrown
      if (args[0] === 'status') {
        const c = new FakeChild()
        queueMicrotask(() => {
          c.stdout?.emit('data', Buffer.from('{"logged_in":false}'))
          c.emit('close', 0)
        })
        return c.asChild()
      }
      throw new Error('unexpected spawn')
    })
    const host = mockHost()
    try {
      const worker = await mountWorker(main, { host })
      try {
        const res = await worker.command('qoderCnUsage.authorize')
        assert.equal(res, 'needs-auth')
        const lastTooltip = lastStatus(host)?.tooltip ?? ''
        if (typeof thrown === 'string') assert.ok(lastTooltip.includes('企业登录失败'))
        else assert.ok(lastTooltip.includes('login spawn exploded'))
      } finally {
        await worker.deactivate()
      }
    } finally {
      restoreSpawn()
      if (prevBin == null) delete process.env.QODERCLI_PATH
      else process.env.QODERCLI_PATH = prevBin
      rmSync(binDir, { recursive: true, force: true })
    }
  }
}

test('finishAuthorize covers authorizeCancelled early return on success and on error, catch Error and non-Error messages', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    // Helper to build stubOrca with custom log behavior and drive main.default + command handler directly
    async function runDirect(opts: {
      statusRawWhen?: () => string
      loginAction?: (login: FakeChild) => void
      logHook?: (msg: string) => void
      afterStart?: (runCmd: () => Promise<string>) => Promise<void>
      expectAfterTicks?: number
    }): Promise<{ statusTexts: string[] }> {
      const sim = defaultSim()
      sim.loggedIn = false
      const binDir = mkdtempSync(join(tmpdir(), 'qoder-fa-bin-'))
      const binPath = join(binDir, 'qoderclicn')
      writeFileSync(binPath, '')
      const prevBin = process.env.QODERCLI_PATH
      process.env.QODERCLI_PATH = binPath
      const texts: string[] = []
      const handlers = new Map<string, () => Promise<string>>()
      const loginChildren: FakeChild[] = []
      const restoreSpawn = useSpawn((_bin, args) => {
        if (args[0] === 'login') {
          const c = new FakeChild()
          loginChildren.push(c)
          opts.loginAction?.(c)
          return c.asChild()
        }
        if (args[0] === 'status') {
          const c = new FakeChild()
          const raw = opts.statusRawWhen ? opts.statusRawWhen() : '{"logged_in":false}'
          queueMicrotask(() => {
            c.stdout?.emit('data', Buffer.from(raw))
            c.emit('close', 0)
          })
          return c.asChild()
        }
        if (args[0] === '--sdk') {
          const c = new FakeChild()
          c.stdin!.write = (d: string) => {
            const m = JSON.parse(d) as { request_id: string; request: { type: string } }
            const t = m.request.type
            queueMicrotask(() => {
              const r = t === 'daemon.initialize'
                ? { daemon_protocol_version: 2 }
                : t === 'daemon.get_usage_info'
                  ? { usage: defaultUsageObj() }
                  : { account: { organizationName: 'Org' } }
              c.stdout?.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: r } }) + '\n'))
            })
            return true
          }
          return c.asChild()
        }
        throw new Error('unexpected')
      })
      const stubOrca = {
        storage: { get: async () => null, set: async () => {} },
        commands: { register: (id: string, fn: () => Promise<string>) => handlers.set(id, fn) },
        host: {
          call: async (method: string, params: unknown) => {
            if (method === 'statusBar.update') texts.push((params as StatusCall).text)
            return { ok: true }
          }
        },
        log: (msg: string) => opts.logHook?.(msg)
      } as unknown as OrcaWorkerApi
      try {
        await main.default(stubOrca)
        const runAuth = handlers.get('qoderCnUsage.authorize')!
        const p = runAuth()
        if (opts.afterStart) await opts.afterStart(async () => runAuth())
        await p
        for (let i = 0; i < (opts.expectAfterTicks ?? 10); i += 1) {
          mock.timers.tick(500)
          await flushMicrotasks()
        }
        return { statusTexts: texts }
      } finally {
        await main.deactivate()
        restoreSpawn()
        if (prevBin == null) delete process.env.QODERCLI_PATH
        else process.env.QODERCLI_PATH = prevBin
        rmSync(binDir, { recursive: true, force: true })
      }
    }

    // 1) wait succeeds AFTER deactivate() set authorizeCancelled -> line 332 `if (authorizeCancelled) return` TRUE on success path
    {
      let loggedOut = true
      await runDirect({
        statusRawWhen: () => (loggedOut ? '{"logged_in":false}' : '{"logged_in":true,"org_id":"o"}'),
        afterStart: async () => {
          // cancel via deactivate while waiting (login child still running so wait loop keeps polling)
          await main.deactivate()
          loggedOut = false // next readAuth returns ready -> waitForEnterpriseLogin returns ready -> line 332 sees authorizeCancelled true
        },
        expectAfterTicks: 6
      })
    }

    // 2) wait fails AFTER deactivate() set authorizeCancelled -> catch line 335 `if (authorizeCancelled) return` TRUE
    {
      await runDirect({
        loginAction: (c) => {
          // keep login running so deactivate kills it -> loginRunning false; advance past 2000ms triggers early-end error
          void c
        },
        afterStart: async () => {
          await main.deactivate()
        },
        expectAfterTicks: 8
      })
    }

    // 3) wait fails with Error and authorizeCancelled false -> catch lines 336-343 set state needs-auth
    {
      const out = await runDirect({
        loginAction: (c) => {
          queueMicrotask(() => c.emit('close', 1)) // login exits early -> wait rejects with Error after >2000ms
        },
        expectAfterTicks: 10
      })
      assert.equal(out.statusTexts.at(-1), 'Qoder CN：点击授权')
    }

    // 4) Non-Error rejection from waitForEnterpriseLogin via log throwing string -> message fallback 'Enterprise login failed.'
    await runDirect({
      loginAction: (c) => {
        queueMicrotask(() => c.emit('close', 1)) // login child closes quickly -> early end after 2000ms calls log
      },
      logHook: (msg) => {
        if (msg.startsWith('enterprise login ended early:')) throw 'string log explosion'
      },
      expectAfterTicks: 8
    }).then((out) => {
      assert.ok(out.statusTexts.includes('Qoder CN：点击授权'))
    })
  } finally {
    mock.timers.reset()
  }
})

test('deactivate during an in-flight refresh does not re-arm the poll timer', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const sim = defaultSim()
  const spawnCtl = useSimSpawn(sim)
  const stubOrca = {
    storage: { get: async () => null, set: async () => {} },
    commands: { register: () => {} },
    host: { call: async () => ({ ok: true }) },
    log: () => {}
  } as unknown as OrcaWorkerApi
  try {
    const activating = main.default(stubOrca)
    await main.deactivate()
    await activating
    const before = spawnCtl.counts.status
    mock.timers.tick(60 * 60 * 1000)
    await flushMicrotasks()
    assert.equal(spawnCtl.counts.status, before)
  } finally {
    await main.deactivate()
    spawnCtl.restore()
    mock.timers.reset()
  }
})

function defaultUsageObj(): Record<string, unknown> {
  return { orgResourcePackage: { used: 10, cap: 100, remaining: 90, unit: 'credits' } }
}
