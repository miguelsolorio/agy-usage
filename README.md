<p align="left">
  <img src="assets/logo.svg" alt="Usage Monitor" width="56" height="56">
</p>

# Usage Monitor (`agy-usage`)

Keep an eye on your Antigravity account quota without leaving your flow. **Usage Monitor** pairs a minimal, draggable in-app macOS floating HUD with a high-density telemetry side panel and `/usage` skill inside Antigravity.

## On-Screen Floating HUD (macOS)

A frosted-glass capsule (`122×32pt`) constrained strictly inside your active Antigravity window—never floating over other apps or the desktop.

![Usage Monitor floating capsule HUD and stacked hover detail card](assets/screenshots/hud-hover.png)

- **At-a-glance pill**: Gemini logo, color-coded 5-hour session quota bar (configurable), and live percentage.
- **Hover for full details**: Shows `Gemini` and `Claude` / `GPT` 5-hour and weekly limits with stacked full-width bars, inline reset timers, and quick `Left ↑↓` / `↻` controls.
- **Click any reset timer** to toggle between relative time left (`resets in 2d 11h`) and exact reset date/time (`resets Dec 22, 6:39 AM`), synced with the side panel.
- **Drag & edge-resize anywhere inside Antigravity**: Position and custom pill/hover-card dimensions are persisted relative to the Antigravity window with adaptive window tracking (fast during moves/resizes, low-power when stationary). Right-click the pill for Refresh, Remaining/Used mode, Classic/Monochrome bar style, Reset Position, Reset Size, or Hide.
- **Zero-setup macOS build**: When installed from the Marketplace or GitHub, the sidecar automatically compiles the native Swift HUD once on first launch (requires macOS + Xcode Command Line Tools) and caches it in the plugin's writable data directory.

## Sidecar Panel — Telemetry Ledger & Insights

Open the **Usage** side panel from Antigravity's Plugins menu (or via `/usage`) for a minimal, high-density view that adapts automatically to Antigravity's light and dark themes.

| Dark Theme | Light Theme |
| :---: | :---: |
| ![Usage Monitor sidecar panel in dark theme](assets/screenshots/sidecar-dark.png) | ![Usage Monitor sidecar panel in light theme](assets/screenshots/sidecar-light.png) |

- **Telemetry Ledger**: Grouped into rounded cards by model family (`Gemini`, `Claude`, `GPT`) with official provider icons, stacked bars, and click-to-expand inline details (exact `% left` / `% used`, burn rate, local reset time, and included models).
- **Weekly Pace & Runway**: Compares `% quota used` against `% of week elapsed` with a vertical pace marker and projected quota remaining (or estimated exhaustion time) at reset.
- **Activity Chart (`24h` / `7d`)**: Interactive hourly/daily bar chart of local token volume and turns (`Tokens | Turns` toggle with live hover readout).
- **Model Mix & Cache Hit Ratio**: Breakdown of fresh tokens and turns across models alongside your prompt-cache hit percentage.
- **Quota Curve**: Multi-series trajectory plotted from your local 7-day rolling snapshot history.
- **Compact Settings Drawer (`⚙`)**: Toggle the floating HUD, switch `Left` / `Used`, pick `Classic` / `Mono` bar style, choose the HUD bar metric, set poll interval (`1m`, `2m`, `5m`, `10m`), reset HUD position, or inspect raw JSON.

## What's Included

- **Sidecar Web UI (`sidecars/usage_monitor`)**: Live telemetry side panel in Antigravity App's auxiliary pane.
- **Skill (`/usage`)**: Quick quota summary in chat with a one-click pill to open the side panel.
- **Native macOS HUD (`UsageWidget.swift`)**: Optional floating capsule + hover card on macOS.

## Prerequisites

- **Antigravity App** with the **`agy` CLI** signed in (the sidecar polls `agy usage --json`).
- **Node.js 18+** (to run the sidecar backend).
- **macOS + Xcode Command Line Tools (`xcode-select --install`)** *(optional)*: Only needed for the native macOS floating HUD; the sidecar panel and `/usage` skill work on all platforms without it.

## Data Sources & Rate-Limit Safety

- **Quota data**: Polls the official `agy usage --json` CLI in the background.
- **API-limit protections**:
  - **Activity-aware polling**: Pauses background polling completely when Antigravity is unfocused/asleep and the side panel is closed (`0` calls while idle), resuming on focus only when data is stale.
  - **15-second cooldown & rate-limit enforcement**: Coalesces concurrent refreshes, enforces a minimum 15s cooldown with live UI countdown (even after an initial failure), and honors ≥5m (up to 30m) HTTP 429 rate-limit backoff on both background and manual refreshes.
- **Zero extra network calls**: Reads local Antigravity conversation logs under `~/.gemini/antigravity/brain/` read-only with async byte-offset incremental tailing and uses local system/host fonts only (no remote font requests).

## Install

### From GitHub via Antigravity CLI

```bash
agy plugin install https://github.com/miguelsolorio/agy-usage
```

### Local Development Build & Install

From this repository:

```bash
./scripts/install.sh
```

This compiles the universal (`arm64` + `x86_64`) native macOS Swift HUD (`agy-usage-widget`), syncs the plugin into `~/.gemini/config/plugins/agy-usage/`, and validates it with `agy plugin validate`.

### Automatic Hot Reload

Once running, the sidecar watches its installed files and hot-reloads automatically whenever you re-run `./scripts/install.sh`:

- **CSS edits (`styles.css`)**: Hot-swaps the stylesheet in place with zero flicker.
- **UI / asset edits (`index.html`, `app.js`, `assets/*`)**: Reloads the side panel while preserving active range, metric, expanded rows, and scroll position.
- **Swift HUD edits (`UsageWidget.swift`)**: Restarts the native macOS HUD binary automatically.
- **Backend edits (`main.mjs`, `lib/*.mjs`)**: Exits cleanly so Antigravity respawns the updated sidecar while the open panel reconnects seamlessly.

### Tests

```bash
cd sidecars/usage_monitor && npm test
```

> **Note:** Antigravity runs bundled sidecars only for global plugins installed under `~/.gemini/config/plugins/<name>/`.
