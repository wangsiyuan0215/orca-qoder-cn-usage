# Qoder CN Usage

![Qoder CN Usage for Orca](docs/images/hero.png)

**Qoder CN Enterprise credits quota in the Orca status bar.**

> **Unofficial community plugin.** Qoder CN Usage is an independent community plugin for Orca. It is not made, endorsed, or supported by Qoder or Alibaba. Qoder and Qoder CN are trademarks of their respective owners.

Enterprise users often work in Orca and quit Qoder CN. Qoder CN Usage reads the local Qoder CN CLI enterprise login and keeps the current Credits quota visible in Orca's status bar, without Qoder CN running.

![Qoder CN Usage status bar item](docs/images/status-bar.png)

## Install

```sh
orca plugin install wangsiyuan0215/orca-qoder-cn-usage
```

Approve the plugin's trusted-worker access. The status bar then shows `Qoder CN:` with used and remaining Credits percent.

## Features

- **Status bar overview.** `Qoder CN:` plus used and remaining Credits percent. Hover shows the enterprise name, used / limit Credits and remaining credits.
- **Refresh.** About every 3 minutes, and on demand by clicking the status bar. While a click refresh runs, the item shows `Loading...` / `加载中...`.
- **Enterprise login.** When the Qoder CN CLI login is missing or expired, the status bar shows `Click to authorize` / `点击授权`. Clicking it starts `qoderclicn login` browser authorization. Authorizing updates the default Qoder CN CLI login on this machine.
- **Enterprise accounts only.** Requires an enterprise login (`user_type: "enterprise"` or an organization id). Personal accounts show `Enterprise required`.
- **Feels native.** Follows Orca's light and dark themes and language; English and Simplified Chinese. The status bar uses Orca's built-in lightning icon.
- **No IDE needed.** Qoder CN IDE does not need to stay open. The plugin uses the local Qoder CN CLI login and never reads or stores your token.

| Status bar | Light theme |
| --- | --- |
| ![Status bar](docs/images/status-bar.png) | ![Light theme](docs/images/status-bar-light.png) |

| Click to authorize | Refresh on click |
| --- | --- |
| ![Click to authorize](docs/images/authorize.png) | ![Loading while refreshing](docs/images/loading.png) |

## Requirements

- Orca 1.4.274 or later
- Qoder CN CLI (`qoderclicn`)
- A Qoder CN enterprise account signed in through the CLI, or click the status bar's `Click to authorize` state to sign in

The plugin is status-bar only; it does not add a sidebar panel.

## Permissions

| Capability | Why |
| --- | --- |
| `storage:own` | Keep the last successful usage snapshot. The snapshot never contains the CLI token. |
| `notifications:show` | Remind when enterprise login is required. The notification cannot start login by itself. |

The trusted worker runs the local `qoderclicn` CLI and reads its login state. It sends usage data nowhere except what `qoderclicn` itself sends to Qoder CN's endpoints. No telemetry.

Locale detection also reads Orca's local `profile-state.db` read-only (`src/locale.ts`) to pick up the `uiLanguage` setting. Nothing from that file is stored or sent; this will move to a Host API once one is available.

## Limits

- Depends on the `qoderclicn --sdk` protocol (`daemon_protocol_version: 2`) and local CLI login storage, which are not a stable public plugin API. CLI upgrades can change them.
- No per-model or billing-cycle breakdown; the plugin shows the enterprise Credits quota only.
- Orca status bar icons only accept built-in names and styling is limited to text, icon and tone; a custom Qoder logo or custom background is not supported.
- Authorizing replaces the default `qoderclicn` login on this machine. Switching accounts requires signing out first (`qoderclicn -p "/logout"`).
- Headless Linux / SSH / CI sessions may have no browser for the login flow.
- Usage figures come from Qoder CN and may be delayed; the Qoder CN console remains the source of truth.

## Develop

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
node scripts/coverage.mjs
orca plugin dev watch .
```

The worker is `src/worker.ts`. `src/api.ts` talks to `qoderclicn --sdk`, `src/auth.ts` handles CLI lookup and login, and `src/protocol.ts` defines the snapshot types. There is no build step. `node scripts/coverage.mjs` enforces 100% line, branch and function coverage on `api.ts`, `auth.ts`, `i18n.ts`, `locale.ts`, `usage.ts` and `worker.ts`.

GitHub Actions (`.github/workflows/test.yml`) runs validate, `orca plugin test` and the 100% coverage gate on Ubuntu and Windows on every push, pull request and manual dispatch. macOS is tested locally before each release.

## License

[MIT](LICENSE)
