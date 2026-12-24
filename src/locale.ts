import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

let cached: { at: number; locale: string } | null = null

function usable(value: string | null | undefined): string | null {
  if (!value) return null
  const locale = value.trim().replace('_', '-')
  if (!locale || /^c(\.|$)/i.test(locale) || locale.toLowerCase() === 'posix') return null
  return locale
}

function systemLocale(): string {
  if (process.platform === 'darwin') {
    try {
      const apple = usable(execFileSync('defaults', ['read', '-g', 'AppleLocale'], { encoding: 'utf8' }))
      if (apple) return apple
    } catch {
      // Fall through to language environment variables.
    }
  }
  return usable(process.env.LC_ALL) || usable(process.env.LC_MESSAGES) || usable(process.env.LANG) || 'en'
}

function profileDbPath(): string | null {
  // shortcut: Orca workers have no locale API. Read uiLanguage from the local profile, then the OS locale.
  if (process.env.ORCA_PROFILE_DB) return process.env.ORCA_PROFILE_DB
  const support =
    process.env.ORCA_SUPPORT_DIR ||
    (process.platform === 'darwin'
      ? join(homedir(), 'Library/Application Support/orca')
      : process.platform === 'win32'
        ? join(process.env.APPDATA ?? join(homedir(), 'AppData/Roaming'), 'orca')
        : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca'))
  const preferred = join(support, 'profiles', 'local-default', 'profile-state.db')
  return existsSync(preferred) ? preferred : null
}

function orcaUiLanguage(): string | null {
  const dbPath = profileDbPath()
  if (!dbPath) return null
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare("SELECT payload FROM profile_state_documents WHERE domain = 'settings'").get() as
        | { payload: string }
        | undefined
      if (!row?.payload) return null
      const parsed = JSON.parse(row.payload) as { uiLanguage?: unknown }
      return typeof parsed.uiLanguage === 'string' ? parsed.uiLanguage : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export function detectLocale(stored?: string | null): string {
  const fromPanel = usable(stored)
  if (fromPanel) return fromPanel
  if (cached && Date.now() - cached.at < 2000) return cached.locale
  const ui = orcaUiLanguage()
  const locale = ui && ui !== 'system' ? ui : systemLocale()
  cached = { at: Date.now(), locale }
  return locale
}
