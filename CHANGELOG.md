# Changelog

## 1.0.3 — 2026-12-29

### Bug Fixes

- After the network comes back following a long outage, the status bar now refreshes automatically within about a minute instead of staying on the stale warning until clicked.

## 1.0.2 — 2026-12-28

### Improvements

- Clarified in the manifest and README that this is an unofficial community plugin, and replaced the Qoder brand mark in the icon and cover with original artwork.
- Documented the read-only Orca `profile-state.db` access used for locale detection.

## 1.0.1 — 2026-12-24

### Bug Fixes

- Windows: the browser sign-in fallback now opens the complete authorization URL instead of truncating it at `&`.
- When a refresh fails and cached data is shown, the status bar now uses the warning tone at any usage level, and the tooltip explains that the values are from the last successful refresh.
- Accounts whose quota has no positive credit limit now show used Credits in the status bar.
- Fixed the plugin crashing when the Qoder CN CLI exits while a usage request is in flight.
- The status bar now falls back to the OS language when Orca's UI language is unavailable, including on Windows.
- No longer show a sign-in notification when the Qoder CN CLI is not installed.

### Improvements

- Timeout errors now display in Simplified Chinese.

## 1.0.0 — 2026-12-24

### Features

- Status bar shows `Qoder CN:` with used and remaining Credits percent for the current Qoder CN enterprise account. Hover shows the enterprise name, used / limit Credits and remaining credits.
- Refreshes about every 3 minutes, and on demand by clicking the status bar. While a click refresh runs, the item shows `Loading...` / `加载中...`.
- When the Qoder CN CLI login is missing or expired, the status bar shows `Click to authorize` / `点击授权`. Clicking it starts enterprise browser login.
- Enterprise accounts only (`user_type: "enterprise"` or an organization id). Personal accounts show `Enterprise required`.
- Follows Orca light and dark themes and language; English and Simplified Chinese.
- Qoder CN IDE does not need to stay open. The plugin uses the local Qoder CN CLI login and never reads or stores your token.
