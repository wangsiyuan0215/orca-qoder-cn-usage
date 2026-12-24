import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { fetchUsage, stopOngoingUsage, UsageError } from './api'
import {
  findQodercli,
  readAuth,
  startEnterpriseLogin,
  stopLogin,
  waitForEnterpriseLogin,
  type AuthState
} from './auth'
import { statusLabel, statusUsageText, t, translate } from './i18n'
import { detectLocale } from './locale'
import type { UsageSnapshot, UsageStatus } from './protocol'
import { formatCredits, usedPercent, type NormalizedUsage } from './usage'

const SNAPSHOT = 'snapshot'
const REFRESH_MS = 3 * 60 * 1000
const JITTER_MS = 60 * 1000
const MAX_BACKOFF_MS = 30 * 60 * 1000
const AUTHORIZE_HINT = 'Open Command Palette and run "Qoder CN Usage: Authorize enterprise login".'

type StoredSnapshot = NormalizedUsage & { updatedAt: number }

let pollTimer: ReturnType<typeof setTimeout> | null = null
let stopped = false
let refreshPromise: Promise<UsageSnapshot> | null = null
let authorizePromise: Promise<void> | null = null
let authorizeCancelled = false
let manualLoading = false
let consecutiveFailures = 0
let notifiedAuth = false
let state: UsageSnapshot = emptyState('loading')

function emptyState(status: UsageStatus, reason: string | null = null): UsageSnapshot {
  return {
    status,
    reason,
    enterpriseName: null,
    unit: 'Credits',
    quotaUsed: null,
    quotaLimit: null,
    remaining: null,
    isQuotaExceeded: false,
    updatedAt: null,
    refreshing: false,
    error: null
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function snapshotFromStore(value: JsonValue | null): StoredSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, JsonValue>
  if (typeof row.updatedAt !== 'number' || typeof row.quotaUsed !== 'number' || typeof row.unit !== 'string') {
    return null
  }
  return {
    enterpriseName: typeof row.enterpriseName === 'string' ? row.enterpriseName : null,
    unit: row.unit,
    quotaUsed: row.quotaUsed,
    quotaLimit: nullableNumber(row.quotaLimit),
    remaining: nullableNumber(row.remaining),
    isQuotaExceeded: row.isQuotaExceeded === true,
    updatedAt: row.updatedAt
  }
}

function applyStored(stored: StoredSnapshot, status: UsageStatus): void {
  state = { ...state, ...stored, status }
}

function publish(orca: OrcaWorkerApi): void {
  void updateStatusBar(orca)
}

async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  const locale = detectLocale()
  let text = t(locale, 'Qoder CN')
  let tooltip = t(locale, 'Qoder CN enterprise usage')
  let tone: 'neutral' | 'warning' | 'danger' = 'neutral'
  let icon: 'zap' | 'warning' | 'error' = 'zap'

  if (manualLoading) {
    text = statusLabel(locale, 'Loading...')
    tooltip = t(locale, 'Refreshing…')
  } else if (state.status === 'missing-cli') {
    text = statusLabel(locale, 'CLI missing')
    tooltip = translate(locale, state.reason)
    tone = 'warning'
    icon = 'warning'
  } else if (state.status === 'needs-auth') {
    text = statusLabel(locale, 'Click to authorize')
    tooltip = [translate(locale, state.reason), t(locale, 'Click to authorize')].filter(Boolean).join(' ')
    tone = 'warning'
    icon = 'warning'
  } else if (state.status === 'not-enterprise') {
    text = statusLabel(locale, 'Enterprise required')
    tooltip = translate(locale, state.reason)
    tone = 'warning'
    icon = 'warning'
  } else if (state.status === 'waiting-auth') {
    text = statusLabel(locale, 'Waiting…')
    tooltip = t(locale, 'Finish browser login in Qoder CN CLI.')
    tone = 'warning'
  } else if (state.status === 'error' && state.updatedAt == null) {
    text = statusLabel(locale, 'Unavailable')
    tooltip = translate(locale, state.error) || text
    tone = 'danger'
    icon = 'error'
  } else if (state.quotaUsed != null) {
    const hasLimit = state.quotaLimit != null && state.quotaLimit > 0
    const used = hasLimit ? usedPercent(state.quotaUsed, state.quotaLimit) : 0
    const usedText = `${formatCredits(state.quotaUsed)} ${state.unit}`
    text = hasLimit
      ? statusUsageText(locale, used.toFixed(2), Math.max(0, 100 - used).toFixed(2))
      : statusLabel(locale, usedText)
    if (used >= 90 || state.isQuotaExceeded) tone = 'danger'
    else if (used >= 70 || state.status === 'stale') tone = 'warning'
    tooltip = [
      state.enterpriseName,
      hasLimit ? `${formatCredits(state.quotaUsed)} / ${formatCredits(state.quotaLimit)} ${state.unit}` : usedText,
      state.remaining != null ? `${t(locale, 'Remaining')}: ${formatCredits(state.remaining)}` : null,
      state.status === 'stale' ? t(locale, 'Showing the last successful data because refresh failed.') : null
    ]
      .filter(Boolean)
      .join(' · ')
  }

  await orca.host.call('statusBar.update', {
    id: 'usage',
    text: clip(text, 64),
    tooltip: clip(tooltip, 256),
    tone,
    icon
  })
}

async function notifyAuth(orca: OrcaWorkerApi): Promise<void> {
  if (notifiedAuth) return
  notifiedAuth = true
  const locale = detectLocale()
  try {
    await orca.host.call('notifications.show', {
      title: t(locale, 'Qoder CN Usage needs enterprise login'),
      body: t(locale, AUTHORIZE_HINT)
    })
  } catch {
    // Notifications can be denied; the status bar still shows the action.
  }
}

function blockedFromAuth(auth: AuthState): { status: UsageStatus; reason: string } | null {
  if (auth.kind === 'ready') return null
  if (auth.kind === 'missing-cli') {
    return { status: 'missing-cli', reason: 'Qoder CN CLI (qoderclicn) is not installed.' }
  }
  if (auth.kind === 'not-enterprise') {
    return { status: 'not-enterprise', reason: 'This Qoder CN CLI login is not an enterprise account.' }
  }
  if (auth.kind === 'logged-out') {
    return { status: 'needs-auth', reason: 'Qoder CN CLI is not signed in.' }
  }
  return { status: 'error', reason: auth.reason }
}

async function refresh(orca: OrcaWorkerApi): Promise<UsageSnapshot> {
  if (refreshPromise) return refreshPromise
  refreshPromise = runRefresh(orca).finally(() => {
    refreshPromise = null
  })
  return refreshPromise
}

async function runRefresh(orca: OrcaWorkerApi): Promise<UsageSnapshot> {
  if (state.status !== 'waiting-auth') state = { ...state, refreshing: true }
  publish(orca)

  const auth = await readAuth()
  const blocked = blockedFromAuth(auth)
  if (blocked) {
    if (state.status === 'waiting-auth' && blocked.status === 'needs-auth') {
      publish(orca)
      return state
    }
    const stored = snapshotFromStore(await orca.storage.get(SNAPSHOT))
    state = emptyState(blocked.status, blocked.reason)
    if (blocked.status === 'error') {
      if (stored) applyStored(stored, 'stale')
      state.error = blocked.reason
    }
    if (blocked.status === 'needs-auth') await notifyAuth(orca)
    publish(orca)
    return state
  }

  try {
    const data = await fetchUsage()
    const stored: StoredSnapshot = { ...data, updatedAt: Date.now() }
    await orca.storage.set(SNAPSHOT, stored)
    applyStored(stored, 'ready')
    state.refreshing = false
    state.error = null
    state.reason = null
    consecutiveFailures = 0
    notifiedAuth = false
    orca.log(`qoder usage refreshed used=${stored.quotaUsed}/${stored.quotaLimit ?? 'none'}`)
  } catch (error) {
    const needsAuth = error instanceof UsageError && error.needsAuth
    const retryable = error instanceof UsageError ? error.retryable : true
    if (retryable) consecutiveFailures += 1
    const message = error instanceof Error ? error.message : 'Usage refresh failed.'
    orca.log('qoder usage refresh failed')
    if (needsAuth) {
      state = { ...emptyState('needs-auth', message), error: message }
      await notifyAuth(orca)
    } else if (state.updatedAt) {
      state = { ...state, status: 'stale', error: message, refreshing: false }
    } else {
      state = { ...state, status: 'error', error: message, refreshing: false }
    }
  }

  publish(orca)
  return state
}

function nextDelay(): number {
  const base = Math.min(REFRESH_MS * 2 ** consecutiveFailures, MAX_BACKOFF_MS)
  return base + Math.floor(Math.random() * JITTER_MS)
}

function schedule(orca: OrcaWorkerApi): void {
  if (stopped || pollTimer) return
  pollTimer = setTimeout(() => {
    pollTimer = null
    void refresh(orca).finally(() => schedule(orca))
  }, nextDelay())
}

function stopSchedule(): void {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}

async function finishAuthorize(orca: OrcaWorkerApi): Promise<void> {
  try {
    await waitForEnterpriseLogin((message) => orca.log(message))
    if (authorizeCancelled) return
    await refresh(orca)
  } catch (error) {
    if (authorizeCancelled) return
    const message = error instanceof Error ? error.message : 'Enterprise login failed.'
    state = {
      ...state,
      status: 'needs-auth',
      reason: message,
      error: message
    }
    publish(orca)
  }
}

async function authorize(orca: OrcaWorkerApi): Promise<UsageSnapshot> {
  if (!findQodercli()) {
    state = { ...state, status: 'missing-cli', reason: 'Qoder CN CLI (qoderclicn) is not installed.', refreshing: false }
    publish(orca)
    return state
  }
  if (authorizePromise || state.status === 'waiting-auth') return state

  authorizeCancelled = false
  state = {
    ...state,
    status: 'waiting-auth',
    reason: 'Finish browser login in Qoder CN CLI.',
    refreshing: false,
    error: null
  }
  publish(orca)
  try {
    await startEnterpriseLogin((message) => orca.log(message))
    authorizePromise = finishAuthorize(orca).finally(() => {
      authorizePromise = null
    })
  } catch (error) {
    authorizePromise = null
    const message = error instanceof Error ? error.message : 'Enterprise login failed.'
    state = { ...state, status: 'needs-auth', reason: message, error: message }
    publish(orca)
  }
  return state
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  stopped = false
  const stored = snapshotFromStore(await orca.storage.get(SNAPSHOT))
  if (stored) applyStored(stored, 'ready')
  state = { ...state, status: stored ? 'ready' : 'loading', refreshing: false }

  orca.commands.register('qoderCnUsage.refresh', async () => {
    const next = await refresh(orca)
    return next.status
  })
  orca.commands.register('qoderCnUsage.authorize', async () => {
    const next = await authorize(orca)
    return next.status
  })
  orca.commands.register('qoderCnUsage.statusBar', async () => {
    if (state.status === 'needs-auth') {
      const next = await authorize(orca)
      return next.status
    }
    manualLoading = true
    publish(orca)
    try {
      const next = await refresh(orca)
      return next.status
    } finally {
      manualLoading = false
      publish(orca)
    }
  })

  await refresh(orca)
  schedule(orca)
}

export async function deactivate(): Promise<void> {
  stopped = true
  stopSchedule()
  authorizeCancelled = true
  manualLoading = false
  stopLogin()
  stopOngoingUsage()
  refreshPromise = null
  authorizePromise = null
}
