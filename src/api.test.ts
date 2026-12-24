import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import os, { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mock } from 'node:test'
import { assert, test } from 'orca/testing'
import { fetchUsage, stopOngoingUsage, UsageError, type FetchedUsage } from './api'
import { createFakeCli } from './test-cli'
import { FakeChild, patchBuiltin, useSpawn, withEnvAsync } from './test-kit'

test('reads enterprise credits and organization name through the CLI sdk protocol', async () => {
  const cli = createFakeCli()
  try {
    const data = await fetchUsage()
    assert.equal(data.quotaUsed, 34)
    assert.equal(data.quotaLimit, 3000)
    assert.equal(data.remaining, 2966)
    assert.equal(data.enterpriseName, 'Example Org')
  } finally {
    cli.cleanup()
  }
})

test('maps daemon auth errors to needs-auth and upstream errors to retryable', async () => {
  const cli = createFakeCli({ mode: 'auth-error' })
  try {
    await assert.rejects(() => fetchUsage(), (error: unknown) => {
      assert.ok(error instanceof UsageError)
      assert.equal(error.needsAuth, true)
      return true
    })
    cli.setState({ mode: 'usage-error' })
    await assert.rejects(() => fetchUsage(), (error: unknown) => {
      assert.ok(error instanceof UsageError)
      assert.equal(error.needsAuth, false)
      assert.equal(error.retryable, true)
      return true
    })
  } finally {
    cli.cleanup()
  }
})

type LineHandler = (msg: Record<string, unknown>, child: FakeChild) => void

function respond(child: FakeChild, requestId: string, response: unknown, subtype = 'success', extra?: Record<string, unknown>): void {
  const body: Record<string, unknown> = { subtype, request_id: requestId, response, ...extra }
  child.stdout?.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: body }) + '\n'))
}

const defaultUsage = { orgResourcePackage: { used: 10, cap: 100, remaining: 90, unit: 'credits' } }

function defaultHandler(
  msg: Record<string, unknown>,
  child: FakeChild,
  overrides?: { init?: unknown; usageBody?: unknown; account?: unknown; accountMode?: 'ok' | 'error' | 'null-body' }
): void {
  const id = msg.request_id as string
  const req = (msg.request ?? {}) as Record<string, unknown>
  const method = String(req.type || '').replace('daemon.', '')
  if (method === 'initialize') {
    respond(child, id, overrides && 'init' in overrides ? overrides.init : { daemon_protocol_version: 2 })
  } else if (method === 'get_usage_info') {
    if (overrides && 'usageBody' in overrides) {
      respond(child, id, { usage: overrides.usageBody })
    } else {
      respond(child, id, { usage: defaultUsage })
    }
  } else if (method === 'account_info') {
    if (overrides?.accountMode === 'error') respond(child, id, undefined, 'error', { code: 'INTERNAL', error: 'account boom' })
    else if (overrides?.accountMode === 'null-body') respond(child, id, undefined)
    else respond(child, id, { account: overrides && 'account' in overrides ? overrides.account : { organizationName: 'Org', name: 'me' } })
  }
}

async function runFetch(
  handler: LineHandler,
  customize?: (c: FakeChild) => void
): Promise<{ result?: FetchedUsage; error?: unknown; child: FakeChild; payloadDirs: string[] }> {
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-api-bin-'))
  const binPath = join(binDir, 'qoderclicn')
  writeFileSync(binPath, '')
  const prevBin = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = binPath
  let child: FakeChild | undefined
  const payloadDirs: string[] = []
  const restoreSpawn = useSpawn((_bin, _args, options) => {
    const env = (options.env ?? {}) as Record<string, string | undefined>
    const payloadFile = env.QODER_SDK_AUTH_PAYLOAD_FILE
    if (payloadFile) payloadDirs.push(dirname(payloadFile))
    child = new FakeChild()
    child.stdin!.write = (data: string) => {
      handler(JSON.parse(data) as Record<string, unknown>, child!)
      return true
    }
    customize?.(child)
    return child.asChild()
  })
  try {
    const result = await fetchUsage()
    return { result, child: child!, payloadDirs }
  } catch (error) {
    return { error, child: child ?? new FakeChild(), payloadDirs }
  } finally {
    restoreSpawn()
    if (prevBin == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = prevBin
    try {
      rmSync(binDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup.
    }
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

test('handles noisy/partial stdout frames, stderr data and account variants', async () => {
  const { result, error, payloadDirs } = await runFetch((msg, child) => {
    const id = msg.request_id as string
    const req = msg.request as Record<string, unknown>
    if (req.type === 'daemon.initialize') {
      child.stdout?.emit(
        'data',
        Buffer.from(
          '\n   \r\n{bad json\nnull\nfalse\n123\n"hello"\n[1,2]\n{"type":"keep_alive"}\n{"type":"control_response","response":null}\n{"type":"control_response","response":{"request_id":42}}\n{"type":"control_response","response":{"request_id":"nope"}}\n'
        )
      )
      const full = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { daemon_protocol_version: 2 } } }) + '\r\n'
      child.stdout?.emit('data', Buffer.from(full.slice(0, 25)))
      child.stdout?.emit('data', Buffer.from(full.slice(25)))
      child.stderr?.emit('data', Buffer.from('notice: ok\n'))
      child.stderr?.emit('data', Buffer.from('x'.repeat(5000)))
    } else if (req.type === 'daemon.get_usage_info') {
      respond(child, id, { usage: { orgResourcePackage: { used: 5, cap: null, unit: 'credits' } } })
    } else if (req.type === 'daemon.account_info') {
      respond(child, id, { account: { organizationName: 'Org A', name: 'u' } })
    }
  })
  assert.equal(error, undefined)
  assert.equal(result?.quotaUsed, 5)
  assert.equal(result?.quotaLimit, null)
  assert.equal(result?.enterpriseName, 'Org A')
  assert.ok(payloadDirs.length > 0)
  assert.ok(payloadDirs.every((d) => !existsSync(d)))
})

test('resolves object and non-object bodies safely for init, usage and account responses', async () => {
  for (const initBody of [undefined, null, 'str', [1], 42]) {
    const { result, error } = await runFetch((msg, child) => defaultHandler(msg, child, { init: initBody }))
    assert.equal(error, undefined)
    assert.equal(result?.quotaUsed, 10)
  }
  const { result } = await runFetch((msg, child) => {
    const id = msg.request_id as string
    const req = msg.request as Record<string, unknown>
    if (req.type === 'daemon.initialize') {
      child.stdout?.emit('data', Buffer.from(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id } }) + '\n'))
    } else {
      defaultHandler(msg, child, { account: 'not-an-object' })
    }
  })
  assert.equal(result?.enterpriseName, null)

  const errAcct = await runFetch((msg, child) => defaultHandler(msg, child, { accountMode: 'error' }))
  assert.equal(errAcct.error, undefined)
  assert.equal(errAcct.result?.enterpriseName, null)

  const nullAcctBody = await runFetch((msg, child) => defaultHandler(msg, child, { accountMode: 'null-body' }))
  assert.equal(nullAcctBody.result?.enterpriseName, null)

  const missingAcct = await runFetch((msg, child) => defaultHandler(msg, child, { account: null }))
  assert.equal(missingAcct.result?.enterpriseName, null)
})

test('rejects unsupported protocol versions and malformed usage payloads', async () => {
  const proto = await runFetch((msg, child) => defaultHandler(msg, child, { init: { daemon_protocol_version: 99 } }))
  assert.ok(proto.error instanceof UsageError)
  assert.equal(proto.error.message, 'Unsupported Qoder CLI protocol.')
  assert.equal(proto.error.retryable, false)

  const strUsage = await runFetch((msg, child) => defaultHandler(msg, child, { usageBody: 'nope' }))
  assert.ok(strUsage.error instanceof UsageError)
  assert.match(strUsage.error.message, /No usage returned/)

  const arrUsage = await runFetch((msg, child) => defaultHandler(msg, child, { usageBody: [] }))
  assert.ok(arrUsage.error instanceof UsageError)
  assert.match(arrUsage.error.message, /No usage returned/)

  const emptyObjUsage = await runFetch((msg, child) => defaultHandler(msg, child, { usageBody: {} }))
  assert.ok(emptyObjUsage.error instanceof UsageError)
  assert.equal(emptyObjUsage.error.message, 'Qoder CLI returned no enterprise quota figures.')

  const noUsageWithErr = await runFetch((msg, child) => {
    const id = msg.request_id as string
    const req = msg.request as Record<string, unknown>
    if (req.type === 'daemon.get_usage_info') respond(child, id, { usage: null, usage_error: 'specific upstream failure' })
    else defaultHandler(msg, child)
  })
  assert.ok(noUsageWithErr.error instanceof UsageError)
  assert.match(noUsageWithErr.error.message, /specific upstream failure/)
})

test('maps error codes/messages, auth variants and sanitizes detail text', async () => {
  const authMessages = [
    'daemon auth is not initialized',
    'Not Logged In',
    'Unauthorized',
    'Unauthorised request',
    'HTTP 401',
    'error 403',
    'login required',
    'token expired',
    'token is invalid',
    'invalid access token here',
    'no valid credentials'
  ]
  for (const text of authMessages) {
    const { error } = await runFetch((msg, child) => {
      if ((msg.request as Record<string, unknown>).type === 'daemon.get_usage_info') {
        respond(child, msg.request_id as string, undefined, 'error', { code: 'E_AUTH', error: text })
      } else defaultHandler(msg, child)
    })
    assert.ok(error instanceof UsageError, text)
    assert.equal(error.needsAuth, true, text)
    assert.equal(error.retryable, false)
  }

  const nonStr = await runFetch((msg, child) => {
    if ((msg.request as Record<string, unknown>).type === 'daemon.get_usage_info') {
      respond(child, msg.request_id as string, undefined, 'error', { code: 123, error: 456 })
    } else defaultHandler(msg, child)
  })
  assert.ok(nonStr.error instanceof UsageError)
  assert.equal(nonStr.error.message, 'Usage refresh failed.')

  const codeOnly = await runFetch((msg, child) => {
    if ((msg.request as Record<string, unknown>).type === 'daemon.get_usage_info') {
      respond(child, msg.request_id as string, undefined, 'error', { code: 'E_BUSY', error: '' })
    } else defaultHandler(msg, child)
  })
  assert.ok(codeOnly.error instanceof UsageError)
  assert.equal(codeOnly.error.message, 'Usage request failed: E_BUSY')

  const longSecret = 'a'.repeat(40)
  const messy = `  fail  at https://example.com/a?token=123   with ${longSecret}   ${'z'.repeat(300)}  `
  const cleaned = await runFetch((msg, child) => {
    if ((msg.request as Record<string, unknown>).type === 'daemon.get_usage_info') {
      respond(child, msg.request_id as string, undefined, 'error', { code: 'INTERNAL', error: messy })
    } else defaultHandler(msg, child)
  })
  assert.ok(cleaned.error instanceof UsageError)
  assert.ok(cleaned.error.message.startsWith('Usage request failed: fail at <url> with <redacted>'))
  assert.ok(cleaned.error.message.length <= 'Usage request failed: '.length + 160)
  assert.ok(!cleaned.error.message.includes('https://'))
  assert.ok(!cleaned.error.message.includes(longSecret))

  const usageUnauthorized = await runFetch((msg, child) => {
    const id = msg.request_id as string
    const req = msg.request as Record<string, unknown>
    if (req.type === 'daemon.get_usage_info') respond(child, id, { usage: null, usage_error: '401 unauthorized token' })
    else defaultHandler(msg, child)
  })
  assert.ok(usageUnauthorized.error instanceof UsageError)
  assert.equal(usageUnauthorized.error.needsAuth, true)
})

test('throws missing CLI error before spawning when qoderclicn is absent', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'qoder-api-empty-home-'))
  const restoreHome = patchBuiltin(os, 'homedir', () => emptyHome)
  const restoreSpawn = useSpawn(() => {
    throw new Error('should not spawn')
  })
  try {
    await withEnvAsync({ QODERCLI_PATH: undefined, PATH: '' }, async () => {
      await assert.rejects(() => fetchUsage(), (e: unknown) => {
        assert.ok(e instanceof UsageError)
        assert.equal(e.message, 'Qoder CN CLI (qoderclicn) is not installed.')
        assert.equal(e.retryable, false)
        assert.equal(e.needsAuth, false)
        return true
      })
    })
  } finally {
    restoreSpawn()
    restoreHome()
    rmSync(emptyHome, { recursive: true, force: true })
  }
})

test('handles payload write failure, chmod failure, spawn throw and rm cleanup failure', async () => {
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-api-spawnthrow-'))
  const binPath = join(binDir, 'qoderclicn')
  writeFileSync(binPath, '')
  const prevBin = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = binPath
  try {
    const origWrite = fs.writeFileSync
    const restoreWrite = patchBuiltin(fs, 'writeFileSync', ((p: unknown, ...rest: unknown[]) => {
      if (String(p).endsWith('payload.json')) throw new Error('disk full')
      return (origWrite as (...args: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.writeFileSync)
    try {
      await assert.rejects(() => fetchUsage(), /disk full/)
    } finally {
      restoreWrite()
    }

    const origChmod = fs.chmodSync
    const restoreChmod = patchBuiltin(fs, 'chmodSync', ((p: unknown, ...rest: unknown[]) => {
      if (String(p).endsWith('payload.json')) throw new Error('chmod denied')
      return (origChmod as (...args: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.chmodSync)
    try {
      const { result, error } = await runFetch((msg, child) => defaultHandler(msg, child))
      assert.equal(error, undefined)
      assert.equal(result?.quotaUsed, 10)
    } finally {
      restoreChmod()
    }

    const restoreSpawnThrow = patchBuiltin(
      (await import('node:child_process')).default,
      'spawn',
      (() => {
        throw new Error('spawn sync failure')
      }) as never
    )
    try {
      await assert.rejects(() => fetchUsage(), (e: unknown) => {
        assert.ok(e instanceof UsageError)
        assert.equal(e.message, 'Could not start Qoder CN CLI.')
        return true
      })
    } finally {
      restoreSpawnThrow()
    }

    const origRm = fs.rmSync
    const restoreRm = patchBuiltin(fs, 'rmSync', ((p: unknown, ...rest: unknown[]) => {
      if (String(p).includes('qoder-cn-usage-')) throw new Error('busy dir')
      return (origRm as (...args: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.rmSync)
    try {
      const { result, error } = await runFetch((msg, child) => defaultHandler(msg, child))
      assert.equal(error, undefined)
      assert.equal(result?.quotaUsed, 10)
    } finally {
      restoreRm()
    }
  } finally {
    if (prevBin == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = prevBin
    rmSync(binDir, { recursive: true, force: true })
  }
})

test('handles child exit and error events, failAll dedup and post-close events', async () => {
  const exitAuth = await runFetch((_msg, child) => {
    child.stderr?.emit('data', Buffer.from('auth token missing'))
    child.exitCode = 1
    child.emit('exit', 1)
  })
  assert.ok(exitAuth.error instanceof UsageError)
  assert.equal(exitAuth.error.message, 'Qoder CN CLI exited before returning usage (check CLI login).')
  assert.equal(exitAuth.error.retryable, true)
  exitAuth.child.emit('error', new Error('late error'))
  exitAuth.child.emit('exit', 1)

  const exitPlain = await runFetch((_msg, child) => {
    child.signalCode = 'SIGKILL'
    child.emit('exit', null, 'SIGKILL')
  })
  assert.ok(exitPlain.error instanceof UsageError)
  assert.equal(exitPlain.error.message, 'Qoder CN CLI exited before returning usage.')
  assert.equal(exitPlain.child.killed.length, 0)

  const errEvent = await runFetch((_msg, child) => {
    child.emit('error', new Error('pipe broke'))
    child.emit('error', new Error('pipe broke again'))
  })
  assert.ok(errEvent.error instanceof UsageError)
  assert.equal(errEvent.error.message, 'Could not start Qoder CN CLI.')

  // failure set after initialize resolved: next request() rejects via `if (failure)` early branch
  const failBeforeNext = await runFetch((msg, child) => {
    if ((msg.request as Record<string, unknown>).type === 'daemon.initialize') {
      respond(child, msg.request_id as string, { daemon_protocol_version: 2 })
      child.exitCode = 1
      child.emit('exit', 1)
    }
  })
  assert.ok(failBeforeNext.error instanceof UsageError)
  assert.equal(failBeforeNext.error.message, 'Qoder CN CLI exited before returning usage.')

  // late 'exit' with closing=true branch already covered by emit after settle; also explicit exitCode=0 skip kill path
  const exitedClean = await runFetch((msg, child) => defaultHandler(msg, child), (c) => {
    c.exitCode = 0
  })
  assert.equal(exitedClean.error, undefined)
  assert.equal(exitedClean.child.killed.length, 0)
})

test('rejects when stdin missing or unwritable and handles stdin.end throw plus pending cleanup on write throw', async () => {
  const nullStdin = await runFetch(() => {}, (c) => {
    c.stdin = null
  })
  assert.ok(nullStdin.error instanceof UsageError)
  assert.equal(nullStdin.error.message, 'Qoder CN CLI exited before returning usage.')

  const unwritable = await runFetch(() => {}, (c) => {
    c.stdin!.writable = false
  })
  assert.ok(unwritable.error instanceof UsageError)
  assert.equal(unwritable.error.message, 'Qoder CN CLI exited before returning usage.')

  // EPIPE on stdin (CLI died after initialize) must reject instead of crashing the worker.
  const epipe = await runFetch((msg, child) => {
    const req = msg.request as Record<string, unknown>
    if (req.type === 'daemon.initialize') defaultHandler(msg, child)
    else queueMicrotask(() => child.stdin!.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })))
  })
  assert.ok(epipe.error instanceof UsageError)
  assert.equal(epipe.error.retryable, true)
  assert.equal(epipe.error.message, 'Qoder CN CLI exited before returning usage.')

  const writeThrows = await runFetch(() => {}, (c) => {
    c.stdin!.write = () => {
      throw new Error('EPIPE write failed')
    }
    c.stdin!.end = () => {
      throw new Error('pipe already destroyed')
    }
  })
  assert.ok(writeThrows.error instanceof Error)
  assert.equal((writeThrows.error as Error).message, 'EPIPE write failed')

  const endThrows = await runFetch((msg, child) => defaultHandler(msg, child), (c) => {
    c.stdin!.end = () => {
      throw new Error('end failed')
    }
  })
  assert.equal(endThrows.error, undefined)
  assert.equal(endThrows.result?.quotaUsed, 10)
})

test('handles missing stdout/stderr optional chains via init timeout', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const pending = runFetch(() => {}, (c) => {
      c.stdout = null
      c.stderr = null
    })
    mock.timers.tick(20_000)
    await flushMicrotasks()
    const out = await pending
    assert.ok(out.error instanceof UsageError)
    assert.equal(out.error.message, 'Usage request timed out.')
  } finally {
    mock.timers.reset()
  }
})

test('covers request timeouts for init, usage and account, plus already-resolved timer guard', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const initTimeout = runFetch(() => {})
    mock.timers.tick(20_000)
    await flushMicrotasks()
    const initOut = await initTimeout
    assert.ok(initOut.error instanceof UsageError)
    assert.equal(initOut.error.message, 'Usage request timed out.')
    assert.equal(initOut.error.retryable, true)

    const usageTimeout = runFetch((msg, child) => {
      if ((msg.request as Record<string, unknown>).type === 'daemon.initialize') {
        respond(child, msg.request_id as string, { daemon_protocol_version: 2 })
      }
    })
    mock.timers.tick(20_000)
    await flushMicrotasks()
    mock.timers.tick(25_000)
    await flushMicrotasks()
    const usageOut = await usageTimeout
    assert.ok(usageOut.error instanceof UsageError)
    assert.equal(usageOut.error.message, 'Usage request timed out.')

    const acctTimeout = runFetch((msg, child) => {
      const req = msg.request as Record<string, unknown>
      if (req.type === 'daemon.initialize') respond(child, msg.request_id as string, { daemon_protocol_version: 2 })
      else if (req.type === 'daemon.get_usage_info') respond(child, msg.request_id as string, { usage: defaultUsage })
    })
    mock.timers.tick(20_000)
    await flushMicrotasks()
    mock.timers.tick(25_000)
    await flushMicrotasks()
    mock.timers.tick(10_000)
    await flushMicrotasks()
    const acctOut = await acctTimeout
    assert.equal(acctOut.error, undefined)
    assert.equal(acctOut.result?.quotaUsed, 10)
    assert.equal(acctOut.result?.enterpriseName, null)

    // Stale timer callback after request already removed from pending (`!pending.has(id)` true branch)
    const savedClear = globalThis.clearTimeout
    globalThis.clearTimeout = (() => {}) as typeof clearTimeout
    try {
      const stale = await runFetch((msg, child) => defaultHandler(msg, child))
      assert.equal(stale.error, undefined)
      globalThis.clearTimeout = savedClear
      mock.timers.tick(60_000)
      assert.equal(stale.result?.quotaUsed, 10)
    } finally {
      globalThis.clearTimeout = savedClear
    }
  } finally {
    mock.timers.reset()
  }
})

test('covers SIGTERM/SIGKILL escalation timers and stopOngoingUsage', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    // Kill throws on both SIGTERM and SIGKILL (both catches), timers fire SIGKILL after 1.5s
    const killThrow = await runFetch((msg, child) => defaultHandler(msg, child), (c) => {
      c.onKill = () => {
        throw new Error('kill refused')
      }
    })
    assert.equal(killThrow.error, undefined)
    mock.timers.tick(1500)
    assert.ok(killThrow.child.killed.includes('SIGTERM'))
    assert.ok(killThrow.child.killed.includes('SIGKILL'))

    // SIGTERM causes exitCode=0 -> inner timer skips SIGKILL (`child.exitCode === null` false)
    const exitedBeforeKill = await runFetch((msg, child) => defaultHandler(msg, child), (c) => {
      c.onKill = (sig) => {
        if (sig === 'SIGTERM') c.exitCode = 0
      }
    })
    assert.equal(exitedBeforeKill.error, undefined)
    mock.timers.tick(1500)
    assert.ok(!exitedBeforeKill.child.killed.includes('SIGKILL'))

    // signalCode set with exitCode null -> inner `child.signalCode === null` false branch
    const sigSet = await runFetch((msg, child) => defaultHandler(msg, child), (c) => {
      c.onKill = (sig) => {
        if (sig === 'SIGTERM') c.signalCode = 'SIGTERM'
      }
    })
    assert.equal(sigSet.error, undefined)
    mock.timers.tick(1500)
    assert.ok(!sigSet.child.killed.includes('SIGKILL'))

    // stopOngoingUsage kills active pending children and clears set; kill throw inside stopOngoingUsage caught
    const throwKill = await runFetchNeverResolve(true)
    assert.equal(throwKill, true)
  } finally {
    mock.timers.reset()
  }
})

async function runFetchNeverResolve(throwOnKill: boolean): Promise<boolean> {
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-api-active-'))
  const binPath = join(binDir, 'qoderclicn')
  writeFileSync(binPath, '')
  const prevBin = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = binPath
  const kids: FakeChild[] = []
  const restoreSpawn = useSpawn(() => {
    const c = new FakeChild()
    c.onKill = () => {
      if (throwOnKill) throw new Error('already exited')
      c.exitCode = 0
    }
    kids.push(c)
    return c.asChild()
  })
  try {
    const p = fetchUsage().catch(() => 'timed-out')
    stopOngoingUsage()
    stopOngoingUsage() // empty set path
    const allKilled = kids.every((k) => k.killed.length >= 1)
    // Release pending promise via timeout
    mock.timers.tick(20_000)
    await flushMicrotasks()
    await p
    return allKilled
  } finally {
    restoreSpawn()
    if (prevBin == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = prevBin
    rmSync(binDir, { recursive: true, force: true })
  }
}
