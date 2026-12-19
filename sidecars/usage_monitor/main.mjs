/**
 * Antigravity Usage sidecar backend.
 *
 * - Polls `agy usage --json` with activity/visibility-aware scheduling,
 *   15s manual-refresh cooldown, and exponential backoff on errors / 429s.
 * - Persists settings and 7-day rolling usage history in ANTIGRAVITY_EXECUTABLE_DATA_DIR.
 * - Incrementally parses local Antigravity conversation transcripts on demand for sidecar insights.
 * - Serves the full-stats web UI in Antigravity's auxiliary side panel via `sidecar_sdk`
 *   (with a zero-dependency `node:http` fallback when run standalone).
 * - Supervises the native macOS floating HUD widget (`bin/agy-usage-widget`) over stdin/stdout NDJSON.
 */

import { execFile, spawn } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', '..');
const APP_DATA_DIR =
  process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR ||
  process.env.ANTIGRAVITY_APP_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity');
const BRAIN_DIR = join(APP_DATA_DIR, 'brain');
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(APP_DATA_DIR, 'sidecar_data', 'agy-usage', 'usage_monitor', 'data');

mkdirSync(DATA_DIR, { recursive: true });

const SETTINGS_PATH = join(DATA_DIR, 'settings.json');
const HISTORY_PATH = join(DATA_DIR, 'history.jsonl');
const WIDGET_BIN = join(__dirname, 'bin', 'agy-usage-widget');
const LOGO_PNG = join(PLUGIN_ROOT, 'assets', 'antigravity-logo.png');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_HISTORY_INTERVAL_MS = 5 * 60 * 1000;
const MAX_HISTORY_POINTS = 2500;
const HISTORY_COMPACT_HYSTERESIS = 250;
const VALID_POLL_SECONDS = new Set([60, 120, 300, 600]);
const MIN_REFRESH_COOLDOWN_MS = 15 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const RATE_LIMIT_MIN_BACKOFF_MS = 5 * 60 * 1000;
const UI_ACTIVE_TTL_MS = 2 * 60 * 1000;
const MAX_STANDALONE_BODY_BYTES = 64 * 1024;
const MAX_WIDGET_STDOUT_BUF = 64 * 1024;

const DEFAULT_SETTINGS = {
  widgetEnabled: process.platform === 'darwin',
  displayMode: 'remaining', // 'remaining' | 'used'
  resetFormat: 'relative',  // 'relative' | 'date'
  barStyle: 'classic',      // 'classic' | 'mono' | 'ticks'
  primaryBucketId: 'gemini-weekly', // bucket id or 'lowest-weekly'
  pollIntervalSec: 120,
  widgetPosition: null, // { rx: number, ry: number } | null
  widgetSize: null,     // { width: number, height: number } | null
  popoverWidth: null,   // number | null
};

// ---------------------------------------------------------------------------
// Settings persistence
// ---------------------------------------------------------------------------

function loadSettings() {
  try {
    if (!existsSync(SETTINGS_PATH)) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8'));
    return sanitizeSettings({ ...DEFAULT_SETTINGS, ...(parsed && typeof parsed === 'object' ? parsed : {}) });
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function sanitizeSettings(raw) {
  const next = { ...DEFAULT_SETTINGS };
  next.widgetEnabled = Boolean(raw.widgetEnabled);
  next.displayMode = raw.displayMode === 'used' ? 'used' : 'remaining';
  next.resetFormat = raw.resetFormat === 'date' ? 'date' : 'relative';
  next.barStyle = raw.barStyle === 'ticks' || raw.barStyle === 'mono' ? raw.barStyle : 'classic';
  next.primaryBucketId =
    typeof raw.primaryBucketId === 'string' && raw.primaryBucketId.trim()
      ? raw.primaryBucketId.trim()
      : 'gemini-weekly';
  const poll = Number(raw.pollIntervalSec);
  // Migrate legacy 30s setting safely to 60s minimum
  next.pollIntervalSec = VALID_POLL_SECONDS.has(poll) ? poll : poll === 30 ? 60 : 120;
  if (
    raw.widgetPosition &&
    typeof raw.widgetPosition === 'object' &&
    Number.isFinite(Number(raw.widgetPosition.rx)) &&
    Number.isFinite(Number(raw.widgetPosition.ry))
  ) {
    next.widgetPosition = {
      rx: Math.max(0, Math.min(1, Number(raw.widgetPosition.rx))),
      ry: Math.max(0, Math.min(1, Number(raw.widgetPosition.ry))),
    };
  } else {
    next.widgetPosition = null;
  }
  if (
    raw.widgetSize &&
    typeof raw.widgetSize === 'object' &&
    Number.isFinite(Number(raw.widgetSize.width)) &&
    Number.isFinite(Number(raw.widgetSize.height))
  ) {
    next.widgetSize = {
      width: Math.max(104, Math.min(320, Math.round(Number(raw.widgetSize.width)))),
      height: Math.max(26, Math.min(48, Math.round(Number(raw.widgetSize.height)))),
    };
  } else {
    next.widgetSize = null;
  }
  if (raw.popoverWidth !== null && raw.popoverWidth !== undefined && Number.isFinite(Number(raw.popoverWidth))) {
    next.popoverWidth = Math.max(210, Math.min(440, Math.round(Number(raw.popoverWidth))));
  } else {
    next.popoverWidth = null;
  }
  return next;
}

function saveSettings(next) {
  try {
    const tmp = `${SETTINGS_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf-8');
    renameSync(tmp, SETTINGS_PATH);
  } catch (err) {
    console.error('[agy-usage] failed to save settings:', err.message);
  }
}

let settings = loadSettings();

// ---------------------------------------------------------------------------
// History persistence & burn-rate estimation
// ---------------------------------------------------------------------------

let history = [];

function loadHistory() {
  try {
    if (!existsSync(HISTORY_PATH)) return [];
    const cutoff = Date.now() - SEVEN_DAYS_MS;
    const lines = readFileSync(HISTORY_PATH, 'utf-8').split('\n');
    const kept = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const ms = Date.parse(entry.ts);
        if (Number.isFinite(ms) && ms >= cutoff && entry.buckets && typeof entry.buckets === 'object') {
          kept.push(entry);
        }
      } catch {
        // skip malformed lines
      }
    }
    const trimmed = kept.slice(-MAX_HISTORY_POINTS);
    if (trimmed.length !== lines.filter(Boolean).length) {
      rewriteHistory(trimmed);
    }
    return trimmed;
  } catch {
    return [];
  }
}

function rewriteHistory(entries) {
  try {
    const tmp = `${HISTORY_PATH}.tmp`;
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
    writeFileSync(tmp, body, 'utf-8');
    renameSync(tmp, HISTORY_PATH);
  } catch (err) {
    console.error('[agy-usage] failed to rewrite history:', err.message);
  }
}

function recordHistory(usageData) {
  if (!usageData || !Array.isArray(usageData.groups)) return;
  const buckets = {};
  for (const g of usageData.groups) {
    for (const b of g.buckets || []) {
      if (b.id && typeof b.remaining_fraction === 'number') {
        buckets[b.id] = Number(b.remaining_fraction.toFixed(5));
      }
    }
  }
  if (!Object.keys(buckets).length) return;

  const nowMs = Date.now();
  const prev = history[history.length - 1];
  const changed =
    !prev ||
    Object.keys(buckets).some(
      (id) => Math.abs((prev.buckets?.[id] ?? -1) - buckets[id]) >= 0.002
    );
  const due = !prev || nowMs - Date.parse(prev.ts) >= MIN_HISTORY_INTERVAL_MS;

  if (!changed && !due) return;

  const entry = { ts: new Date(nowMs).toISOString(), buckets };
  history.push(entry);
  try {
    appendFileSync(HISTORY_PATH, JSON.stringify(entry) + '\n', 'utf-8');
  } catch (err) {
    console.error('[agy-usage] failed to append history:', err.message);
  }
  // Hysteresis avoids rewriting the full file on every append at the cap
  if (history.length > MAX_HISTORY_POINTS + HISTORY_COMPACT_HYSTERESIS) {
    const cutoff = nowMs - SEVEN_DAYS_MS;
    history = history.filter((e) => Date.parse(e.ts) >= cutoff).slice(-MAX_HISTORY_POINTS);
    rewriteHistory(history);
  }
}

function downsampleHistory(entries, maxPoints = 240) {
  if (entries.length <= maxPoints) return entries;
  const out = [];
  const step = (entries.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(entries[Math.round(i * step)]);
  }
  return out;
}

function computeBurnRates() {
  const rates = {};
  if (history.length < 2) return rates;
  const latest = history[history.length - 1];
  const latestMs = Date.parse(latest.ts);
  if (!Number.isFinite(latestMs)) return rates;

  const lookbackMs = 24 * 60 * 60 * 1000;
  for (const [id, curVal] of Object.entries(latest.buckets || {})) {
    let anchor = null;
    let prevSeenV = curVal;
    for (let i = history.length - 2; i >= 0; i--) {
      const e = history[i];
      const ms = Date.parse(e.ts);
      if (!Number.isFinite(ms) || latestMs - ms > lookbackMs) break;
      const v = e.buckets?.[id];
      if (typeof v !== 'number') continue;
      // Stop if a quota reset occurred (later point is significantly higher than earlier point)
      if (prevSeenV - v > 0.05) break;
      prevSeenV = v;
      anchor = { ms, v };
    }
    if (!anchor) continue;
    const dtHours = (latestMs - anchor.ms) / 3600000;
    const consumed = anchor.v - curVal;
    if (dtHours >= 0.05 && consumed > 0.001) {
      const pctPerHour = (consumed / dtHours) * 100;
      const hoursUntilEmpty = curVal > 0 && pctPerHour > 0 ? (curVal * 100) / pctPerHour : null;
      rates[id] = {
        pctPerHour: Number(pctPerHour.toFixed(2)),
        hoursUntilEmpty: hoursUntilEmpty !== null ? Number(hoursUntilEmpty.toFixed(1)) : null,
        windowHours: Number(dtHours.toFixed(1)),
      };
    }
  }
  return rates;
}

history = loadHistory();

// ---------------------------------------------------------------------------
// Local Antigravity transcript telemetry & quota pacing insights (read-only)
// ---------------------------------------------------------------------------

const transcriptCache = new Map(); // filePath -> { ino, mtimeMs, size, partialLine, steps }
let insightsCache = { at: 0, value: null };
const INSIGHTS_TTL_MS = 15000;

function formatModelLabel(raw) {
  const s = String(raw || 'unknown').trim();
  const known = s
    .replace(/^gemini-4-/i, 'Gemini ')
    .replace(/^gemini-/i, 'Gemini ')
    .replace(/-tiered-/i, ' ')
    .replace(/-/g, ' ');
  return known
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      if (/^(gpt|o\d)$/i.test(w)) return w.toUpperCase();
      if (/^(xhigh)$/i.test(w)) return 'XHigh';
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

function parseTranscriptChunk(text, cutoffMs, outSteps) {
  const lines = text.split('\n');
  const trailing = lines.pop() ?? '';
  for (const line of lines) {
    if (!line || !line.includes('"model"')) continue;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj.model !== 'string' || !obj.model) continue;
      const tsMs = Date.parse(obj.created_at);
      if (!Number.isFinite(tsMs) || tsMs < cutoffMs) continue;
      outSteps.push({
        tsMs,
        model: obj.model,
        inTok: Number(obj.input_tokens || 0),
        outTok: Number(obj.output_tokens || 0),
        cacheTok: Number(obj.cache_read_tokens || 0),
      });
    } catch {
      // skip malformed line
    }
  }
  return trailing;
}

function readTranscriptSteps(filePath, cutoffMs) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    transcriptCache.delete(filePath);
    return [];
  }
  if (!st.isFile() || st.mtimeMs < cutoffMs) {
    transcriptCache.delete(filePath);
    return [];
  }

  const hit = transcriptCache.get(filePath);
  if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.steps;
  }

  // Incremental tail read when file only grew in place
  if (hit && hit.ino === st.ino && st.size > hit.size) {
    const deltaBytes = st.size - hit.size;
    try {
      const fd = openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(deltaBytes);
        const bytesRead = readSync(fd, buf, 0, deltaBytes, hit.size);
        const chunk = hit.partialLine + buf.subarray(0, bytesRead).toString('utf-8');
        hit.partialLine = parseTranscriptChunk(chunk, cutoffMs, hit.steps);
        hit.mtimeMs = st.mtimeMs;
        hit.size = st.size;
        return hit.steps;
      } finally {
        closeSync(fd);
      }
    } catch {
      // fall through to full read
    }
  }

  // Full read (first visit or file shrunk/replaced)
  const steps = [];
  let partialLine = '';
  try {
    const text = readFileSync(filePath, 'utf-8');
    partialLine = parseTranscriptChunk(text, cutoffMs, steps);
  } catch {
    return [];
  }

  transcriptCache.set(filePath, {
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    size: st.size,
    partialLine,
    steps,
  });
  return steps;
}

function collectRecentTranscriptSteps(nowMs) {
  const cutoffMs = nowMs - SEVEN_DAYS_MS;
  const allSteps = [];
  let entries;
  try {
    entries = readdirSync(BRAIN_DIR, { withFileTypes: true });
  } catch {
    return allSteps;
  }

  const seenPaths = new Set();
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const p = join(BRAIN_DIR, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    seenPaths.add(p);
    const steps = readTranscriptSteps(p, cutoffMs);
    for (const s of steps) {
      if (s.tsMs >= cutoffMs) allSteps.push(s);
    }
  }

  for (const k of transcriptCache.keys()) {
    if (!seenPaths.has(k)) transcriptCache.delete(k);
  }
  return allSteps;
}

function aggregateWindow(steps, nowMs, kind) {
  const is24h = kind === '24h';
  const bucketCount = is24h ? 24 : 7;
  const bucketSpanMs = is24h ? 3600000 : 86400000;

  let alignedStartMs;
  if (is24h) {
    const curHour = new Date(nowMs);
    curHour.setMinutes(0, 0, 0);
    alignedStartMs = curHour.getTime() - (bucketCount - 1) * bucketSpanMs;
  } else {
    const today = new Date(nowMs);
    today.setHours(0, 0, 0, 0);
    alignedStartMs = today.getTime() - (bucketCount - 1) * bucketSpanMs;
  }

  const buckets = Array.from({ length: bucketCount }, (_, i) => {
    const ts = alignedStartMs + i * bucketSpanMs;
    const d = new Date(ts);
    const label = is24h
      ? d.toLocaleTimeString(undefined, { hour: 'numeric' }).replace(':00', '')
      : d.toLocaleDateString(undefined, { weekday: 'short' });
    const fullLabel = is24h
      ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    return { ts: new Date(ts).toISOString(), label, fullLabel, fresh: 0, output: 0, cache: 0, turns: 0 };
  });

  const modelMap = new Map();
  let totalTurns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;

  for (const s of steps) {
    // Use exact chart window start so bars, header totals, and Model Mix reconcile 100%
    if (s.tsMs < alignedStartMs) continue;
    const idx = Math.floor((s.tsMs - alignedStartMs) / bucketSpanMs);
    if (idx < 0 || idx >= bucketCount) continue;

    const fresh = s.inTok + s.outTok;
    totalTurns += 1;
    inputTokens += s.inTok;
    outputTokens += s.outTok;
    cacheReadTokens += s.cacheTok;

    buckets[idx].fresh += fresh;
    buckets[idx].output += s.outTok;
    buckets[idx].cache += s.cacheTok;
    buckets[idx].turns += 1;

    const cur = modelMap.get(s.model) || {
      id: s.model,
      label: formatModelLabel(s.model),
      turns: 0,
      input: 0,
      output: 0,
      fresh: 0,
      cache: 0,
    };
    cur.turns += 1;
    cur.input += s.inTok;
    cur.output += s.outTok;
    cur.fresh += fresh;
    cur.cache += s.cacheTok;
    modelMap.set(s.model, cur);
  }

  const freshTokens = inputTokens + outputTokens;
  const totalInputAll = inputTokens + cacheReadTokens;
  const cacheHitPct = totalInputAll > 0 ? Number(((cacheReadTokens / totalInputAll) * 100).toFixed(1)) : 0;

  const models = [...modelMap.values()]
    .sort((a, b) => b.fresh - a.fresh || b.turns - a.turns)
    .map((m) => ({
      ...m,
      sharePct: freshTokens > 0 ? Number(((m.fresh / freshTokens) * 100).toFixed(1)) : 0,
    }));

  return {
    totalTurns,
    inputTokens,
    outputTokens,
    freshTokens,
    cacheReadTokens,
    cacheHitPct,
    buckets,
    models,
  };
}

function computePacing(usageData, nowMs) {
  if (!usageData?.groups?.length) return [];
  const out = [];
  for (const g of usageData.groups) {
    const weekly = (g.buckets || []).find((b) => b.window === 'weekly');
    if (!weekly || !weekly.reset_time) continue;
    const resetMs = Date.parse(weekly.reset_time);
    if (!Number.isFinite(resetMs)) continue;

    const totalMs = SEVEN_DAYS_MS;
    const remainMs = Math.max(0, Math.min(totalMs, resetMs - nowMs));
    const elapsedMs = totalMs - remainMs;
    const elapsedFrac = elapsedMs / totalMs;
    const usedFrac = weekly.used_fraction;
    const deltaPct = Math.round((usedFrac - elapsedFrac) * 100);

    let projectedRemAtReset = null;
    if (elapsedFrac >= 0.03) {
      const projectedUsed = usedFrac / elapsedFrac;
      projectedRemAtReset = Math.round((1 - projectedUsed) * 100);
    }

    let status = 'on-track';
    if (usedFrac === 0) status = 'unused';
    else if (elapsedFrac < 0.03) status = 'on-track';
    else if (deltaPct <= -5) status = 'under';
    else if (deltaPct >= 8) status = 'over';

    out.push({
      groupName: g.name,
      bucketId: weekly.id,
      usedPct: Math.round(usedFrac * 100),
      remainingPct: Math.round(weekly.remaining_fraction * 100),
      elapsedPct: Math.round(elapsedFrac * 100),
      deltaPct,
      status,
      projectedRemAtReset,
      hoursLeft: Number((remainMs / 3600000).toFixed(1)),
      resetTime: weekly.reset_time,
    });
  }
  return out;
}

function getInsights() {
  const nowMs = Date.now();
  if (insightsCache.value && nowMs - insightsCache.at < INSIGHTS_TTL_MS) {
    return {
      ...insightsCache.value,
      pacing: computePacing(state.usage, nowMs),
    };
  }
  const steps = collectRecentTranscriptSteps(nowMs);
  const windows = {
    '24h': aggregateWindow(steps, nowMs, '24h'),
    '7d': aggregateWindow(steps, nowMs, '7d'),
  };
  insightsCache = { at: nowMs, value: { windows } };
  return {
    pacing: computePacing(state.usage, nowMs),
    windows,
  };
}

// ---------------------------------------------------------------------------
// `agy` CLI discovery & rate-limit-safe usage polling
// ---------------------------------------------------------------------------

function isExecutable(p) {
  if (!p) return false;
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveAgyBinary() {
  const candidates = [
    process.env.AGY_BIN,
    join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    join(homedir(), '.gemini', 'antigravity', 'bin', 'agy'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (isExecutable(c)) return c;
  }
  return 'agy';
}

const AGY_BIN = resolveAgyBinary();

function parseModelsFromDescription(desc) {
  if (typeof desc !== 'string') return [];
  const m = desc.match(/Models within this group:\s*(.+)$/i);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeUsageResponse(raw) {
  const data = raw?.command?.data || raw?.data || null;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('Unexpected response format from `agy usage --json`');
  }
  const groups = data.groups.map((g, gi) => {
    const models = parseModelsFromDescription(g.description);
    const buckets = (g.buckets || []).map((b, bi) => {
      const rem = typeof b.remaining_fraction === 'number'
        ? Math.max(0, Math.min(1, b.remaining_fraction))
        : 0;
      const used = Math.max(0, Math.min(1, 1 - rem));
      return {
        id: b.id || `group-${gi}-bucket-${bi}`,
        name: b.name || (b.window === 'weekly' ? 'Weekly Limit Remaining' : 'Five Hour Limit Remaining'),
        description: b.description || '',
        window: b.window || 'unknown',
        remaining_fraction: rem,
        used_fraction: used,
        remaining_pct: Math.round(rem * 100),
        used_pct: Math.round(used * 100),
        reset_time: b.reset_time || null,
      };
    });
    return {
      name: g.name || `Group ${gi + 1}`,
      description: g.description || '',
      models,
      buckets,
    };
  });

  return {
    description: data.description || '',
    groups,
    rawText: typeof raw?.response === 'string' ? raw.response : '',
  };
}

const state = {
  usage: null,
  lastUpdated: null,
  lastAttemptMs: 0,
  consecutiveErrors: 0,
  backoffUntilMs: 0,
  stale: false,
  refreshing: false,
  error: null,
};

let inflightRefresh = null;
let pollTimer = null;
let lastUiSeenMs = 0;
let hudVisible = process.platform === 'darwin'; // refined live by widget visibility events

function isRateLimitError(msg) {
  return /\b429\b|rate.?limit|too many|resource.?exhausted/i.test(String(msg || ''));
}

function isUserActive() {
  const uiRecentlySeen = Date.now() - lastUiSeenMs < UI_ACTIVE_TTL_MS;
  return uiRecentlySeen || (Boolean(widgetProc) && hudVisible);
}

function computeNextPollDelayMs() {
  const baseMs = settings.pollIntervalSec * 1000;
  let delayMs = baseMs;

  if (state.consecutiveErrors > 0) {
    const expMs = Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, state.consecutiveErrors));
    delayMs = Math.max(expMs, state.backoffUntilMs - Date.now());
  }

  // Add ±10% jitter to avoid synchronized polling bursts
  const jitter = 0.9 + Math.random() * 0.2;
  return Math.max(MIN_REFRESH_COOLDOWN_MS, Math.round(delayMs * jitter));
}

function scheduleNextPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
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
  const now = Date.now();
  const ageMs = state.lastUpdated ? now - Date.parse(state.lastUpdated) : Infinity;
  const minWaitMs = Math.max(settings.pollIntervalSec * 1000, MIN_REFRESH_COOLDOWN_MS);
  if (now >= state.backoffUntilMs && ageMs >= minWaitMs) {
    refreshUsage({ source: 'wake' });
  } else if (!pollTimer) {
    scheduleNextPoll();
  }
}

function fetchAgyUsage() {
  return new Promise((resolve, reject) => {
    const extraPaths = [
      join(homedir(), '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(homedir(), '.gemini', 'antigravity', 'bin'),
    ];
    const currentPath = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
    const env = {
      ...process.env,
      PATH: [...extraPaths, currentPath].join(':'),
    };
    execFile(AGY_BIN, ['usage', '--json'], { timeout: 15000, maxBuffer: 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || '').trim().split('\n')[0];
        reject(new Error(`agy usage failed: ${detail}`));
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const firstBrace = text.indexOf('{');
        const jsonStr = firstBrace >= 0 ? text.slice(firstBrace) : text;
        const parsed = JSON.parse(jsonStr);
        if (parsed.status && parsed.status !== 'SUCCESS') {
          reject(new Error(parsed.error || `agy usage returned status ${parsed.status}`));
          return;
        }
        resolve(normalizeUsageResponse(parsed));
      } catch (parseErr) {
        reject(new Error(`Failed to parse agy usage JSON: ${parseErr.message}`));
      }
    });
  });
}

async function refreshUsage({ source = 'manual' } = {}) {
  if (inflightRefresh) return inflightRefresh;

  const now = Date.now();
  // Enforce cooldown on repeated calls (except very first boot with no data yet)
  if (state.usage !== null && now - state.lastAttemptMs < MIN_REFRESH_COOLDOWN_MS) {
    return;
  }
  // Honor active 429/rate-limit backoff even for background wakes
  if (source !== 'manual' && now < state.backoffUntilMs) {
    scheduleNextPoll();
    return;
  }

  state.lastAttemptMs = now;
  state.refreshing = true;
  pushStateToWidget();

  inflightRefresh = (async () => {
    try {
      const normalized = await fetchAgyUsage();
      state.usage = normalized;
      state.lastUpdated = new Date().toISOString();
      state.stale = false;
      state.error = null;
      state.consecutiveErrors = 0;
      state.backoffUntilMs = 0;
      recordHistory(normalized);
    } catch (err) {
      state.error = err.message;
      state.stale = true;
      state.consecutiveErrors += 1;
      const baseMs = settings.pollIntervalSec * 1000;
      const expMs = Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, state.consecutiveErrors));
      const floorMs = isRateLimitError(err.message) ? RATE_LIMIT_MIN_BACKOFF_MS : 0;
      state.backoffUntilMs = Date.now() + Math.max(expMs, floorMs);
      console.error('[agy-usage]', err.message);
    } finally {
      state.refreshing = false;
      inflightRefresh = null;
      pushStateToWidget();
      // Reset poll schedule after every completed fetch so manual refreshes don't double-poll
      scheduleNextPoll();
    }
  })();

  return inflightRefresh;
}

// ---------------------------------------------------------------------------
// Native macOS Floating HUD supervisor
// ---------------------------------------------------------------------------

let widgetProc = null;
let widgetRestarts = 0;
let widgetRestartTimer = null;
let shuttingDown = false;

const WIDGET_DISABLED_BY_ENV = process.env.AGY_USAGE_DISABLE_WIDGET === '1';

function canRunWidget() {
  return (
    process.platform === 'darwin' &&
    !WIDGET_DISABLED_BY_ENV &&
    isExecutable(WIDGET_BIN)
  );
}

function buildWidgetPayload() {
  return {
    type: 'state',
    usage: state.usage,
    settings,
    burnRates: computeBurnRates(),
    meta: {
      lastUpdated: state.lastUpdated,
      stale: state.stale,
      refreshing: state.refreshing,
      error: state.error,
    },
  };
}

function pushStateToWidget() {
  if (!widgetProc || !widgetProc.stdin || widgetProc.stdin.destroyed) return;
  try {
    widgetProc.stdin.write(JSON.stringify(buildWidgetPayload()) + '\n');
  } catch {
    // ignore broken pipe; exit handler cleans up
  }
}

function handleWidgetAction(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.action) {
    case 'visibility': {
      const wasVisible = hudVisible;
      hudVisible = Boolean(msg.visible);
      if (hudVisible && !wasVisible) {
        wakePollingIfStale();
      } else if (!hudVisible && !isUserActive() && pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      break;
    }
    case 'refresh':
      refreshUsage({ source: 'manual' });
      break;
    case 'set_mode':
      if (msg.mode === 'remaining' || msg.mode === 'used') {
        updateSettings({ displayMode: msg.mode });
      }
      break;
    case 'set_reset_format':
      if (msg.resetFormat === 'relative' || msg.resetFormat === 'date') {
        updateSettings({ resetFormat: msg.resetFormat });
      }
      break;
    case 'set_bar_style':
      if (msg.barStyle === 'classic' || msg.barStyle === 'mono' || msg.barStyle === 'ticks') {
        updateSettings({ barStyle: msg.barStyle });
      }
      break;
    case 'set_primary':
      if (typeof msg.bucketId === 'string' && msg.bucketId.trim()) {
        updateSettings({ primaryBucketId: msg.bucketId.trim() });
      }
      break;
    case 'position':
      if (Number.isFinite(Number(msg.rx)) && Number.isFinite(Number(msg.ry))) {
        settings = sanitizeSettings({
          ...settings,
          widgetPosition: { rx: Number(msg.rx), ry: Number(msg.ry) },
        });
        saveSettings(settings);
      }
      break;
    case 'resize': {
      const patch = {};
      if (Number.isFinite(Number(msg.width)) && Number.isFinite(Number(msg.height))) {
        patch.widgetSize = { width: Number(msg.width), height: Number(msg.height) };
      }
      if (Number.isFinite(Number(msg.rx)) && Number.isFinite(Number(msg.ry))) {
        patch.widgetPosition = { rx: Number(msg.rx), ry: Number(msg.ry) };
      }
      if (Object.keys(patch).length) {
        settings = sanitizeSettings({ ...settings, ...patch });
        saveSettings(settings);
      }
      break;
    }
    case 'popover_resize':
      if (Number.isFinite(Number(msg.width))) {
        settings = sanitizeSettings({ ...settings, popoverWidth: Number(msg.width) });
        saveSettings(settings);
      }
      break;
    case 'reset_size':
      updateSettings({ widgetSize: null, popoverWidth: null });
      break;
    case 'reset_position':
      updateSettings({ widgetPosition: null });
      break;
    case 'hide':
      updateSettings({ widgetEnabled: false });
      break;
    default:
      break;
  }
}

function startWidget() {
  if (shuttingDown || widgetProc || !settings.widgetEnabled || !canRunWidget()) return;
  if (widgetRestartTimer) {
    clearTimeout(widgetRestartTimer);
    widgetRestartTimer = null;
  }

  try {
    const widgetArgs = existsSync(LOGO_PNG) ? ['--logo', LOGO_PNG] : [];
    const proc = spawn(WIDGET_BIN, widgetArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    widgetProc = proc;
    // Per-process stdout buffer prevents cross-restart corruption
    let stdoutBuf = '';

    proc.stdout.setEncoding('utf-8');
    proc.stdout.on('data', (chunk) => {
      if (proc !== widgetProc) return;
      stdoutBuf += chunk;
      if (stdoutBuf.length > MAX_WIDGET_STDOUT_BUF) {
        stdoutBuf = stdoutBuf.slice(-MAX_WIDGET_STDOUT_BUF);
      }
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        try {
          handleWidgetAction(JSON.parse(line));
        } catch {
          // ignore malformed output
        }
      }
    });

    proc.stderr.setEncoding('utf-8');
    proc.stderr.on('data', (chunk) => {
      const trimmed = chunk.trim();
      if (trimmed) console.error('[agy-usage-widget]', trimmed);
    });

    proc.on('exit', (code, signal) => {
      if (widgetProc === proc) widgetProc = null;
      if (shuttingDown || !settings.widgetEnabled) return;
      if (widgetRestarts < 5) {
        widgetRestarts += 1;
        const delayMs = Math.min(10000, widgetRestarts * 1500);
        console.error(`[agy-usage] widget exited (code=${code}, signal=${signal}); restarting in ${delayMs}ms`);
        widgetRestartTimer = setTimeout(() => startWidget(), delayMs);
      } else {
        console.error('[agy-usage] widget exceeded max restarts; staying stopped until re-enabled');
      }
    });

    const healthyTimer = setTimeout(() => {
      if (widgetProc === proc) widgetRestarts = 0;
    }, 10000);
    if (typeof healthyTimer.unref === 'function') healthyTimer.unref();

    pushStateToWidget();
  } catch (err) {
    console.error('[agy-usage] failed to start widget:', err.message);
    widgetProc = null;
  }
}

function stopWidget() {
  if (widgetRestartTimer) {
    clearTimeout(widgetRestartTimer);
    widgetRestartTimer = null;
  }
  if (!widgetProc) return;
  const proc = widgetProc;
  widgetProc = null;
  hudVisible = false;
  try {
    if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
  } catch {
    // ignore
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
}

function updateSettings(patch) {
  const prevPoll = settings.pollIntervalSec;
  const prevWidget = settings.widgetEnabled;
  settings = sanitizeSettings({ ...settings, ...(patch && typeof patch === 'object' ? patch : {}) });
  saveSettings(settings);

  if (settings.pollIntervalSec !== prevPoll) {
    scheduleNextPoll();
  }
  if (settings.widgetEnabled && !prevWidget) {
    widgetRestarts = 0;
    startWidget();
  } else if (!settings.widgetEnabled && prevWidget) {
    stopWidget();
  }
  pushStateToWidget();
}

function buildApiPayload() {
  const cooldownRemainingMs = Math.max(0, MIN_REFRESH_COOLDOWN_MS - (Date.now() - state.lastAttemptMs));
  return {
    usage: state.usage,
    settings,
    history: downsampleHistory(history, 240),
    burnRates: computeBurnRates(),
    insights: getInsights(),
    meta: {
      lastUpdated: state.lastUpdated,
      stale: state.stale,
      refreshing: state.refreshing,
      error: state.error,
      cooldownMs: state.usage ? cooldownRemainingMs : 0,
      pollingPaused: !pollTimer && !state.refreshing,
      agyBin: AGY_BIN,
      platform: process.platform,
      widgetAvailable: canRunWidget(),
      widgetRunning: Boolean(widgetProc),
      dataDir: DATA_DIR,
    },
  };
}

function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (pollTimer) clearTimeout(pollTimer);
  stopWidget();
}

process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
process.on('exit', cleanup);

// ---------------------------------------------------------------------------
// HTTP server (SidecarApp from `sidecar_sdk`, with standalone `node:http` fallback)
// ---------------------------------------------------------------------------

const STATIC_FILES = {
  '/styles.css': [join(__dirname, 'styles.css'), 'text/css; charset=utf-8'],
  '/app.js': [join(__dirname, 'app.js'), 'application/javascript; charset=utf-8'],
  '/logo.svg': [join(PLUGIN_ROOT, 'assets', 'logo.svg'), 'image/svg+xml'],
  '/logo.png': [join(PLUGIN_ROOT, 'assets', 'antigravity-logo.png'), 'image/png'],
};

class FallbackResponse {
  constructor(body, opts = {}) {
    this.body = body;
    this.status = opts.status || 200;
    this.contentType = opts.contentType || 'application/octet-stream';
    this.headers = opts.headers || {};
  }
}

function isLoopbackOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch {
    return false;
  }
}

class FallbackSidecarApp {
  constructor() {
    this.pages = new Map();
    this.routes = new Map();
    this.config = {};
  }
  page(path, handler) {
    this.pages.set(path, handler);
  }
  api(path, handler, method = 'GET') {
    this.routes.set(`${method.toUpperCase()} ${path}`, handler);
  }
  run() {
    const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === '/preload.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end('window.sidecar = window.sidecar || { fetch: (u, o) => fetch(u, o) };');
          return;
        }
        if (req.method === 'GET' && this.pages.has(url.pathname)) {
          const html = await this.pages.get(url.pathname)();
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
          return;
        }
        const key = `${req.method.toUpperCase()} ${url.pathname}`;
        if (this.routes.has(key)) {
          let data = Object.fromEntries(url.searchParams.entries());
          if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
            if (!isLoopbackOrigin(req.headers.origin)) {
              res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Forbidden origin' }));
              return;
            }
            const chunks = [];
            let totalBytes = 0;
            for await (const c of req) {
              totalBytes += c.length;
              if (totalBytes > MAX_STANDALONE_BODY_BYTES) {
                res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: 'Payload too large' }));
                return;
              }
              chunks.push(c);
            }
            const raw = Buffer.concat(chunks).toString('utf-8').trim();
            if (raw) {
              try {
                data = { ...data, ...JSON.parse(raw) };
              } catch {
                // ignore malformed json
              }
            }
          }
          const result = await this.routes.get(key)(data);
          if (result instanceof FallbackResponse) {
            res.writeHead(result.status, { 'Content-Type': result.contentType, ...result.headers });
            res.end(result.body);
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          }
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      console.log(`[agy-usage] standalone listening on http://127.0.0.1:${addr.port}`);
    });
  }
}

async function createApp() {
  try {
    const sdk = await import('sidecar_sdk');
    return { app: new sdk.SidecarApp(), ResponseCtor: sdk.Response };
  } catch {
    return { app: new FallbackSidecarApp(), ResponseCtor: FallbackResponse };
  }
}

const { app, ResponseCtor } = await createApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [filePath, contentType]] of Object.entries(STATIC_FILES)) {
  app.api(
    route,
    () =>
      new ResponseCtor(readFileSync(filePath), {
        contentType,
        headers: { 'Cache-Control': 'no-cache' },
      }),
    'GET'
  );
}

app.api(
  '/api/usage',
  async (data) => {
    lastUiSeenMs = Date.now();
    if (data && (data.refresh === '1' || data.refresh === 'true')) {
      await refreshUsage({ source: 'manual' });
    } else {
      wakePollingIfStale();
    }
    return buildApiPayload();
  },
  'GET'
);

app.api(
  '/api/refresh',
  async () => {
    lastUiSeenMs = Date.now();
    await refreshUsage({ source: 'manual' });
    return buildApiPayload();
  },
  'POST'
);

app.api(
  '/api/settings',
  (data) => {
    lastUiSeenMs = Date.now();
    const patch = {};
    if (data && typeof data === 'object') {
      if ('widgetEnabled' in data) {
        patch.widgetEnabled = data.widgetEnabled === true || data.widgetEnabled === 'true';
      }
      if ('displayMode' in data) patch.displayMode = data.displayMode;
      if ('resetFormat' in data) patch.resetFormat = data.resetFormat;
      if ('barStyle' in data) patch.barStyle = data.barStyle;
      if ('primaryBucketId' in data) patch.primaryBucketId = data.primaryBucketId;
      if ('pollIntervalSec' in data) patch.pollIntervalSec = Number(data.pollIntervalSec);
      if ('widgetPosition' in data) {
        patch.widgetPosition = data.widgetPosition === 'null' ? null : data.widgetPosition;
      }
    }
    updateSettings(patch);
    return buildApiPayload();
  },
  'POST'
);

// Start floating HUD + initial fetch + web server
startWidget();
refreshUsage({ source: 'boot' });
app.run();
