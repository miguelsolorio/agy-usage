/**
 * Antigravity Usage sidecar backend (entry point & wiring).
 *
 * - Polls `agy usage --json` with activity/visibility-aware scheduling,
 *   15s manual-refresh cooldown, and exponential backoff on errors / 429s.
 * - Persists settings and 7-day rolling usage history in ANTIGRAVITY_EXECUTABLE_DATA_DIR.
 * - Incrementally parses local Antigravity conversation transcripts asynchronously for sidecar insights.
 * - Serves the full-stats web UI in Antigravity's auxiliary side panel via `sidecar_sdk`
 *   (with a zero-dependency `node:http` fallback when run standalone).
 * - Supervises the native macOS floating HUD widget (`bin/agy-usage-widget`) over stdin/stdout NDJSON.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { UI_LIMITS } from './lib/constants.mjs';
import { computeBurnRates, downsampleHistory, loadHistory, recordHistory } from './lib/history.mjs';
import { createInsightsCollector } from './lib/insights.mjs';
import { createPoller } from './lib/poller.mjs';
import { createHotReloader } from './lib/reloader.mjs';
import { createApp } from './lib/server.mjs';
import { loadSettings, sanitizeSettings, saveSettings } from './lib/settings.mjs';
import { fetchAgyUsage, resolveAgyBinary } from './lib/usage.mjs';
import { createWidgetSupervisor } from './lib/widget.mjs';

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
const WIDGET_SRC = join(__dirname, 'widget', 'UsageWidget.swift');
const LOGO_PNG = join(PLUGIN_ROOT, 'assets', 'antigravity-logo.png');
const AGY_BIN = resolveAgyBinary();
const BOOT_ID = `${process.pid}-${Date.now().toString(36)}`;

let settings = loadSettings(SETTINGS_PATH);
let history = loadHistory(HISTORY_PATH);
const insightsCollector = createInsightsCollector(BRAIN_DIR);

// Memoized derived data invalidated whenever history changes
let historyVersion = 1;
let cachedBurnRates = { version: 0, value: {} };
let cachedDownsampled = { version: 0, value: [] };

function getBurnRates() {
  if (cachedBurnRates.version !== historyVersion) {
    cachedBurnRates = { version: historyVersion, value: computeBurnRates(history) };
  }
  return cachedBurnRates.value;
}

function getDownsampledHistory() {
  if (cachedDownsampled.version !== historyVersion) {
    cachedDownsampled = { version: historyVersion, value: downsampleHistory(history, 240) };
  }
  return cachedDownsampled.value;
}

const widget = createWidgetSupervisor({
  widgetBin: WIDGET_BIN,
  widgetSrc: WIDGET_SRC,
  dataDir: DATA_DIR,
  logoPng: LOGO_PNG,
  getSettings: () => settings,
  getStatePayload: () => ({
    usage: poller.state.usage,
    settings,
    burnRates: getBurnRates(),
    meta: {
      lastUpdated: poller.state.lastUpdated,
      stale: poller.state.stale,
      refreshing: poller.state.refreshing,
      error: poller.state.error,
    },
  }),
  onVisibilityChange: (visible, wasVisible) => {
    if (visible && !wasVisible) {
      poller.wakePollingIfStale();
    } else if (!visible) {
      poller.pauseIfInactive();
    }
  },
  onStatusChange: () => {
    poller.bumpVersion();
  },
  onAction: (msg) => handleWidgetAction(msg),
});

const poller = createPoller({
  fetchUsage: () => fetchAgyUsage(AGY_BIN),
  getSettings: () => settings,
  isHudActive: () => widget.isHudActive(),
  onUsageSuccess: (normalized) => {
    const prevLen = history.length;
    history = recordHistory(HISTORY_PATH, history, normalized);
    if (history.length !== prevLen) {
      historyVersion += 1;
    }
  },
  onStateChange: () => {
    widget.pushState();
  },
});

function updateSettings(patch, { notifyWidget = true } = {}) {
  const prevPoll = settings.pollIntervalSec;
  const prevWidget = settings.widgetEnabled;
  settings = sanitizeSettings({
    ...settings,
    ...(patch && typeof patch === 'object' ? patch : {}),
  });
  saveSettings(SETTINGS_PATH, settings);
  poller.bumpVersion();

  if (settings.pollIntervalSec !== prevPoll) {
    poller.scheduleNextPoll();
  }
  if (settings.widgetEnabled && !prevWidget) {
    widget.resetRestarts();
    widget.start();
  } else if (!settings.widgetEnabled && prevWidget) {
    widget.stop();
  }
  if (notifyWidget) {
    widget.pushState();
  }
}

function handleWidgetAction(msg) {
  switch (msg.action) {
    case 'refresh':
      poller.refreshUsage({ source: 'manual' });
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
      if (msg.barStyle === 'classic' || msg.barStyle === 'mono') {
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
        updateSettings(
          { widgetPosition: { rx: Number(msg.rx), ry: Number(msg.ry) } },
          { notifyWidget: false }
        );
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
        updateSettings(patch, { notifyWidget: false });
      }
      break;
    }
    case 'popover_resize':
      if (Number.isFinite(Number(msg.width))) {
        updateSettings({ popoverWidth: Number(msg.width) }, { notifyWidget: false });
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

function buildMeta() {
  const throttle = poller.getThrottleMeta();
  const versions = reloader.getVersions();
  return {
    lastUpdated: poller.state.lastUpdated,
    stale: poller.state.stale,
    refreshing: poller.state.refreshing,
    error: poller.state.error,
    cooldownMs: throttle.cooldownMs,
    backoffMs: throttle.backoffMs,
    rateLimited: throttle.rateLimited,
    pollingPaused: throttle.pollingPaused,
    bootId: BOOT_ID,
    ...versions,
    agyBin: AGY_BIN,
    platform: process.platform,
    widgetAvailable: widget.canRun(),
    widgetBuilding: widget.isBuilding(),
    widgetRunning: widget.isRunning(),
    dataDir: DATA_DIR,
  };
}

async function buildApiPayload(sinceTag = null) {
  const { insights, insightsSig } = await insightsCollector.getInsights(poller.state.usage);
  const pacingSig = (insights.pacing || [])
    .map((p) => `${p.bucketId}:${p.usedPct}:${p.elapsedPct}:${p.projectedRemAtReset ?? ''}`)
    .join(',');
  const tag = `${poller.state.version}:${historyVersion}:${insightsSig}:${pacingSig}`;
  const meta = buildMeta();

  if (sinceTag && sinceTag === tag) {
    return {
      unchanged: true,
      tag,
      meta,
    };
  }

  return {
    unchanged: false,
    tag,
    usage: poller.state.usage,
    settings,
    limits: UI_LIMITS,
    history: getDownsampledHistory(),
    burnRates: getBurnRates(),
    insights,
    meta,
  };
}

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  reloader.stop();
  poller.stop();
  widget.stop({ permanent: true });
}

const { app, ResponseCtor } = await createApp();

const reloader = createHotReloader({
  sidecarDir: __dirname,
  pluginRoot: PLUGIN_ROOT,
  widgetBin: WIDGET_BIN,
  onUiChange: (_next, { cssOnly }) => {
    poller.bumpVersion();
    console.log(`[agy-usage] hot-reload: ${cssOnly ? 'CSS' : 'UI assets'} updated`);
  },
  onWidgetChange: () => {
    console.log('[agy-usage] hot-reload: restarting native macOS HUD widget');
    widget.restart();
  },
  onBackendChange: async () => {
    console.log('[agy-usage] hot-reload: backend files changed; restarting sidecar');
    cleanup();
    try {
      await app.close?.();
    } catch {
      // ignore close errors
    }
    process.exit(0);
  },
});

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
// HTTP routes
// ---------------------------------------------------------------------------

const STATIC_FILES = {
  '/styles.css': [join(__dirname, 'styles.css'), 'text/css; charset=utf-8'],
  '/app.js': [join(__dirname, 'app.js'), 'application/javascript; charset=utf-8'],
  '/logo.svg': [join(PLUGIN_ROOT, 'assets', 'logo.svg'), 'image/svg+xml'],
  '/logo.png': [join(PLUGIN_ROOT, 'assets', 'antigravity-logo.png'), 'image/png'],
  '/gemini-logo.svg': [join(PLUGIN_ROOT, 'assets', 'gemini-logo.svg'), 'image/svg+xml'],
};

app.page('/', () => {
  const { cssHash, uiCoreHash } = reloader.getVersions();
  const html = readFileSync(join(__dirname, 'index.html'), 'utf-8')
    .replace('<html ', `<html data-ui-core="${uiCoreHash}" data-css-hash="${cssHash}" data-boot-id="${BOOT_ID}" `)
    .replace('href="/styles.css"', `href="/styles.css?v=${cssHash}"`)
    .replace('src="/logo.svg"', `src="/logo.svg?v=${uiCoreHash}"`)
    .replace('src="/app.js"', `src="/app.js?v=${uiCoreHash}"`);
  return new ResponseCtor(html, {
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });
});

for (const [route, [filePath, contentType]] of Object.entries(STATIC_FILES)) {
  app.api(
    route,
    () =>
      new ResponseCtor(readFileSync(filePath), {
        contentType,
        headers: { 'Cache-Control': 'no-store' },
      }),
    'GET'
  );
}

app.api(
  '/api/version',
  () => ({
    bootId: BOOT_ID,
    ...reloader.getVersions(),
  }),
  'GET'
);

app.api(
  '/api/usage',
  async (data) => {
    poller.markUiSeen();
    poller.wakePollingIfStale();
    const sinceTag = typeof data?.since === 'string' && data.since ? data.since : null;
    return buildApiPayload(sinceTag);
  },
  'GET'
);

app.api(
  '/api/refresh',
  async () => {
    poller.markUiSeen();
    await poller.refreshUsage({ source: 'manual' });
    return buildApiPayload();
  },
  'POST'
);

app.api(
  '/api/settings',
  async (data) => {
    poller.markUiSeen();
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
      if ('widgetSize' in data) {
        patch.widgetSize = data.widgetSize === 'null' ? null : data.widgetSize;
      }
      if ('popoverWidth' in data) {
        patch.popoverWidth = data.popoverWidth === 'null' ? null : data.popoverWidth;
      }
    }
    updateSettings(patch);
    return buildApiPayload();
  },
  'POST'
);

// Start hot-reloader + floating HUD + initial fetch + web server
if (process.env.AGY_USAGE_DISABLE_HOT_RELOAD !== '1') {
  reloader.start();
}
widget.start();
poller.refreshUsage({ source: 'boot' });
app.run();
