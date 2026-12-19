import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, watch } from 'node:fs';
import { dirname, join } from 'node:path';

function hashFiles(paths) {
  const h = createHash('sha1');
  for (const p of paths) {
    h.update(p);
    h.update('\0');
    try {
      h.update(readFileSync(p));
    } catch {
      h.update('<missing>');
    }
    h.update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

function listMjsFiles(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.mjs'))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/**
 * Watches installed plugin directories (safe across rsync atomic inode replacements)
 * and computes content hashes to trigger targeted hot reloads:
 * - CSS-only changes -> live stylesheet swap in UI (no page flicker)
 * - HTML/JS/asset changes -> automatic webview reload
 * - Swift HUD binary/logo changes -> widget supervisor restart
 * - Backend (.mjs) changes -> clean sidecar exit so Antigravity respawns updated code
 */
export function createHotReloader({
  sidecarDir,
  pluginRoot,
  widgetBin,
  debounceMs = 300,
  onUiChange,
  onWidgetChange,
  onBackendChange,
}) {
  const libDir = join(sidecarDir, 'lib');
  const assetsDir = join(pluginRoot, 'assets');
  const cssFile = join(sidecarDir, 'styles.css');
  const uiNonCssFiles = [
    join(sidecarDir, 'index.html'),
    join(sidecarDir, 'app.js'),
    join(assetsDir, 'logo.svg'),
    join(assetsDir, 'antigravity-logo.png'),
    join(assetsDir, 'gemini-logo.svg'),
  ];
  const widgetFiles = [
    widgetBin,
    join(sidecarDir, 'widget', 'UsageWidget.swift'),
    join(assetsDir, 'antigravity-logo.png'),
  ];

  function computeBackendHash() {
    const files = [join(sidecarDir, 'main.mjs'), ...listMjsFiles(libDir)];
    return hashFiles(files);
  }

  function computeSnapshot() {
    const cssHash = hashFiles([cssFile]);
    const uiCoreHash = hashFiles(uiNonCssFiles);
    const widgetHash = hashFiles(widgetFiles);
    const backendHash = computeBackendHash();
    return {
      cssHash,
      uiCoreHash,
      uiVersion: `${uiCoreHash}-${cssHash}`,
      widgetHash,
      backendHash,
    };
  }

  let current = computeSnapshot();
  const watchers = [];
  let debounceTimer = null;
  let closed = false;
  let backendReloadTriggered = false;

  function evaluate() {
    if (closed) return;
    const next = computeSnapshot();

    const backendChanged = next.backendHash !== current.backendHash;
    const widgetChanged = next.widgetHash !== current.widgetHash;
    const cssChanged = next.cssHash !== current.cssHash;
    const uiCoreChanged = next.uiCoreHash !== current.uiCoreHash;

    current = next;

    if (backendChanged && !backendReloadTriggered) {
      backendReloadTriggered = true;
      onBackendChange?.(next);
      return;
    }

    if (widgetChanged) {
      onWidgetChange?.(next);
    }

    if (uiCoreChanged || cssChanged) {
      onUiChange?.(next, { cssOnly: cssChanged && !uiCoreChanged });
    }
  }

  function scheduleEvaluate() {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      evaluate();
    }, debounceMs);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  function start() {
    const watchDirs = [...new Set([sidecarDir, libDir, dirname(widgetBin), join(sidecarDir, 'widget'), assetsDir])];
    for (const dir of watchDirs) {
      if (!existsSync(dir)) continue;
      try {
        const w = watch(dir, { persistent: false }, () => {
          scheduleEvaluate();
        });
        w.on('error', () => {
          // ignore transient watcher errors during atomic directory swaps
        });
        watchers.push(w);
      } catch {
        // ignore unwatched directory
      }
    }
  }

  function stop() {
    closed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    watchers.length = 0;
  }

  function getVersions() {
    return {
      cssHash: current.cssHash,
      uiCoreHash: current.uiCoreHash,
      uiVersion: current.uiVersion,
    };
  }

  return { start, stop, evaluate, getVersions };
}
