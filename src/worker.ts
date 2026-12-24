import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { fetchUsage, stopOngoingUsage, UsageError } from './api'
import {
  findQodercli,
  loginUrl,
  readAuth,
  startEnterpriseLogin,
  stopLogin,
  waitForEnterpriseLogin,
  type AuthState
} from './auth'
import { statusLabel, statusUsageText, t, translate } from './i18n'
import { detectLocale } from './locale'
import type { CreditBucket, UsageSnapshot, UsageStatus } from './protocol'
import { formatCredits, usedPercent } from './usage'

const SNAPSHOT = 'snapshot'
const LOCALE = 'locale'
const REFRESH_MS = 3 * 60 * 1000
const JITTER_MS = 60 * 1000
const MAX_BACKOFF_MS = 30 * 60 * 1000

type StoredSnapshot = {
  enterpriseName: string | null
  accountName: string | null
  subscriptionType: string | null
  quotaName: string
  unit: string
  quotaUsed: number
  quotaLimit: number | null
  remaining: number | null
  expiresAt: number | null
  isQuotaExceeded: boolean
  buckets: CreditBucket[]
  updatedAt: number
}

let pollTimer: ReturnType<typeof setTimeout> | null = null
let refreshPromise: Promise<UsageSnapshot> | null = null
let authorizePromise: Promise<void> | null = null
let authorizeCancelled = false
let consecutiveFailures = 0
let notifiedAuth = false
let state: UsageSnapshot = emptyState('loading')

function emptyState(status: UsageStatus, reason: string | null = null): UsageSnapshot {
  return {
    status,
    reason,
    enterpriseName: null,
    accountName: null,
    subscriptionType: null,
    quotaName: 'Org shared credits',
    unit: 'Credits',
    quotaUsed: null,
    quotaLimit: null,
    remaining: null,
    expiresAt: null,
    isQuotaExceeded: false,
    buckets: [],
    loginUrl: null,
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

function parseBuckets(value: unknown): CreditBucket[] {
  if (!Array.isArray(value)) return []
  const result: CreditBucket[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, JsonValue>
    if (typeof row.name !== 'string' || typeof row.unit !== 'string') continue
    const used = nullableNumber(row.used)
    if (used == null) continue
    result.push({
      id: typeof row.id === 'string' ? row.id : row.name,
      name: row.name,
      used,
      total: nullableNumber(row.total),
      remaining: nullableNumber(row.remaining),
      unit: row.unit,
      expiresAt: nullableNumber(row.expiresAt)
    })
  }
  return result
}

function snapshotFromStore(value: JsonValue | null): StoredSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, JsonValue>
  if (
    typeof row.updatedAt !== 'number' ||
    typeof row.quotaUsed !== 'number' ||
    typeof row.quotaName !== 'string' ||
    typeof row.unit !== 'string'
  ) {
    return null
  }
  return {
    enterpriseName: typeof row.enterpriseName === 'string' ? row.enterpriseName : null,
    accountName: typeof row.accountName === 'string' ? row.accountName : null,
    subscriptionType: typeof row.subscriptionType === 'string' ? row.subscriptionType : null,
    quotaName: row.quotaName,
    unit: row.unit,
    quotaUsed: row.quotaUsed,
    quotaLimit: nullableNumber(row.quotaLimit),
    remaining: nullableNumber(row.remaining),
    expiresAt: nullableNumber(row.expiresAt),
    isQuotaExceeded: row.isQuotaExceeded === true,
    buckets: parseBuckets(row.buckets),
    updatedAt: row.updatedAt
  }
}

function applyStored(stored: StoredSnapshot, status: UsageStatus = 'ready'): void {
  state = {
    ...state,
    status,
    enterpriseName: stored.enterpriseName,
    accountName: stored.accountName,
    subscriptionType: stored.subscriptionType,
    quotaName: stored.quotaName,
    unit: stored.unit,
    quotaUsed: stored.quotaUsed,
    quotaLimit: stored.quotaLimit,
    remaining: stored.remaining,
    expiresAt: stored.expiresAt,
    isQuotaExceeded: stored.isQuotaExceeded,
    buckets: stored.buckets,
    updatedAt: stored.updatedAt
  }
}

async function currentLocale(orca: OrcaWorkerApi): Promise<string> {
  const stored = await orca.storage.get(LOCALE)
  return detectLocale(typeof stored === 'string' ? stored : null)
}

function publish(orca: OrcaWorkerApi): void {
  orca.panels.post('usage.changed', state)
  void updateStatusBar(orca)
}

async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  const locale = await currentLocale(orca)
  let text = t(locale, 'Qoder CN')
  let tooltip = t(locale, 'Qoder CN enterprise usage')
  let tone: 'neutral' | 'warning' | 'danger' = 'neutral'
  let icon: 'gauge' | 'warning' | 'error' = 'gauge'

  if (state.status === 'missing-cli') {
    text = statusLabel(locale, 'CLI missing')
    tooltip = translate(locale, state.reason) || text
    tone = 'warning'
    icon = 'warning'
  } else if (state.status === 'needs-auth') {
    text = statusLabel(locale, 'Authorize')
    tooltip = translate(locale, state.reason) || text
    tone = 'warning'
    icon = 'warning'
  } else if (state.status === 'not-enterprise') {
    text = statusLabel(locale, 'Enterprise required')
    tooltip = translate(locale, state.reason) || text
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
  } else if (state.quotaUsed != null && state.quotaLimit != null && state.quotaLimit > 0) {
    const used = usedPercent(state.quotaUsed, state.quotaLimit)
    const left = Math.max(0, 100 - used)
    text = statusUsageText(locale, used.toFixed(2), left.toFixed(2))
    if (used >= 90 || state.isQuotaExceeded) tone = 'danger'
    else if (used >= 70) tone = 'warning'
    tooltip = [
      state.enterpriseName,
      `${formatCredits(state.quotaUsed)} / ${formatCredits(state.quotaLimit)} ${state.unit}`
    ]
      .filter(Boolean)
      .join(' · ')
    if (state.status === 'stale') tone = 'warning'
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
  const locale = await currentLocale(orca)
  try {
    await orca.host.call('notifications.show', {
      title: t(locale, 'Qoder CN Usage needs enterprise login'),
      body: t(locale, 'Click the status bar, or open the Qoder CN Usage panel to authorize')
    })
  } catch {
    // Notifications can be denied; the status bar and panel still show the action.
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

async function refresh(orca: OrcaWorkerApi, { manual = false } = {}): Promise<UsageSnapshot> {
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
    const stored = snapshotFromStore(await orca.storage.get(SNAPSHOT))
    state = emptyState(blocked.status, blocked.reason)
    if (blocked.status === 'error' && stored) {
      applyStored(stored, 'stale')
      state.reason = blocked.reason
      state.error = blocked.reason
    }
    state.refreshing = false
    if (blocked.status === 'needs-auth' || blocked.status === 'missing-cli') await notifyAuth(orca)
    publish(orca)
    return state
  }

  try {
    const data = await fetchUsage()
    const stored: StoredSnapshot = {
      enterpriseName: data.enterpriseName,
      accountName: data.accountName,
      subscriptionType: data.subscriptionType,
      quotaName: data.quotaName,
      unit: data.unit,
      quotaUsed: data.quotaUsed,
      quotaLimit: data.quotaLimit,
      remaining: data.remaining,
      expiresAt: data.expiresAt,
      isQuotaExceeded: data.isQuotaExceeded,
      buckets: data.buckets,
      updatedAt: Date.now()
    }
    await orca.storage.set(SNAPSHOT, stored)
    applyStored(stored, 'ready')
    state.refreshing = false
    state.error = null
    state.reason = null
    state.loginUrl = null
    consecutiveFailures = 0
    notifiedAuth = false
    orca.log(`qoder usage refreshed used=${stored.quotaUsed}/${stored.quotaLimit ?? 'none'} buckets=${stored.buckets.length}`)
  } catch (error) {
    const needsAuth = error instanceof UsageError && error.needsAuth
    const retryable = error instanceof UsageError ? error.retryable : true
    if (retryable) consecutiveFailures += 1
    const message = error instanceof Error ? error.message : 'Usage refresh failed.'
    orca.log('qoder usage refresh failed')
    if (needsAuth) {
      state = { ...emptyState('needs-auth', message), error: message, refreshing: false }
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
  if (pollTimer) return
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
  const watch = setInterval(() => {
    if (state.status !== 'waiting-auth') return
    const url = loginUrl()
    if (url === state.loginUrl) return
    state = { ...state, loginUrl: url }
    publish(orca)
  }, 500)
  try {
    await waitForEnterpriseLogin((message) => orca.log(message))
    if (authorizeCancelled) return
    await refresh(orca, { manual: true })
  } catch (error) {
    if (authorizeCancelled) return
    const message = error instanceof Error ? error.message : 'Enterprise login failed.'
    state = {
      ...state,
      status: 'needs-auth',
      reason: message,
      error: message,
      loginUrl: null
    }
    publish(orca)
  } finally {
    clearInterval(watch)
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
    loginUrl: null,
    error: null
  }
  publish(orca)
  try {
    await startEnterpriseLogin((message) => orca.log(message))
    state = { ...state, loginUrl: loginUrl() }
    publish(orca)
    authorizePromise = finishAuthorize(orca).finally(() => {
      authorizePromise = null
    })
  } catch (error) {
    authorizePromise = null
    const message = error instanceof Error ? error.message : 'Enterprise login failed.'
    state = { ...state, status: 'needs-auth', reason: message, error: message, loginUrl: null }
    publish(orca)
  }
  return state
}

function cancelAuthorize(orca: OrcaWorkerApi): UsageSnapshot {
  if (state.status !== 'waiting-auth') return state
  authorizeCancelled = true
  stopLogin()
  state = {
    ...state,
    status: 'needs-auth',
    reason: 'Qoder CN CLI is not signed in.',
    loginUrl: null,
    refreshing: false
  }
  publish(orca)
  return state
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const stored = snapshotFromStore(await orca.storage.get(SNAPSHOT))
  if (stored) applyStored(stored, 'ready')

  orca.panels.handle('usage.get', async () => state)
  orca.panels.handle('usage.refresh', async () => refresh(orca, { manual: true }))
  orca.panels.handle('usage.authorize', async () => authorize(orca))
  orca.panels.handle('usage.cancelAuthorize', async () => cancelAuthorize(orca))

  orca.commands.register('qoderCnUsage.refresh', async () => {
    const next = await refresh(orca, { manual: true })
    return next.status
  })
  orca.commands.register('qoderCnUsage.authorize', async () => {
    const next = await authorize(orca)
    return next.status
  })
  orca.commands.register('qoderCnUsage.statusBar', async () => {
    if (state.status === 'needs-auth' || state.status === 'not-enterprise') return (await authorize(orca)).status
    if (state.status === 'waiting-auth' || state.status === 'missing-cli') return state.status
    const next = await refresh(orca, { manual: true })
    return next.status
  })

  orca.storage.onDidChange((change) => {
    if (change.key === LOCALE) void updateStatusBar(orca)
  })

  await refresh(orca)
  schedule(orca)
}

export async function deactivate(): Promise<void> {
  stopSchedule()
  authorizeCancelled = true
  stopLogin()
  stopOngoingUsage()
  refreshPromise = null
  authorizePromise = null
}
