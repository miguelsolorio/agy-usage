/**
 * Shared constants, validation bounds, and default settings for agy-usage.
 * Exported to both the web UI and the native macOS HUD via the state payload.
 */

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_HISTORY_INTERVAL_MS = 5 * 60 * 1000;
export const MAX_HISTORY_POINTS = 2500;
export const HISTORY_COMPACT_HYSTERESIS = 250;

export const VALID_POLL_SECONDS = new Set([60, 120, 300, 600]);
export const MIN_REFRESH_COOLDOWN_MS = 15 * 1000;
export const MAX_BACKOFF_MS = 30 * 60 * 1000;
export const RATE_LIMIT_MIN_BACKOFF_MS = 5 * 60 * 1000;
export const UI_ACTIVE_TTL_MS = 2 * 60 * 1000;
export const INSIGHTS_TTL_MS = 15 * 1000;

export const MAX_STANDALONE_BODY_BYTES = 64 * 1024;
export const MAX_WIDGET_STDOUT_BUF = 64 * 1024;

export const UI_LIMITS = Object.freeze({
  hudMinWidth: 104,
  hudMaxWidth: 320,
  hudMinHeight: 26,
  hudMaxHeight: 48,
  popoverMinWidth: 236,
  popoverMaxWidth: 440,
  healthOk: 0.5,
  healthWarn: 0.2,
});

export function createDefaultSettings(platform = process.platform) {
  return {
    widgetEnabled: platform === 'darwin',
    displayMode: 'remaining', // 'remaining' | 'used'
    resetFormat: 'relative',  // 'relative' | 'date'
    barStyle: 'classic',      // 'classic' | 'mono'
    primaryBucketId: 'gemini-5h', // bucket id, 'lowest-5h', or 'lowest-weekly'
    pollIntervalSec: 120,
    widgetPosition: null, // { rx: number, ry: number } | null
    widgetSize: null,     // { width: number, height: number } | null
    popoverWidth: null,   // number | null
  };
}
