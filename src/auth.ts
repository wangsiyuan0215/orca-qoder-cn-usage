import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const STATUS_TIMEOUT_MS = 15_000
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000 + 30_000

export type AuthState =
  | { kind: 'ready'; username: string | null; orgId: string | null }
  | { kind: 'missing-cli' }
  | { kind: 'logged-out' }
  | { kind: 'not-enterprise'; username: string | null }
  | { kind: 'unavailable'; reason: string }

let loginChild: ChildProcess | null = null
let loginOutput = ''
let loginUrlValue: string | null = null
let loginBrowserOpened = false

export function spawnCli(bin: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  const windowsScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
  if (windowsScript) {
    return spawn(`"${bin.replace(/"/g, '')}"`, args, {
      ...options,
      shell: true,
      windowsHide: true
    })
  }
  return spawn(bin, args, { ...options, windowsHide: true })
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0)
  const pb = b.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

function findBundledCli(): string | null {
  const dir = join(homedir(), '.qoder-cn', 'bin', 'qoderclicn')
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  const candidates = entries
    .filter((name) => {
      if (!name.startsWith('qoderclicn')) return false
      if (/\.(txt|json|md|log)$/i.test(name)) return false
      return /[-\d]/.test(name.slice('qoderclicn'.length))
    })
    .sort((a, b) => compareVersions(a.slice('qoderclicn-'.length), b.slice('qoderclicn-'.length)))
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = join(dir, candidates[i])
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function findQodercli(): string | null {
  const override = process.env.QODERCLI_PATH
  if (override && override.trim() && existsSync(override.trim())) return override.trim()

  const names =
    process.platform === 'win32' ? ['qoderclicn.exe', 'qoderclicn.cmd', 'qoderclicn'] : ['qoderclicn']
  const dirs = [
    ...(process.env.PATH || '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    ...(process.platform === 'win32' && process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : [])
  ]
  for (const dir of dirs) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return findBundledCli()
}

type CliResult = { code: number | null; stdout: string; stderr: string }

function runCli(bin: string, args: string[], timeoutMs: number): Promise<CliResult> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawnCli(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      resolve({ code: -1, stdout: '', stderr: '' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      finish(null)
    }, timeoutMs)
    child.stdout?.on('data', (chunk: { toString(encoding?: string): string }) => {
      stdout = (stdout + chunk.toString('utf8')).slice(-64 * 1024)
    })
    child.stderr?.on('data', (chunk: { toString(encoding?: string): string }) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16 * 1024)
    })
    child.once('error', () => finish(-1))
    child.once('close', (code: number | null) => finish(code))
  })
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    const value: unknown = JSON.parse(trimmed)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      // Slice starts with `{` and ends with `}`, so a successful JSON.parse is an object.
      return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>
    } catch {
      return null
    }
  }
}

export async function readAuth(): Promise<AuthState> {
  const bin = findQodercli()
  if (!bin) return { kind: 'missing-cli' }

  const result = await runCli(bin, ['status', '-o', 'json'], STATUS_TIMEOUT_MS)
  const json = parseJsonObject(result.stdout)
  if (!json) return { kind: 'unavailable', reason: 'Could not read Qoder CN CLI login status.' }

  if (json.logged_in !== true) return { kind: 'logged-out' }

  const username = typeof json.username === 'string' && json.username ? json.username : null
  const orgId = typeof json.org_id === 'string' && json.org_id ? json.org_id : null
  if (json.user_type === 'enterprise' || orgId) return { kind: 'ready', username, orgId }
  return { kind: 'not-enterprise', username }
}

export function redact(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/[A-Za-z0-9._-]{32,}/g, '<redacted>')
}

export function loginBrowserOpenFailed(output: string): boolean {
  return /could not open (a )?browser|failed to open.*browser/i.test(output)
}

function extractLoginUrl(text: string): string | null {
  const urls = (text.match(/https:\/\/[^\s"'<>\\]+/g) || [])
    .map((url) => url.replace(/[.,;)\]]+$/, ''))
    .filter((url) => !/alicdn\.com|github\.com|npmjs\.org/.test(url))
  if (!urls.length) return null
  return urls.find((url) => /authorize|oauth|sign[-_]?in|login/i.test(url)) || urls[urls.length - 1]
}

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref()
  } catch {
    // The panel still offers an explicit link button.
  }
}

export function loginRunning(): boolean {
  return Boolean(loginChild)
}

export function loginUrl(): string | null {
  return loginUrlValue
}

export function stopLogin(): void {
  const child = loginChild
  loginChild = null
  if (child) {
    try {
      child.kill('SIGTERM')
    } catch {
      // Process already exited.
    }
  }
}

export async function startEnterpriseLogin(log: (message: string) => void): Promise<void> {
  const bin = findQodercli()
  if (!bin) throw new Error('Qoder CN CLI (qoderclicn) is not installed.')
  if (loginRunning()) return
  loginOutput = ''
  loginUrlValue = null
  loginBrowserOpened = false

  const child = spawnCli(bin, ['login'], { stdio: ['pipe', 'pipe', 'pipe'] })
  loginChild = child

  const onChunk = (chunk: { toString(encoding?: string): string }) => {
    loginOutput = (loginOutput + chunk.toString('utf8')).slice(-32 * 1024)
    const url = extractLoginUrl(loginOutput)
    if (url) loginUrlValue = url
    // CLI opens the browser itself; only open it here when the CLI reports failure.
    if (url && !loginBrowserOpened && loginBrowserOpenFailed(loginOutput)) {
      loginBrowserOpened = true
      openBrowser(url)
    }
  }
  child.stdout?.on('data', onChunk)
  child.stderr?.on('data', onChunk)
  child.once('error', (error: Error & { code?: string }) => {
    log(`enterprise login spawn error: ${error.code || 'unknown'}`)
    if (loginChild === child) loginChild = null
  })
  child.once('close', (code: number | null) => {
    log(`enterprise login exited code=${code ?? 'null'}`)
    if (loginChild === child) loginChild = null
  })
  log('enterprise login started')
}

export async function waitForEnterpriseLogin(
  log: (message: string) => void,
  timeoutMs = LOGIN_TIMEOUT_MS
): Promise<AuthState> {
  const started = Date.now()
  let lastCheck = 0
  while (Date.now() - started < timeoutMs) {
    if (/Already logged in as /i.test(loginOutput)) {
      stopLogin()
      throw new Error('CLI is already signed in to another account. Run qoderclicn logout in a terminal first.')
    }
    if (Date.now() - lastCheck >= 800) {
      lastCheck = Date.now()
      const auth = await readAuth()
      if (auth.kind === 'ready') {
        stopLogin()
        return auth
      }
    }
    if (!loginRunning() && Date.now() - started > 2000) {
      log(`enterprise login ended early: ${redact(loginOutput).slice(-200)}`)
      const auth = await readAuth()
      if (auth.kind === 'ready') return auth
      throw new Error('Enterprise login did not finish.')
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  stopLogin()
  throw new Error('Enterprise login timed out.')
}
