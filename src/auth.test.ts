import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import os, { tmpdir } from 'node:os'
import cp from 'node:child_process'
import { delimiter, join } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mock } from 'node:test'
import { assert, test } from 'orca/testing'
import {
  findQodercli,
  loginBrowserOpenFailed,
  loginRunning,
  loginUrl,
  readAuth,
  redact,
  spawnCli,
  startEnterpriseLogin,
  stopLogin,
  waitForEnterpriseLogin
} from './auth'
import { createFakeCli } from './test-cli'
import { FakeChild, patchBuiltin, setPlatform, useSpawn, withEnv, withEnvAsync } from './test-kit'

test('reads enterprise login status from qoderclicn status json', async () => {
  const cli = createFakeCli({ loggedIn: true, userType: 'enterprise', orgId: 'org-9' })
  try {
    assert.equal(findQodercli(), cli.bin)
    const auth = await readAuth()
    assert.equal(auth.kind, 'ready')
    if (auth.kind === 'ready') assert.equal(auth.orgId, 'org-9')
  } finally {
    cli.cleanup()
  }
})

test('distinguishes logged-out and non-enterprise accounts', async () => {
  const cli = createFakeCli({ loggedIn: false })
  try {
    assert.equal((await readAuth()).kind, 'logged-out')
    cli.setState({ loggedIn: true, userType: 'personal', orgId: null })
    const personal = await readAuth()
    assert.equal(personal.kind, 'not-enterprise')
  } finally {
    cli.cleanup()
  }
})

test('detects browser-open failure text and respects a missing CLI path', async () => {
  assert.equal(loginBrowserOpenFailed('Could not open a browser. Open https://example.com'), true)
  assert.equal(loginBrowserOpenFailed('Starting browser login...'), false)

  const emptyHome = mkdtempSync(join(tmpdir(), 'qoder-empty-home-'))
  const previous = process.env.QODERCLI_PATH
  const previousHome = process.env.HOME
  const previousUserProfile = process.env.USERPROFILE
  const savedPath = process.env.PATH
  process.env.QODERCLI_PATH = '/nonexistent/qoderclicn-should-not-exist'
  process.env.HOME = emptyHome
  process.env.USERPROFILE = emptyHome
  process.env.PATH = '/nonexistent-bin-dir'
  try {
    assert.equal(findQodercli(), null)
    const auth = await readAuth()
    assert.equal(auth.kind, 'missing-cli')
  } finally {
    process.env.PATH = savedPath
    if (previous == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = previous
    if (previousHome == null) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousUserProfile == null) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousUserProfile
    rmSync(emptyHome, { recursive: true, force: true })
  }
})

function touch(filePath: string): string {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, '')
  return filePath
}

test('spawnCli handles win32 cmd/bat quoting, quotes removal, exe and posix branches', () => {
  const calls: Array<{ bin: string; args: readonly string[]; options: SpawnOptions }> = []
  const restore = useSpawn((bin, args, options) => {
    calls.push({ bin, args, options })
    return new FakeChild().asChild()
  })
  try {
    const restoreWin = setPlatform('win32')
    try {
      spawnCli('C:\\q"oder\\qoderclicn.CMD', ['login'], { env: { FOO: '1' } })
      assert.equal(calls[0]?.bin, '"C:\\qoder\\qoderclicn.CMD"')
      assert.equal(calls[0]?.options.shell, true)
      assert.equal(calls[0]?.options.windowsHide, true)
      assert.equal((calls[0]?.options.env as Record<string, string>).FOO, '1')

      spawnCli('qoderclicn.bat', [])
      assert.equal(calls[1]?.options.shell, true)

      spawnCli('qoderclicn.exe', ['status'])
      assert.equal(calls[2]?.bin, 'qoderclicn.exe')
      assert.equal(calls[2]?.options.shell, undefined)
      assert.equal(calls[2]?.options.windowsHide, true)
    } finally {
      restoreWin()
    }

    const restorePosix = setPlatform('darwin')
    try {
      spawnCli('script.cmd', ['a'])
      assert.equal(calls[3]?.bin, 'script.cmd')
      assert.equal(calls[3]?.options.shell, undefined)
    } finally {
      restorePosix()
    }
  } finally {
    restore()
  }
})

test('findQodercli QODERCLI_PATH override variants and empty PATH entries', () => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-home-'))
  const realFile = touch(join(home, 'my-cli'))
  const restoreHome = patchBuiltin(os, 'homedir', () => home)
  try {
    withEnv({ QODERCLI_PATH: undefined, PATH: '' }, () => {
      assert.equal(findQodercli(), null) // empty PATH entry skipped, bundled dir missing -> null
    })
    withEnv({ QODERCLI_PATH: '   ', PATH: undefined }, () => {
      assert.equal(findQodercli(), null) // whitespace override skipped, PATH undefined fallback
    })
    withEnv({ QODERCLI_PATH: join(home, 'does-not-exist'), PATH: delimiter + join(home, 'empty-dir') }, () => {
      assert.equal(findQodercli(), null)
    })
    withEnv({ QODERCLI_PATH: `  ${realFile}  `, PATH: '' }, () => {
      assert.equal(findQodercli(), realFile)
    })
  } finally {
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('findQodercli searches PATH names on win32 and APPDATA npm dir', () => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-home-win-'))
  const d1 = join(home, 'path1')
  const d2 = join(home, 'path2')
  mkdirSync(d1, { recursive: true })
  mkdirSync(d2, { recursive: true })
  touch(join(d1, 'qoderclicn.cmd'))
  touch(join(d2, 'qoderclicn.exe'))
  touch(join(d2, 'qoderclicn'))

  const appdata = join(home, 'roaming')
  touch(join(appdata, 'npm', 'qoderclicn.exe'))

  const restoreHome = patchBuiltin(os, 'homedir', () => home)
  const restoreWin = setPlatform('win32')
  try {
    withEnv({ QODERCLI_PATH: undefined, PATH: `${d1}${delimiter}${d2}` }, () => {
      assert.equal(findQodercli(), join(d1, 'qoderclicn.cmd'))
    })
    withEnv({ QODERCLI_PATH: undefined, PATH: d2 }, () => {
      assert.equal(findQodercli(), join(d2, 'qoderclicn.exe'))
    })
    // APPDATA npm dir used when PATH and .local/bin miss
    withEnv({ QODERCLI_PATH: undefined, PATH: '', APPDATA: appdata }, () => {
      assert.equal(findQodercli(), join(appdata, 'npm', 'qoderclicn.exe'))
    })
    // win32 with APPDATA unset -> skips APPDATA dir and reaches bundled (null here)
    withEnv({ QODERCLI_PATH: undefined, PATH: '', APPDATA: undefined }, () => {
      assert.equal(findQodercli(), null)
    })
  } finally {
    restoreWin()
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('findQodercli finds ~/.local/bin fallback and ignores APPDATA on posix', () => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-home-posix-'))
  const localBin = touch(join(home, '.local', 'bin', 'qoderclicn'))
  const appdata = join(home, 'appdata-posix')
  touch(join(appdata, 'npm', 'qoderclicn'))
  const restoreHome = patchBuiltin(os, 'homedir', () => home)
  const restorePlat = setPlatform('linux')
  try {
    withEnv({ QODERCLI_PATH: undefined, PATH: '', APPDATA: appdata }, () => {
      assert.equal(findQodercli(), localBin)
    })
  } finally {
    restorePlat()
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('findBundledCli filters names, sorts versions numerically and handles existsSync results', () => {
  const home = mkdtempSync(join(tmpdir(), 'qoder-bundled-'))
  const bundleDir = join(home, '.qoder-cn', 'bin', 'qoderclicn')
  mkdirSync(bundleDir, { recursive: true })
  for (const name of [
    'qoderclicn',
    'qoderclicn-1.2.0.txt',
    'qoderclicn-1.2.0.json',
    'qoderclicn-1.2.0.md',
    'qoderclicn-1.2.0.log',
    'random-file',
    'qoderclicn-1.2.1-beta.1',
    'qoderclicn-1.2',
    'qoderclicn-1.2.0',
    'qoderclicn-1.10.0',
    'qoderclicn-9.9.9',
    'qoderclicn-x.y'
  ]) {
    writeFileSync(join(bundleDir, name), '')
  }
  const restoreHome = patchBuiltin(os, 'homedir', () => home)
  try {
    withEnv({ QODERCLI_PATH: undefined, PATH: '' }, () => {
      // Make highest version 9.9.9 "missing" via existsSync so loop advances to next candidate (1.10.0)
      const realExists = fs.existsSync
      const restoreExists = patchBuiltin(fs, 'existsSync', ((p: unknown) => {
        if (String(p).endsWith(`qoderclicn-9.9.9`)) return false
        return realExists(p as string)
      }) as typeof fs.existsSync)
      try {
        assert.equal(findQodercli(), join(bundleDir, 'qoderclicn-1.10.0'))
      } finally {
        restoreExists()
      }

      // All bundled candidates missing on disk -> falls out of loop and returns null
      const restoreNone = patchBuiltin(fs, 'existsSync', (() => false) as typeof fs.existsSync)
      try {
        assert.equal(findQodercli(), null)
      } finally {
        restoreNone()
      }
    })
  } finally {
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

async function readAuthWith(
  spawnImpl: () => FakeChild
): Promise<{ kind: string; reason?: string }> {
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-auth-bin-'))
  const bin = touch(join(binDir, 'qoderclicn'))
  const restoreSpawn = useSpawn(() => spawnImpl().asChild())
  const prev = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = bin
  try {
    const auth = await readAuth()
    return auth as { kind: string; reason?: string }
  } finally {
    if (prev == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = prev
    restoreSpawn()
    rmSync(binDir, { recursive: true, force: true })
  }
}

function stdoutThenClose(output: string | null, code: number | null = 0, extraStderr?: string): () => FakeChild {
  return () => {
    const c = new FakeChild()
    queueMicrotask(() => {
      if (output != null) c.stdout?.emit('data', Buffer.from(output))
      if (extraStderr != null) c.stderr?.emit('data', Buffer.from(extraStderr))
      c.emit('close', code)
    })
    return c
  }
}

test('runCli handles spawn sync throw, error event, settled guard and timeouts', async () => {
  const origSpawn = cp.spawn
  const restoreThrowSpawn = patchBuiltin(cp, 'spawn', (() => {
    throw new Error('sync spawn fail')
  }) as unknown as typeof cp.spawn)
  const prevBin = process.env.QODERCLI_PATH
  const tmpBin = touch(join(tmpdir(), `qoder-sync-bin-${Date.now()}`))
  process.env.QODERCLI_PATH = tmpBin
  try {
    const r = await readAuth()
    assert.equal(r.kind, 'unavailable')
  } finally {
    restoreThrowSpawn()
    if (prevBin == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = prevBin
    rmSync(tmpBin, { force: true })
    void origSpawn
  }

  // error event -> finish(-1), then late close -> settled guard returns early
  const errFirst = await readAuthWith(() => {
    const c = new FakeChild()
    queueMicrotask(() => {
      c.emit('error', new Error('boom'))
      c.emit('close', 1)
    })
    return c
  })
  assert.equal(errFirst.kind, 'unavailable')

  // close with null code -> finish(null); emit late error after settled -> ignored
  const closeNull = await readAuthWith(() => {
    const c = new FakeChild()
    queueMicrotask(() => {
      c.emit('close', null)
      c.emit('error', new Error('late'))
    })
    return c
  })
  assert.equal(closeNull.kind, 'unavailable')

  // timeout timer kills child and resolves null; cover kill throwing inside timeout catch too
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    for (const killThrows of [false, true]) {
      let childRef: FakeChild | undefined
      const binDir = mkdtempSync(join(tmpdir(), 'qoder-to-bin-'))
      const bin = touch(join(binDir, 'qoderclicn'))
      const prev = process.env.QODERCLI_PATH
      process.env.QODERCLI_PATH = bin
      const restoreSpawn = useSpawn(() => {
        const c = new FakeChild()
        if (killThrows) c.onKill = () => { throw new Error('kill error') }
        childRef = c
        return c.asChild()
      })
      try {
        const p = readAuth()
        mock.timers.tick(15_000)
        await new Promise<void>((resolve) => setImmediate(resolve))
        const r = await p
        assert.equal(r.kind, 'unavailable')
        assert.ok(childRef!.killed.includes('SIGTERM'))
      } finally {
        restoreSpawn()
        if (prev == null) delete process.env.QODERCLI_PATH
        else process.env.QODERCLI_PATH = prev
        rmSync(binDir, { recursive: true, force: true })
      }
    }
  } finally {
    mock.timers.reset()
  }
})

test('runCli buffers stderr/stdout and handles missing streams', async () => {
  const bigOut = ' '.repeat(70_000) + '{"logged_in":false}'
  const r = await readAuthWith(stdoutThenClose(bigOut, 0, 'e'.repeat(20_000)))
  assert.equal(r.kind, 'logged-out')

  const noStreams = await readAuthWith(() => {
    const c = new FakeChild()
    c.stdout = null
    c.stderr = null
    queueMicrotask(() => c.emit('close', 0))
    return c
  })
  assert.equal(noStreams.kind, 'unavailable')
})

test('parseJsonObject covers JSON and brace-extraction edge cases', async () => {
  const cases: Array<{ input: string; expectedKind: string }> = [
    { input: '', expectedKind: 'unavailable' },
    { input: '   \n  ', expectedKind: 'unavailable' },
    { input: 'null', expectedKind: 'unavailable' },
    { input: 'false', expectedKind: 'unavailable' },
    { input: '"str"', expectedKind: 'unavailable' },
    { input: '[1,2]', expectedKind: 'unavailable' },
    { input: 'log line\n{"logged_in":true,"user_type":"enterprise","org_id":"o"} trailing', expectedKind: 'ready' },
    { input: 'no braces here', expectedKind: 'unavailable' },
    { input: 'open { without close', expectedKind: 'unavailable' },
    { input: '{ broken json }', expectedKind: 'unavailable' },
    { input: '{"logged_in":1}', expectedKind: 'logged-out' }
  ]
  for (const c of cases) {
    const r = await readAuthWith(stdoutThenClose(c.input))
    assert.equal(r.kind, c.expectedKind, c.input)
  }
})

test('readAuth classification covers username/orgId presence combinations', async () => {
  const cases: Array<{ json: Record<string, unknown>; kind: string; username?: string | null; orgId?: string | null }> = [
    { json: { logged_in: false }, kind: 'logged-out' },
    { json: { logged_in: true, user_type: 'enterprise', username: 42, org_id: 7 }, kind: 'ready', username: null, orgId: null },
    { json: { logged_in: true, user_type: 'enterprise', username: '', org_id: '' }, kind: 'ready', username: null, orgId: null },
    { json: { logged_in: true, user_type: 'personal', org_id: 'org-7', username: 'u@x' }, kind: 'ready', username: 'u@x', orgId: 'org-7' },
    { json: { logged_in: true, user_type: 'personal', org_id: null, username: '' }, kind: 'not-enterprise', username: null }
  ]
  for (const c of cases) {
    const r = await readAuthWith(stdoutThenClose(JSON.stringify(c.json)))
    assert.equal(r.kind, c.kind)
    if ('username' in c) assert.equal((r as { username?: string | null }).username, c.username ?? null)
    if ('orgId' in c) assert.equal((r as { orgId?: string | null }).orgId, c.orgId ?? null)
  }
})

test('redact strips urls and long token-like strings', () => {
  const out = redact('open https://qoder.com.cn/login?x=1 key=' + 'z'.repeat(35))
  assert.ok(out.includes('<url>'))
  assert.ok(out.includes('<redacted>'))
  assert.ok(!out.includes('https://'))
})

type LoginEnv = {
  children: FakeChild[]
  browserCalls: Array<{ bin: string; args: readonly string[] }>
  logs: string[]
  unrefs: number
}

function setupLoginSpawn(): { env: LoginEnv; restore: () => void } {
  const env: LoginEnv = { children: [], browserCalls: [], logs: [], unrefs: 0 }
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-login-bin-'))
  const bin = touch(join(binDir, 'qoderclicn'))
  const prev = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = bin
  const restoreSpawn = useSpawn((spawnBin, args, options) => {
    if (spawnBin === 'open' || spawnBin === 'xdg-open' || (spawnBin === 'cmd' && args[0] === '/c')) {
      env.browserCalls.push({ bin: spawnBin, args })
      return { unref() { env.unrefs += 1 } } as unknown as ChildProcess
    }
    void options
    const c = new FakeChild()
    env.children.push(c)
    return c.asChild()
  })
  return {
    env,
    restore: () => {
      stopLogin()
      restoreSpawn()
      if (prev == null) delete process.env.QODERCLI_PATH
      else process.env.QODERCLI_PATH = prev
      rmSync(binDir, { recursive: true, force: true })
    }
  }
}

test('startEnterpriseLogin throws when CLI is missing and deduplicates concurrent runs', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'qoder-empty-login-home-'))
  const restoreHome = patchBuiltin(os, 'homedir', () => emptyHome)
  try {
    await withEnvAsync({ QODERCLI_PATH: undefined, PATH: '' }, async () => {
      await assert.rejects(() => startEnterpriseLogin(() => {}), /not installed/)
    })
  } finally {
    restoreHome()
    rmSync(emptyHome, { recursive: true, force: true })
  }

  const { env, restore } = setupLoginSpawn()
  try {
    const logs: string[] = []
    await startEnterpriseLogin((m) => logs.push(m))
    assert.equal(loginRunning(), true)
    assert.ok(logs.includes('enterprise login started'))
    await startEnterpriseLogin((m) => logs.push(m)) // already running -> early return
    assert.equal(env.children.length, 1)
    const child = env.children[0]!
    child.emit('close', 0)
    assert.equal(loginRunning(), false)
    assert.ok(logs.includes('enterprise login exited code=0'))
  } finally {
    restore()
  }
})

test('extractLoginUrl filters junk URLs, strips punctuation, picks oauth or last URL and never persists logs', async () => {
  // Case A: non-http junk only -> loginUrl null
  {
    const { env, restore } = setupLoginSpawn()
    try {
      const logs: string[] = []
      await startEnterpriseLogin((m) => logs.push(m))
      env.children[0]!.stdout?.emit('data', Buffer.from('open http://example.com and https://alicdn.com/a.js https://github.com/a https://npmjs.org/b\n'))
      assert.equal(loginUrl(), null)
      env.children[0]!.emit('close', null)
      assert.ok(logs.includes('enterprise login exited code=null'))
    } finally {
      restore()
    }
  }

  // Case B: non-matching OAuth regex -> falls back to last URL
  {
    const { env, restore } = setupLoginSpawn()
    try {
      await startEnterpriseLogin(() => {})
      env.children[0]!.stdout?.emit('data', Buffer.from('https://qoder.com.cn/account/page\n'))
      assert.equal(loginUrl(), 'https://qoder.com.cn/account/page')
    } finally {
      restore()
    }
  }

  // Case C: login URL present without browser failure -> no fallback openBrowser; >32KB slice
  {
    const { env, restore } = setupLoginSpawn()
    try {
      await startEnterpriseLogin(() => {})
      env.children[0]!.stderr?.emit('data', Buffer.from('x'.repeat(40_000) + 'sign in at https://qoder.com.cn/sign-in?state=1\n'))
      assert.equal(loginUrl(), 'https://qoder.com.cn/sign-in?state=1')
      assert.equal(env.browserCalls.length, 0)
    } finally {
      restore()
    }
  }
})

test('fallback openBrowser runs once per platform when CLI cannot open browser and handles open failures', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const restorePlat = setPlatform(platform)
    const { env, restore } = setupLoginSpawn()
    try {
      startEnterpriseLogin(() => {})
      const child = env.children[0]!
      child.stdout?.emit('data', Buffer.from('Starting browser login...\n'))
      assert.equal(env.browserCalls.length, 0)

      child.stdout?.emit('data', Buffer.from('Could not open a browser. Open https://qoder.com.cn/oauth/authorize?state=abc123).\n'))
      assert.equal(env.browserCalls.length, 1)
      assert.equal(loginUrl(), 'https://qoder.com.cn/oauth/authorize?state=abc123')
      if (platform === 'win32') {
        assert.equal(env.browserCalls[0]?.bin, 'cmd')
        assert.deepEqual(env.browserCalls[0]?.args, ['/c', 'start', '', 'https://qoder.com.cn/oauth/authorize?state=abc123'])
      } else if (platform === 'darwin') {
        assert.equal(env.browserCalls[0]?.bin, 'open')
      } else {
        assert.equal(env.browserCalls[0]?.bin, 'xdg-open')
      }
      assert.equal(env.unrefs, 1)

      // Second failure output does not open browser again
      child.stdout?.emit('data', Buffer.from('failed to open browser again https://qoder.com.cn/oauth/authorize?state=abc123\n'))
      assert.equal(env.browserCalls.length, 1)
    } finally {
      restore()
      restorePlat()
    }
  }
})

test('openBrowser swallows spawn/unref errors and login child error events update state', async () => {
  const binDir = mkdtempSync(join(tmpdir(), 'qoder-login-err-bin-'))
  const bin = touch(join(binDir, 'qoderclicn'))
  const prev = process.env.QODERCLI_PATH
  process.env.QODERCLI_PATH = bin
  const kids: FakeChild[] = []
  let openThrowMode: 'spawn' | 'unref' = 'spawn'
  const restoreSpawn = useSpawn((spawnBin, args) => {
    if (spawnBin === 'open') {
      if (openThrowMode === 'spawn') throw new Error('open spawn failed')
      return { unref() { throw new Error('unref failed') } } as unknown as ChildProcess
    }
    void args
    const c = new FakeChild()
    kids.push(c)
    return c.asChild()
  })
  try {
    for (const mode of ['spawn', 'unref'] as const) {
      openThrowMode = mode
      const logs: string[] = []
      await startEnterpriseLogin((m) => logs.push(m))
      const child = kids[kids.length - 1]!
      child.stderr?.emit('data', Buffer.from('Could not open a browser https://qoder.com.cn/login\n'))
      assert.ok(loginUrl()?.includes('qoder.com.cn'))
      // child error with code clears loginChild (error.code truthy branch)
      child.emit('error', Object.assign(new Error('boom'), { code: 'EACCES' }))
      assert.ok(logs.some((l) => l.includes('enterprise login spawn error: EACCES')))
      assert.equal(loginRunning(), false)
      // late close on already-cleared child -> loginChild !== child false branch
      child.emit('close', null)
    }

    // error without code -> 'unknown' fallback; and stopLogin catch when kill throws
    const logs: string[] = []
    await startEnterpriseLogin((m) => logs.push(m))
    const c2 = kids[kids.length - 1]!
    c2.emit('error', new Error('no code'))
    assert.ok(logs.some((l) => l.includes('enterprise login spawn error: unknown')))

    await startEnterpriseLogin(() => {})
    const c3 = kids[kids.length - 1]!
    c3.onKill = () => { throw new Error('already dead') }
    stopLogin()
    assert.equal(loginRunning(), false)
    stopLogin() // loginChild null -> skips kill
  } finally {
    restoreSpawn()
    if (prev == null) delete process.env.QODERCLI_PATH
    else process.env.QODERCLI_PATH = prev
    rmSync(binDir, { recursive: true, force: true })
  }
})

test('waitForEnterpriseLogin handles already-logged-in and immediate ready return', async () => {
  const { env, restore } = setupLoginSpawn()
  try {
    // already logged in output -> throws specific error and stops login
    await startEnterpriseLogin(() => {})
    env.children[0]!.stdout?.emit('data', Buffer.from('Already logged in as someone@example.com. Run "qoder logout" first.\n'))
    await assert.rejects(() => waitForEnterpriseLogin(() => {}), /CLI is already signed in/)
    assert.equal(loginRunning(), false)

    // status returns ready immediately (default timeoutMs)
    await startEnterpriseLogin(() => {})
    const loginChild = env.children[0]!
    const restoreLoginChild = loginChild
    void restoreLoginChild
    const restoreSpawn = useSpawn((_bin, args) => {
      if (args[0] === 'status') {
        const c = new FakeChild()
        queueMicrotask(() => {
          c.stdout?.emit('data', Buffer.from('{"logged_in":true,"user_type":"enterprise","org_id":"o","username":"u"}\n'))
          c.emit('close', 0)
        })
        return c.asChild()
      }
      return loginChild.asChild()
    })
    try {
      const ready = await waitForEnterpriseLogin(() => {})
      assert.equal(ready.kind, 'ready')
      assert.ok(loginChild.killed.includes('SIGTERM'))
    } finally {
      restoreSpawn()
    }
  } finally {
    restore()
  }
})

test('waitForEnterpriseLogin covers poll intervals, early exit failure and early exit ready paths', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    // 1) Early exit after >2000ms with readAuth still logged-out -> throws 'Enterprise login did not finish.'
    {
      const { env, restore } = setupLoginSpawn()
      try {
        const logs: string[] = []
        await startEnterpriseLogin(() => {})
        const loginChild = env.children[0]!
        const restoreStatus = useSpawn((bin, args) => {
          if (args[0] === 'status') {
            const c = new FakeChild()
            queueMicrotask(() => {
              c.stdout?.emit('data', Buffer.from('{"logged_in":false}'))
              c.emit('close', 0)
            })
            return c.asChild()
          }
          return loginChild.asChild()
        })
        try {
          loginChild.stdout?.emit('data', Buffer.from('token ' + 'a'.repeat(50) + ' https://qoder.com.cn/x\n'))
          loginChild.emit('close', 1) // login process exits early -> loginRunning() false
          const p = waitForEnterpriseLogin((m) => logs.push(m), 30_000).catch((e: unknown) => e as Error)
          for (let i = 0; i < 7; i += 1) {
            mock.timers.tick(400)
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
          const err = await p
          assert.ok(err instanceof Error)
          assert.equal((err as Error).message, 'Enterprise login did not finish.')
          assert.ok(logs.some((l) => l.startsWith('enterprise login ended early:') && l.includes('<url>')))
        } finally {
          restoreStatus()
        }
      } finally {
        restore()
      }
    }

    // 2) Early exit after >2000ms where later readAuth returns ready -> returns auth at line 269
    {
      const { env, restore } = setupLoginSpawn()
      try {
        await startEnterpriseLogin(() => {})
        const loginChild = env.children[0]!
        let statusCount = 0
        const restoreStatus = useSpawn((bin, args) => {
          if (args[0] === 'status') {
            statusCount += 1
            const ready = statusCount >= 5
            const c = new FakeChild()
            queueMicrotask(() => {
              c.stdout?.emit('data', Buffer.from(ready ? '{"logged_in":true,"org_id":"o"}' : '{"logged_in":false}'))
              c.emit('close', 0)
            })
            return c.asChild()
          }
          return loginChild.asChild()
        })
        try {
          loginChild.emit('close', 0)
          const p = waitForEnterpriseLogin(() => {}, 30_000).catch((e: unknown) => e)
          for (let i = 0; i < 7; i += 1) {
            mock.timers.tick(400)
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
          const res = (await p) as { kind: string }
          assert.equal(res.kind, 'ready')
        } finally {
          restoreStatus()
        }
      } finally {
        restore()
      }
    }

    // 3) Timeout expiry: login stays running, readAuth logged out -> loop exits and throws timed out
    {
      const { env, restore } = setupLoginSpawn()
      try {
        await startEnterpriseLogin(() => {})
        const loginChild = env.children[0]!
        const restoreStatus = useSpawn((bin, args) => {
          if (args[0] === 'status') {
            const c = new FakeChild()
            queueMicrotask(() => {
              c.stdout?.emit('data', Buffer.from('{"logged_in":false}'))
              c.emit('close', 0)
            })
            return c.asChild()
          }
          return loginChild.asChild()
        })
        try {
          const p = waitForEnterpriseLogin(() => {}, 1000).catch((e: unknown) => e as Error)
          for (let i = 0; i < 4; i += 1) {
            mock.timers.tick(400)
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
          const err = await p
          assert.ok(err instanceof Error)
          assert.equal((err as Error).message, 'Enterprise login timed out.')
          assert.ok(loginChild.killed.includes('SIGTERM'))
        } finally {
          restoreStatus()
        }
      } finally {
        restore()
      }
    }
  } finally {
    mock.timers.reset()
  }
})

test('spawnCli types sanity', () => {
  assert.equal(typeof spawnCli, 'function')
})
