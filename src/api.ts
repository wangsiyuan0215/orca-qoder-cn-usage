import type { ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findQodercli, redact, spawnCli } from './auth'
import { normalizeEnterpriseUsage } from './usage'

const SDK_VERSION = '1.0.63'
const PROTOCOL_VERSION = 2
const INIT_TIMEOUT_MS = 20_000
const USAGE_TIMEOUT_MS = 25_000
const ACCOUNT_TIMEOUT_MS = 10_000
const CLI_EXITED = 'Qoder CN CLI exited before returning usage.'
const CLI_EXITED_CHECK_LOGIN = 'Qoder CN CLI exited before returning usage (check CLI login).'

export class UsageError extends Error {
  retryable: boolean
  needsAuth: boolean
  constructor(message: string, { retryable = false, needsAuth = false } = {}) {
    super(message)
    this.retryable = retryable
    this.needsAuth = needsAuth
  }
}

export type FetchedUsage = NonNullable<ReturnType<typeof normalizeEnterpriseUsage>>

const activeChildren = new Set<ChildProcess>()

export function stopOngoingUsage(): void {
  for (const child of [...activeChildren]) {
    try {
      child.kill('SIGTERM')
    } catch {
      // Process already exited.
    }
  }
  activeChildren.clear()
}

function cleanDetail(text: string): string {
  return redact(text).replace(/\s+/g, ' ').trim().slice(0, 160)
}

function toUsageError(code: unknown, message: unknown): UsageError {
  const codeText = typeof code === 'string' ? code : ''
  const messageText = typeof message === 'string' ? message : ''
  const combined = `${codeText} ${messageText}`
  if (
    /auth(?:entication)?.*not initialized|not logged in|unauthori[sz]ed|\b401\b|\b403\b|login required|token (?:is )?(?:expired|invalid)|invalid.*token|no valid credentials/i.test(
      combined
    )
  ) {
    return new UsageError('Qoder CN CLI login is missing or expired.', { needsAuth: true })
  }
  const detail = cleanDetail(messageText || codeText)
  return new UsageError(detail ? `Usage request failed: ${detail}` : 'Usage refresh failed.', { retryable: true })
}

type PendingRequest = {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export async function fetchUsage(): Promise<FetchedUsage> {
  const bin = findQodercli()
  if (!bin) throw new UsageError('Qoder CN CLI (qoderclicn) is not installed.')

  const dir = mkdtempSync(join(tmpdir(), 'qoder-cn-usage-'))
  const payloadPath = join(dir, 'payload.json')
  try {
    writeFileSync(payloadPath, JSON.stringify({ type: 'qodercli' }), { mode: 0o600 })
    try {
      chmodSync(payloadPath, 0o600)
    } catch {
      // Windows ignores POSIX file modes.
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }

  let child: ChildProcess
  try {
    child = spawnCli(bin, ['--sdk'], {
      env: {
        ...process.env,
        QODER_AGENT_SDK_DAEMON: '1',
        QODER_AGENT_SDK_ENTRYPOINT: 'sdk-ts',
        QODER_AGENT_SDK_VERSION: SDK_VERSION,
        QODER_SDK_AUTH_PAYLOAD_FILE: payloadPath
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })
  } catch {
    rmSync(dir, { recursive: true, force: true })
    throw new UsageError('Could not start Qoder CN CLI.')
  }

  activeChildren.add(child)

  let buffer = ''
  let stderrTail = ''
  let closing = false
  let failure: Error | null = null
  let nextId = 1
  const pending = new Map<string, PendingRequest>()

  const failAll = (error: Error) => {
    if (failure) return
    failure = error
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    pending.clear()
  }

  const request = (
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown>> => {
    return new Promise((resolve, reject) => {
      if (failure) {
        reject(failure)
        return
      }
      if (!child.stdin || !child.stdin.writable) {
        reject(new UsageError(CLI_EXITED, { retryable: true }))
        return
      }
      const id = `sdk_daemon_${nextId++}`
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        reject(new UsageError('Usage request timed out.', { retryable: true }))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(
        JSON.stringify({
          type: 'control_request',
          request_id: id,
          request: { type: `daemon.${method}`, ...body }
        }) + '\n'
      )
    })
  }

  child.stdout?.on('data', (chunk: { toString(encoding?: string): string }) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '').trim()
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
      if (!line) continue
      let message: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        message = parsed as Record<string, unknown>
      } catch {
        continue
      }
      if (message.type !== 'control_response') continue
      const response = message.response as
        | { subtype?: unknown; request_id?: unknown; code?: unknown; error?: unknown; response?: unknown }
        | undefined
      if (!response || typeof response.request_id !== 'string') continue
      const item = pending.get(response.request_id)
      if (!item) continue
      clearTimeout(item.timer)
      pending.delete(response.request_id)
      if (response.subtype === 'error') {
        item.reject(toUsageError(response.code, response.error))
      } else {
        const body = response.response
        item.resolve(body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {})
      }
    }
  })
  child.stderr?.on('data', (chunk: { toString(encoding?: string): string }) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096)
  })
  child.stdin?.on('error', () => {
    failAll(new UsageError(CLI_EXITED, { retryable: true }))
  })
  child.on('error', () => {
    if (!closing) failAll(new UsageError('Could not start Qoder CN CLI.'))
  })
  child.on('exit', () => {
    if (!closing) {
      failAll(
        new UsageError(/auth|login|token/i.test(stderrTail) ? CLI_EXITED_CHECK_LOGIN : CLI_EXITED, {
          retryable: true
        })
      )
    }
  })

  try {
    const init = await request(
      'initialize',
      {
        daemon_protocol_version: PROTOCOL_VERSION,
        sdk_version: SDK_VERSION,
        capabilities: ['multi_session_v2'],
        auth: { type: 'qodercli' }
      },
      INIT_TIMEOUT_MS
    )
    if (typeof init.daemon_protocol_version === 'number' && init.daemon_protocol_version !== PROTOCOL_VERSION) {
      throw new UsageError('Unsupported Qoder CLI protocol.', { retryable: false })
    }

    const usageResult = await request('get_usage_info', {}, USAGE_TIMEOUT_MS)
    const usageBody = usageResult.usage
    if (!usageBody || typeof usageBody !== 'object' || Array.isArray(usageBody)) {
      throw toUsageError('usage_error', usageResult.usage_error || 'No usage returned.')
    }

    const accountResult = await request('account_info', {}, ACCOUNT_TIMEOUT_MS).catch(() => null)
    const accountBody =
      accountResult && accountResult.account && typeof accountResult.account === 'object'
        ? accountResult.account
        : null

    const normalized = normalizeEnterpriseUsage(usageBody, accountBody)
    if (!normalized) throw new UsageError('Qoder CLI returned no enterprise quota figures.', { retryable: true })
    return normalized
  } finally {
    closing = true
    for (const item of pending.values()) clearTimeout(item.timer)
    pending.clear()
    activeChildren.delete(child)
    try {
      child.stdin?.end()
    } catch {
      // Pipe already closed.
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process already exited.
          }
        }
      }, 1500)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    }
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Temporary directory cleanup is best-effort.
    }
  }
}
