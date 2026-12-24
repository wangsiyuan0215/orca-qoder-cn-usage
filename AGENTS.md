# AGENTS.md — Qoder CN Usage (Orca plugin)

Agent-facing context for this repo. Conventions follow the sibling Trae Usage plugin; the product facts come from Qoder CN CLI 1.2.1, `@qodercn-ai/qodercn-agent-sdk` 1.0.63, official Qoder CN docs (`https://docs.qoder.cn/cli/sdk/cost-usage` and `/product-overview/credits`), and live verification on this machine on 2026-12-24.

## What this is

Orca plugin that shows the **current Qoder CN enterprise account's Credits quota** in the status bar **only** (no sidebar panel by product decision on 2026-12-24). Qoder CN IDE does not need to stay open.

- **Plugin name:** Qoder CN Usage (`orca-plugin.json` `name`)
- **Plugin id:** `qoder-cn-usage`. The folder is `orca-qoder-cn-usage` because plugin ids cannot start with `orca-`. Loaded locally as `local.qoder-cn-usage`.
- **Current version:** see `orca-plugin.json` (do not hardcode here)
- **Runtime:** Orca plugin manifest v2, `pluginApi: 1`, `execution: "trusted-worker"`. Worker is TypeScript (`src/worker.ts`, Orca transpiles, no build step). There is **no panel** (`contributes.panels` is absent, `src/panel.tsx` removed); do not add a panel back unless the user asks.
- **Current tree:** usage worker, `qoderclicn login` authorize flow (command palette command or status bar click while `needs-auth`), status bar item, English / Simplified Chinese strings, README, CHANGELOG, listing cover/screenshots in `media/` and README images in `docs/images/` are implemented. Catalog listing is not created yet.
- **Sibling products:** Trae Usage Orca plugin lives in `/Users/siyuan.wang/Works/orca-trae-usage`. Each plugin owns one product: never merge Trae into this plugin or vice versa.

## Business problem

Enterprise users work in Orca and may have Qoder CN IDE closed or never installed (CLI-only users). This plugin should:

1. Show used / remaining Credits quota percent in the Orca status bar (plus details in the tooltip)
2. Refresh on a timer and **every time the status bar item is clicked**, without Qoder CN IDE running
3. When CLI login is missing (CLI installed but signed out / expired), show a prompt (status bar + tooltip + one deduplicated notification; `missing-cli` gets no notification because authorize cannot fix it) telling the user to run the Command Palette authorize command; start browser login only from an explicit user command action

Only **enterprise** accounts are in scope (`user_type: "enterprise"` or non-empty `org_id`). Personal accounts get a dedicated `not-enterprise` state.

## Why not the website or CLI `/usage`

- `https://qoder.cn/account/usage` uses a browser Cookie session (unauthenticated requests 302 to `/users/sign-in`). Its web APIs (`/api/v1/me/organization-shared-usages/big_model_credits`, `/api/v1/organizations/{orgId}/resource-packages/usage/big_model_credits`, `/api/v2/me/usages/big_model_credits`) require cookies. **Do not read cookies or call these from the plugin.**
- Qoder CN CLI's `/usage` command is unusable here:
  - `qoderclicn -p "/usage"` fails with `Exiting due to command result that is not supported in non-interactive mode.`
  - In interactive mode, accounts with an `organization_id` enable `isUsagePresentationEnabled()` and call `/sash/api/v2/me/usage`, which for `displayMode: "enterprise"` returns only `enterpriseUsage` (`detailUrl`, `openMode`, `fallbackUrl?`) — **no numeric quota**.
- Direct HTTP to `https://gateway.qoder.com.cn/api/v2/quota/usage` requires a `Bearer` token and CLI response decryption (`withResponseDecryption()`). Calling it ourselves would require extracting/decrypting the token. `qoderclicn --sdk` does auth and decryption inside the CLI process and returns parsed JSON.

## Architecture (one sentence)

`worker.ts` runs `qoderclicn status -o json` to check the enterprise login, then spawns a short-lived `qoderclicn --sdk` process and speaks its JSON-line control protocol (`get_usage_info` + `account_info`), then updates the status bar — **without ever seeing a token**. There are no `orca.panels.handle` / `orca.panels.post` calls.

```text
Status bar item (click) ──► command qoderCnUsage.statusBar ──► refresh()
Command Palette: Refresh / Authorize enterprise login ─────► refresh() / authorize()
                                                              │
                                      ┌───────────────────────┼─────────────────────┐
                                      ▼                       ▼                     ▼
                          qoderclicn status -o json  qoderclicn --sdk (JSON lines)  qoderclicn login
                          login state / user_type     initialize / get_usage_info   (browser SSO,
                                                      / account_info                localhost callback)
                                                                │
                                                   CLI reads ~/.qoder-cn/.auth/user itself
                                                   and calls gateway.qoder.com.cn
                                                   (GET /api/v2/quota/usage internally)
```

### Source map

| File | Responsibility |
| --- | --- |
| `orca-plugin.json` | Manifest: 3 commands, status bar item, `storage:own` + `notifications:show` capabilities (no panels, no settings) |
| `src/protocol.ts` | `UsageStatus`, `UsageSnapshot` types (no `PluginRequests` / `PluginPanelEvents`) |
| `src/worker.ts` | Activate: commands (`refresh` / `authorize` / `statusBar`), 3-minute poll with jitter/backoff (`stopped` flag keeps in-flight refreshes from re-arming the timer after `deactivate`), status bar + tooltip + auth notification, storage cache |
| `src/auth.ts` | `spawnCli` (cross-platform), `findQodercli`, `readAuth` (`status -o json`), `qoderclicn login` start/wait/stop |
| `src/api.ts` | `qoderclicn --sdk` JSON-line bridge (`fetchUsage`), temp auth payload file lifecycle, `UsageError` (`retryable` / `needsAuth`), `stopOngoingUsage` |
| `src/usage.ts` | Pure normalization (`normalizeEnterpriseUsage`: main quota + enterprise name), `usedPercent`, `formatCredits` |
| `src/i18n.ts` | English source strings and Simplified Chinese for `zh*` (no framework) |
| `src/locale.ts` | Worker locale: Orca `uiLanguage` from profile SQLite, else OS locale (`detectLocale()`, no arguments) |
| `src/test-cli.ts` | Test helper: builds a fake executable `qoderclicn` simulating `status`, `--sdk`, `login` via `QODERCLI_PATH`; records argv calls (`calls()`) and supports configurable `quotaUsed`/`quotaCap` |
| `src/*.test.ts` | `orca/testing` tests; `worker.test.ts` drives registered commands via `worker.command(...)` and asserts `statusBar.update` calls |
| `media/icon.png` | Plugin icon 256×256 (from Qoder CN official SVG favicon) |
| `.orca/` | Generated typings, local screenshots — git-ignored |

## Data source (`qoderclicn --sdk` protocol, read-only)

Protocol facts verified against `@qodercn-ai/qodercn-agent-sdk@1.0.63` and `qoderclicn` 1.2.1:

### Spawn & environment

- Command: `qoderclicn --sdk` (binary path resolved by `findQodercli()`).
- Environment (added on top of `process.env`):
  - `QODER_AGENT_SDK_DAEMON: "1"`
  - `QODER_AGENT_SDK_ENTRYPOINT: "sdk-ts"`
  - `QODER_AGENT_SDK_VERSION: "1.0.63"` (`SDK_VERSION` in `src/api.ts`)
  - `QODER_SDK_AUTH_PAYLOAD_FILE: <tmpdir>/qoder-cn-usage-XXXX/payload.json`
- `payload.json` contains only `{"type":"qodercli"}` (tells CLI to reuse its local login). POSIX mode `0600` (`chmod` wrapped in try/catch for Windows). Delete the whole temp directory in `finally`.

### Wire framing

- One JSON object per line on stdin/stdout (`\n` terminated; strip trailing `\r`). Ignore empty lines, non-JSON lines, and non-`control_response` messages (such as `keep_alive`).
- Always drain `stderr` (keep a short tail in memory for error classification) so the pipe buffer never fills.
- Always listen for `child.stdin` `error` (EPIPE when the CLI dies mid-session): an unhandled stream error crashes the worker. It fails pending requests as retryable.
- Request envelope:

```json
{"type":"control_request","request_id":"sdk_daemon_1","request":{"type":"daemon.initialize","daemon_protocol_version":2,"sdk_version":"1.0.63","capabilities":["multi_session_v2"],"auth":{"type":"qodercli"}}}
```

- Response envelope: `{ "type": "control_response", "response": { "subtype": "success" | "error", "request_id": "...", "response": {...}, "code": "...", "error": "..." } }`.
- Sequence per refresh:
  1. `daemon.initialize` — body above. Must include `capabilities: ["multi_session_v2"]` and `auth: { type: "qodercli" }`. If the response `daemon_protocol_version` is a number other than `2`, throw non-retryable `Unsupported Qoder CLI protocol.`. Timeout 20s.
  2. `daemon.get_usage_info` — `{}`. Result `{ usage, session, usage_error }`; quota fields live in `usage`. Timeout 25s.
  3. `daemon.account_info` — `{}`. Result `{ account }`. Wrapped in `.catch(() => null)` so a failure here degrades to missing enterprise name instead of failing quota. Timeout 10s.
- Shutdown: set `closing = true` first (so the `exit` handler does not reject finished calls), clear pending timers, `child.stdin.end()`, `child.kill("SIGTERM")`, and schedule an unref'd `SIGKILL` after 1.5s if still running. `stopOngoingUsage()` kills active children on `deactivate`.

### Error mapping (`UsageError`)

- `needsAuth: true` when code/message matches auth errors such as `daemon auth is not initialized` (`auth.*not initialized`), `unauthorized`, HTTP `401`/`403`, `token expired` / `invalid token`, `no valid credentials`. Maps to `status: "needs-auth"` and one deduplicated desktop notification.
- `retryable: true` for other daemon/upstream errors and timeouts. With a previous snapshot the UI shows `stale` (keeps last good data); without one it shows `error`. Consecutive retryable failures drive poll backoff.
- Before putting error detail into `UsageError.message`, strip URLs and long token-like strings (`[A-Za-z0-9._-]{32,}`) and cap length.

### Response fields used

`get_usage_info.usage` (observed on an enterprise account):

```json
{
  "userType": "enterprise",
  "usageType": "credits",
  "totalUsagePercentage": 0,
  "isQuotaExceeded": false,
  "expiresAt": 1800374400000,
  "orgResourcePackage": {
    "used": 34, "cap": 3000, "remaining": 2966, "percentage": 1,
    "available": true, "unit": "credits"
  }
}
```

Optional fields supported by `normalizeEnterpriseUsage` (`src/usage.ts`, keep this defensive parsing):

- `orgResourcePackage`: `{ used, cap, remaining, percentage, available, unit }` — preferred main quota. `cap` or `used` must be finite.
- `userQuota`: `{ total, used, remaining, percentage, unit }` — fallback main quota when `orgResourcePackage` has no numbers.
- Top-level `isQuotaExceeded`.
- Not parsed (nothing displays them since the panel was removed): `addOnQuota`, `dedicatedResourcePackages[]`, top-level `expiresAt` (epoch ms; `1800374400000` = `2027-01-20 00:00` China time on this account). Add them back only together with a UI that shows them.
- `session` (`{ total_credits, model_usage }`) is the **current CLI session's** consumption, **not** billing-period usage. Do not display it as account usage.

`account_info.account` fields used: `organizationName` → `enterpriseName`.

### Computation rules

- **Compute percent locally with `usedPercent(used, limit)` = `used / limit * 100`.** Server `percentage` is rounded (`34 / 3000` returns `1`), and `totalUsagePercentage` was observed as `0` alongside `orgResourcePackage.percentage: 1`. Never display `totalUsagePercentage` directly.
- Unit normalization: empty or `credits` (case-insensitive) becomes `'Credits'`, otherwise the raw unit string.
- `expiresAt` semantics are not verified to be the exact billing-cycle reset day; do not invent a cycle start date or a `billingResetDay` setting.

## Auth contract

Qoder CN IDE is not required. The plugin relies on the local `qoderclicn` login, **never** on reading credentials itself.

### Reading login state (`readAuth` in `src/auth.ts`)

Runs `qoderclicn status -o json` (`spawnCli` with `stdio: ['ignore', 'pipe', 'pipe']`, 15s timeout, collects last 64 KiB stdout). Observed outputs:

- Logged out: `{ "logged_in": false, "version": "1.2.1", "allow_byok": 0 }`
- Enterprise: `{ "logged_in": true, "auth_source": "local", "account_type": "user", "login_method": "browser", "user_type": "enterprise", "org_id": "...", "username": "..." }`

Classification:

- `findQodercli()` returns null → `missing-cli`
- No parseable JSON object in stdout → `unavailable` (`Could not read Qoder CN CLI login status.`)
- `logged_in !== true` → `logged-out` → worker status `needs-auth`
- `user_type === 'enterprise'` or non-empty `org_id` → `ready`
- Otherwise → `not-enterprise` (worker status `not-enterprise`)

### Credential file — do not touch

- CLI credentials live at `~/.qoder-cn/.auth/user` (`%USERPROFILE%\.qoder-cn\.auth\user` on Windows).
- On this machine it is **not plaintext JSON**: a base64 file decoding to encrypted binary tied to CLI machine-id / WASM auth storage.
- **Never read, decrypt, print or copy its contents.** Do not scrape Keychain, Qoder CN IDE cookies, or IDE local storage. Let `qoderclicn` read it inside its own process.

### Browser login (`qoderclicn login`)

- Command is `qoderclicn login` (`['login']`). There is **no `--enterprise` flag** (`login --help` only lists `-h`).
- CLI strings verified in 1.2.1 binary:
  - Normal flow prints `Starting browser login...`, `Please open the following URL in your browser to sign in:` followed by the OAuth URL, `Waiting for browser authorization...`, and finally `Login successful!`.
  - OAuth uses PKCE with a localhost callback (`http://localhost:<port>/...`, callback server timeout ~5 minutes).
  - **If already logged in**, the CLI refuses and prints `Already logged in as ... Run "qoder logout" ...`. It does not re-run SSO until the user logs out.
- Plugin login behavior:
  - Only a user action starts browser login: the `qoderCnUsage.authorize` command (Command Palette or `Settings → Plugins`) or **clicking the status bar while `state.status === 'needs-auth'`**. Never start login at activation or from a notification.
  - `waitForEnterpriseLogin` polls `readAuth()` roughly every 800ms until `ready` or login child exit (timeout 5.5 minutes). Do not declare success from a stale login.
  - If `/Already logged in as /i` appears, `stopLogin()` and throw `'CLI is already signed in to another account. Run qoderclicn logout in a terminal first.'` **Never run `qoderclicn logout` automatically.** To walk through a fresh login, the user must run `qoderclicn logout` themselves first.
  - URL handling: extract the OAuth URL from CLI output (`extractLoginUrl` in `src/auth.ts`) only to pass it to `openBrowser`; never persist it to `storage` or write it to logs, and it is not part of `UsageSnapshot`.
  - Opening browser: the CLI opens the browser itself. The plugin calls `openBrowser(url)` only when `loginBrowserOpenFailed` matches (`could not open a browser` / `failed to open ... browser`). There is no panel "Open sign-in page" button anymore, so headless users must open the URL printed by CLI or use a desktop session with a browser.
  - Cancel: no UI cancel button without a panel (`deactivate` still stops login and kills child processes).
  - Authorizing updates the machine's default `qoderclicn` login for all callers.

### Resolving `qoderclicn` (`findQodercli`)

1. `process.env.QODERCLI_PATH` when set and `existsSync` (matches official SDK convention and is how tests inject fake CLIs).
2. `PATH` entries, then `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, plus `%APPDATA%\npm` on Windows.
   - Executable names: `qoderclicn.exe`, `qoderclicn.cmd`, `qoderclicn` on Windows; `qoderclicn` elsewhere.
3. Fallback `~/.qoder-cn/bin/qoderclicn/` versioned binaries (`qoderclicn-1.2.1` on macOS, typically symlinked from `~/.local/bin/qoderclicn`), filtered to exclude `version.txt` / `.txt` / `.json` and sorted by numeric version parts (newest wins).

`spawnCli` adds `windowsHide: true` everywhere, and for Windows `.cmd` / `.bat` wraps the binary path in quotes and sets `shell: true`.

## Commands / UX surface

- Status bar item id `usage`: text like `Qoder CN: 1.13% (98.87% Left)` / `Qoder CN：1.13%（剩余 98.87%）` (≤ 64 chars, clipped in code). Tooltip is plain text ≤ 256 chars: enterprise name, `used / limit Credits` and remaining, plus `Showing the last successful data because refresh failed.` when `stale` (reason + click hint when `needs-auth`; the failure reason when `error` with no data). When the quota has no positive limit the text is `Qoder CN: <used> Credits` / `Qoder CN：<used> Credits`.
  - Icon: **`zap` (built-in lightning)** normally and while `waiting-auth`/`stale`; `warning` for `missing-cli`/`needs-auth`/`not-enterprise`; `error` for `error` with no data. **Orca status bar icons only accept the fixed built-in icon enum** — custom SVG/image icons fail `plugin validate` and `statusBar.update` schema validation (verified 2026-12-24).
  - Tones: `neutral` normally; `warning` at ≥ 70% used or `stale`; `danger` at ≥ 90% used or `isQuotaExceeded` (danger wins over stale).
  - Non-ready states: `missing-cli` → `Qoder CN: CLI missing` (`warning`); `needs-auth` → `Qoder CN: Click to authorize` / `Qoder CN：点击授权` (`warning`); `not-enterprise` → `Qoder CN: Enterprise required` (`warning`); `waiting-auth` → `Qoder CN: Waiting…`; `error` with no cached data → `Qoder CN: Unavailable` (`danger`).
- **Clicking the status bar runs `qoderCnUsage.statusBar`**: when `state.status === 'needs-auth'` it calls `authorize(orca)` to start browser login; in every other status it sets `manualLoading = true` and calls `refresh(orca, { manual: true })` (product decision 2026-12-24). While `manualLoading` is true the status bar shows `Qoder CN: Loading...` / `Qoder CN：加载中...` with `neutral` tone and `zap` icon, then publishes the refreshed result in `finally`. If clicked during `waiting-auth` while still logged out, refresh keeps `waiting-auth` instead of flipping to `needs-auth`.
- Commands: `qoderCnUsage.refresh` (refresh), `qoderCnUsage.authorize` (start browser login), `qoderCnUsage.statusBar` (status bar click → authorize in needs-auth, otherwise refresh).
- Settings: none. Do not add `billingResetDay` — Qoder `expiresAt` comes from the API.
- Capabilities: only `storage:own` and `notifications:show`.
- Worker request handlers / panel events: none (`orca.panels` is not used).
- Storage keys: `snapshot` only (last successful quota snapshot — never credentials or the login URL; legacy `locale` storage value is ignored). Status bar language comes from `detectLocale()` → Orca `uiLanguage` read-only from profile SQLite via `node:sqlite`, else OS locale (`AppleLocale` on macOS, then `LC_ALL` / `LC_MESSAGES` / `LANG`, then `Intl.DateTimeFormat().resolvedOptions().locale`, which is what Windows usually hits; cached 2s). English in code; `zh*` uses Simplified Chinese from `src/i18n.ts`.
- Refresh: every 3 minutes plus 0–60s jitter; retryable failures back off exponentially up to 30 minutes. Worker stays alive because it contributes a status bar item.

## Develop & verify

`orca` is not on `PATH` on this Mac; use the bundled binary for local debugging only (never bake this path into plugin code):

```bash
O=/Applications/Orca.app/Contents/Resources/bin/orca
$O plugin types .     # writes .orca/types (git-ignored); do this first on a fresh checkout
$O plugin validate .
$O plugin test .
$O plugin check .
```

### Coverage gate (100% enforced)

- `node scripts/coverage.mjs` (or `--runtime-dir <dir>` / `ORCA_TEST_RUNTIME_DIR`) runs Node's native `--experimental-test-coverage` with `--test-coverage-lines/branches/functions=100` over all `src/**/*.ts` excluding `*.test.ts`, `test-cli.ts` and `test-kit.ts`. No `package.json` or coverage deps needed; requires Node 22.13+ (`node:sqlite` + coverage flags).
- Auto-detects Orca's `resources/app.asar.unpacked/resources/plugins/declarative` for standard OS install paths, or pass the dir explicitly.
- All 6 production modules (`api.ts`, `auth.ts`, `i18n.ts`, `locale.ts`, `usage.ts`, `worker.ts`) must stay at **100% lines / 100% branches / 100% functions**.
- Tests must remain deterministic under **parallel** `node --test` files: never assert on global `tmpdir()` file counts (assert on the specific call's own payload/temp dir), reset module-level worker state via transitions or `main.deactivate()`, and cover `win32`/`darwin` branches via mocked `process.platform` (`src/test-kit.ts` helpers) rather than only host OS behavior.

### GitHub Actions CI

- Workflow: `.github/workflows/test.yml`, triggers on `push`, `pull_request` and `workflow_dispatch` (matrix `ubuntu-latest` and `windows-latest`, Node `22`).
- CI downloads pinned official `stablyai/orca` release assets (`ORCA_VERSION` env in YAML), extracts the desktop `resources/` tree (`.deb` via `dpkg-deb -x` on Linux; NSIS `7z` two-stage extract on Windows so `resources/node_modules` deps like `zod` and `@orca/process-host` are present), then runs `node <out/cli/index.js> plugin validate .`, `plugin test .`, and `node scripts/coverage.mjs --runtime-dir <.../declarative>` (100% gate) in each matrix job.
- CI / tooling changes get **no version bump and no CHANGELOG entry**. Never commit, push, tag or create a release without explicit user confirmation.

### Pre-release verification gate (three platforms — required before release flow)

- **macOS**: run tests locally on this Mac (the dev machine) — `orca plugin validate .`, `orca plugin test .`, `node scripts/coverage.mjs` (100% line/branch/function gate), and strict `tsc` via the temporary tsconfig procedure. Local `dev reload` is not a publish.
- **Windows and Linux**: run via GitHub Actions CI (`.github/workflows/test.yml`), which runs on push and `workflow_dispatch` for the release commit. Both matrix jobs must pass (validate + plugin test + 100% coverage gate).
- **Only after all three platforms pass** (macOS local + Windows CI + Linux CI) may the release flow continue. After the user confirms the CHANGELOG, run `.github/workflows/publish.yml` with `workflow_dispatch` and input `version=X.Y.Z` (e.g. `gh workflow run publish.yml -f version=X.Y.Z`): it verifies the run is from `main`, `orca-plugin.json` `version` = input = the `CHANGELOG.md` section `## X.Y.Z — <date>` (extracted as GitHub Release notes), the `vX.Y.Z` tag does not exist, a successful `test.yml` run exists for the exact `HEAD` SHA, and the `orca-plugin` topic is set; then it creates and pushes the annotated tag `vX.Y.Z` and creates the GitHub Release. The Orca community catalog lists the plugin automatically from the `orca-plugin` topic + tag — never open a PR there. If any platform fails, fix and re-run all affected platforms before releasing.
- Record the three-platform pass evidence in the release notes/PR or reply before publishing.

### TypeScript check without polluting the repo

This repo has **no `package.json` and no dependencies** by design. On this machine `npx tsc -p .` downloads a non-compiler npm package named `tsc` and prints "This is not the tsc command you are looking for". Even with a real compiler, missing `@types/node` produces expected `TS2307` / `TS2591` errors (same convention as the Trae plugin).

For a full strict type check (including tests), install tools in a **temporary directory** and use a temporary tsconfig inside `.orca/` (deleted afterwards, never committed):

- `npm install --ignore-scripts --no-audit --no-fund typescript@5.8 @types/node@22` in a `/tmp` dir.
- Temp tsconfig in `<repo>/.orca/tsconfig.check.json`:
  - `extends: "../.orca/types/tsconfig.json"`
  - `compilerOptions.typeRoots`: `[<tmp>/node_modules/@types, "./types"]`
  - `compilerOptions.types`: `["node", "orca", "orca-host", "orca-frame", "orca-worker", "orca-services", "orca-testing"]` — `types` must include `"node"` explicitly, otherwise `typeRoots` alone does not load `@types/node`.
  - `include`: `["../src"]`
- Run `node <tmp>/node_modules/typescript/bin/tsc -p .orca/tsconfig.check.json`. Expected result: 0 errors.

### Test isolation rules (important — learned from real mistakes)

- Tests run in plain Node via `orca/testing`. Never hit `gateway.qoder.com.cn` and never run the real `qoderclicn login`.
- Use `createFakeCli()` from `src/test-cli.ts`: it writes a fake CLI runner (`runner.cjs`) plus an executable wrapper (`qoderclicn` with `#!/bin/sh exec "<node>" ...` on POSIX, `qoderclicn.cmd` on Windows), sets `process.env.QODERCLI_PATH` and `FAKE_QODER_STATE`, and restores env on `cleanup()`.
- **Testing `missing-cli` requires isolating `HOME` too.** Because `findQodercli()` has a fallback to `~/.qoder-cn/bin/qoderclicn/`, merely pointing `QODERCLI_PATH` and `PATH` at nonexistent paths still finds and runs the real CLI on this machine! Point `HOME` and `USERPROFILE` to an empty temp dir and `PATH` to an empty string/dir, and restore all three afterwards.
- Worker tests no longer use `worker.request` (no panel handlers). Drive `worker.command('qoderCnUsage.*')` and inspect `host.callsOf('statusBar.update')`. Because `detectLocale()` caches for 2s and has no storage override, `worker.test.ts` points `ORCA_PROFILE_DB` at a temp `node:sqlite` DB with `uiLanguage: 'zh-CN'` once per process and asserts deterministic Chinese strings (also isolating tests from leftover `storage.locale`).

## Pre-push gate (local macOS)

`.githooks/pre-push` is installed on this machine (`git config core.hooksPath .githooks` plus a `.git/hooks/pre-push` symlink so TRAE sessions chain it). Every `git push` runs `orca plugin validate .`, `orca plugin test .` and `node scripts/coverage.mjs` (tests + 100% lines/branches/functions); a failure blocks the push. The working tree must be clean. Never use `git push --no-verify`. Fresh clone: `git config core.hooksPath .githooks`. Override the Orca binary with `ORCA_BIN` if it is not at `/Applications/Orca.app`.

## Local sync (Orca dev plugin)

After any change that affects the running plugin (worker, manifest), reload end-to-end:

1. `$O plugin validate .` and `$O plugin test .` pass (`$O plugin check .` runs `plugin validate` and reports `panels: []`).
2. `$O plugin dev reload .` (or `$O plugin dev load .` if not loaded). If Orca returns `approval_required` / `approval_stale`, **show the fingerprint to the user and do not pass `--approve` unless the user explicitly approves it**. Keeping the same 3 command ids and 2 capabilities keeps approval `already-approved`.
3. Status bar screenshot: `$O plugin shot local.qoder-cn-usage --status-bar --out .orca/shots/status-bar.png`. Do not minimize or hide the user's window for screenshots without asking. Do not restart Orca.

Logs:

```bash
$O plugin logs local.qoder-cn-usage
```

## Publish

- Public GitHub repository: `https://github.com/wangsiyuan0215/orca-qoder-cn-usage` (created 2026-12-24, public; `main`), topic `orca-plugin`. `repository` is set in `orca-plugin.json`.
- `README.md`, `CHANGELOG.md`, `media/cover.png`, `media/screenshot-*.png`, `docs/images/*` are created. Never commit screenshots showing real tokens, credentials, enterprise names or real account data (`Acme Enterprise` / fake figures only).
- **Release flow (required before every publish — pushing to GitHub alone is not a release; when the user says 发版, run this flow end-to-end):**
  1. **Release commit:** bump `orca-plugin.json` `version` and add the user-facing CHANGELOG section `## X.Y.Z — <date>` in the same commit on `main`, then push (`git push origin main`). The push triggers `.github/workflows/test.yml` on Ubuntu + Windows; wait for that exact commit's run to finish with `success`.
  2. **Local macOS gate:** run the local tests + 100% coverage gate on the same commit and clean working tree (see the platform gates below). Do not tag or publish while any platform is pending or failed.
  3. **Confirm with the user:** show the proposed CHANGELOG section and wait for explicit approval; local `dev reload` / `dev load` is not a publish.
  4. **Automated publish:** after approval, run `.github/workflows/publish.yml` with `workflow_dispatch` and input `version=X.Y.Z` (e.g. `gh workflow run publish.yml -f version=X.Y.Z`). It verifies the run is from `main`, `orca-plugin.json` `version` = input = the `CHANGELOG.md` section `## X.Y.Z — <date>` (extracted as GitHub Release notes; missing section/user-facing groups fail), the `vX.Y.Z` tag does not exist, a successful `test.yml` run exists for the exact `HEAD` SHA, and the `orca-plugin` topic is set; then it creates and pushes the annotated tag `vX.Y.Z` and creates the GitHub Release.
  5. **Orca publish:** the Orca community catalog (`stablyai/orca-community-plugins`) is generated from the `orca-plugin` topic + pushed tag and picks up the new tag by itself — never open a PR there. (`docs/reference/plugin-authoring.md#5-publish-to-a-catalog` with `orca plugin release-entry .` is only for pinned own/custom catalogs.)
  6. **Done only when:** CI tests passed, `publish.yml` succeeded (tag + GitHub Release), and the community catalog lists the new tag. Do not stop at `git push origin main`.
- Release constraints (apply before every publish):
  1. **CHANGELOG / GitHub Release notes = plugin user-facing only.** Newest first: `## <version> — <date>`, grouped `### Features` / `### Bug Fixes` / `### Improvements` (omit empty groups).
  2. **Do not** put CI, AGENTS, publish plumbing, or internal refactors with no UX change in `CHANGELOG.md`.
  3. **Tooling-only changes get no version bump and no release.**
  4. If the pitch changes, update `orca-plugin.json` `description` and `README.md` together (once README exists).
  5. Bump `orca-plugin.json` `version` and write the CHANGELOG section in the same release commit.
  6. **Before any real publish, the user must confirm the CHANGELOG content**, and do not commit or push unless the user asks. Local `dev load` / `dev reload` is not a publish.

## Platform differences (required for every feature)

Every feature must account for platform differences at both the **host** level and the **OS** level. Do not assume "Orca on macOS" just because that is the local dev machine.

- **Host:** Orca versions differ in plugin API (`pluginApi`, `engines.orca` currently `>=1.4.274`) and capabilities. Use only APIs present in `.orca/types`; when a capability or call fails, degrade rather than crash the worker (e.g. `notifications.show` is wrapped in try/catch, `account_info` failure degrades to null). GUI-launched Orca has a short `PATH` — keep `findQodercli()` fallbacks. `src/locale.ts` reads Orca's profile SQLite (`node:sqlite` `DatabaseSync`, read-only) and falls back to OS locale on any error.
- **OS:** macOS / Windows / Linux.
  - Build paths with `os.homedir()` + `path.join` (`~/.qoder-cn` becomes `%USERPROFILE%\.qoder-cn` on Windows).
  - `findQodercli()` covers `.exe` / `.cmd`; `.cmd` / `.bat` spawn through `shell: true` with the binary path quoted (`spawnCli`).
  - Temp payload mode `0600` is POSIX-only; do not fail on Windows `chmod`.
  - Parse stdout lines tolerating `\r\n`.
  - Process termination: `SIGTERM` first, `SIGKILL` after timeout (Node maps these on Windows). Note: with `shell: true` on Windows, killing the spawned handle targets `cmd.exe`; orphaned grandchildren on force-kill have **not** been tested on Windows.
  - Browser opening: darwin `open`, Windows `rundll32 url.dll,FileProtocolHandler <url>` (not `cmd /c start`, which splits OAuth URLs at `&`), Linux `xdg-open`. Headless Linux / SSH / CI sessions often have no browser — with no panel there is no manual link button, so browser login on headless machines is a known limitation.
- Local debug commands (`/Applications/Orca.app/...`) are for this Mac only; never bake them into plugin code.
- If a platform cannot be supported or verified, say so explicitly in a `shortcut:` comment or under "Known ceilings" — never silently assume it works.

## Coding conventions for agents

- **Smallest correct diff.** No new deps, no `package.json`, no abstractions for hypothetical needs, no drive-by refactors.
- Worker: TypeScript, strict typings from `.orca/types`. Shared types live in `src/protocol.ts`.
- No panel: keep UI in status bar text / tooltip / commands; do not reintroduce `src/panel.tsx` or `orca.panels` calls without explicit user request.
- UI strings: English in code, Simplified Chinese for `zh*` via `src/i18n.ts`. Add new keys to `ZH` and use `translate` for worker-originated messages; `PATTERNS`-style dynamic prefixes follow `Usage request failed: ...`.
- Leave one runnable check for non-trivial logic in the matching `*.test.ts`. Use `createFakeCli()` or pure inputs; never hit live endpoints or real login.
- Field names come from observed responses and the SDK's published `.d.ts`, not guesses.

## Boundaries — do not

- Do not read, decrypt, log, persist, display or send any access token, refresh token or PAT — and do not read `~/.qoder-cn/.auth/user` contents into the plugin at all.
- Do not send usage data anywhere except what `qoderclicn` itself sends to Qoder CN's own endpoints. Do not call web console APIs with cookies.
- Do not run `qoderclicn logout` automatically or wipe CLI credentials.
- Do not start browser login without a user click.
- Do not restart Orca or approve plugin capabilities on the user's behalf.
- Do not commit `.orca/`, secrets, tokens, `auth.json`, raw auth storage or raw usage dumps.
- Do not put CI / AGENTS / non-UX changes into `CHANGELOG.md`, and do not publish or push before the user confirms.
- Do not add Trae support to this plugin; Trae belongs to `/Users/siyuan.wang/Works/orca-trae-usage`.

## Quick change recipes

| Goal | Touch |
| --- | --- |
| Status bar text / tooltip / thresholds | `updateStatusBar()` in `src/worker.ts` |
| UI strings / locale | `src/i18n.ts`, `src/locale.ts` |
| Bucket selection / percent / Credits formatting | `src/usage.ts` |
| `qoderclicn --sdk` bridge / timeouts / protocol version | `src/api.ts` |
| CLI lookup / `status` parsing / login flow | `src/auth.ts` |
| Snapshot fields | `src/protocol.ts` |
| Manifest / commands / icon | `orca-plugin.json` |
| Fake CLI behavior for tests | `src/test-cli.ts` |

## Known ceilings (intentional and unverified items)

- Depends on `qoderclicn` `--sdk` protocol (`daemon_protocol_version: 2`) and CLI local login storage, neither of which is a stable public plugin API. CLI upgrades can break them; protocol mismatch surfaces as a non-crashing error state.
- **No billing-cycle model breakdown and no web usage history** — neither is returned by `get_usage_info` (`session.model_usage` is only the current CLI process's session). Getting them would need cookie-authenticated web APIs, which are out of scope.
- Authorizing changes the default `qoderclicn` login on this machine. Switching accounts when already logged in requires the user to run `qoderclicn logout` themselves first.
- Desktop notifications cannot start login; browser login is started only from the `Qoder CN Usage: Authorize enterprise login` command or by clicking the status bar while in the `needs-auth` state.
- Custom Qoder logo icon in the status bar is **not possible** in Orca 1.4.316 (built-in icon enum only); user chose `zap` (lightning) on 2026-12-24.
- **Verification status:** macOS arm64 (Qoder CLI 1.2.1, Orca dev plugin `local.qoder-cn-usage`) has been verified live (quota fetch, status bar + zap icon, loading state, click-to-authorize, real interactive `qoderclicn -p "/logout"` + browser login, logs, tests, type check). Windows and Linux pass GitHub Actions CI (`push` / `workflow_dispatch`); interactive login on those OSes has not been run on real machines.
