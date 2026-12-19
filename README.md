# Antigravity Usage (`agy-usage`)

Keep an eye on your Antigravity account quota without leaving your flow. **Antigravity Usage** pairs a minimal, draggable in-app macOS floating HUD with a high-density telemetry side panel inside Antigravity.

## On-Screen Floating HUD (macOS)

A frosted-glass capsule (`122×32pt`) constrained strictly inside your active Antigravity window—never floating over other apps or the desktop.

![Antigravity Usage floating capsule HUD and stacked hover detail card](assets/screenshots/hud-hover.png)

- **At-a-glance pill**: Official Antigravity logo, color-coded weekly quota bar, and live percentage.
- **Hover for full details**: Shows `Gemini` and `Claude` / `GPT` weekly and 5-hour limits with stacked full-width bars, inline reset timers, and quick `Left ↑↓` / `↻` controls.
- **Click any reset timer** to toggle between relative time left (`resets in 2d 12h`) and exact reset date/time (`resets Dec 22, 6:39 AM`), synced with the side panel.
- **Drag & edge-resize anywhere inside Antigravity**: Position and custom pill/hover-card dimensions are persisted relative to the Antigravity window so moving or resizing the app carries the HUD with it. Right-click the pill for Refresh, Remaining/Used mode, Classic/Monochrome bar style, Reset Position, Reset Size, or Hide.

## Sidecar Panel — Telemetry Ledger & Insights

Open the **Usage** side panel from Antigravity's Plugins menu (or via `/usage`) for a minimal, high-density view that adapts automatically to Antigravity's light and dark themes.

| Dark Theme | Light Theme |
| :---: | :---: |
| ![Antigravity Usage sidecar panel in dark theme](assets/screenshots/sidecar-dark.png) | ![Antigravity Usage sidecar panel in light theme](assets/screenshots/sidecar-light.png) |

- **Telemetry Ledger**: Grouped into rounded cards by model family (`Gemini`, `Claude`, `GPT`) with official provider icons, stacked bars, and click-to-expand inline details (exact `% left` / `% used`, burn rate, local reset time, and included models).
- **Weekly Pace & Runway**: Compares `% quota used` against `% of week elapsed` with a vertical pace marker and projected quota remaining (or estimated exhaustion time) at reset.
- **Activity Chart (`24h` / `7d`)**: Interactive hourly/daily bar chart of local token volume and turns (`Tokens | Turns` toggle with live hover readout).
- **Model Mix & Cache Hit Ratio**: Breakdown of fresh tokens and turns across models alongside your prompt-cache hit percentage.
- **Quota Curve**: Multi-series trajectory plotted from your local 7-day rolling snapshot history.
- **Compact Settings Drawer (`⚙`)**: Toggle the floating HUD, switch `Left` / `Used`, pick `Classic` / `Mono` bar style, choose the HUD bar metric, set poll interval (`1m`, `2m`, `5m`, `10m`), reset HUD position, or inspect raw JSON.

## Data Sources & Rate-Limit Safety

- **Quota data**: Polls the official `agy usage --json` CLI in the background.
- **API-limit protections**:
  - **Activity-aware polling**: Pauses background polling completely when Antigravity is unfocused/asleep and the side panel is closed (`0` calls while idle), resuming on focus only when data is stale.
  - **15-second cooldown**: Coalesces concurrent refreshes and enforces a minimum 15s cooldown on manual refresh clicks (resetting the scheduled poll timer).
  - **Exponential backoff**: Automatically backs off on transient errors and jumps immediately to ≥5m (up to 30m) on HTTP 429 / rate-limit errors with jitter.
- **Insights telemetry**: Reads local Antigravity conversation logs under `~/.gemini/antigravity/brain/` read-only with incremental `mtime`/size tail caching—zero extra network calls.

## Build & Install

From this repository:

```bash
./scripts/install.sh
```

This compiles the universal (`arm64` + `x86_64`) native macOS Swift HUD (`agy-usage-widget`), syncs the plugin into `~/.gemini/config/plugins/agy-usage/`, and validates it with `agy plugin validate`.

To run the sidecar unit tests:

```bash
cd sidecars/usage_monitor && npm test
```

> **Note:** Antigravity runs bundled sidecars only for global plugins installed under `~/.gemini/config/plugins/<name>/`.
