# Changelog

## 1.0.0 — 2026-12-24

### Features

- Status bar shows `Qoder CN:` with used and remaining Credits percent for the current Qoder CN enterprise account. Hover shows the enterprise name, used / limit Credits and remaining credits.
- Refreshes about every 3 minutes, and on demand by clicking the status bar. While a click refresh runs, the item shows `Loading...` / `加载中...`.
- When the Qoder CN CLI login is missing or expired, the status bar shows `Click to authorize` / `点击授权`. Clicking it starts enterprise browser login.
- Enterprise accounts only (`user_type: "enterprise"` or an organization id). Personal accounts show `Enterprise required`.
- Follows Orca light and dark themes and language; English and Simplified Chinese.
- Qoder CN IDE does not need to stay open. The plugin uses the local Qoder CN CLI login and never reads or stores your token.
