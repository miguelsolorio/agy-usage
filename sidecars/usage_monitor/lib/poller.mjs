import {
  MAX_BACKOFF_MS,
  MIN_REFRESH_COOLDOWN_MS,
  RATE_LIMIT_MIN_BACKOFF_MS,
  UI_ACTIVE_TTL_MS,
} from './constants.mjs';
import { isRateLimitError } from './usage.mjs';

export function createPoller({
  fetchUsage,
  getSettings,
  isHudActive,
  onUsageSuccess,
  onStateChange,
  now = () => Date.now(),
  random = () => Math.random(),
}) {
  const state = {
    usage: null,
    lastUpdated: null,
    lastAttemptMs: 0,
    consecutiveErrors: 0,
    lastErrorWasRateLimit: false,
    backoffUntilMs: 0,
    stale: false,
    refreshing: false,
    error: null,
    version: 1,
  };

  let inflightRefresh = null;
  let pollTimer = null;
  let lastUiSeenMs = 0;
  let shuttingDown = false;

  function bumpVersion() {
    state.version += 1;
  }

  function markUiSeen() {
    lastUiSeenMs = now();
  }

  function isUserActive() {
    const uiRecentlySeen = now() - lastUiSeenMs < UI_ACTIVE_TTL_MS;
    return uiRecentlySeen || Boolean(isHudActive());
  }

  function isPollingPaused() {
    return !pollTimer && !state.refreshing;
  }

  function computeNextPollDelayMs() {
    const baseMs = getSettings().pollIntervalSec * 1000;
    let delayMs = baseMs;

    if (state.consecutiveErrors > 0) {
      const expMs = Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, state.consecutiveErrors));
      delayMs = Math.max(expMs, state.backoffUntilMs - now());
    }

    // Add ±10% jitter to avoid synchronized polling bursts
    const jitter = 0.9 + random() * 0.2;
    return Math.max(MIN_REFRESH_COOLDOWN_MS, Math.round(delayMs * jitter));
  }

  function clearPollTimer() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    clearPollTimer();
    if (shuttingDown) return;

    // Pause background polling completely while Antigravity is unfocused/sleeping AND sidecar UI is closed
    if (!isUserActive() && state.usage !== null) {
      return;
    }

    const delayMs = computeNextPollDelayMs();
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!isUserActive() && state.usage !== null) return;
      refreshUsage({ source: 'poll' });
    }, delayMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function wakePollingIfStale() {
    if (shuttingDown) return;
    const t = now();
    const ageMs = state.lastUpdated ? t - Date.parse(state.lastUpdated) : Infinity;
    const minWaitMs = Math.max(getSettings().pollIntervalSec * 1000, MIN_REFRESH_COOLDOWN_MS);
    if (t >= state.backoffUntilMs && ageMs >= minWaitMs) {
      refreshUsage({ source: 'wake' });
    } else if (!pollTimer) {
      scheduleNextPoll();
    }
  }

  function pauseIfInactive() {
    if (!isUserActive() && pollTimer) {
      clearPollTimer();
    }
  }

  function getThrottleMeta() {
    const t = now();
    const cooldownMs =
      state.lastAttemptMs > 0
        ? Math.max(0, MIN_REFRESH_COOLDOWN_MS - (t - state.lastAttemptMs))
        : 0;
    const backoffMs =
      state.lastErrorWasRateLimit && state.backoffUntilMs > t
        ? state.backoffUntilMs - t
        : 0;
    return {
      cooldownMs: Math.max(cooldownMs, backoffMs),
      backoffMs,
      rateLimited: backoffMs > 0,
      pollingPaused: isPollingPaused(),
    };
  }

  async function refreshUsage({ source = 'manual' } = {}) {
    if (inflightRefresh) return inflightRefresh;

    const t = now();
    // Enforce cooldown on repeated calls (including after an initial failed fetch; only first boot bypasses)
    if (state.lastAttemptMs > 0 && t - state.lastAttemptMs < MIN_REFRESH_COOLDOWN_MS) {
      return;
    }
    // Honor active backoff for background wakes, and ALWAYS honor 429 rate-limit backoff even for manual clicks
    if (t < state.backoffUntilMs && (source !== 'manual' || state.lastErrorWasRateLimit)) {
      scheduleNextPoll();
      return;
    }

    state.lastAttemptMs = t;
    state.refreshing = true;
    bumpVersion();
    onStateChange?.();

    inflightRefresh = (async () => {
      try {
        const normalized = await fetchUsage();
        state.usage = normalized;
        state.lastUpdated = new Date(now()).toISOString();
        state.stale = false;
        state.error = null;
        state.consecutiveErrors = 0;
        state.lastErrorWasRateLimit = false;
        state.backoffUntilMs = 0;
        onUsageSuccess?.(normalized);
      } catch (err) {
        const msg = err?.message || String(err);
        state.error = msg;
        state.stale = true;
        state.consecutiveErrors += 1;
        const rateLimited = isRateLimitError(msg);
        state.lastErrorWasRateLimit = rateLimited;
        const baseMs = getSettings().pollIntervalSec * 1000;
        const expMs = Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, state.consecutiveErrors));
        const floorMs = rateLimited ? RATE_LIMIT_MIN_BACKOFF_MS : 0;
        state.backoffUntilMs = now() + Math.max(expMs, floorMs);
        console.error('[agy-usage]', msg);
      } finally {
        state.refreshing = false;
        inflightRefresh = null;
        bumpVersion();
        onStateChange?.();
        // Reset poll schedule after every completed fetch so manual refreshes don't double-poll
        scheduleNextPoll();
      }
    })();

    return inflightRefresh;
  }

  function stop() {
    shuttingDown = true;
    clearPollTimer();
  }

  return {
    state,
    bumpVersion,
    markUiSeen,
    isUserActive,
    isPollingPaused,
    getThrottleMeta,
    scheduleNextPoll,
    wakePollingIfStale,
    pauseIfInactive,
    refreshUsage,
    stop,
  };
}
