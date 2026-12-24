import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type FakeCliState = {
  loggedIn: boolean
  userType: string
  orgId: string | null
  username: string
  mode: 'normal' | 'auth-error' | 'usage-error' | 'already-logged-in'
  enterpriseName: string
  quotaUsed: number
  quotaCap: number
}

const DEFAULT_STATE: FakeCliState = {
  loggedIn: true,
  userType: 'enterprise',
  orgId: 'org-1',
  username: 'user@example.com',
  mode: 'normal',
  enterpriseName: 'Example Org',
  quotaUsed: 34,
  quotaCap: 3000
}

const RUNNER = `'use strict'
const fs = require('node:fs')
const stateFile = process.env.FAKE_QODER_STATE
const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s))
const args = process.argv.slice(2)
fs.appendFileSync(stateFile + '.calls', JSON.stringify(args) + '\\n')

if (args[0] === 'status') {
  const s = readState()
  process.stdout.write(JSON.stringify({
    logged_in: Boolean(s.loggedIn),
    version: '1.2.1',
    user_type: s.userType,
    org_id: s.orgId,
    username: s.username
  }) + '\\n')
  process.exit(0)
}

if (args[0] === 'login') {
  const s = readState()
  if (s.mode === 'already-logged-in' && s.loggedIn) {
    process.stdout.write('Already logged in as ' + s.username + '. Run "qoder logout" first.\\n')
    process.exit(1)
  }
  process.stdout.write('Starting browser login...\\n')
  process.stdout.write('Please open the following URL in your browser to sign in:\\n')
  process.stdout.write('https://qoder.com.cn/oauth/authorize?client_id=fake-client\\n')
  process.stdout.write('Waiting for browser authorization...\\n')
  setTimeout(() => {
    const cur = readState()
    cur.loggedIn = true
    cur.userType = 'enterprise'
    cur.orgId = 'org-1'
    writeState(cur)
    process.stdout.write('Login successful!\\n')
    process.exit(0)
  }, 150)
} else if (args[0] === '--sdk') {
  let buf = ''
  process.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\\n')
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      idx = buf.indexOf('\\n')
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (!msg || msg.type !== 'control_request') continue
      const rid = msg.request_id
      const req = msg.request || {}
      const reply = (response) => process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n')
      const s = readState()
      if (req.type === 'daemon.initialize') {
        if (s.mode === 'auth-error') {
          reply({ subtype: 'error', request_id: rid, code: 'DAEMON_COMMAND_FAILED', error: 'daemon auth is not initialized' })
        } else {
          reply({ subtype: 'success', request_id: rid, response: { daemon_protocol_version: 2, daemon_version: '1.2.1', capabilities: ['multi_session_v2'] } })
        }
      } else if (req.type === 'daemon.get_usage_info') {
        if (s.mode === 'usage-error') {
          reply({ subtype: 'error', request_id: rid, code: 'INTERNAL', error: 'upstream 503 timeout' })
        } else {
          reply({
            subtype: 'success',
            request_id: rid,
            response: {
              usage: {
                userType: 'enterprise',
                usageType: 'credits',
                totalUsagePercentage: 1,
                isQuotaExceeded: false,
                expiresAt: 1800374400000,
                orgResourcePackage: { used: s.quotaUsed, cap: s.quotaCap, remaining: Math.max(0, s.quotaCap - s.quotaUsed), percentage: Math.round((s.quotaUsed / s.quotaCap) * 100), available: true, unit: 'credits' },
                dedicatedResourcePackages: [{ id: 'pack-1', name: 'Dedicated Pack', total: 500, used: 120, remaining: 380, unit: 'credits' }]
              },
              session: { total_credits: 0, model_usage: {} }
            }
          })
        }
      } else if (req.type === 'daemon.account_info') {
        reply({
          subtype: 'success',
          request_id: rid,
          response: { account: { name: s.username, organizationName: s.enterpriseName, subscriptionType: 'Enterprise' } }
        })
      }
    }
  })
  process.stdin.on('end', () => process.exit(0))
} else {
  process.exit(2)
}
`

export type FakeCliHandle = {
  bin: string
  setState(patch: Partial<FakeCliState>): void
  calls(): string[][]
  cleanup(): void
}

export function createFakeCli(initial: Partial<FakeCliState> = {}): FakeCliHandle {
  const dir = mkdtempSync(join(tmpdir(), 'fake-qoder-cli-'))
  const statePath = join(dir, 'state.json')
  const runnerPath = join(dir, 'runner.cjs')
  writeFileSync(statePath, JSON.stringify({ ...DEFAULT_STATE, ...initial }), { mode: 0o600 })
  writeFileSync(runnerPath, RUNNER)

  const bin = process.platform === 'win32' ? join(dir, 'qoderclicn.cmd') : join(dir, 'qoderclicn')
  if (process.platform === 'win32') {
    writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${runnerPath}" %*\r\n`)
  } else {
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${runnerPath}" "$@"\n`, { mode: 0o755 })
    chmodSync(bin, 0o755)
  }

  const previousPath = process.env.QODERCLI_PATH
  const previousState = process.env.FAKE_QODER_STATE
  process.env.QODERCLI_PATH = bin
  process.env.FAKE_QODER_STATE = statePath

  return {
    bin,
    setState(patch) {
      const current = JSON.parse(readFileSync(statePath, 'utf8')) as FakeCliState
      writeFileSync(statePath, JSON.stringify({ ...current, ...patch }), { mode: 0o600 })
    },
    calls() {
      try {
        const raw = readFileSync(statePath + '.calls', 'utf8').trim()
        return raw ? (raw.split('\n').map((line) => JSON.parse(line)) as string[][]) : []
      } catch {
        return []
      }
    },
    cleanup() {
      if (previousPath == null) delete process.env.QODERCLI_PATH
      else process.env.QODERCLI_PATH = previousPath
      if (previousState == null) delete process.env.FAKE_QODER_STATE
      else process.env.FAKE_QODER_STATE = previousState
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Windows may release child handles slightly later.
      }
    }
  }
}
